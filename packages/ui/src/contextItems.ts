import { argSummary, toolLabel } from './toolsMeta'
import { oneLine } from './utils'

export type RoleFilter = 'all' | 'user' | 'assistant' | 'tool'

export const ROLE_FILTERS: Array<{ id: RoleFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'user', label: '用户' },
  { id: 'assistant', label: '助手' },
  { id: 'tool', label: '工具' },
]

export function roleLabel(role: string): string {
  return ({ system: '系统', user: '用户', assistant: '助手', tool: '工具' } as Record<string, string>)[role] || role || '未知'
}

export function roleTagClass(role: string): string {
  return `rt-${['system', 'user', 'assistant', 'tool'].includes(role) ? role : 'other'}`
}

export function filterByRole<T extends { role: string }>(items: T[], filter: RoleFilter): T[] {
  if (filter === 'all') return items
  return items.filter(i => i.role === filter)
}

export function countByRole(items: Array<{ role: string }>): Record<RoleFilter, number> {
  const out: Record<RoleFilter, number> = { all: items.length, user: 0, assistant: 0, tool: 0 }
  for (const i of items) {
    if (i.role === 'user' || i.role === 'assistant' || i.role === 'tool') out[i.role]++
  }
  return out
}

export function parseToolArgs(raw: any): any {
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  const s = String(raw).trim()
  if (!s) return {}
  try { return JSON.parse(s) } catch { return s }
}

/** 工具调用摘要：中文动词标签 + 人类可读参数摘要（路径/命令/正则等），不再直接铺原始 JSON */
export function toolCallSummary(name: string, rawArgs: any): { label: string; detail: string; pretty: string } {
  const label = toolLabel(name)
  const parsed = parseToolArgs(rawArgs)
  let detail = ''
  if (parsed && typeof parsed === 'object') detail = argSummary(name, parsed)
  if (!detail) detail = typeof parsed === 'string' ? oneLine(parsed, 100) : oneLine(JSON.stringify(parsed), 120)
  const pretty = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2)
  return { label: name ? `${label} · ${name}` : label, detail, pretty: pretty || '{}' }
}

export const DEFAULT_TEXT_PREVIEW_CHARS = 1600

export function previewText(text: string, expanded: boolean, limit = DEFAULT_TEXT_PREVIEW_CHARS): { text: string; truncated: boolean; total: number } {
  const s = String(text ?? '')
  if (expanded || s.length <= limit) return { text: s, truncated: false, total: s.length }
  return { text: s.slice(0, limit), truncated: true, total: s.length }
}

/** 截断（保留到指定 seq，含该条）：core 的 truncate 语义为保留 _seq < anchorSeq，因此 +1 实现闭区间保留 */
export function inclusiveTruncateAnchor(selectedSeqs: number[]): number {
  return Math.max(...selectedSeqs) + 1
}
