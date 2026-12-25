import { describe, test, expect } from 'bun:test'
import {
  roleTagClass, filterByRole, countByRole, previewText,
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
