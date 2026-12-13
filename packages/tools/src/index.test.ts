import { describe, expect, test } from 'bun:test'
import { createBuiltinTools, inlineOrBlob } from './index.js'
import { ToolParams } from '@aganto/schema'

describe('createBuiltinTools', () => {
  test('导出 14 个工具，名称齐全', () => {
    const tools = createBuiltinTools()
    expect(tools.length).toBe(14)
    const names = tools.map((t) => t.name).sort()
    expect(names).toEqual(
      [
        'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'git',
        'Delete', 'Move', 'TodoWrite', 'expand', 'subagent',
        'send_message', 'list_agents',
      ].sort(),
    )
  })

  test('每个工具形状符合 ToolDef 契约', () => {
    for (const t of createBuiltinTools()) {
      expect(typeof t.description).toBe('string')
      expect(t.description.length).toBeGreaterThan(10)
      expect(t.version).toBe('1')
      expect(typeof t.readonly).toBe('boolean')
      expect(typeof t.resourceKeys).toBe('function')
      expect(typeof t.undoFor).toBe('function')
      expect(typeof t.intentFor).toBe('function')
      expect(typeof t.execute).toBe('function')
      // params 来自 @aganto/schema ToolParams
      expect((Object.values(ToolParams) as unknown[]).includes(t.params)).toBe(true)
    }
  })

  test('index 导出 inlineOrBlob', () => {
    expect(typeof inlineOrBlob).toBe('function')
  })
})
