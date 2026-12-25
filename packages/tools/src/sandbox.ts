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
        const r = Bun.spawnSync([bwrap, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { stdout: 'ignore', stderr: 'ignore', timeout: 3000 })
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
 * 安全模型：仅系统只读目录 + 项目工作区可写 + 私有 /tmp + HOME 指向沙箱临时目录 + 无网络。
 * 用户 home（~/.ssh 等）不挂载，无法读取。
 */
export function sandboxedBashArgv(command: string, cwd: string, workspaceRoot: string): string[] {
  const backend = sandboxBackend()
  if (!backend) return ['bash', '-c', command]
  const bwrap = Bun.which('bwrap') ?? '/usr/bin/bwrap'
  const ws = path.resolve(workspaceRoot || cwd)
  const cwdAbs = path.resolve(cwd)
  const args: string[] = [bwrap, '--die-with-parent', '--unshare-net']
  // 系统只读路径（存在才挂载）；不挂载 /home，避免读取用户密钥
  for (const p of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/var', '/srv', '/run']) {
    try {
      if (fs.existsSync(p)) args.push('--ro-bind', p, p)
    } catch { /* ignore */ }
  }
  args.push('--dev', '/dev', '--proc', '/proc')
  // 私有 /tmp（先 tmpfs，再把工作区 bind 进去，兼容工作区位于 /tmp 的情况）
  args.push('--tmpfs', '/tmp', '--dir', '/tmp/aganto-home')
  // 工作区可写
  args.push('--bind', ws, ws)
  if (cwdAbs !== ws) {
    // 会话 cwd 应在 workspace 内；若不在，额外只读挂载其存在路径以免静默失败
    try {
      if (fs.existsSync(cwdAbs) && !args.includes(cwdAbs)) args.push('--ro-bind', cwdAbs, cwdAbs)
    } catch { /* ignore */ }
  }
  args.push('--chdir', cwdAbs)
  args.push('--setenv', 'HOME', '/tmp/aganto-home')
  args.push('--setenv', 'TMPDIR', '/tmp')
  args.push('--setenv', 'AGANTO_SANDBOXED', '1')
  args.push('--', 'bash', '-c', command)
  return args
}
