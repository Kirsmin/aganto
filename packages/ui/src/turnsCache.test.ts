import { describe, test, expect, beforeEach } from 'bun:test'
import { buildTurns } from './turns'
import { buildTurnsCached, invalidateTurnsCache, resetTurnsCacheStats, turnsCacheStats } from './turnsCache'

interface Ev { seq: number; ts: number; t: string; runId?: string; payload?: any }
function mkEvents(turns: number, opts: { tool?: boolean } = {}): Ev[] {
  const evs: Ev[] = []
  let seq = 1
  let ts = 1000
  for (let i = 1; i <= turns; i++) {
    const runId = 'r' + i
    evs.push({ seq: seq++, ts: ts += 10, t: 'user.msg', runId, payload: { text: `问题 ${i}`, source: 'user' } })
    evs.push({ seq: seq++, ts: ts += 10, t: 'run.started', runId, payload: { profileId: 'default', model: 'mock-model', providerId: '' } })
    evs.push({ seq: seq++, ts: ts += 10, t: 'llm.request', runId, payload: { ctxHash: 'h', model: 'mock-model', raw: {} } })
    if (opts.tool) {
      evs.push({ seq: seq++, ts: ts += 10, t: 'llm.response', runId, payload: { raw: { content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'Read', arguments: '{}' } }] }, usage: { inputTokens: 10, outputTokens: 2 }, stopReason: 'tool_calls' } })
      evs.push({ seq: seq++, ts: ts += 10, t: 'tool.started', runId, payload: { callId: `c${i}`, tool: 'Read', toolVersion: '1', argv: {}, resourceKeys: [], readonly: true, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '' } } })
      evs.push({ seq: seq++, ts: ts += 10, t: 'tool.finished', runId, payload: { callId: `c${i}`, outcome: 'ok', result: 'ok' } })
    }
    evs.push({ seq: seq++, ts: ts += 10, t: 'llm.response', runId, payload: { raw: { content: `回答 ${i}` }, usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'stop' } })
    evs.push({ seq: seq++, ts: ts += 10, t: 'run.finished', runId, payload: { stopReason: 'stop', finalText: `回答 ${i}` } })
  }
  return evs
}

describe('增量回合缓存', () => {
  beforeEach(() => { invalidateTurnsCache(); resetTurnsCacheStats() })

  test('逐事件追加的结果与全量 buildTurns 完全一致（含工具回合与 ctx.edit）', () => {
    const full = mkEvents(5, { tool: true })
    const events: Ev[] = []
    for (let i = 0; i < full.length; i++) {
      events.push(full[i])
      const got = buildTurnsCached(events, false)
      const want = buildTurns(events, false)
      expect(got).toEqual(want)
    }
    // 追加 ctx.edit（全局失效路径）→ 全量重建，结果仍一致
    events.push({ seq: 999, ts: 99999, t: 'ctx.edit', payload: { op: 'remove', anchorSeq: full[0].seq } })
    expect(buildTurnsCached(events, false)).toEqual(buildTurns(events, false))
    expect(turnsCacheStats.fullBuilds).toBeGreaterThanOrEqual(2)
  })

  test('运行中切换状态/乱序数组替换走全量重建', () => {
    const full = mkEvents(3, { tool: true })
    const events = full.slice(0, 8)
    buildTurnsCached(events, true)
    expect(buildTurnsCached(events, true)).toEqual(buildTurns(events, true))
    expect(buildTurnsCached(events, false)).toEqual(buildTurns(events, false))
    const replaced = [...full]
    expect(buildTurnsCached(replaced, false)).toEqual(buildTurns(replaced, false))
  })

  test('200 回合增量追加只重建尾部（fullBuild 仅 1 次），性能不随历史平方增长', () => {
    const full = mkEvents(200)
    const events: Ev[] = []
    const t0 = performance.now()
    for (const ev of full) {
      events.push(ev)
      // 每条事件之间都模拟 computed 重算
      buildTurnsCached(events, false)
    }
    const elapsed = performance.now() - t0
    expect(turnsCacheStats.fullBuilds).toBe(1)
    expect(turnsCacheStats.incrementalBuilds).toBeGreaterThanOrEqual(full.length - 1)
    expect(buildTurnsCached(events, false)).toEqual(buildTurns(events, false))
    // 宽松阈值：即使慢机器也应远低于逐事件全量重建（O(N^2)）的量级
    expect(elapsed).toBeLessThan(2000)
  })
})
