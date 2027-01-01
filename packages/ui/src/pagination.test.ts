import { describe, expect, test, beforeEach } from 'bun:test'
import { isReactive } from 'vue'
import {
  store, resetEvents, pushEvents, windowRows, visibleTimeline, hiddenRowCount,
  revealMoreRows, INITIAL_RENDER_ROWS, RENDER_CHUNK, sessionUsage,
} from './store'
import { buildTurns, type AssistantTurn } from './turns'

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

describe('分块渲染（按回合窗口）', () => {
  test('visibleTimeline 只渲染尾部窗口；revealMoreRows 逐块揭示', () => {
    const n = INITIAL_RENDER_ROWS + 30
    pushEvents(Array.from({ length: n }, (_, i) => ev(i + 1)))
    expect(visibleTimeline.value.length).toBe(INITIAL_RENDER_ROWS)
    expect(hiddenRowCount.value).toBe(30)
    expect((visibleTimeline.value[0] as any).seq).toBe(31)
    expect(revealMoreRows()).toBe(true)
    expect(visibleTimeline.value.length).toBe(n)
    expect(hiddenRowCount.value).toBe(0)
    expect(revealMoreRows()).toBe(false)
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
    pushEvents([ev(4), ev(5), ev(6)])
    expect(store.events.map((e: any) => e.seq)).toEqual([4, 5, 6, 7, 8, 9, 10])
    expect(store.lastSeq).toBe(10)
    pushEvents([ev(5), ev(6)])
    expect(store.events.length).toBe(7)
  })

  test('尾窗口从步骤中间开始时，前插更早页补全同一工具调用（跨页一致）', () => {
    pushEvents([
      ev(4, 'tool.finished', { callId: 'c1', outcome: 'ok', result: 'ok' }),
      ev(5, 'llm.response', { raw: { content: 'done' }, stopReason: 'stop' }),
    ])
    pushEvents([
      ev(1, 'llm.request', { model: 'm' }),
      ev(2, 'llm.response', { raw: { content: '', tool_calls: [{ id: 'c1' }] }, stopReason: 'tool_calls' }),
      ev(3, 'tool.started', { callId: 'c1', tool: 'Read', argv: { file_path: 'a' } }),
    ])
    const items = buildTurns(store.events)
    const a = items.find(r => r.kind === 'assistant') as AssistantTurn
    expect(a).toBeTruthy()
    expect(a.tools.length).toBe(1)
    expect(a.tools[0].callId).toBe('c1')
    expect(a.tools[0].finished?.payload?.outcome).toBe('ok')
    expect(a.tools[0].started?.payload?.tool).toBe('Read')
  })

  test('事件对象保持原始引用（非深响应式代理），用量在水位增量与重复推送下去重且数值精确', () => {
    const raw1 = { ...ev(10, 'llm.response', { raw: { content: 'x' }, usage: { inputTokens: 100, outputTokens: 10, cacheHitTokens: 40 } }), ts: 1 }
    pushEvents([raw1])
    expect(store.events[0]).toBe(raw1)
    expect(isReactive(store.events[0])).toBe(false)
    expect(isReactive(store.events[0].payload)).toBe(false)
    store.usageBase = { inputTokens: 500, outputTokens: 50, cacheHitTokens: 100, cacheMissTokens: 400 }
    store.usageSeq = 5
    pushEvents([
      ev(3, 'llm.response', { raw: {}, usage: { inputTokens: 999, outputTokens: 999 } }),
      ev(11, 'llm.response', { raw: {}, usage: { inputTokens: 200, outputTokens: 20, cacheHitTokens: 50 } }),
      ev(10, 'llm.response', { raw: {}, usage: { inputTokens: 888, outputTokens: 888 } }),
    ])
    pushEvents([ev(11, 'llm.response', { raw: {}, usage: { inputTokens: 777, outputTokens: 777 } })])
    expect(sessionUsage.value).toEqual({ inputTokens: 800, outputTokens: 80, cacheHitTokens: 190, cacheMissTokens: 610 })
  })
})
