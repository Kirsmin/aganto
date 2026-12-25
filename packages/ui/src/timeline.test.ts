import { describe, expect, test } from 'bun:test'
import { buildTurns, splitAssistantFold, assistantRenderBlocks, summarizeRun, type AssistantTurn } from './turns'

const ev = (seq: number, t: string, payload: any = {}, ts = 1_700_000_000_000 + seq * 1000) =>
  ({ seq, t, ts, sessionId: 's1', runId: 'r1', payload })

describe('回合时间线（buildTurns）', () => {
  test('一个用户回合内的多次思考/工具/中间文本合并为一个 assistant turn，最终回答在 visible', () => {
    const items = buildTurns([
      ev(1, 'user.msg', { text: '改文件', source: 'user' }),
      ev(2, 'run.started', { model: 'm' }),
      ev(3, 'llm.request', { model: 'm' }),
      ev(4, 'llm.response', { raw: { choices: [{ message: { content: '', reasoning_content: '先读一下' } }] }, stopReason: 'tool_calls' }),
      ev(5, 'tool.started', { callId: 'c1', tool: 'Read', argv: { file_path: 'a.txt' } }),
      ev(6, 'tool.finished', { callId: 'c1', outcome: 'ok', result: '1→a' }),
      ev(7, 'llm.request', { model: 'm' }),
      ev(8, 'llm.response', { raw: { content: '我来修改。', tool_calls: [{ id: 'c2' }] }, stopReason: 'tool_calls' }),
      ev(9, 'tool.started', { callId: 'c2', tool: 'Edit', argv: { file_path: 'a.txt', old_string: 'a', new_string: 'b' } }),
      ev(10, 'tool.finished', { callId: 'c2', outcome: 'ok', result: 'Edited a.txt' }),
      ev(11, 'llm.request', { model: 'm' }),
      ev(12, 'llm.response', { raw: { content: '已完成修改。' }, stopReason: 'stop', usage: { inputTokens: 100, outputTokens: 20, cacheHitTokens: 80 } }),
      ev(13, 'run.finished', { stopReason: 'stop', finalText: '已完成修改。' }),
    ])
    expect(items.length).toBe(2)
    const a = items[1] as AssistantTurn
    expect(a.kind).toBe('assistant')
    expect(a.durMs).toBe(11_000)
    expect(a.usage.inputTokens).toBe(100)
    expect(a.usage.cacheHitTokens).toBe(80)
    expect(a.tools.length).toBe(2)
    expect(a.tools[1].finished?.payload?.outcome).toBe('ok')
    // 只有最后一条正文在 visible，其余进 folded
    expect(a.visible.length).toBe(1)
    expect(a.visible[0].kind === 'text' && a.visible[0].text).toBe('已完成修改。')
    expect(a.folded.length).toBeGreaterThan(0)
  })

  test('正常完成不产生 run.finished 分隔线；被拒绝与权限切换产生轻量提示', () => {
    const items = buildTurns([
      ev(1, 'run.started', {}),
      ev(2, 'run.finished', { stopReason: 'stop' }),
      ev(3, 'approval.decided', { approvalId: 'a1', decision: 'approve', by: 'user' }),
      ev(4, 'approval.decided', { approvalId: 'a2', decision: 'reject', by: 'user' }),
      ev(5, 'permission.change', { from: 'auto', to: 'manual', by: 'user' }),
    ])
    expect(items.length).toBe(2)
    expect(items[0]).toMatchObject({ kind: 'divider', text: '已拒绝执行' })
    expect(items[1]).toMatchObject({ kind: 'divider', text: '确认方式已切换为「逐步确认」' })
  })

  test('相同 plan 重复 proposed 不产生任何行；非用户消息作为轻量 cue', () => {
    const items = buildTurns([
      ev(1, 'plan.proposed', { planId: 'p1', items: [{}] }),
      ev(2, 'plan.proposed', { planId: 'p1', items: [{}] }),
      ev(3, 'user.msg', { text: '继续', source: 'agent-message', from: 'agent-1' }),
    ])
    expect(items.length).toBe(1)
    expect(items[0]).toMatchObject({ kind: 'cue', label: '代理消息 · agent-1', text: '继续' })
  })
})

describe('活动条带分组与摘要', () => {
  test('连续思考/工具合并为 activity-run，单个工具保持独立 tool 行', () => {
    const rb = assistantRenderBlocks([
      { kind: 'tool', key: 't1', tool: { callId: '1', tool: 'Read', started: { payload: { argv: { file_path: '/x/a.txt' } } }, finished: null } },
      { kind: 'thinking', key: 'th1', text: '想' },
      { kind: 'tool', key: 't2', tool: { callId: '2', tool: 'Bash', started: { payload: { argv: { command: 'ls' } } }, finished: null } },
      { kind: 'text', key: 'tx', text: '正文' },
      { kind: 'tool', key: 't3', tool: { callId: '3', tool: 'Bash', started: { payload: { argv: { command: 'pwd' } } }, finished: null } },
    ])
    expect(rb.map(b => b.kind)).toEqual(['activity-run', 'text', 'tool'])
    const fold = splitAssistantFold(rb)
    expect(fold.folded.length).toBe(1)
    expect(fold.visible.length).toBe(2)
  })

  test('summarizeRun 生成中文聚合子句与失败计数', () => {
    const items = [
      { kind: 'tool' as const, key: '1', tool: { callId: '1', tool: 'Read', started: { payload: { argv: {} } }, finished: { payload: { outcome: 'ok' } } } },
      { kind: 'tool' as const, key: '2', tool: { callId: '2', tool: 'Read', started: { payload: { argv: {} } }, finished: { payload: { outcome: 'error' } } } },
      { kind: 'tool' as const, key: '3', tool: { callId: '3', tool: 'Bash', started: { payload: { argv: {} } }, finished: { payload: { outcome: 'ok' } } } },
    ]
    const f = summarizeRun(items, { durationMs: 12_300 })
    expect(f.map(x => x.text).join('')).toBe('读取了 2 个文件（1 失败） · 运行了 1 条命令 · 12s')
  })

  test('运行中的 run 优先显示当前进行项', () => {
    const items = [
      { kind: 'tool' as const, key: '1', tool: { callId: '1', tool: 'Read', started: { payload: { argv: { file_path: 'a.txt' } } }, finished: { payload: { outcome: 'ok' } } } },
      { kind: 'tool' as const, key: '2', tool: { callId: '2', tool: 'Edit', started: { payload: { argv: { file_path: 'src/b.ts' } } }, finished: null } },
    ]
    const f = summarizeRun(items, { live: true })
    expect(f[0]).toMatchObject({ text: '正在编辑 b.ts', tone: 'live' })
    expect(f.map(x => x.text).join('')).toContain('读取了 1 个文件')
  })
})
