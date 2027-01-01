import * as path from 'node:path'
import * as fs from 'node:fs'
import { GIT_READONLY_OPS, type PlanItem, type SensitiveRule, type PermissionMode } from '@aganto/schema'
import type { BashSandboxSpec } from '@aganto/tools'
import { memoryCoversKey, type Store } from '@aganto/store'

// 自身负责交互确认或无用户磁盘副作用的工具：不再叠加普通权限审批门
export const APPROVAL_WHITELIST = new Set([
  'TodoWrite', 'expand', 'list_agents', 'job_output', 'present_plan', 'ask_user_question', 'request_permission',
])
export const SIDE_EFFECT_READONLY = new Set(['subagent', 'send_message', 'job_kill'])

export interface GateInput {
  items: PlanItem[]
  mode: PermissionMode
  rules: SensitiveRule[]
  projectPath: string
  /** 额外工作区根（完整允许根 = [projectPath, ...workspaceRoots]） */
  workspaceRoots?: string[]
}

export function isOutside(projectPath: string, candidate: string): boolean {
  const rel = path.relative(projectPath, candidate)
  return rel.startsWith('..') || path.isAbsolute(rel)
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
    } catch { /* 不存在 → 解析父目录 */ }
    const parent = path.dirname(cur)
    if (parent === cur) return p
    rest.unshift(path.basename(cur))
    cur = parent
  }
  return p
}

function allRoots(projectPath: string, workspaceRoots?: string[]): string[] {
  return [...new Set([resolveRealPath(path.resolve(projectPath)), ...(workspaceRoots ?? []).map((p) => resolveRealPath(path.resolve(p)))])]
}

export function pathInsideRoots(candidate: string, roots: string[]): boolean {
  if (!candidate || !path.isAbsolute(candidate)) return false
  const real = resolveRealPath(path.resolve(candidate))
  return roots.some((root) => !isOutside(root, real))
}

export type CapabilityDecision =
  | { kind: 'exec'; bashSandbox?: BashSandboxSpec }
  | { kind: 'deny'; reason: string }

/**
 * 能力层硬边界：不可被普通审批、审批记忆或审核模型 allow 绕过。
 * 只有用户手动切权限或 request_permission 提权弹窗获批后，有效权限模式改变才会改变本层结果。
 * （Bash 的 systemd-run 可写范围由返回的 bashSandbox 在工具执行层强制。）
 */
export function evaluateCapability(input: {
  item: PlanItem
  mode: PermissionMode
  projectPath: string
  workspaceRoots?: string[]
  cwd: string
}): CapabilityDecision {
  const { item, mode } = input
  const roots = allRoots(input.projectPath, input.workspaceRoots)
  const cwd = path.resolve(input.cwd || input.projectPath)

  if (APPROVAL_WHITELIST.has(item.tool)) return { kind: 'exec' }

  if (mode === 'readonly') {
    if (item.tool === 'Bash') {
      return { kind: 'exec', bashSandbox: { mode: 'readonly', roots } }
    }
    if (item.tool === 'git') {
      if (GIT_READONLY_OPS.has(String(item.argv?.op ?? ''))) return { kind: 'exec' }
      return { kind: 'deny', reason: `只读模式禁止 git 写操作（${String(item.argv?.op ?? '')}）；请调用 request_permission 申请提权` }
    }
    if (item.tool === 'subagent') {
      if (item.argv?.isolation === 'shared') return { kind: 'exec' }
      return { kind: 'deny', reason: '只读模式创建 worktree 会写入磁盘；请使用 isolation:"shared" 派生只读子代理，或调用 request_permission 申请提权' }
    }
    // 纯只读工具（含 readonly 插件/MCP）与不含磁盘写入的协作/任务管理工具允许
    if (item.readonly && !SIDE_EFFECT_READONLY.has(item.tool)) return { kind: 'exec' }
    if (item.tool === 'send_message' || item.tool === 'job_kill' || item.tool === 'agent_control') return { kind: 'exec' }
    return { kind: 'deny', reason: `只读模式禁止执行可能修改磁盘或系统状态的 ${item.tool}；请调用 request_permission 申请临时或永久提权` }
  }

  if (mode === 'workspace') {
    if (item.tool === 'Bash') {
      return { kind: 'exec', bashSandbox: { mode: 'workspace', roots } }
    }
    if (item.tool === 'Write' || item.tool === 'Edit' || item.tool === 'MultiEdit' || item.tool === 'Delete' || item.tool === 'Move') {
      const targets = item.resourceKeys.filter((k) => typeof k === 'string' && !k.startsWith('cmd:') && path.isAbsolute(k))
      if (targets.length && targets.every((k) => pathInsideRoots(k, roots))) return { kind: 'exec' }
      return { kind: 'deny', reason: `工作区模式仅直接修改工作区内文件（越界：${targets.join(', ') || '未知路径'}）；请调用 request_permission 申请提升权限` }
    }
    if (item.tool === 'git') {
      if (GIT_READONLY_OPS.has(String(item.argv?.op ?? ''))) return { kind: 'exec' }
      const cwdOk = pathInsideRoots(cwd, roots)
      const relPaths = Array.isArray(item.argv?.paths) ? item.argv.paths.map((p: unknown) => path.resolve(cwd, String(p))) : []
      if (cwdOk && relPaths.every((p: string) => pathInsideRoots(p, roots))) return { kind: 'exec' }
      return { kind: 'deny', reason: '工作区模式的 git 写操作仅允许作用于工作区内仓库/路径；请调用 request_permission 申请提升权限' }
    }
    // 插件/MCP 在工作区模式先放行到敏感规则审核（unknown 资源会命中规则）
    return { kind: 'exec' }
  }

  // full / managed：非 sudo 能力层不设文件沙箱（sudo 由 ToolExecutor 单独密码弹窗路径处理）
  return { kind: 'exec' }
}

