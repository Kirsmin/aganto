import { describe, test, expect } from 'bun:test'
import type { Event } from '@aganto/schema'
import { legalizeToolCalls, lintMessages, renderContext, sanitizeToolCallId, type OpenAIMessage } from './index.js'

const cap = { thinking: false, reasoningPassback: 'never' as const, supportsTools: true }
const SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/

function expectStrictlyPaired(messages: any[]) {
  const seen = new Set<string>()
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const ids = m.tool_calls.map((t: any) => t.id)
      for (const id of ids) {
        expect(SAFE_ID.test(id)).toBe(true)
        expect(seen.has(id)).toBe(false)
        seen.add(id)
      }
      for (let k = 0; k < ids.length; k++) {
        const tm = messages[i + 1 + k]
        expect(tm?.role).toBe('tool')
        expect(tm.tool_call_id).toBe(ids[k])
      }
      i += ids.length
    } else {
      expect(m.role).not.toBe('tool')
    }
  }
}

describe('tool_call id 标准化与配对保障', () => {
  test('sanitizeToolCallId 替换冒号/空格/非 ASCII 并截断长度', () => {
    expect(sanitizeToolCallId('Grep:162')).toBe('Grep_162')
    expect(sanitizeToolCallId('a b:c中')).toBe('a_b_c_')
    expect(sanitizeToolCallId('a'.repeat(100))).toHaveLength(64)
  })

  test('同一 assistant 重复 rawId + 跨轮重复 rawId：每个调用独立唯一 id 且各有一条对应 tool 结果', () => {
    const input: OpenAIMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'Grep:162', type: 'function', function: { name: 'Grep', arguments: '{"a":1}' as any } },
        { id: 'Grep:162', type: 'function', function: { name: 'Grep', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'Grep:162', content: 'first' },
      { role: 'tool', tool_call_id: 'Grep:162', content: 'second' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'Grep:162', type: 'function', function: { name: 'Grep', arguments: undefined as any } },
      ] },
      { role: 'tool', tool_call_id: 'Grep:162', content: 'third' },
      { role: 'tool', tool_call_id: 'orphan', content: 'orphan' },
    ]
    const out = legalizeToolCalls(input)
    expectStrictlyPaired(out)
    const toolTexts = out.filter((m) => m.role === 'tool').map((m) => m.content)
    expect(toolTexts).toEqual(['first', 'second', 'third'])
    expect(out[1].tool_calls![0].function.arguments).toBe('{"a":1}')
    // 幂等：二次合法化结果完全不变
    expect(JSON.stringify(legalizeToolCalls(out))).toBe(JSON.stringify(out))
  })

  test('孤儿/缺失结果补 synthetic，已插到错误位置的 tool 结果被重新归位到 assistant 紧邻块', () => {
    const input: OpenAIMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'Grep:1', type: 'function', function: { name: 'Grep', arguments: '' } }, { id: 'Grep:2', type: 'function', function: { name: 'Grep', arguments: '{}' } }] },
      { role: 'user', content: '中间插入的用户消息' },
      { role: 'tool', tool_call_id: 'Grep:1', content: 'late result' },
    ]
    const out = legalizeToolCalls(input)
    expectStrictlyPaired(out)
    expect(out.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user'])
    expect(out[1].content).toBe('late result')
  })

  test('buildRequestBody / buildResponsesBody 等价路径：renderContext 对脏事件流输出合法 chat 与 responses', () => {
    let seq = 0
    const ev = (t: string, payload: any): Event => ({ t, seq: ++seq, ts: seq, projectId: 'p', sessionId: 's', runId: null, branchId: 'main', schemaVersion: 1, payload } as any)
    const events = [
      ev('user.msg', { text: 'go', source: 'user' }),
      ev('llm.response', { raw: { content: '', tool_calls: [{ id: 'Grep:162', function: { name: 'Grep', arguments: '{}' } }, { id: 'Grep:162', function: { name: 'Grep', arguments: '{}' } }] }, usage: {}, stopReason: 'tool_calls' }),
      ev('tool.finished', { callId: 'Grep:162', outcome: 'ok', result: 'r1' }),
      ev('llm.response', { raw: { content: '', tool_calls: [{ id: 'Grep:162', function: { name: 'Grep', arguments: '{}' } }] }, usage: {}, stopReason: 'tool_calls' }),
      ev('tool.finished', { callId: 'Grep:162', outcome: 'ok', result: 'r2' }),
    ]
    const r = renderContext(events, { systemPrompt: 'sys', capability: cap, toolVersions: {}, modelParams: {} })
    expectStrictlyPaired(r.messages)
    expect(r.anchored.length).toBe(r.messages.length)

    const lintTwice = lintMessages(lintMessages(r.anchored, cap), cap)
    expect(JSON.stringify(lintTwice)).toBe(JSON.stringify(lintMessages(r.anchored, cap)))
  })

  test('responses_items 中多余/错位的 function_call 被对齐或剔除，call_id 与 tool_call_id 一致', () => {
    const input: OpenAIMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'Grep:162', type: 'function', function: { name: 'Grep', arguments: '{}' } }], responses_items: [
        { type: 'reasoning', id: 'r1', encrypted_content: 'x' },
        { type: 'function_call', call_id: 'Grep:162', name: 'Grep', arguments: '{}' },
        { type: 'function_call', call_id: 'ghost_fc', name: 'Bash', arguments: '{}' },
      ] },
    ]
    const out = legalizeToolCalls(input)
    const a = out[0]
    const fcs = a.responses_items!.filter((it) => it.type === 'function_call')
    expect(fcs.length).toBe(1)
    expect(fcs[0].call_id).toBe(a.tool_calls![0].id)
    expect(SAFE_ID.test(fcs[0].call_id)).toBe(true)
    expect(a.responses_items![0].type).toBe('reasoning')
  })
})
