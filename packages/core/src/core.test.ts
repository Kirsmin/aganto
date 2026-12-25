import { describe, test, expect } from 'bun:test'
import { fold, Folder, seedEvents, renderContext, upcast, lintMessages, applyCtxEdits, baseMessages, SYNTHETIC_RESULT } from './index.js'
import type { Event, NewEvent } from '@aganto/schema'
import { SCHEMA_VERSION } from '@aganto/schema'

let seq = 0
function ev(t: string, payload: any, over: Partial<Event> = {}): Event {
  seq++
  return {
    t, payload, seq, ts: Date.now(), projectId: 'p1', sessionId: 's1',
    runId: 'r1', branchId: 'main', schemaVersion: SCHEMA_VERSION, ...over,
  } as Event
}
const cap = { thinking: true, reasoningPassback: 'always' as const, supportsTools: true }
const opts = { systemPrompt: 'sys', capability: cap, toolVersions: { Read: '1' }, modelParams: {} }

function assistantWithTool(callId: string, reasoning?: string): Event {
  return ev('llm.response', {
    raw: { role: 'assistant', content: '', ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}), tool_calls: [{ id: callId, type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'tool_calls',
  })
}

describe('fold', () => {
  test('幂等：两次 fold 深相等', () => {
    seq = 0
    const events = [
      ev('user.msg', { text: 'hi', source: 'user' }),
      ev('run.started', { profileId: 'default', model: 'm', providerId: 'pr' }),
      ev('llm.request', { ctxHash: 'h', model: 'm', raw: {} }),
      assistantWithTool('c1'),
      ev('tool.started', { callId: 'c1', tool: 'Read', toolVersion: '1', argv: { file_path: '/a' }, resourceKeys: ['/a'], undo: { kind: 'restore', fidelity: 'exact' }, intent: { kind: 'none', resourceKeys: [], summary: '' } }),
      ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'content' }),
      ev('run.finished', { stopReason: 'stop', finalText: 'done' }),
    ]
    const a = fold(events), b = fold(events)
    expect(JSON.stringify([...a.toolCalls])).toEqual(JSON.stringify([...b.toolCalls]))
    expect(a.runs.length).toBe(1)
    expect(a.runs[0].steps.length).toBe(1)
    expect(a.runs[0].stopReason).toBe('stop')
    expect(a.reads.has('/a')).toBe(true)
    expect(a.usage.inputTokens).toBe(10)
    expect(a.lastCompletedRunSeq).toBe(events[events.length - 1].seq)
  })

  test('待审恢复：requested 无 decided → pending；decided → 消失', () => {
    seq = 0
    const items = [{ callId: 'c9', tool: 'Bash', argv: {}, resourceKeys: ['unknown'], undo: { kind: 'none', reason: 'x' } }]
    const e1 = [
      ev('plan.proposed', { planId: 'pl', items }),
      ev('approval.requested', { approvalId: 'ap', planId: 'pl', reasons: ['敏感'] }),
    ]
    expect(fold(e1).pendingApprovals.length).toBe(1)
    expect(fold(e1).pendingApprovals[0].items.length).toBe(1)
    const e2 = [...e1, ev('approval.decided', { approvalId: 'ap', decision: 'approve', by: 'user' })]
    expect(fold(e2).pendingApprovals.length).toBe(0)
  })

  test('inbox：accepted 落盘 pending，被消费后消失', () => {
    seq = 0
    const acc = ev('message.accepted', { messageId: 'm1', from: 'lead', to: 's1', text: 'hello' })
    expect(fold([acc]).inboxPending.length).toBe(1)
    const consumed = ev('user.msg', { text: 'hello', source: 'agent-message', from: 'lead' }, { causationId: 'm1' } as any)
    expect(fold([acc, consumed]).inboxPending.length).toBe(0)
  })

  test('catalog + retired tombstone', () => {
    seq = 0
    const es = [
      ev('subagent/catalog', { childId: 'c1', mode: 'spawn', name: 'agent-1', label: 'task' }),
      ev('subagent/retired', { childId: 'c1', reason: 'done' }),
    ]
    const p = fold(es)
    expect(p.agents.get('c1')?.retired).toBe('done')
  })

  test('种子绝不截半截 Run', () => {
    seq = 0
    const done = [
      ev('user.msg', { text: 'a', source: 'user' }),
      ev('run.finished', { stopReason: 'stop' }),
    ]
    const half = [ev('user.msg', { text: 'b', source: 'user' }, { runId: 'r2' } as any), ev('llm.request', { ctxHash: 'h', model: 'm', raw: {} }, { runId: 'r2' } as any)]
    const seed = seedEvents([...done, ...half])
    expect(seed.length).toBe(2)
    expect(seed[seed.length - 1].t).toBe('run.finished')
  })
})

describe('upcaster', () => {
  test('v1 identity 通过', () => {
    seq = 0
    const e = ev('user.msg', { text: 'x', source: 'user' })
    expect(upcast(JSON.parse(JSON.stringify(e)))).toEqual(e)
  })
  test('非法事件拒绝', () => {
    expect(() => upcast({ t: 'nope', schemaVersion: 1 })).toThrow()
  })
})

