import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { store, clearDelta } from './store'
import { handleWsMessage } from './ws'

const origWindow = (globalThis as any).window

beforeEach(() => {
  ;(globalThis as any).window = { dispatchEvent: () => true }
  store.sessionId = 's1'
  store.run = { runId: 'r1', status: 'running' }
  store.llmRetry = null
  clearDelta()
})

afterEach(() => {
  ;(globalThis as any).window = origWindow
  clearDelta()
})

describe('WS tool-args 流式增量 → store.delta.toolCalls 生命周期', () => {
  test('同名/无名分片按 toolIndex 累积，llm.response 到达时清空并交接给提交回合；其它会话不串入', () => {
    handleWsMessage({ type: 'delta', sessionId: 'other', runId: 'r1', kind: 'tool-args', text: '{"file_path":"other.ts"}', toolIndex: 0, toolName: 'Edit' })
    expect(store.delta.toolCalls.length).toBe(0)

    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'tool-args', text: '', toolIndex: 0, toolName: 'MultiEdit', callId: 'c1' })
    expect(store.delta.toolCalls.length).toBe(1)
    expect(store.delta.toolCalls[0].rawName).toBe('MultiEdit')

    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'tool-args', text: '{"file_path":"src/x.ts",', toolIndex: 0 })
    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'tool-args', text: '"edits":[', toolIndex: 0 })
    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'tool-args', text: '{"file_path":"y.ts"}', toolIndex: 1, toolName: 'Read' })
    expect(store.delta.toolCalls.length).toBe(2)
    expect(store.delta.toolCalls.find((s) => s.index === 0)?.args).toBe('{"file_path":"src/x.ts","edits":[')
    expect(store.delta.toolCalls.find((s) => s.index === 1)?.args).toBe('{"file_path":"y.ts"}')

    // llm.response 事件广播：清空流式槽位并写入事件（与 UI 回合块交接）
    handleWsMessage({
      type: 'events',
      events: [{
        seq: 50, ts: Date.now(), t: 'llm.response', projectId: 'p1', sessionId: 's1', runId: 'r1', branchId: 'main', schemaVersion: 1,
        payload: { raw: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'MultiEdit', arguments: '{"file_path":"src/x.ts","edits":[]}' } }] }, usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'tool_calls' },
      }],
    })
    expect(store.delta.toolCalls.length).toBe(0)
    expect(store.delta.active).toBe(false)
    expect(store.events.some((e) => e.t === 'llm.response')).toBe(true)
  })

  test('llm-retry / run idle 均清空流式工具槽位', () => {
    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'tool-args', text: '{"a":', toolIndex: 0, toolName: 'Bash' })
    expect(store.delta.toolCalls.length).toBe(1)
    handleWsMessage({ type: 'llm-retry', sessionId: 's1', runId: 'r1', attempt: 1, maxAttempts: 3, delayMs: 100, error: 'e' })
    expect(store.delta.toolCalls.length).toBe(0)

    handleWsMessage({ type: 'delta', sessionId: 's1', runId: 'r1', kind: 'tool-args', text: '{"a":', toolIndex: 0, toolName: 'Bash' })
    expect(store.delta.toolCalls.length).toBe(1)
    handleWsMessage({ type: 'run', sessionId: 's1', runId: null, status: 'idle' })
    expect(store.delta.toolCalls.length).toBe(0)
  })
})
