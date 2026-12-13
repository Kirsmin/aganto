import * as path from 'node:path'
import type { PlanItem, SensitiveRule, PermissionMode } from '@aganto/schema'
import type { Store } from '@aganto/store'

// 免审白名单：只读 + 纯展示类
export const APPROVAL_WHITELIST = new Set(['TodoWrite', 'expand', 'list_agents', 'send_message', 'subagent'])

const NETWORK_RE = /\b(curl|wget|ssh|scp|sftp|nc|ncat|ftp|telnet|rsync)\b/

export interface GateInput {
  items: PlanItem[]
  mode: PermissionMode
  rules: SensitiveRule[]
  projectPath: string
  isReadonly: (tool: string) => boolean
}

/** op 级判定，plan 级阻塞 */
export function evaluatePlan(input: GateInput): { blocked: PlanItem[]; reasons: string[] } {
  const blocked: PlanItem[] = []
  const reasons: string[] = []
  const enabled = input.rules.filter((r) => r.enabled)
  for (const item of input.items) {
    if (input.isReadonly(item.tool) || APPROVAL_WHITELIST.has(item.tool)) continue
    // git 只读 op：ToolDef.readonly 为静态 false，以 undoFor 的 none(只读) 表达
    if (item.undo.kind === 'none' && item.undo.reason === '只读') continue
    if (input.mode === 'manual') {
      blocked.push(item)
      reasons.push(`${item.tool}: 人工档位，全部计划需人审`)
      continue
    }
    if (input.mode === 'full') continue
    // auto：敏感清单
    const hits: string[] = []
    for (const rule of enabled) {
      if (rule.kind === 'path-outside-workspace') {
        for (const k of item.resourceKeys) {
          if (k === 'unknown' || !path.isAbsolute(k)) continue
          const rel = path.relative(input.projectPath, k)
          if (rel.startsWith('..') || path.isAbsolute(rel)) hits.push(`workspace 外路径 ${k}`)
        }
      } else if (rule.kind === 'path-glob' && rule.pattern) {
        const g = new Bun.Glob(rule.pattern)
        for (const k of item.resourceKeys) {
          if (k === 'unknown') continue
          if (g.match(k) || g.match(k.replace(/^\//, ''))) hits.push(`敏感路径 ${k} (${rule.pattern})`)
        }
      } else if (rule.kind === 'exec-bit') {
        if (item.intent.kind === 'exec-bit') hits.push('置可执行位')
      } else if (rule.kind === 'undo-none') {
        if (item.undo.kind === 'none') hits.push(`不可逆操作 (${item.undo.reason})`)
      } else if (rule.kind === 'network') {
        if (item.intent.kind === 'network' ||
          (item.tool === 'Bash' && NETWORK_RE.test(String(item.argv?.command ?? '')))) {
          hits.push('出站网络')
        }
      }
    }
    if (hits.length) {
      blocked.push(item)
      reasons.push(`${item.tool}: ${hits.join('；')}`)
    }
  }
  return { blocked, reasons: [...new Set(reasons)] }
}

/** 审批记忆：全部被阻塞项均被记忆覆盖 → 免审 */
export function memoryCovers(store: Store, projectId: string, blocked: PlanItem[]): boolean {
  if (!blocked.length) return false
  return blocked.every((b) => store.memoryMatch(projectId, b.tool, b.resourceKeys))
}

export function rememberPlan(store: Store, projectId: string, items: PlanItem[], ttlSec: number, maxUses: number) {
  for (const item of items) {
    const keys = item.resourceKeys.filter((k) => k !== 'unknown' && path.isAbsolute(k))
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

/** reviewer 的 modifiedPlan 不得扩大资源键集合 */
export function modifiedPlanWithinBounds(original: PlanItem[], modified: PlanItem[]): boolean {
  const allowed = new Set(original.flatMap((i) => i.resourceKeys))
  const allowedTools = new Set(original.map((i) => i.tool))
  for (const item of modified) {
    if (!allowedTools.has(item.tool)) return false
    for (const k of item.resourceKeys) if (!allowed.has(k)) return false
  }
  return true
}