describe('renderContext + linter', () => {
  test('孤儿 tool_call 补合成 result', () => {
    seq = 0
    const events = [ev('user.msg', { text: 'go', source: 'user' }), assistantWithTool('c1')]
    const r = renderContext(events, opts)
    const tool = r.messages.find((m: any) => m.role === 'tool')
    expect(tool.content).toBe(SYNTHETIC_RESULT)
    expect(tool.tool_call_id).toBe('c1')
  })

  test('thinking+tools：reasoning 空也要 ""', () => {
    seq = 0
    const events = [ev('user.msg', { text: 'go', source: 'user' }), assistantWithTool('c1'), ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'ok' })]
    const r = renderContext(events, opts)
    const a = r.messages.find((m: any) => m.role === 'assistant')
    expect(a.reasoning_content).toBe('')
    expect(r.messages[0].role).toBe('system')
  })

  test('passback never 剥 reasoning；off 剥 reasoning', () => {
    seq = 0
    const events = [ev('user.msg', { text: 'go', source: 'user' }), assistantWithTool('c1', 'think...'), ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'ok' })]
    const r = renderContext(events, { ...opts, capability: { ...cap, reasoningPassback: 'never' } })
    expect(r.messages.find((m: any) => m.role === 'assistant').reasoning_content).toBeUndefined()
  })

  test('孤儿 tool result 丢弃；result 内编辑（中插替换 first-wins）', () => {
    seq = 0
    const events = [
      ev('user.msg', { text: 'go', source: 'user' }),
      assistantWithTool('c1'),
      ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'original' }),
      ev('ctx.edit', { op: 'insert', anchorSeq: 2, position: 'after', message: { role: 'tool', tool_call_id: 'c1', content: 'edited-result' } }),
    ]
    const r = renderContext(events, opts)
    const tools = r.messages.filter((m: any) => m.role === 'tool')
    expect(tools.length).toBe(1)
    expect(tools[0].content).toBe('edited-result')
  })

  test('remove assistant → 其 tool results 同出（linter 丢孤儿）', () => {
    seq = 0
    const a = assistantWithTool('c1')
    const events = [
      ev('user.msg', { text: 'go', source: 'user' }), a,
      ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'x' }),
      ev('ctx.edit', { op: 'remove', anchorSeq: a.seq }),
    ]
    const r = renderContext(events, opts)
    expect(r.messages.some((m: any) => m.role === 'tool')).toBe(false)
    expect(r.messages.some((m: any) => m.role === 'assistant')).toBe(false)
  })

  test('truncate 与 reorder', () => {
    seq = 0
    const u1 = ev('user.msg', { text: 'one', source: 'user' })
    const u2 = ev('user.msg', { text: 'two', source: 'user' })
    const u3 = ev('user.msg', { text: 'three', source: 'user' })
    const base = baseMessages([u1, u2, u3])
    const trunc = applyCtxEdits(base, [ev('ctx.edit', { op: 'truncate', anchorSeq: u3.seq })])
    expect(trunc.map((m) => m.content)).toEqual(['one', 'two'])
    const re = applyCtxEdits(base, [ev('ctx.edit', { op: 'reorder', anchorSeq: 0, order: [u3.seq, u1.seq, u2.seq] })])
    expect(re.map((m) => m.content)).toEqual(['three', 'one', 'two'])
  })

  test('ctxHash 覆盖消息与工具版本与参数', () => {
    seq = 0
    const events = [ev('user.msg', { text: 'go', source: 'user' })]
    const h1 = renderContext(events, opts).ctxHash
    const h2 = renderContext(events, { ...opts, toolVersions: { Read: '2' } }).ctxHash
    const h3 = renderContext(events, { ...opts, modelParams: { temperature: 0.5 } }).ctxHash
    expect(h1).not.toBe(h2)
    expect(h1).not.toBe(h3)
    expect(renderContext(events, opts).ctxHash).toBe(h1)
  })

  test('lint：无 assistant 的 tool 消息被丢，不产生非法序列', () => {
    const msgs = lintMessages([
      { role: 'system', content: 's' },
      { role: 'tool', tool_call_id: 'ghost', content: 'x' },
      { role: 'user', content: 'u' },
    ], cap)
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user'])
  })
})

describe('Folder 增量投影', () => {
  test('分批 push 与一次性 fold 深相等', () => {
    seq = 0
    const events = [
      ev('user.msg', { text: 'hi', source: 'user' }),
      ev('run.started', { profileId: 'default', model: 'm', providerId: 'pr' }),
      ev('llm.request', { ctxHash: 'h', model: 'm', raw: {} }),
      assistantWithTool('c1'),
      ev('tool.started', { callId: 'c1', tool: 'Read', toolVersion: '2', argv: { file_path: '/a' }, resourceKeys: ['/a'], readonly: true, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '' } }),
      ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'content' }),
      ev('run.finished', { stopReason: 'stop', finalText: 'done' }),
      ev('user.msg', { text: 'again', source: 'user' }, { runId: 'r2' }),
      ev('run.started', { profileId: 'default', model: 'm', providerId: 'pr' }, { runId: 'r2' }),
      ev('run.finished', { stopReason: 'stop', finalText: 'ok' }, { runId: 'r2' }),
    ]
    const whole = fold(events)
    const f = new Folder()
    f.push(events.slice(0, 4))
    f.push(events.slice(4, 7))
    const inc = f.push(events.slice(7))
    expect(JSON.stringify([...inc.toolCalls])).toEqual(JSON.stringify([...whole.toolCalls]))
    expect(inc.runs.length).toBe(whole.runs.length)
    expect(inc.usage).toEqual(whole.usage)
    expect(inc.lastCompletedRunSeq).toBe(whole.lastCompletedRunSeq)
    expect(inc.reads.has('/a')).toBe(true)
  })
})
