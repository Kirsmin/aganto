import * as path from 'node:path'
import type { PlanItem, SensitiveRule, PermissionMode } from '@aganto/schema'
import type { Store } from '@aganto/store'

// 免审白名单：只读 + 纯展示类
export const APPROVAL_WHITELIST = new Set(['TodoWrite', 'expand', 'list_agents', 'send_message', 'subagent', 'job_output', 'job_kill'])

const NETWORK_RE = /\b(curl|wget|ssh|scp|sftp|nc|ncat|ftp|telnet|rsync)\b|\bgit\s+(push|fetch|pull|clone)\b|\b(npm|pnpm|bun|yarn)\s+(install|add|update|publish)\b|\bpip3?\s+install\b/

export interface GateInput {
  items: PlanItem[]
  mode: PermissionMode
  rules: SensitiveRule[]
  projectPath: string
}

/** op 级判定，仅阻塞命中项（其余项照常执行） */
export function evaluatePlan(input: GateInput): { blocked: PlanItem[]; reasons: string[] } {
  const blocked: PlanItem[] = []
  const reasons: string[] = []
  const enabled = input.rules.filter((r) => r.enabled)
  for (const item of input.items) {
    if (item.readonly || APPROVAL_WHITELIST.has(item.tool)) continue
    if (input.mode === 'manual') {
      blocked.push(item)
      reasons.push(`${item.tool}: 人工档位，全部写操作需人审`)
      continue
    }
    if (input.mode === 'full') continue
    // auto：敏感清单。Bash 在项目作用域内免审（越界路径/网络仍拦）
    const hits: string[] = []
    for (const rule of enabled) {
      if (rule.kind === 'path-outside-workspace') {
        for (const k of item.resourceKeys) {
          if (k.startsWith('cmd:') || !path.isAbsolute(k)) continue
          const rel = path.relative(input.projectPath, k)
          if (rel.startsWith('..') || path.isAbsolute(rel)) hits.push(`workspace 外路径 ${k}`)
        }
      } else if (rule.kind === 'path-glob' && rule.pattern) {
        const g = new Bun.Glob(rule.pattern)
        for (const k of item.resourceKeys) {
          if (k.startsWith('cmd:')) continue
          if (g.match(k) || g.match(k.replace(/^\//, ''))) hits.push(`敏感路径 ${k} (${rule.pattern})`)
        }
      } else if (rule.kind === 'exec-bit') {
        if (item.intent.kind === 'exec-bit') hits.push('置可执行位')
      } else if (rule.kind === 'destructive') {
        if (item.destructive) hits.push(`不可逆操作（${item.intent.summary}）`)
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

/** Bash 的记忆键：按命令精确匹配（cmd: 前缀） */
export function memoryKeysOf(item: PlanItem): string[] {
  if (item.tool === 'Bash') return [`cmd:${item.argv?.command ?? ''}`]
  return item.resourceKeys.filter((k) => !k.startsWith('cmd:'))
}

/** 审批记忆：全部被阻塞项均被记忆覆盖 → 免审 */
export function memoryCovers(store: Store, projectId: string, blocked: PlanItem[]): boolean {
  if (!blocked.length) return false
  return blocked.every((b) => store.memoryMatch(projectId, b.tool, memoryKeysOf(b)))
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