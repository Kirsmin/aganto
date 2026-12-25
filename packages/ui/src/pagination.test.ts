import { describe, expect, test, beforeEach } from 'bun:test'
import {
  store, resetEvents, pushEvents, windowRows, visibleTimeline, hiddenRowCount,
  revealMoreRows, buildTimeline, INITIAL_RENDER_ROWS, RENDER_CHUNK,
} from './store'

const ev = (seq: number, t = 'user.msg', payload: any = { text: 'm' + seq, source: 'user' }) =>
  ({ seq, t, ts: 1_700_000_000_000 + seq * 1000, sessionId: 's1', payload })

beforeEach(() => {
  resetEvents()
  store.sessionId = 's1'
})

describe('windowRows 尾部窗口', () => {
  test('行数超出 limit 只保留尾部；不足则原样', () => {
    const rows = [1, 2, 3, 4, 5]
    expect(windowRows(rows, 3)).toEqual([3, 4, 5])
    expect(windowRows(rows, 5)).toEqual(rows)
    expect(windowRows(rows, 10)).toEqual(rows)
    expect(windowRows(rows, 0)).toEqual(rows)
  })
})

describe('分块渲染', () => {
  test('visibleTimeline 只渲染尾部窗口；revealMoreRows 逐块揭示', () => {
    const n = INITIAL_RENDER_ROWS + 30
    pushEvents(Array.from({ length: n }, (_, i) => ev(i + 1)))
    expect(visibleTimeline.value.length).toBe(INITIAL_RENDER_ROWS)
    expect(hiddenRowCount.value).toBe(30)
    expect((visibleTimeline.value[0] as any).ev.seq).toBe(31)
    expect(revealMoreRows()).toBe(true)
    expect(visibleTimeline.value.length).toBe(n)
    expect(hiddenRowCount.value).toBe(0)
    expect(revealMoreRows()).toBe(false) // 无隐藏行 → 交给服务端翻页
    expect(store.renderLimit).toBe(INITIAL_RENDER_ROWS + RENDER_CHUNK)
  })

  test('resetEvents 重置渲染窗口与 hasMore', () => {
    pushEvents([ev(1)])
    revealMoreRows()
    store.hasMore = true
    resetEvents()
    expect(store.renderLimit).toBe(INITIAL_RENDER_ROWS)
    expect(store.hasMore).toBe(false)
  })
})

describe('更早事件页前插', () => {
  test('乱序前插后按 seq 排序；lastSeq 保持最大值（WS 补齐 cursor 语义不变）', () => {
    pushEvents([ev(7), ev(8), ev(9), ev(10)])
    expect(store.lastSeq).toBe(10)
    pushEvents([ev(4), ev(5), ev(6)]) // 服务端翻页前插
    expect(store.events.map((e: any) => e.seq)).toEqual([4, 5, 6, 7, 8, 9, 10])
    expect(store.lastSeq).toBe(10) // 不回退
    // 重复页去重
    pushEvents([ev(5), ev(6)])
    expect(store.events.length).toBe(7)
  })

  test('尾窗口从步骤中间开始时，前插更早页可补全该步骤（跨页一致）', () => {
    // 尾窗口：只含 tool.finished 与后续 response（started 在更早页里）
    pushEvents([
      ev(4, 'tool.finished', { callId: 'c1', outcome: 'ok' }),
      ev(5, 'llm.response', { stopReason: 'stop' }),
    ])
    // 更早页：request + assistant tool_calls + started
    pushEvents([
      ev(1, 'llm.request', { model: 'm' }),
      ev(2, 'llm.response', { raw: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] }, stopReason: 'tool_calls' }),
      ev(3, 'tool.started', { callId: 'c1', tool: 'Read' }),
    ])
    const rows = buildTimeline(store.events)
    const step: any = rows.find((r: any) => r.kind === 'step' && r.tools.length)
    expect(step).toBeTruthy()
    expect(step.tools[0].callId).toBe('c1')
    expect(step.tools[0].finished?.payload?.outcome).toBe('ok')
  })
})