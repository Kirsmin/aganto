import { describe, test, expect } from 'bun:test'
import { formatElapsedCompact, TokenRateMeter, computeWorkStatus } from './statusBar'
import { ringTone, contextTipLines } from './contextMeter'

describe('状态栏秒表、速率与阶段（行为/格式协议）', () => {
  test('formatElapsedCompact 秒与分秒格式', () => {
    expect(formatElapsedCompact(0)).toBe('0s')
    expect(formatElapsedCompact(23_000)).toBe('23s')
    expect(formatElapsedCompact(59_900)).toBe('59s')
    expect(formatElapsedCompact(83_000)).toBe('1m23s')
    expect(formatElapsedCompact(-50)).toBe('0s')
  })

  test('TokenRateMeter 窗口内给出速度，超时无新 token 后失效', () => {
    const m = new TokenRateMeter(2000)
    m.record('a'.repeat(40), 1000) // 10 tokens
    m.record('a'.repeat(40), 1400) // 10 tokens
    const s1 = m.snapshot(1500)
    expect(s1.active).toBe(true)
    expect(s1.tps).toBeGreaterThan(0)
    expect(m.snapshot(5000).active).toBe(false)
    m.reset()
    expect(m.snapshot(1500).active).toBe(false)
  })

  test('输出文本显示 t/s；执行工具显示秒表；等待审批显示等待中+秒表且不含间隔点', () => {
    const baseEv: any[] = [{ t: 'run.started', runId: 'r1', ts: 1000 }]
    const speedView = computeWorkStatus({
      status: 'running', runId: 'r1', nowMs: 5000,
      events: [...baseEv, { t: 'llm.request', runId: 'r1', ts: 4500 }],
      speed: { active: true, tps: 23 }, nowOverride: 0,
    } as any)
    expect(speedView.kind).toBe('speed')
    expect(speedView.metric).toBe('23t/s')

    const toolView = computeWorkStatus({
      status: 'running', runId: 'r1', nowMs: 1000 + 23_000,
      events: [...baseEv, { t: 'tool.started', runId: 'r1', ts: 1000, payload: { callId: 'c1', tool: 'Bash', argv: { command: 'ls' } } }],
      speed: { active: false, tps: 0 },
    })
    expect(toolView.kind).toBe('timer')
    expect(toolView.metric).toBe('23s')
    expect(toolView.label).not.toContain('·')

    const waitView = computeWorkStatus({
      status: 'waiting-approval', runId: 'r1', nowMs: 1000 + 83_000,
      events: [...baseEv, { t: 'approval.requested', runId: 'r1', ts: 1000, payload: { approvalId: 'a1' } }],
      speed: { active: true, tps: 50 },
    })
    expect(waitView.label).toBe('等待中')
    expect(waitView.metric).toBe('1m23s')
    expect(waitView.label + waitView.metric).not.toContain('·')
  })

  test('ringTone 接近压缩阈值变色与 hover 两行格式', () => {
    expect(ringTone(20, 70)).toBe('normal')
    expect(ringTone(65, 70)).toBe('warn')
    expect(ringTone(71, 70)).toBe('danger')
    expect(ringTone(80)).toBe('warn')
    const [l1, l2] = contextTipLines({ tokens: 399_000, windowTokens: 1_000_000, inputTokens: 21_000_000, outputTokens: 197_000, cacheHitTokens: 20_643_000 })
    expect(l1).toBe('39.9%≈399k/1M')
    expect(l2).toBe('↑ 21M ↓ 197k 98.3%')
    expect(l1.includes('\n') || l2.includes('\n')).toBe(false)
  })
})
