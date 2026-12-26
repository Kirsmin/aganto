import { describe, test, expect } from 'bun:test'
import type { Event } from '@aganto/schema'
import { renderContext, baseMessages, SYNTHETIC_RESULT } from './index.js'
import { fold } from './fold.js'

let seqCounter = 0
function ev(t: string, payload: any, runId: string | null = null): Event {
  seqCounter++
  return {
    t, seq: seqCounter, ts: 1000 + seqCounter, projectId: 'p1', sessionId: 's1',
    runId, branchId: 'main', schemaVersion: 1, payload,
  } as unknown as Event
}

const cap = { thinking: false, reasoningPassback: 'never' as const, supportsTools: true }

describe('上下文预算整组裁剪与工具可用性提示', () => {
  test('按完整 assistant.tool_calls 组移除：不产生孤儿 tool、不残留补位 synthetic result', () => {
    seqCounter = 0
    const big = 'x'.repeat(4000)
    const events = [
      ev('user.msg', { text: 'old q1', source: 'user' }),
      ev('llm.response', { raw: { content: '', tool_calls: [
        { id: 'a1', type: 'function', function: { name: 'Bash', arguments: '{}' } },
        { id: 'a2', type: 'function', function: { name: 'Bash', arguments: '{}' } },
      ] }, usage: {}, stopReason: 'tool_calls' }),
      ev('tool.finished', { callId: 'a1', outcome: 'ok', result: big }),
      ev('tool.finished', { callId: 'a2', outcome: 'ok', result: big }),
      ev('user.msg', { text: 'latest user question', source: 'user' }),
    ]
    const r = renderContext(events, { systemPrompt: 'sys', capability: cap, toolVersions: { Bash: '2' }, modelParams: {}, budgetTokens: 120 })
    expect(r.messages[0].role).toBe('system')
    expect(r.messages.some((m) => String(m.content).includes('latest user question'))).toBe(true)
    expect(r.messages.every((m) => m.content !== SYNTHETIC_RESULT)).toBe(true)
    // 所有保留的 assistant tool_calls 必须紧跟对应 tool 结果，且无多余 tool 消息
    for (let i = 0; i < r.messages.length; i++) {
      const m = r.messages[i]
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const ids = m.tool_calls.map((tc: any) => tc.id)
        const following = r.messages.slice(i + 1, i + 1 + ids.length)
        expect(following.every((f) => f.role === 'tool')).toBe(true)
        expect(following.map((f) => f.tool_call_id).sort()).toEqual([...ids].sort())
      } else {
        expect(m.role).not.toBe('tool')
      }
    }
  })

  test('blob 截断续读提示按 expand 是否可用分流', () => {
    seqCounter = 0
    const blobRes = { blobRef: 'a'.repeat(64), size: 50000, preview: 'PREVIEW', truncated: true as const }
    const evs = [
      ev('user.msg', { text: 'go', source: 'user' }),
      ev('llm.response', { raw: { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'Bash', arguments: '{}' } }] }, usage: {}, stopReason: 'tool_calls' }),
      ev('tool.finished', { callId: 't1', outcome: 'ok', result: blobRes }),
    ]
    const without = renderContext(evs, { systemPrompt: 's', capability: cap, toolVersions: { Bash: '2' }, modelParams: {} })
    expect(JSON.stringify(without.messages)).not.toContain('expand(')
    const withExpand = renderContext(evs, { systemPrompt: 's', capability: cap, toolVersions: { Bash: '2', expand: '2' }, modelParams: {} })
    expect(JSON.stringify(withExpand.messages)).toContain('expand(')
  })

  test('contextRefs 与 system-reminder 进入模型上下文并完整重放；投影维护 planMode/pendingPlan', () => {
    seqCounter = 0
    const events = [
      ev('user.msg', { text: '看看这个', source: 'user', contextRefs: ['src/a.ts', 'src/dir/'] }),
      ev('user.msg', { text: 'REMINDER_BODY_123', source: 'system-reminder' }),
      ev('session.plan_mode', { enabled: true, reason: 'user' }),
      ev('plan.presented', { planId: 'pp1', callId: 'pc1', plan: '计划正文' }),
    ]
    const msgs = baseMessages(events)
    expect(String(msgs[0].content)).toContain('src/a.ts')
    expect(String(msgs[0].content)).toContain('src/dir/')
    expect(msgs[0].content).not.toContain('src/a.ts</path></context-files>') // text 未重复拼接两遍 context-files
    expect(String(msgs[1].content)).toContain('<system-reminder>')
    expect(String(msgs[1].content)).toContain('REMINDER_BODY_123')

    const p1 = fold(events)
    expect(p1.planMode).toBe(true)
    expect(p1.pendingPlan?.planId).toBe('pp1')

    const events2 = [...events,
      ev('plan.decided', { planId: 'pp1', decision: 'reject', feedback: '改' }, 'r1'),
      ev('session.plan_mode', { enabled: false, reason: 'user' }),
    ]
    const p2 = fold(events2)
    expect(p2.pendingPlan).toBeNull()
    expect(p2.planMode).toBe(false)

    // 工具 finished 兜底清理：没有 plan.decided 也能清掉 pendingPlan
    const events3 = [...events,
      ev('tool.started', { callId: 'pc1', tool: 'present_plan', toolVersion: '2', argv: { plan: 'x' }, resourceKeys: [], readonly: true, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '' } }, 'r1'),
      ev('tool.finished', { callId: 'pc1', outcome: 'aborted', error: '中断' }, 'r1'),
    ]
    expect(fold(events3).pendingPlan).toBeNull()
  })
})
