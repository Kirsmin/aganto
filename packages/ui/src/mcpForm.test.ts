import { describe, test, expect } from 'bun:test'
import { mcpToolNames } from './mcpForm'

describe('MCP 工具名', () => {
  test('映射为 mcp_<server>_<tool> 并清洗/去重', () => {
    expect(mcpToolNames([
      { id: 'fs', tools: ['read', 'write.file'] },
      { id: 'web', tools: ['search'] },
      { id: 'fs', tools: ['read'] },
      { id: '', tools: ['x'] },
    ])).toEqual(['mcp_fs_read', 'mcp_fs_write_file', 'mcp_web_search'])
    expect(mcpToolNames(undefined)).toEqual([])
  })
})
