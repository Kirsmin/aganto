import { describe, test, expect } from 'bun:test'
import {
  roleLabel, roleTagClass, filterByRole, countByRole, toolCallSummary, previewText, inclusiveTruncateAnchor,
} from './contextItems'

describe('上下文裁切条目展示', () => {
  test('角色标签与样式类', () => {
    expect(roleLabel('user')).toBe('用户')
    expect(roleLabel('assistant')).toBe('助手')
    expect(roleLabel('tool')).toBe('工具')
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

  test('工具调用显示摘要（路径/命令摘要 + 完整 JSON 可供展开）', () => {
    const read = toolCallSummary('Read', '{"file_path":"/a/b/hello.txt","limit":10}')
    expect(read.label).toContain('Read')
    expect(read.detail).toContain('hello.txt')
    expect(read.pretty).toContain('"/a/b/hello.txt"')

    const bash = toolCallSummary('Bash', '{"command":"ls -la"}')
    expect(bash.detail).toBe('ls -la')

    const unknown = toolCallSummary('customTool', 'raw text args')
    expect(unknown.label).toContain('customTool')
    expect(unknown.detail).toContain('raw text')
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

  test('截断至此包含所选最后一条', () => {
    expect(inclusiveTruncateAnchor([3, 7, 5])).toBe(8)
  })
})
