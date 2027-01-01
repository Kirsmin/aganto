// systemd-run 临时 service 文件系统隔离（不使用 scope 单元、bwrap 或其他沙箱运行时）
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { analyzeBashReadOnly } from './bash-readonly.js'
import { buildSudoWrapperArgv, resolveSudoBinary } from './sudo.js'
import type { BashSandboxSpec, SystemdScope } from './types.js'

export type { SystemdScope } from './types.js'

export interface SystemdRuntime { scope: SystemdScope; bin: string; systemctl: string }

let cachedProbe: Promise<SystemdRuntime | null> | null = null

function firstExecutable(candidates: string[]): string | null {
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch { /* next */ }
  }
  return null
}

export function systemdRunBinary(): string | null { return firstExecutable(['/usr/bin/systemd-run', '/bin/systemd-run']) }
export function systemctlBinary(): string | null { return firstExecutable(['/usr/bin/systemctl', '/bin/systemctl']) }

export function resetSystemdRunCache(): void { cachedProbe = null }

export function newSystemdUnitName(kind: string): string {
  return `aganto-${kind}-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}.service`
}

function scopeFlag(scope: SystemdScope): string[] { return scope === 'user' ? ['--user'] : [] }

/** 立即停止 transient unit 的整个 cgroup（杀本地 systemd-run 客户端不足以保证服务子进程退出） */
export function stopSystemdUnit(unit: string, scope: SystemdScope, systemctlBin?: string | null): void {
  const ctl = systemctlBin || systemctlBinary()
  if (!ctl) return
  const sf = scopeFlag(scope)
  for (const args of [['kill', '--kill-who=all', '-s', 'SIGKILL', unit], ['stop', unit]]) {
    try { Bun.spawnSync([ctl, ...sf, ...args], { stdout: 'ignore', stderr: 'ignore', timeout: 3000 }) } catch { /* ignore */ }
  }
}

function systemdEnvArgs(extra: Record<string, string | undefined> = {}): string[] {
  const env = process.env
  const out: string[] = []
  const keys = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
    'XDG_RUNTIME_DIR', 'NVM_DIR', 'BUN_INSTALL', 'VOLTA_HOME', 'FNM_DIR',
  ]
  const seen = new Set<string>()
  const push = (k: string, v: string | undefined) => {
    if (!v || seen.has(k)) return
    seen.add(k)
    out.push('-E', `${k}=${v}`)
  }
  for (const k of keys) push(k, env[k])
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) { seen.add(k); push(k, v) }
  push('TMPDIR', '/tmp')
  return out
}

export interface SystemdBashArgvOpts {
  command: string
  cwd: string
  mode: 'readonly' | 'workspace'
  /** readonly：需确保在 PrivateTmp 内可见并可读的根；workspace：允许读写的根 */
  roots: string[]
  unit: string
  scope: SystemdScope
  systemdBin?: string
  extraEnv?: Record<string, string | undefined>
}

export function buildSystemdBashArgv(opts: SystemdBashArgvOpts): string[] {
  const bin = opts.systemdBin || systemdRunBinary() || '/usr/bin/systemd-run'
  const cwd = path.resolve(opts.cwd)
  const roots = [...new Set(opts.roots.map((r) => path.resolve(r)))]
  const args: string[] = [
    bin, ...scopeFlag(opts.scope),
    '--no-ask-password', '-q', '--pipe', '--wait', '--collect',
    `--unit=${opts.unit}`,
  ]
  const prop = (s: string) => { args.push('-p', s) }
  prop('Type=exec')
  prop(`WorkingDirectory=${cwd}`)
  prop('ProtectSystem=strict')
  prop('ProtectHome=read-only')
  prop('PrivateTmp=yes')
  prop('CapabilityBoundingSet=~CAP_SYS_ADMIN')
  prop('NoNewPrivileges=yes')
  prop('RestrictSUIDSGID=yes')
  prop('ProtectKernelTunables=yes')
  prop('ProtectKernelModules=yes')
  prop('ProtectControlGroups=yes')
  prop('LockPersonality=yes')
  prop('TimeoutStopSec=5s')

  const isInside = (parent: string, child: string) => {
    const rel = path.relative(parent, child)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  for (const r of roots) {
    if (r === '/') continue // 永不把 / 整体绑成可写；普通根已由 ProtectSystem 挂载
    if (!fs.existsSync(r)) continue
    if (opts.mode === 'workspace') prop(`BindPaths=${r}:${r}`)
    else prop(`BindReadOnlyPaths=${r}:${r}`)
  }
  // cwd 不在任何已绑定根内时（例如 cwd 在 /tmp 而工作区在别处），单独绑定以保证 chdir 可用
  if (!roots.some((r) => isInside(r, cwd)) && fs.existsSync(cwd)) {
    prop(`BindReadOnlyPaths=${cwd}:${cwd}`)
  }

  for (const a of systemdEnvArgs(opts.extraEnv)) args.push(a)
  args.push('--', '/bin/bash', '--noprofile', '--norc', '-c', opts.command)
  return args
}

async function runProbeOnce(scope: SystemdScope, bin: string, ctl: string): Promise<boolean> {
  const unit = newSystemdUnitName('sd-probe')
  // 1) /usr 下 touch 必须失败（不会创建文件）；2) 私有 RAM /tmp 可写；3) 退出码原样透传
  const script = 't=/usr/.aganto-sd-probe-$$; if touch "$t" 2>/dev/null; then rm -f "$t"; exit 9; fi; touch /tmp/.aganto-sd-ram-$$ || exit 8; exit 0'
  const args = [
    bin, ...scopeFlag(scope), '--no-ask-password', '-q', '--pipe', '--wait', '--collect', `--unit=${unit}`,
    '-p', 'Type=exec', '-p', 'WorkingDirectory=/tmp', '-p', 'ProtectSystem=strict', '-p', 'ProtectHome=read-only',
    '-p', 'PrivateTmp=yes', '-p', 'CapabilityBoundingSet=~CAP_SYS_ADMIN', '-p', 'NoNewPrivileges=yes',
    '--', '/bin/bash', '-c', script,
  ]
  let proc: Bun.Subprocess
  try {
    proc = Bun.spawn(args, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || (process.getuid ? `/run/user/${process.getuid()}` : undefined) } as any })
  } catch { return false }
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      stopSystemdUnit(unit, scope, ctl)
      try { proc.kill('SIGKILL') } catch {}
      resolve('timeout')
    }, 8000)
  })
  try {
    const r = await Promise.race([proc.exited.then((c) => ({ code: c })), timeout])
    if (r === 'timeout') return false
    return r.code === 0
  } catch { return false } finally { if (timer) clearTimeout(timer) }
}

