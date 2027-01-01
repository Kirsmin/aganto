// 会话完整导出辅助：blob 结果展开与按 seq 游标的 JSONL 流式读取（不做脱敏，保持审计原文）
import type { Event } from '@aganto/schema'
import type { Store } from '@aganto/store'

export interface ExportReadOptions {
  requestRaw: boolean
  expandBlobs: boolean
}

/** 将工具结果中因超长截断的 { blobRef, truncated:true, preview } 展开为完整文本，使导出文件自包含 */
export function expandToolResultBlobs(store: Store, ev: Event): Event {
  const p = ev.payload as any
  const r = p?.result
  if (!r || typeof r !== 'object' || r.truncated !== true || typeof r.blobRef !== 'string' || !r.blobRef) return ev
  try {
    const full = store.blobGet(r.blobRef)
    if (typeof full === 'string') return { ...ev, payload: { ...p, result: full } }
  } catch { /* blob 缺失/损坏时保留原 preview，不中断整体导出 */ }
  return ev
}

export function prepareExportEvent(store: Store, ev: Event, opts: ExportReadOptions): Event {
  return opts.expandBlobs ? expandToolResultBlobs(store, ev) : ev
}

/**
 * JSONL 流：按 seq 正向游标分页拉取直到拉完，逐行输出完整 JSON 事件。
 * 使用 pull 回调提供背压，不会一次性把全量事件载入内存；保证输出全部事件后才关闭流。
 */
export function createSessionJsonlStream(store: Store, sessionId: string, opts: ExportReadOptions, pageSize = 500): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let cursor = 0
  let finished = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (finished) return
      try {
        const page = store.sessionEventsPage(sessionId, cursor, pageSize, { requestRaw: opts.requestRaw })
        let out = ''
        for (const ev of page.events) {
          out += JSON.stringify(prepareExportEvent(store, ev, opts)) + '\n'
        }
        if (out) controller.enqueue(encoder.encode(out))
        const last = page.events[page.events.length - 1]
        if (!page.hasMore || !last) {
          finished = true
          controller.close()
          return
        }
        cursor = last.seq
      } catch (err) {
        finished = true
        controller.error(err)
      }
    },
  })
}