/** 第二层：敏感规则审核门（只对能力层已允许的非 sudo 项调用）。full 档跳过敏感规则。 */
export function evaluatePlan(input: GateInput): { blocked: PlanItem[]; reasons: string[] } {
  const blocked: PlanItem[] = []
  const reasons: string[] = []
  if (input.mode === 'full') return { blocked, reasons }

  const enabled = input.rules.filter((r) => r.enabled)
  const globs = compileGlobs(enabled)
  const invalidGlobs = globs.filter((g) => g.invalid)
  const roots = allRoots(input.projectPath, input.workspaceRoots)
  const rulesByKind = (kind: SensitiveRule['kind']) => enabled.filter((r) => r.kind === kind)

  for (const item of input.items) {
    if (APPROVAL_WHITELIST.has(item.tool)) continue

    const hits: string[] = []
    const absKeys = item.resourceKeys.filter((k) => !k.startsWith('cmd:') && path.isAbsolute(k))
    const checked = new Set<string>()
    for (const k of absKeys) {
      checked.add(k)
      checked.add(resolveRealPath(k))
    }

    for (const k of checked) {
      if (rulesByKind('path-outside-workspace').length && roots.every((root) => isOutside(root, k))) {
        hits.push(`workspace 外路径 ${k}`)
      }
    }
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
    if (item.intent?.kind === 'mcp' && item.resourceKeys.includes('unknown')) {
      hits.push('MCP 工具资源范围未知，需确认')
    }

    if (hits.length) {
      blocked.push(item)
      reasons.push(`${item.tool}: ${[...new Set(hits)].join('；')}`)
    }
  }
  return { blocked, reasons: [...new Set(reasons)] }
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

export function memoryKeysOf(item: PlanItem): string[] {
  if (item.tool === 'Bash') return [`cmd:${item.argv?.command ?? ''}`]
  return item.resourceKeys.filter((k) => !k.startsWith('cmd:'))
}

export function memoryCovers(store: Store, projectId: string, blocked: PlanItem[]): boolean {
  if (!blocked.length) return false
  return blocked.every((b) => {
    const keys = memoryKeysOf(b)
    return keys.length > 0 && store.memoryMatch(projectId, b.tool, keys)
  })
}

export interface MemoryRule { tool: string; prefix: string }

export function planMemoryRules(items: PlanItem[]): MemoryRule[] {
  const rules: MemoryRule[] = []
  for (const item of items) {
    if (item.tool === 'Bash') {
      const cmd = String(item.argv?.command ?? '')
      if (cmd) rules.push({ tool: item.tool, prefix: `cmd:${cmd}` })
      continue
    }
    const keys = item.resourceKeys.filter((k) => !k.startsWith('cmd:') && path.isAbsolute(k))
    if (!keys.length) continue
    rules.push({ tool: item.tool, prefix: commonPrefix(keys) })
  }
  return rules
}

export function rememberPlan(store: Store, projectId: string, items: PlanItem[], ttlSec: number, maxUses: number) {
  for (const r of planMemoryRules(items)) store.memoryAdd(projectId, r.tool, r.prefix, ttlSec, maxUses)
}

export function sessionRulesCover(rules: MemoryRule[], items: PlanItem[]): boolean {
  if (!rules.length || !items.length) return false
  return items.every((item) => {
    const keys = memoryKeysOf(item)
    return keys.length > 0 && keys.every((k) => rules.some((r) => r.tool === item.tool && memoryCoversKey(k, r.prefix)))
  })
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
  const idx = prefix.lastIndexOf('/')
  return idx > 0 ? prefix.slice(0, idx + 1) : '/'
}

export function modifiedPlanWithinBounds(original: PlanItem[], modified: PlanItem[]): boolean {
  const allowedTools = new Set(original.map((i) => i.tool))
  const originalByCall = new Map(original.map((i) => [i.callId, i]))
  for (const item of modified) {
    if (!allowedTools.has(item.tool)) return false
    const orig = originalByCall.get(item.callId)
    if (!orig) return false
    if (orig.tool !== item.tool) return false
    const allowed = new Set(orig.resourceKeys)
    for (const k of item.resourceKeys) if (!allowed.has(k)) return false
  }
  return true
}

export function permissionRuleSummary(mode: PermissionMode): string {
  if (mode === 'readonly') return '只读：不可修改磁盘文件；非 sudo Bash 在只读挂载的 systemd-run 环境中执行。需要写盘时调用 request_permission 申请提权。'
  if (mode === 'workspace') return '工作区：可直接修改工作区内文件，非 sudo Bash 在工作区可写、其余系统盘只读的 systemd-run 环境中执行。区外写盘用 request_permission 申请提权。'
  if (mode === 'full') return '完全权限：与当前系统用户权限相同，非 sudo 操作直接自动执行（仍受计划模式锁定与 sudo 密码弹窗约束）。'
  return '托管权限：可借助 sudo 执行超出当前用户的权限（每次弹窗由用户输入系统密码）；其他非 sudo 操作自动执行，命中敏感规则项按当前规则/审核方式处理。'
}
