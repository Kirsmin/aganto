import { Event, SCHEMA_VERSION } from '@aganto/schema'

// upcaster 链：v1 即建目录，当前只有 identity 一环。
// 未来 vN→vN+1 各写一个纯函数，注册进 CHAIN。
type Upcaster = (raw: any) => any
const CHAIN: Record<number, Upcaster> = {
  1: (raw) => raw,
}

export function upcast(raw: any): Event {
  let v = typeof raw?.schemaVersion === 'number' ? raw.schemaVersion : 1
  let cur = raw
  while (v < SCHEMA_VERSION) {
    const fn = CHAIN[v]
    if (!fn) throw new Error(`no upcaster from v${v}`)
    cur = fn(cur)
    v++
    cur.schemaVersion = v
  }
  return Event.parse(cur)
}
