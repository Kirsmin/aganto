import * as path from 'node:path'
import * as fs from 'node:fs'
import type { PlanItem, SensitiveRule, PermissionMode } from '@aganto/schema'
import type { Store } from '@aganto/store'

// 免审白名单：无文件系统副作用的纯展示/交互工具（present_plan / ask_user_question 自身负责等待用户，不能再弹普通审批）。
// 注意：readonly 不等于免审——敏感路径读取、出站网络、子代理副作用都要过规则。
export const APPROVAL_WHITELIST = new Set(['TodoWrite', 'expand', 'list_agents', 'job_output', 'present_plan', 'ask_user_question'])
// 静态声明 readonly 但实际会产生副作用（发起 LLM 运行/杀进程）的工具
export const SIDE_EFFECT_READONLY = new Set(['subagent', 'send_message', 'job_kill'])

const NETWORK_RE = /\b(curl|wget|ssh|scp|sftp|nc|ncat|ftp|telnet|rsync)\b|\bgit\s+(push|fetch|pull|clone)\b|\b(npm|pnpm|bun|yarn)\s+(install|add|update|publish)\b|\bpip3?\s+install\b/

export interface GateInput {
  items: PlanItem[]
  mode: PermissionMode
  rules: SensitiveRule[]
  projectPath: string
  /** 额外允许的工作区根（如 worktree 隔离子代理的 worktree 路径）；路径在任一根内都不算越界 */
  workspaceRoots?: string[]
  /** Linux bwrap 等命令沙箱是否可用；不可用时 auto 档 Bash 一律人审 */
  sandboxAvailable?: boolean
}

/** 路径的真实路径：逐级解析符号链接，目标不存在时解析最近的存在祖先 */
export function resolveRealPath(p: string): string {
  if (!path.isAbsolute(p)) return p
  let cur = p
  const rest: string[] = []
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync(cur)
      return rest.length ? path.join(real, ...rest) : real
    } catch { /* 不存在 → 继续解析父目录 */ }
    const parent = path.dirname(cur)
    if (parent === cur) return p
    rest.unshift(path.basename(cur))
    cur = parent
  }
  return p
}

function isOutside(projectPath: string, candidate: string): boolean {
  const rel = path.relative(projectPath, candidate)
  return rel.startsWith('..') || path.isAbsolute(rel)
}

interface CompiledGlob { id: string; pattern: string; glob: InstanceType<typeof Bun.Glob>; invalid?: string }

function compileGlobs(enabled: SensitiveRule[]): CompiledGlob[] {
  return enabled.filter((r) => r.kind === 'path-glob' && r.pattern).map((r) => {
    try {
      return { id: r.id, pattern: r.pattern!, glob: new Bun.Glob(r.pattern!) }
    } catch (e: any) {
      return { id: r.id, pattern: r.pattern!, glob: null as any, invalid: String(e?.message ?? e) }
    }
  })
}

/** op 级判定，仅阻塞命中项（其余项照常执行） */
export function evaluatePlan(input: GateInput): { blocked: PlanItem[]; reasons: string[] } {
  const blocked: PlanItem[] = []
  const reasons: string[] = []
  const enabled = input.rules.filter((r) => r.enabled)
  const globs = compileGlobs(enabled)
  const invalidGlobs = globs.filter((g) => g.invalid)
  const projectRoots = [resolveRealPath(input.projectPath), ...(input.workspaceRoots ?? []).map((p) => resolveRealPath(p))]
  const rulesByKind = (kind: SensitiveRule['kind']) => enabled.filter((r) => r.kind === kind)

  for (const item of input.items) {
    if (input.mode === 'full') continue
    if (APPROVAL_WHITELIST.has(item.tool)) continue

    const sideEffectReadonly = SIDE_EFFECT_READONLY.has(item.tool)
    const pureReadonly = (item.readonly && !sideEffectReadonly) || item.readOnlyCmd === true
    const hits: string[] = []

    // 所有绝对路径资源键同时检查词法路径与真实路径（防 symlink 逃逸）
    const absKeys = item.resourceKeys.filter((k) => !k.startsWith('cmd:') && path.isAbsolute(k))
    const checked = new Set<string>()
    for (const k of absKeys) {
      checked.add(k)
      const real = resolveRealPath(k)
      checked.add(real)
    }

    for (const k of checked) {
      if (rulesByKind('path-outside-workspace').length && projectRoots.every((root) => isOutside(root, k))) {
        hits.push(`workspace 外路径 ${k}`)
      }
    }
    // 非法 glob 配置 fail-closed：除白名单外一律阻塞，提示修正设置
    for (const bad of invalidGlobs) {
      hits.push(`敏感路径规则「${bad.id}」语法非法（${bad.invalid}），请修正设置后重试`)
    }
    for (const g of globs) {
      if (g.invalid) continue
      for (const k of checked) {
        const candidates = [k, k.replace(/^\/+/, '')]
        if (candidates.some((c) => g.glob.match(c))) {
          hits.push(`敏感路径 ${k} (${g.pattern})`)
          break
        }
      }
    }
    if (rulesByKind('destructive').length && item.destructive) {
      hits.push(`不可逆操作（${item.intent?.summary ?? item.tool}）`)
    }
    // MCP 工具资源范围未知（resourceKeys: ['unknown']）→ 一律走审批（即使声明 readonly）
    if (item.intent?.kind === 'mcp' && item.resourceKeys.includes('unknown')) {
      hits.push('MCP 工具资源范围未知，需人工确认')
    }
    if (rulesByKind('network').length) {
      const cmd = item.tool === 'Bash' ? String(item.argv?.command ?? '') : ''
      if (item.intent?.kind === 'network' || item.tool === 'web_fetch' || (item.tool === 'Bash' && !item.readOnlyCmd && NETWORK_RE.test(cmd))) {
        hits.push('出站网络')
      }
    }
    // exec-bit 规则已废弃（无工具产生该 intent）；旧配置里的该 kind 忽略，不短路其它规则。

    if (input.mode === 'manual' && !pureReadonly) {
      hits.push('人工档位：写操作/副作用需人审')
    }
    if (input.mode === 'auto' && item.tool === 'Bash' && !input.sandboxAvailable && !item.readOnlyCmd) {
      hits.push('未启用命令沙箱（bwrap/sandbox-exec），Bash 需人审')
    }

    if (hits.length) {
      blocked.push(item)
      reasons.push(`${item.tool}: ${[...new Set(hits)].join('；')}`)
    }
  }
  return { blocked, reasons: [...new Set(reasons)] }
}

