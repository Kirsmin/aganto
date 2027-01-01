// sudo 命令检测、密码校验与安全包装执行（密码只经内存 stdin/未导出 shell 变量，绝不入 argv/env/磁盘）
import * as fs from 'node:fs'

interface LexWord { kind: 'word'; value: string; nestedSudo: boolean }
interface LexOp { kind: 'op'; value: string }
type Tok = LexWord | LexOp

const CONTROL_OPS = new Set(['&&', '||', ';', '|', '&', '\n', '(', ')', '{', '}'])

function extractBalanced(cmd: string, start: number, open: string, close: string): { inner: string; next: number } {
  let depth = 1
  let i = start
  for (; i < cmd.length; i++) {
    const ch = cmd[i]
    if (ch === '\\') { i++; continue }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      i = end === -1 ? cmd.length - 1 : end
      continue
    }
    if (ch === open) depth++
    else if (ch === close) { depth--; if (depth === 0) return { inner: cmd.slice(start, i), next: i + 1 } }
  }
  return { inner: cmd.slice(start), next: cmd.length }
}

function lexShell(cmd: string, depth = 0): { toks: Tok[]; hasSudoNested: boolean } {
  if (depth > 8) return { toks: [], hasSudoNested: false }
  const toks: Tok[] = []
  let hasSudoNested = false
  let cur = ''
  let inWord = false
  let nested = false
  const flush = () => {
    if (inWord) toks.push({ kind: 'word', value: cur, nestedSudo: nested })
    cur = ''; inWord = false; nested = false
  }

  let i = 0
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') { flush(); i++; continue }
    if (ch === '\n') { flush(); toks.push({ kind: 'op', value: '\n' }); i++; continue }
    if (ch === '\\') {
      if (i + 1 < cmd.length) { cur += cmd[i + 1]; inWord = true; i += 2 } else i++
      continue
    }
    if (ch === '#' && !inWord) {
      while (i < cmd.length && cmd[i] !== '\n') i++
      continue
    }
    if (ch === "'") {
      inWord = true
      const end = cmd.indexOf("'", i + 1)
      if (end === -1) { cur += cmd.slice(i + 1); i = cmd.length; break }
      cur += cmd.slice(i + 1, end); i = end + 1; continue
    }
    if (ch === '"') {
      inWord = true
      i++
      while (i < cmd.length && cmd[i] !== '"') {
        const c = cmd[i]
        if (c === '\\' && i + 1 < cmd.length) {
          const n = cmd[i + 1]
          if (n === '$' || n === '`' || n === '"' || n === '\\') { cur += n; i += 2; continue }
          cur += c + n; i += 2; continue
        }
        if (c === '$' && cmd[i + 1] === '(') {
          const ex = extractBalanced(cmd, i + 2, '(', ')')
          if (containsSudoCommandInner(ex.inner, depth + 1)) { nested = true; hasSudoNested = true }
          i = ex.next; continue
        }
        if (c === '`') {
          const end = cmd.indexOf('`', i + 1)
          const inner = end === -1 ? cmd.slice(i + 1) : cmd.slice(i + 1, end)
          if (containsSudoCommandInner(inner, depth + 1)) { nested = true; hasSudoNested = true }
          i = end === -1 ? cmd.length : end + 1; continue
        }
        cur += c; i++
      }
      i++ // closing quote (or EOF)
      continue
    }
    if (ch === '`') {
      inWord = true
      const end = cmd.indexOf('`', i + 1)
      const inner = end === -1 ? cmd.slice(i + 1) : cmd.slice(i + 1, end)
      if (containsSudoCommandInner(inner, depth + 1)) { nested = true; hasSudoNested = true }
      i = end === -1 ? cmd.length : end + 1; continue
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      inWord = true
      const ex = extractBalanced(cmd, i + 2, '(', ')')
      if (containsSudoCommandInner(ex.inner, depth + 1)) { nested = true; hasSudoNested = true }
      i = ex.next; continue
    }
    if (ch === '(' || ch === ')') {
      flush()
      // `$(` 已在上面处理；普通子 shell 括号作为控制分隔
      toks.push({ kind: 'op', value: ch }); i++; continue
    }
    if (ch === '&') {
      flush()
      if (cmd[i + 1] === '&') { toks.push({ kind: 'op', value: '&&' }); i += 2 }
      else { toks.push({ kind: 'op', value: '&' }); i++ }
      continue
    }
    if (ch === '|') {
      flush()
      if (cmd[i + 1] === '|') { toks.push({ kind: 'op', value: '||' }); i += 2 }
      else { toks.push({ kind: 'op', value: '|' }); i++ }
      continue
    }
    if (ch === ';') { flush(); toks.push({ kind: 'op', value: ';' }); i++; continue }
    if (ch === '<' || ch === '>') {
      if (inWord && /^\d+$/.test(cur)) { cur = ''; inWord = false } else flush()
      if (ch === '>' && cmd[i + 1] === '&') i += 2
      else if (cmd[i + 1] === ch) i += 2
      else i++
      // 跳过重定向目标 token，避免把目标文件名当命令名
      while (i < cmd.length && (cmd[i] === ' ' || cmd[i] === '\t')) i++
      if (i < cmd.length && cmd[i] !== '\n') {
        let guard = 0
        while (i < cmd.length && !' \t\n;&|<>'.includes(cmd[i]) && guard++ < 4096) {
          if (cmd[i] === '\\') { i += 2; continue }
          if (cmd[i] === "'" || cmd[i] === '"') {
            const q = cmd[i]; const end = cmd.indexOf(q, i + 1)
            i = end === -1 ? cmd.length : end + 1; continue
          }
          i++
        }
      }
      continue
    }
    if (ch === '{' || ch === '}') { flush(); toks.push({ kind: 'op', value: ch }); i++; continue }
    cur += ch; inWord = true; i++
  }
  flush()
  return { toks, hasSudoNested }
}

