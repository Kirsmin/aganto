import { argSummary, toolResultText } from './toolsMeta'

export interface TranscriptMatch { itemKey: string; count: number }

function itemSearchText(it: any): string {
  if (!it) return ''
  if (it.kind === 'user') return String(it.text ?? '')
  if (it.kind === 'cue' || it.kind === 'divider') return String(it.text ?? '')
  if (it.kind !== 'assistant' || !Array.isArray(it.blocks)) return ''
  const parts: string[] = []
  for (const b of it.blocks) {
    if (b?.kind === 'text' || b?.kind === 'thinking') parts.push(String(b.text ?? ''))
    else if (b?.kind === 'tool' && b.tool) {
      const t = b.tool
      parts.push(String(argSummary(t.tool, t.started?.payload?.argv) || ''))
      parts.push(String(toolResultText(t) || ''))
      parts.push(String(t.finished?.payload?.error || ''))
    }
  }
  return parts.filter(Boolean).join('\n')
}

function countOccurrences(haystack: string, needleLower: string): number {
  const h = haystack.toLowerCase()
  let count = 0
  let pos = 0
  while (true) {
    const i = h.indexOf(needleLower, pos)
    if (i < 0) break
    count++
    pos = i + needleLower.length
  }
  return count
}

export function findTranscriptMatches(items: any[], query: string): TranscriptMatch[] {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return []
  const out: TranscriptMatch[] = []
  for (const it of items || []) {
    if (!it?.key) continue
    const n = countOccurrences(itemSearchText(it), q)
    if (n > 0) out.push({ itemKey: it.key, count: n })
  }
  return out
}

export function totalTranscriptMatches(matches: TranscriptMatch[]): number {
  return matches.reduce((s, m) => s + m.count, 0)
}

export function formatDocumentTitle(input: { title?: string; running?: boolean; awaiting?: boolean }): string {
  const t = String(input.title ?? '').trim()
  const base = t ? `${t} · Aganto` : 'Aganto'
  if (input.awaiting) return `(待确认) ${base}`
  if (input.running) return `(运行中) ${base}`
  return base
}

export function quoteSelectionText(text: string, maxChars = 4000): string {
  const trimmed = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (!trimmed) return ''
  const capped = trimmed.length > maxChars ? trimmed.slice(0, maxChars) + '…' : trimmed
  return capped.split('\n').map((l) => `> ${l}`).join('\n')
}
