import { describe, test, expect } from 'bun:test'
import { renderContext, toolResultText, applyCtxEdits, baseMessages } from './index.js'
import type { Event } from '@aganto/schema'

const ev = (seq: number, t: string, payload: any, extra: any = {}): Event => ({
  seq, ts: seq * 1000, projectId: 'p1', sessionId: 's1', runId: 'r1', branchId: 'main', schemaVersion: 1,
  t, payload, ...extra,
} as any)

const cap = { thinking: false, reasoningPassback: 'never' as const, supportsTools: true }

describe('上下文渲染回归', () => {
  test('aborted/indeterminate 模型可见文本包含具体 error（拒绝原因/对账结论）', () => {
    expect(toolResultText(undefined, 'aborted', '用户拒绝了该操作。请调整方案或询问用户。')).toContain('用户拒绝')
    expect(toolResultText(undefined, 'indeterminate', '对账：已应用（/x）')).toContain('对账：已应用')
  })

  test('用户移除工具结果后：模型看到“用户已移除，勿重试”而不是 synthetic 未知', () => {
    const events = [
      ev(1, 'user.msg', { text: 'hi', source: 'user' }),
      ev(2, 'llm.response', { raw: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] }, usage: {}, stopReason: 'tool_calls' }),
      ev(3, 'tool.finished', { callId: 'c1', outcome: 'ok', result: 'x' }),
      ev(4, 'ctx.edit', { op: 'remove', anchorSeq: 3 }),
    ]
    const r = renderContext(events, { systemPrompt: 's', capability: cap, toolVersions: {}, modelParams: {} })
    const tool = r.anchored.find((m) => m.role === 'tool')!
    expect(String(tool.content)).toContain('用户已从上下文移除')
  })

  test('truncate 按当前渲染顺序（含插入）生效：inclusive 保留锚点', () => {
    const events = [
      ev(1, 'user.msg', { text: 'A', source: 'user' }),
      ev(2, 'user.msg', { text: 'B', source: 'user' }),
      ev(3, 'ctx.edit', { op: 'insert', anchorSeq: 1, position: 'after', message: { role: 'user', content: 'X' } }),
      ev(4, 'ctx.edit', { op: 'truncate', anchorSeq: 2, inclusive: true }),
    ]
    const msgs = applyCtxEdits(baseMessages(events), events.filter((e) => e.t === 'ctx.edit') as any)
    const texts = msgs.map((m) => m.content)
    expect(texts).toContain('A')
    expect(texts).toContain('X')
    expect(texts).toContain('B')
    // 再截断到 A：保留 A，后面的 X/B 都移除
    const events2 = [...events, ev(5, 'ctx.edit', { op: 'truncate', anchorSeq: 1, inclusive: true })]
    const msgs2 = applyCtxEdits(baseMessages(events2), events2.filter((e) => e.t === 'ctx.edit') as any)
    expect(msgs2.map((m) => m.content)).toEqual(['A'])
  })

  test('预算裁剪保留 system 与最后用户消息，并插入显式 context-budget 说明', () => {
    const events = [
      ev(1, 'user.msg', { text: 'old question ' + 'x'.repeat(2000), source: 'user' }),
      ev(2, 'llm.response', { raw: { content: 'old answer ' + 'y'.repeat(2000) }, usage: {}, stopReason: 'stop' }),
      ev(3, 'user.msg', { text: 'latest', source: 'user' }),
    ]
    const r = renderContext(events, { systemPrompt: 's', capability: cap, toolVersions: {}, modelParams: {}, budgetTokens: 300 })
    const contents = r.anchored.map((m) => String(m.content))
    expect(contents[0]).toBe('s')
    expect(contents.some((c) => c.includes('[context-budget]'))).toBe(true)
    expect(contents.some((c) => c === 'latest')).toBe(true)
  })
})
