import { describe, test, expect } from 'bun:test'
import {
  roleTagClass, filterByRole, countByRole, previewText,
  buildRangeTruncateOps, moveFocusSeq,
} from './contextItems'

describe('上下文裁切条目展示', () => {
  test('角色样式类', () => {
    expect(roleTagClass('user')).toBe('rt-user')
    expect(roleTagClass('tool')).toBe('rt-tool')
  })

  test('按角色筛选与计数', () => {
    const items = [{ role: 'user' }, { role: 'assistant' }, { role: 'tool' }, { role: 'tool' }]
    expect(filterByRole(items, 'tool').length).toBe(2)
    expect(filterByRole(items, 'user').length).toBe(1)
    expect(filterByRole(items, 'all').length).toBe(4)
    expect(countByRole(items)).toEqual({ all: 4, user: 1, assistant: 1, tool: 2 })
  })

  test('正文默认展示更多内容，超长可展开完整内容', () => {
    const text = 'x'.repeat(3000)
    const collapsed = previewText(text, false)
    expect(collapsed.text.length).toBe(1600)
    expect(collapsed.truncated).toBe(true)
    expect(collapsed.total).toBe(3000)
    const expanded = previewText(text, true)
    expect(expanded.text).toBe(text)
    expect(expanded.truncated).toBe(false)
  })
})

describe('截断此范围与焦点导航纯逻辑', () => {
  const items = [
    { seq: 10 }, { seq: 20 }, { seq: 30 }, { seq: 40, isCompaction: true }, { seq: 50 }, { seq: 60 }, { seq: 70 },
  ]

  test('buildRangeTruncateOps 截取首个与末个所选之间的整段（含未勾选项、跳过压缩摘要），少于 2 个所选返回空', () => {
    // 只选 seq=20 和 seq=60：删 20、30、50、60（30 未勾但处于区间内，40 为压缩摘要跳过），保留 10 与 70
    expect(buildRangeTruncateOps(items, [60, 20])).toEqual([
      { op: 'remove', anchorSeq: 20 },
      { op: 'remove', anchorSeq: 30 },
      { op: 'remove', anchorSeq: 50 },
      { op: 'remove', anchorSeq: 60 },
    ])
    // 相邻区间含压缩摘要时不把压缩摘要放进 remove
    expect(buildRangeTruncateOps(items, [30, 50])).toEqual([
      { op: 'remove', anchorSeq: 30 },
      { op: 'remove', anchorSeq: 50 },
    ])
    // 少于 2 个有效非摘要所选不执行
    expect(buildRangeTruncateOps(items, [20])).toEqual([])
    expect(buildRangeTruncateOps(items, [20, 40])).toEqual([])
    expect(buildRangeTruncateOps(items, [])).toEqual([])
  })

  test('buildRangeTruncateOps 遵循传入可见列表顺序（含角色筛选/重排后的顺序）', () => {
    const filteredTools = [{ seq: 50 }, { seq: 20 }, { seq: 70 }]
    // 可见列表中只有 3 条，选第 1 与第 3 条 → 只移除可见范围内的 50、20、70，不触碰不可见的 seq=10/30
    expect(buildRangeTruncateOps(filteredTools, [50, 70])).toEqual([
      { op: 'remove', anchorSeq: 50 }, { op: 'remove', anchorSeq: 20 }, { op: 'remove', anchorSeq: 70 },
    ])
  })

  test('moveFocusSeq 上下移动边界收敛不循环，T 首 B 末，无当前焦点时规则明确', () => {
    const list = [{ seq: 11 }, { seq: 12 }, { seq: 13 }]
    expect(moveFocusSeq(list, null, 'down')).toBe(11)
    expect(moveFocusSeq(list, null, 'up')).toBe(13)
    expect(moveFocusSeq(list, 11, 'up')).toBe(11)
    expect(moveFocusSeq(list, 13, 'down')).toBe(13)
    expect(moveFocusSeq(list, 12, 'up')).toBe(11)
    expect(moveFocusSeq(list, 12, 'down')).toBe(13)
    expect(moveFocusSeq(list, 13, 'start')).toBe(11)
    expect(moveFocusSeq(list, 11, 'end')).toBe(13)
    expect(moveFocusSeq(list, 99, 'down')).toBe(11)
    expect(moveFocusSeq([], 1, 'down')).toBeNull()
  })
})
