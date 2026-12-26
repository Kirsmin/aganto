// 命令沙箱：Linux bwrap（bubblewrap）。不可用时 auto 档 Bash 由权限门转人审。
import * as fs from 'node:fs'
import * as path from 'node:path'

export type SandboxBackend = 'bwrap'

let cached: SandboxBackend | null | undefined

export function sandboxBackend(): SandboxBackend | null {
  if (cached !== undefined) return cached
  if (process.env.AGANTO_SANDBOX === 'off') { cached = null; return cached }
  if (process.platform === 'linux') {
    const bwrap = Bun.which('bwrap') ?? (fs.existsSync('/usr/bin/bwrap') ? '/usr/bin/bwrap' : null)
    if (bwrap) {
      // 自检：能创建基本沙箱才认为可用（部分容器禁 unprivileged userns）
      try {
        const r = Bun.spawnSync([bwrap, '--unshare-net', '--unshare-pid', '--cap-drop', 'ALL', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { stdout: 'ignore', stderr: 'ignore', timeout: 3000 })
        if (r.exitCode === 0) { cached = 'bwrap'; return cached }
      } catch { /* 不可用 */ }
    }
  }
  cached = null
  return cached
}

export function sandboxAvailable(): boolean {
  return sandboxBackend() !== null
}

/** 供测试重置探测缓存 */
export function resetSandboxCache() { cached = undefined }

/**
 * 构造在沙箱内执行 `bash -c command` 的 argv。
 * 安全模型：系统只读目录 + 私有 /tmp + HOME 指向沙箱临时目录 + 无网络 + 独立 PID 命名空间 + 去 capabilities。
 * readonly=true 时工作区也只读挂载（供计划模式使用）；私有 /tmp 为 RAM tmpfs，沙箱退出即消失，不写宿主磁盘。
 * 用户 home（~/.ssh 等）不挂载，无法读取。
 */
export function sandboxedBashArgv(
  command: string, cwd: string, workspaceRoot: string, opts?: { readonly?: boolean },
): string[] {
  const backend = sandboxBackend()
  if (!backend) return ['bash', '-c', command]
  const bwrap = Bun.which('bwrap') ?? '/usr/bin/bwrap'
  const ws = path.resolve(workspaceRoot || cwd)
  const cwdAbs = path.resolve(cwd)
  const args: string[] = [
    bwrap, '--die-with-parent', '--unshare-net', '--unshare-pid', '--cap-drop', 'ALL',
  ]
  for (const p of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/var', '/srv', '/run']) {
    try {
      if (fs.existsSync(p)) args.push('--ro-bind', p, p)
    } catch { /* ignore */ }
  }
  args.push('--dev', '/dev', '--proc', '/proc')
  args.push('--tmpfs', '/tmp', '--dir', '/tmp/aganto-home')
  args.push(opts?.readonly ? '--ro-bind' : '--bind', ws, ws)

  const relToWs = path.relative(ws, cwdAbs)
  const insideWs = relToWs === '' || (!relToWs.startsWith('..') && !path.isAbsolute(relToWs))
  // cwd 在 workspace 内时继承 workspace 挂载（不要再用 --ro-bind 覆盖成只读）；仅 workspace 外 cwd 额外只读挂载
  if (!insideWs) {
    try {
      if (fs.existsSync(cwdAbs)) args.push('--ro-bind', cwdAbs, cwdAbs)
    } catch { /* ignore */ }
  }
  args.push('--chdir', cwdAbs)
  args.push('--setenv', 'HOME', '/tmp/aganto-home')
  args.push('--setenv', 'TMPDIR', '/tmp')
  args.push('--setenv', 'AGANTO_SANDBOXED', '1')
  args.push('--', 'bash', '-c', command)
  return args
}