/** 探测可用的 systemd-run 隔离执行通道（缓存结果；只读自检不写宿主磁盘） */
export function probeSystemdRun(opts: { force?: boolean } = {}): Promise<SystemdRuntime | null> {
  if (opts.force) cachedProbe = null
  if (cachedProbe) return cachedProbe
  cachedProbe = (async () => {
    if (process.platform !== 'linux' || process.env.AGANTO_SYSTEMD_RUN === 'off') return null
    const bin = systemdRunBinary()
    const ctl = systemctlBinary()
    if (!bin || !ctl) return null
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
    const scopes: SystemdScope[] = uid === 0 ? ['system', 'user'] : ['user', 'system']
    for (const scope of scopes) {
      // 系统级非 root 若需交互 polkit，--no-ask-password 保证探测快速失败，不弹外部 askpass
      if (await runProbeOnce(scope, bin, ctl)) return { scope, bin, systemctl: ctl }
    }
    return null
  })()
  return cachedProbe
}

export type BashSpawnPlan =
  | { ok: true; argv: string[]; stdinData?: string; unit?: string; scope?: SystemdScope; systemctl?: string }
  | { ok: false; error: string }

export interface BuildBashSpawnOpts {
  command: string
  cwd: string
  sandbox?: BashSandboxSpec | null
  sudoPassword?: string | null
  sudoBinary?: string | null
}

/**
 * 统一生成 Bash 进程启动方案（前台 Bash 与后台 jobs 共用）：
 * - sudoPassword 非空：调用方必须先通过密码验证；用可信 sudo 包装器直接在宿主机执行（不进沙箱）。
 * - sandbox 非空：经 systemd-run 限制可写范围；探测不到 systemd-run 时仅允许静态只读命令直接执行。
 */
export async function buildBashSpawnPlan(opts: BuildBashSpawnOpts): Promise<BashSpawnPlan> {
  if (opts.sudoPassword != null && opts.sudoPassword !== '') {
    const sudoBin = opts.sudoBinary || resolveSudoBinary()
    if (!sudoBin) return { ok: false, error: '未找到可信 sudo 可执行文件' }
    return { ok: true, argv: buildSudoWrapperArgv(opts.command, sudoBin), stdinData: opts.sudoPassword + '\n' }
  }
  if (opts.sandbox) {
    const rt = await probeSystemdRun()
    if (rt) {
      const unit = newSystemdUnitName(opts.sandbox.mode === 'readonly' ? 'ro' : 'ws')
      return {
        ok: true,
        argv: buildSystemdBashArgv({
          command: opts.command, cwd: opts.cwd, mode: opts.sandbox.mode, roots: opts.sandbox.roots,
          unit, scope: rt.scope, systemdBin: rt.bin,
        }),
        unit, scope: rt.scope, systemctl: rt.systemctl,
      }
    }
    // fail-closed：仅静态可证只读命令直接运行，可写能力命令不裸跑
    if (analyzeBashReadOnly(opts.command, opts.cwd).readOnly) {
      return { ok: true, argv: ['/bin/bash', '-c', opts.command] }
    }
    return {
      ok: false,
      error: opts.sandbox.mode === 'readonly'
        ? '当前主机 systemd-run 只读执行不可用，非静态只读命令未执行；请改用静态只读命令，或调用 request_permission 申请提权。'
        : '当前主机 systemd-run 工作区执行不可用，非只读命令未执行；请改用文件工具修改工作区文件，或调用 request_permission 申请提权。',
    }
  }
  return { ok: true, argv: ['/bin/bash', '-c', opts.command] }
}