/** Bash 的记忆键：按命令精确匹配（cmd: 前缀） */
export function memoryKeysOf(item: PlanItem): string[] {
  if (item.tool === 'Bash') return [`cmd:${item.argv?.command ?? ''}`]
  return item.resourceKeys.filter((k) => !k.startsWith('cmd:'))
}

/** 审批记忆：全部被阻塞项均被记忆覆盖 → 免审 */
export function memoryCovers(store: Store, projectId: string, blocked: PlanItem[]): boolean {
  if (!blocked.length) return false
  return blocked.every((b) => {
    const keys = memoryKeysOf(b)
    return keys.length > 0 && store.memoryMatch(projectId, b.tool, keys)
  })
}

export function rememberPlan(store: Store, projectId: string, items: PlanItem[], ttlSec: number, maxUses: number) {
  for (const item of items) {
    if (item.tool === 'Bash') {
      // 按命令精确记忆（不含路径推导），避免一次批准放大为任意命令
      const cmd = String(item.argv?.command ?? '')
      if (cmd) store.memoryAdd(projectId, 'Bash', `cmd:${cmd}`, ttlSec, maxUses)
      continue
    }
    const keys = item.resourceKeys.filter((k) => !k.startsWith('cmd:') && path.isAbsolute(k))
    if (!keys.length) continue
    const prefix = commonPrefix(keys)
    store.memoryAdd(projectId, item.tool, prefix, ttlSec, maxUses)
  }
}

export function commonPrefix(paths: string[]): string {
  if (paths.length === 1) return paths[0]
  let prefix = paths[0]
  for (const p of paths.slice(1)) {
    while (!p.startsWith(prefix)) {
      prefix = prefix.slice(0, -1)
      if (!prefix) return '/'
    }
  }
  // 收缩到目录边界
  const idx = prefix.lastIndexOf('/')
  return idx > 0 ? prefix.slice(0, idx + 1) : '/'
}

/**
 * 仅用于审核模型的快速形状校验；真正的边界校验在 ToolExecutor 中由 Host 重新计算
 * （Zod 校验 argv → 重算 resourceKeys/intent/readonly/destructive → 重新 evaluatePlan）。
 */
export function modifiedPlanWithinBounds(original: PlanItem[], modified: PlanItem[]): boolean {
  const allowedTools = new Set(original.map((i) => i.tool))
  const originalByCall = new Map(original.map((i) => [i.callId, i]))
  for (const item of modified) {
    if (!allowedTools.has(item.tool)) return false
    const orig = originalByCall.get(item.callId)
    if (!orig) return false
    if (orig.tool !== item.tool) return false
    // 资源键不得新增（新 argv 会在 Host 侧重算后再判一次）
    const allowed = new Set(orig.resourceKeys)
    for (const k of item.resourceKeys) if (!allowed.has(k)) return false
  }
  return true
}

export function permissionRuleSummary(mode: PermissionMode, sandboxAvailable: boolean): string {
  if (mode === 'manual') return 'manual：敏感读/写/执行/网络/子代理副作用均需人审'
  if (mode === 'full') return 'full：全部放行（高风险）'
  return sandboxAvailable
    ? 'auto：工作区内写免审；越界/敏感/网络/不可逆需人审；Bash 在沙箱内运行'
    : 'auto：工作区内写免审；越界/敏感/网络/不可逆需人审；Bash 未启用沙箱时需人审'
}
