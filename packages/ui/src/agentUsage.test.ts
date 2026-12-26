// 行为测试：子代理用量 = 基线 + WS llm.response 增量（水位去重、忽略当前会话/无基线会话）
import { describe, test, expect, beforeEach } from 'bun:test'
import { store, applyAgentUsageEvents } from './store'

const resp = (sessionId: string, seq: number, u: any) => ({ t: 'llm.response', sessionId, seq, payload: { usage: u } })

beforeEach(() => {
  store.sessionId = 'main'
  store.agentUsage = { c1: { inputTokens: 100, outputTokens: 20, cacheHitTokens: 60, cacheMissTokens: 40 } }
  store.agentUsageSeq = { c1: 5 }
  store.agentCtx = {}
})

describe('applyAgentUsageEvents', () => {
  test('水位之后的增量累加，并推进水位', () => {
    applyAgentUsageEvents([resp('c1', 6, { inputTokens: 10, outputTokens: 2, cacheHitTokens: 8 })])
    expect(store.agentUsage.c1).toEqual({ inputTokens: 110, outputTokens: 22, cacheHitTokens: 68, cacheMissTokens: 42 })
    expect(store.agentUsageSeq.c1).toBe(6)
  })
  test('水位之前/重复事件不重复计入', () => {
    applyAgentUsageEvents([resp('c1', 4, { inputTokens: 999 }), resp('c1', 5, { inputTokens: 999 })])
    expect(store.agentUsage.c1.inputTokens).toBe(100)
    applyAgentUsageEvents([resp('c1', 6, { inputTokens: 10 })])
    applyAgentUsageEvents([resp('c1', 6, { inputTokens: 10 })])
    expect(store.agentUsage.c1.inputTokens).toBe(110)
  })
  test('当前会话与无基线会话的事件被忽略；非 llm.response 不处理', () => {
    applyAgentUsageEvents([
      resp('main', 7, { inputTokens: 500 }),
      resp('unknown', 8, { inputTokens: 500 }),
      { t: 'tool.finished', sessionId: 'c1', seq: 9, payload: {} },
    ])
    expect(store.agentUsage.c1.inputTokens).toBe(100)
    expect(store.agentUsage.main).toBeUndefined()
    expect(store.agentUsage.unknown).toBeUndefined()
  })
  test('cacheMiss 缺省时按 input-cacheHit 回退', () => {
    applyAgentUsageEvents([resp('c1', 6, { inputTokens: 10, cacheHitTokens: 3 })])
    expect(store.agentUsage.c1.cacheMissTokens).toBe(40 + 7)
  })
})
