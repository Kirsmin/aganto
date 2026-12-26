// 增量回合缓存：只重建尾部变化回合，已完成前缀（安全边界）增量追加。
// 全局失效路径：ctx.edit / ctx.compact / 事件数组替换 / 运行状态切换 / 乱序插入 → 全量重建。
import { buildTurns, type TimelineItem } from './turns'

const GLOBAL_EVENTS = new Set(['ctx.edit', 'ctx.compact'])

interface CacheState {
  ref: any[]
  prefixCount: number
  prefixOrdinal: number
  prefixLastTs: number
  stableItems: TimelineItem[]
  lastSeq: number
  runActive: boolean
  result: TimelineItem[]
  resultLen: number
}

let cache: CacheState | null = null
export const turnsCacheStats = { fullBuilds: 0, incrementalBuilds: 0, tailEvents: 0 }

export function resetTurnsCacheStats() {
  turnsCacheStats.fullBuilds = 0
  turnsCacheStats.incrementalBuilds = 0
  turnsCacheStats.tailEvents = 0
}

/** 清空缓存（切换会话 / resetEvents 时调用） */
export function invalidateTurnsCache() {
  cache = null
}

function countMsgOrdinals(evs: any[]): number {
  let n = 0
  for (const e of evs) {
    const t = e?.t
    if (t === 'user.msg' || t === 'llm.response' || t === 'tool.finished') n++
    else if (t === 'ctx.edit' && e?.payload?.op === 'insert') n++
  }
  return n
}

function maxTs(evs: any[]): number {
  let m = 0
  for (const e of evs) if (typeof e?.ts === 'number' && e.ts > m) m = e.ts
  return m
}

/** 安全边界：该事件处理完后没有未结束的助手回合（run.finished 或用户消息） */
function lastBoundaryIndex(events: any[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e?.t === 'run.finished') return i
    if (e?.t === 'user.msg' && (e?.payload?.source ?? 'user') === 'user') return i
  }
  return -1
}

/** 拼接前缀与尾部：跨边界的连续 permission.change 提示只保留最后一条（前缀缓存不可变，只在结果中去掉前一条） */
function concatItems(prefix: TimelineItem[], tail: TimelineItem[]): TimelineItem[] {
  if (prefix.length && tail.length) {
    const a = prefix[prefix.length - 1]
    const b = tail[0]
    if (a.kind === 'divider' && a.source === 'permission.change' && b.kind === 'divider' && b.source === 'permission.change') {
      return prefix.slice(0, -1).concat(tail)
    }
  }
  return prefix.concat(tail)
}

function fullBuild(events: any[], running: boolean): TimelineItem[] {
  turnsCacheStats.fullBuilds++
  const result = buildTurns(events, running)
  const len = events.length
  const nb = lastBoundaryIndex(events) + 1
  const prefixEvents = events.slice(0, nb)
  const state: CacheState = {
    ref: events,
    prefixCount: nb,
    prefixOrdinal: countMsgOrdinals(prefixEvents),
    prefixLastTs: maxTs(prefixEvents),
    stableItems: nb > 0 ? buildTurns(prefixEvents, running) : [],
    lastSeq: len > 0 ? (events[len - 1]?.seq ?? 0) : 0,
    runActive: running,
    result,
    resultLen: len,
  }
  // fullBuild 里的 stableItems 为了跨调用复用需与 result 一致（prefix 内已无未结束回合，可安全复用）
  cache = state
  return result
}

export function buildTurnsCached(events: any[], running: boolean): TimelineItem[] {
  const len = events.length
  const tailSeq = len > 0 ? (events[len - 1]?.seq ?? 0) : 0
  if (!cache || cache.ref !== events) return fullBuild(events, running)
  if (cache.resultLen === len && cache.runActive === running && cache.lastSeq === tailSeq) return cache.result
  // 运行状态切换 / 事件变短 / 乱序替换 → 全量
  if (cache.runActive !== running || len < cache.resultLen) return fullBuild(events, running)
  if (cache.resultLen > 0 && (events[cache.resultLen - 1]?.seq ?? 0) !== cache.lastSeq) return fullBuild(events, running)
  // 新增事件里含全局失效事件 → 全量
  for (let i = cache.resultLen; i < len; i++) {
    if (GLOBAL_EVENTS.has(events[i]?.t)) return fullBuild(events, running)
  }
  turnsCacheStats.incrementalBuilds++
  turnsCacheStats.tailEvents += len - cache.resultLen

  // 1) 安全边界之前的前缀增量扩展（只在边界内才可独立 buildTurns）
  const nb = lastBoundaryIndex(events) + 1
  let stableItems = cache.stableItems
  let prefixOrdinal = cache.prefixOrdinal
  let prefixLastTs = cache.prefixLastTs
  if (nb > cache.prefixCount) {
    const delta = events.slice(cache.prefixCount, nb)
    stableItems = concatItems(stableItems, buildTurns(delta, running, { ordinalBase: prefixOrdinal, initialTs: prefixLastTs }))
    prefixOrdinal += countMsgOrdinals(delta)
    prefixLastTs = Math.max(prefixLastTs, maxTs(delta))
  }
  // 2) 边界后尾部（当前 live 回合 / 未结束部分）重建，与稳定前缀拼接
  const tail = events.slice(nb)
  const tailItems = buildTurns(tail, running, { ordinalBase: prefixOrdinal, initialTs: prefixLastTs })
  const result = concatItems(stableItems, tailItems)
  cache = {
    ref: events, prefixCount: nb, prefixOrdinal, prefixLastTs, stableItems,
    lastSeq: tailSeq, runActive: running, result, resultLen: len,
  }
  return result
}
