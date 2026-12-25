import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { store, resetEvents, pushEvents, sessionUsage } from './store'
import { handleWsMessage } from './ws'

const origWindow = (globalThis as any).window
let dispatched: string[]

beforeEach(() => {
  dispatched = []
  ;(globalThis as any).window = {
    dispatchEvent: (ev: any) => { dispatched.push(ev.type + (ev.detail?.sessionId ? ':' + ev.detail.sessionId : '')); return true },
  }
  store.sessionId = 's1'
  store.session = { id: 's1', name: 'old', projectId: 'p1' } as any
  store.allSessions = [
    { id: 's1', name: 'old', projectId: 'p1', retiredAt: null, createdAt: 1 } as any,
    { id: 's2', name: 'other', projectId: 'p1', retiredAt: null, createdAt: 2 } as any,
  ]
  store.run = null
  store.llmRetry = null
  store.delta.text = ''
  store.delta.reasoning = ''
  resetEvents()
  store.sessionId = 's1'
})

afterEach(() => {
  ;(globalThis as any).window = origWindow
})

const userEv = (seq: number, sid: string, text: string) => ({
  seq, t: 'user.msg', ts: 1000 + seq, sessionId: sid, payload: { text, source: 'user' },
})

describe('新建会话草稿隔离（防跳回上一会话）', () => {
  test('草稿态 sessionId 为空时 pushEvents 忽略一切会话事件', () => {
    store.sessionId = ''
    pushEvents([userEv(1, 's1', '旧会话消息'), userEv(2, 's2', '另一会话消息')])
    expect(store.events.length).toBe(0)
  })

  test('订阅空列表回包中的旧会话事件不会灌入草稿或触发 delta 清理', () => {
    store.sessionId = ''
    store.delta.text = '草稿中的流式内容'
    handleWsMessage({ type: 'events', events: [userEv(1, 's1', '旧会话消息'), { seq: 2, t: 'llm.response', sessionId: 's1', payload: { raw: {}, usage: { inputTokens: 1 } } }] })
    expect(store.events.length).toBe(0)
    expect(store.delta.text).toBe('草稿中的流式内容')
  })

  test('其它会话的 run / delta / llm-retry 不覆盖草稿状态', () => {
    store.sessionId = ''
    handleWsMessage({ type: 'run', sessionId: 's1', runId: 'r1', status: 'running' })
    expect(store.run).toBeNull()
    expect(store.sessionRuns.s1.status).toBe('running')

    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'text', text: '后台输出' })
    expect(store.delta.text).toBe('')

    handleWsMessage({ type: 'llm-retry', sessionId: 's1', runId: 'r1', attempt: 1, maxAttempts: 3, delayMs: 100, error: 'e' })
    expect(store.llmRetry).toBeNull()
  })

  test('当前会话的事件与增量正常接收，非当前会话事件不串入', () => {
    pushEvents([userEv(1, 's1', '当前'), userEv(2, 's2', '别的')])
    expect(store.events.map(e => e.payload.text)).toEqual(['当前'])
    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'text', text: 'hi' })
    expect(store.delta.text).toBe('hi')
  })

  test('session 消息支持归档状态更新与删除广播', () => {
    handleWsMessage({ type: 'session', sessionId: 's1', retiredAt: 123456 })
    expect(store.session?.retiredAt).toBe(123456)
    expect(store.allSessions.find(s => s.id === 's1')?.retiredAt).toBe(123456)

    handleWsMessage({ type: 'session', sessionId: 's1', retiredAt: null })
    expect(store.session?.retiredAt).toBeNull()

    handleWsMessage({ type: 'session', sessionId: 's1', deleted: true })
    expect(store.allSessions.some(s => s.id === 's1')).toBe(false)
    expect(dispatched).toContain('aganto:session-deleted:s1')
  })
})

describe('会话用量基线 + 增量（缓存命中与长会话分页）', () => {
  test('usageBase 覆盖水位之前的历史，水位之后的新 llm.response 累加且不重复', () => {
    store.usageBase = { inputTokens: 1000, outputTokens: 100, cacheHitTokens: 600, cacheMissTokens: 400 }
    store.usageSeq = 50
    pushEvents([
      { seq: 40, t: 'llm.response', sessionId: 's1', payload: { raw: {}, usage: { inputTokens: 500, cacheHitTokens: 300 } } },
      { seq: 60, t: 'llm.response', sessionId: 's1', payload: { raw: {}, usage: { inputTokens: 200, outputTokens: 20, cacheHitTokens: 150 } } },
    ])
    expect(sessionUsage.value.inputTokens).toBe(1200)
    expect(sessionUsage.value.cacheHitTokens).toBe(750)
    expect(sessionUsage.value.outputTokens).toBe(120)
  })
})
