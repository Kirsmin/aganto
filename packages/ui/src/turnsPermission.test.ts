// 行为测试：连续 permission.change 提示折叠（只断言条数/合并行为，不断言文案）
import { describe, test, expect, beforeEach } from 'bun:test'
import { buildTurns, type TimelineItem } from './turns'
import { buildTurnsCached, invalidateTurnsCache } from './turnsCache'

const perm = (seq: number, to: string) => ({ seq, ts: seq * 1000, t: 'permission.change', payload: { to } })
const userMsg = (seq: number) => ({ seq, ts: seq * 1000, t: 'user.msg', payload: { text: 'hi', source: 'user' } })
const dividers = (items: TimelineItem[]) => items.filter(i => i.kind === 'divider')

beforeEach(() => invalidateTurnsCache())

describe('permission.change 时间线折叠', () => {
  test('连续多次切换只保留最后一条提示', () => {
    const items = buildTurns([userMsg(1), perm(2, 'manual'), perm(3, 'full'), perm(4, 'auto')], false)
    const ds = dividers(items)
    expect(ds.length).toBe(1)
    // 保留的是最后一次事件（key 携带其 seq）
    expect(ds[0].key).toBe('d4')
  })

  test('连续切换到相同模式同样只保留一条', () => {
    const items = buildTurns([userMsg(1), perm(2, 'manual'), perm(3, 'manual')], false)
    expect(dividers(items).length).toBe(1)
  })

  test('被用户消息隔开的切换不合并', () => {
    const items = buildTurns([perm(1, 'manual'), userMsg(2), perm(3, 'auto')], false)
    expect(dividers(items).length).toBe(2)
  })

  test('与其他系统提示相邻时不合并', () => {
    const items = buildTurns([
      userMsg(1), perm(2, 'manual'),
      { seq: 3, ts: 3000, t: 'run.pause', payload: { reason: 'x' } },
      perm(4, 'auto'),
    ], false)
    expect(dividers(items).length).toBe(3)
  })

  test('增量缓存：逐条追加切换事件仍只保留最后一条', () => {
    const evs: any[] = [userMsg(1), perm(2, 'manual')]
    let items = buildTurnsCached(evs, false)
    expect(dividers(items).length).toBe(1)
    evs.push(perm(3, 'full'))
    items = buildTurnsCached(evs, false)
    expect(dividers(items).length).toBe(1)
    expect(dividers(items)[0].key).toBe('d3')
    evs.push(perm(4, 'auto'))
    items = buildTurnsCached(evs, false)
    expect(dividers(items).length).toBe(1)
    expect(dividers(items)[0].key).toBe('d4')
    // 与全量重建结果一致
    expect(items).toEqual(buildTurns(evs, false))
  })

  test('增量缓存：切换提示跨越稳定前缀边界时仍合并', () => {
    // run.finished（无回合、无错误）不产出条目，前缀末尾停留在 permission 提示上
    const evs: any[] = [perm(1, 'manual'), { seq: 2, ts: 2000, t: 'run.finished', payload: { stopReason: 'stop' } }]
    let items = buildTurnsCached(evs, false)
    expect(dividers(items).length).toBe(1)
    evs.push(perm(3, 'auto'))
    items = buildTurnsCached(evs, false)
    expect(dividers(items).length).toBe(1)
    expect(dividers(items)[0].key).toBe('d3')
    expect(items).toEqual(buildTurns(evs, false))
  })
})
