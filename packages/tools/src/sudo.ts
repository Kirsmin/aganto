// sudo 命令检测、密码校验与安全包装执行（密码只经内存 stdin/未导出 shell 变量，绝不入 argv/env/磁盘）
import * as fs from 'node:fs'
export { containsSudoCommand, extractSudoCommands } from '@aganto/schema'

export function resolveSudoBinary(): string | null {
  for (const p of ['/usr/bin/sudo', '/bin/sudo', '/usr/sbin/sudo']) {
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch { /* 下一个 */ }
  }
  return null
}

async function drainDiscard(stream: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  if (!stream) return
  try {
    const r = stream.getReader()
    while (!(await r.read()).done) { /* discard */ }
  } catch { /* process killed */ }
}

/** 后端在批准 sudo 前验证系统密码是否正确；密码只写 stdin，失败立即关闭 stdin 防重试挂起 */
export async function verifySudoPassword(
  password: string,
  opts: { sudoBin?: string | null; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<boolean> {
  if (!password) return false
  const sudoBin = opts.sudoBin || resolveSudoBinary()
  if (!sudoBin) return false
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 15_000)
  let proc: Bun.Subprocess
  try {
    proc = Bun.spawn([sudoBin, '-S', '-k', '-p', '', '-v'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: opts.env ?? { PATH: '/usr/bin:/bin', HOME: process.env.HOME || '/', LANG: 'C', LC_ALL: 'C' },
    })
  } catch { return false }
  const timer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, timeoutMs)
  try {
    ;(proc.stdin as any).write(password + '\n')
    await (proc.stdin as any).end()
  } catch { /* ignore */ }
  try {
    const [, code] = await Promise.all([Promise.all([drainDiscard(proc.stdout as any), drainDiscard(proc.stderr as any)]), proc.exited])
    return code === 0
  } catch { return false } finally { clearTimeout(timer) }
}

// 安全包装说明：
// - set +x 防 xtrace 泄漏；密码从 stdin 第一行读入未导出的 shell 变量 pw，先用可信 sudo -S -k -v 验证一次。
// - 原命令中的 sudo 通过同名 shell 函数走 -A (askpass)：每次调用创建私有临时目录 + 内核 FIFO（管道内容只在内存，不落磁盘文件），
//   askpass 脚本本身不含密码；sudo 以 -A 读密码时完全不占用命令自身的 fd 0（因此 printf x | sudo tee 等管道输入保持原样）。
// - 子 shell（管道/分组）fork 继承函数与未导出变量 pw；外部子进程的 env / argv 均不含密码。
const SUDO_WRAPPER_SCRIPT = [
  'set +x',
  'unset BASH_ENV ENV SHELLOPTS BASH_XTRACEFD',
  'SUDO_BIN="$2"',
  'TMPROOT=$(mktemp -d "${TMPDIR:-/tmp}/.aganto-sudo.XXXXXXXX") || exit 1',
  'trap \'rm -rf "$TMPROOT"\' EXIT',
  'trap \'exit 130\' INT',
  'trap \'exit 143\' TERM',
  'if ! IFS= read -r pw; then exit 1; fi',
  'if ! builtin printf \'%s\\n\' "$pw" | "$SUDO_BIN" -S -k -p \'\' -v; then unset pw; exit 1; fi',
  'sudo() {',
  '  local d rc',
  '  d=$(mktemp -d "$TMPROOT/c.XXXXXXXX") || return 1',
  '  if ! mkfifo "$d/p"; then rm -rf "$d"; return 1; fi',
  '  builtin printf \'#!/bin/sh\\nIFS= read -r p < "%s/p" || exit 1\\nprintf "%%s\\\\n" "$p"\\n\' "$d" > "$d/a"',
  '  chmod 700 "$d/a"',
  '  exec 9<>"$d/p"',
  '  builtin printf \'%s\\n\' "$pw" >&9',
  '  SUDO_ASKPASS="$d/a" command "$SUDO_BIN" -A -p \'\' "$@"',
  '  rc=$?',
  '  exec 9>&-',
  '  rm -rf "$d"',
  '  return $rc',
  '}',
  'exec 0</dev/null',
  'eval -- "$1"',
].join('\n')

export function buildSudoWrapperArgv(command: string, sudoBin: string): string[] {
  return ['/bin/bash', '--noprofile', '--norc', '-c', SUDO_WRAPPER_SCRIPT, 'aganto-sudo', command, sudoBin]
}