function baseName(w: string): string {
  const parts = w.split('/')
  return parts[parts.length - 1] || w
}

const SHELL_BINS = new Set(['bash', 'sh', 'dash', 'zsh', 'ash', 'ksh'])
const SIMPLE_WRAPPERS = new Set(['command', 'builtin', 'nohup', 'setsid', 'time'])

function isAssignment(w: string): boolean { return /^[A-Za-z_][A-Za-z0-9_]*(\+)?=/.test(w) }

function containsSudoCommandInner(cmd: string, depth: number): boolean {
  if (!cmd || !cmd.trim()) return false
  const { toks } = lexShell(cmd, depth)
  let expectCmd = true
  let wrapper: string | null = null
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (t.kind === 'op') {
      if (CONTROL_OPS.has(t.value)) { expectCmd = true; wrapper = null }
      continue
    }
    if (t.nestedSudo) return true
    const w = t.value
    if (!w) continue
    if (expectCmd) {
      if (isAssignment(w)) continue
      if (wrapper && w.startsWith('-')) {
        if (wrapper === 'env' && (w === '-u' || w === '--unset' || w === '-C' || w === '--chdir')) i++
        else if (wrapper === 'nice' && w === '-n') i++
        else if (wrapper === 'stdbuf' && (w === '-i' || w === '-o' || w === '-e')) i++
        continue
      }
      const bn = baseName(w)
      if (bn === 'sudo') return true
      if (SIMPLE_WRAPPERS.has(bn)) { wrapper = bn; continue }
      if (bn === 'env' || bn === 'nice' || bn === 'stdbuf') { wrapper = bn; continue }
      if (bn === 'xargs') {
        // xargs [opts] cmd [args]：找到第一个非选项词作为被执行命令
        let j = i + 1
        while (j < toks.length) {
          const x = toks[j]
          if (x.kind === 'op') { if (CONTROL_OPS.has(x.value)) break; j++; continue }
          const xv = x.value
          if (xv === '--') { j++; break }
          if (xv.startsWith('-')) {
            if (['-I', '-n', '-P', '-L', '-s', '-d', '-E', '--max-args', '--max-procs', '--replace'].includes(xv)) j += 2
            else j++
            continue
          }
          if (isAssignment(xv)) { j++; continue }
          break
        }
        const nx = toks[j]
        if (nx && nx.kind === 'word' && baseName(nx.value) === 'sudo') return true
        expectCmd = false
        continue
      }
      if (SHELL_BINS.has(bn)) {
        // 检查 -c / -lc 后的脚本字符串
        for (let j = i + 1; j < toks.length; j++) {
          const a = toks[j]
          if (a.kind === 'op') break
          if (a.value === '--') continue
          if (a.value.startsWith('-')) {
            if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a.value) || a.value === '-c') {
              const sc = toks[j + 1]
              if (sc && sc.kind === 'word' && containsSudoCommandInner(sc.value, depth + 1)) return true
              break
            }
            continue
          }
          break
        }
      }
      expectCmd = false
    }
  }
  return false
}

/** 检测 shell 命令是否会在命令位置执行 sudo（排除 grep sudo / echo "sudo" 等纯文本提及） */
export function containsSudoCommand(command: string): boolean {
  return containsSudoCommandInner(String(command ?? ''), 0)
}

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
