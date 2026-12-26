export const INPUT_HISTORY_KEY = 'aganto.inputHistory.v1'
export const INPUT_HISTORY_MAX_PER_SCOPE = 100
export const INPUT_HISTORY_MAX_BYTES = 512 * 1024

export type InputHistoryMap = Record<string, string[]>

function storageOrDefault(s?: Storage | null): Storage | null {
  if (s !== undefined) return s
  try { return typeof localStorage !== 'undefined' ? localStorage : null } catch { return null }
}

export function loadInputHistory(storage?: Storage | null): InputHistoryMap {
  const st = storageOrDefault(storage)
  if (!st) return {}
  try {
    const raw = JSON.parse(st.getItem(INPUT_HISTORY_KEY) || '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: InputHistoryMap = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!Array.isArray(v)) continue
      const list = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(-INPUT_HISTORY_MAX_PER_SCOPE)
      if (list.length) out[k] = list
    }
    return boundHistoryBytes(out)
  } catch {
    return {}
  }
}

export function boundHistoryBytes(map: InputHistoryMap, maxBytes = INPUT_HISTORY_MAX_BYTES): InputHistoryMap {
  const entries = Object.entries(map).filter(([, v]) => Array.isArray(v) && v.length > 0)
  let bytes = entries.reduce((s, [k, v]) => s + JSON.stringify([k, v]).length * 2 + 8, 4)
  if (bytes <= maxBytes) return Object.fromEntries(entries)
  const out: InputHistoryMap = Object.fromEntries(entries.map(([k, v]) => [k, [...v]]))
  for (const [k] of entries) {
    if (bytes <= maxBytes) break
    const list = out[k] || []
    while (list.length && bytes > maxBytes) {
      const removed = list.shift()!
      bytes -= JSON.stringify(removed).length * 2 + 4
      if (!list.length) { delete out[k]; bytes -= JSON.stringify(k).length * 2 + 8 }
    }
  }
  return out
}

export function appendInputHistory(
  map: InputHistoryMap,
  scopeKey: string,
  text: string,
  opts: { maxPerScope?: number; maxBytes?: number; storage?: Storage | null } = {},
): InputHistoryMap {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return map
  const maxPer = opts.maxPerScope ?? INPUT_HISTORY_MAX_PER_SCOPE
  const prev = map[scopeKey] ?? []
  let next = [...prev]
  if (next[next.length - 1] !== trimmed) next.push(trimmed)
  if (next.length > maxPer) next = next.slice(-maxPer)
  const out = boundHistoryBytes({ ...map, [scopeKey]: next }, opts.maxBytes)
  saveInputHistory(out, opts.storage)
  return out
}

export function mergeDraftHistoryIntoSession(
  map: InputHistoryMap, projectId: string, sessionId: string,
): InputHistoryMap {
  const draftKey = `proj:${projectId}`
  const draftList = map[draftKey] ?? []
  if (!draftList.length || !sessionId) return map
  const sessKey = `session:${sessionId}`
  const merged: string[] = []
  for (const item of [...(map[sessKey] ?? []), ...draftList]) {
    if (merged[merged.length - 1] !== item) merged.push(item)
  }
  const out = boundHistoryBytes({ ...map, [sessKey]: merged.slice(-INPUT_HISTORY_MAX_PER_SCOPE) })
  saveInputHistory(out)
  return out
}

export function saveInputHistory(map: InputHistoryMap, storage?: Storage | null): void {
  const st = storageOrDefault(storage)
  if (!st) return
  try { st.setItem(INPUT_HISTORY_KEY, JSON.stringify(map)) } catch { /* 超容量等忽略 */ }
}

export function createHistoryBrowser() {
  let index = -1
  let draftBefore = ''
  let scope = ''
  return {
    isBrowsing: () => index !== -1,
    reset() { index = -1; draftBefore = ''; scope = '' },
    recallOlder(list: string[], scopeKey: string, currentDraft: string): string | null {
      if (!list.length) return null
      if (index === -1 || scope !== scopeKey) {
        draftBefore = currentDraft
        scope = scopeKey
        index = list.length - 1
      } else if (index > 0) {
        index--
      } else {
        return null
      }
      return list[index] ?? ''
    },
    recallNewer(list: string[], scopeKey: string): string | null {
      if (index === -1 || scope !== scopeKey) return null
      if (index < list.length - 1) { index++; return list[index] ?? '' }
      const saved = draftBefore
      this.reset()
      return saved
    },
  }
}
