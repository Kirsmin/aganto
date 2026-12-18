import { describe, expect, test } from 'bun:test'
import { buildTimeline } from './store'

const ev = (seq: number, t: string, payload: any = {}) => ({ seq, t, ts: 1_700_000_000_000 + seq * 1000, payload })

describe('时间线折叠', () => {
  test('同一 plan 的连续重复 plan.proposed 只占一条分隔行', () => {
    const rows = buildTimeline([
      ev(1, 'user.msg', { text: '改文件', source: 'user' }),
      ev(2, 'plan.proposed', { planId: 'p1', items: [{}] }),
      ev(3, 'plan.proposed', { planId: 'p1', items: [{}] }),
      ev(4, 'approval.requested', { approvalId: 'a1', planId: 'p1' }),
    ])
    const plans = rows.filter(r => r.kind === 'sys' && (r as any).ev.t === 'plan.proposed')
    expect(plans.length).toBe(1)
    // 不同 plan 仍然各占一条
    const rows2 = buildTimeline([
      ev(1, 'plan.proposed', { planId: 'p1' }),
      ev(2, 'plan.proposed', { planId: 'p2' }),
    ])
    expect(rows2.filter(r => r.kind === 'sys').length).toBe(2)
  })

  test('工具调用挂在所属步骤上，finished 回填同一 callId', () => {
    const rows = buildTimeline([
      ev(1, 'llm.request', { model: 'm' }),
      ev(2, 'llm.response', { stopReason: 'tool_calls' }),
      ev(3, 'tool.started', { callId: 'c1', tool: 'Edit' }),
      ev(4, 'tool.finished', { callId: 'c1', tool: 'Edit', outcome: 'ok' }),
    ])
    expect(rows.length).toBe(1)
    const step: any = rows[0]
    expect(step.kind).toBe('step')
    expect(step.tools.length).toBe(1)
    expect(step.tools[0].finished?.payload?.outcome).toBe('ok')
    expect(step.key).toBe('s1')
  })
})
