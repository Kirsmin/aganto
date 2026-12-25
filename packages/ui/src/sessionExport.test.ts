import { describe, test, expect } from 'bun:test'
import {
  formatSessionJson, formatSessionMarkdown, exportFileName, deliverSessionExport, utf8Bytes,
} from './sessionExport'

const sample = () => ({
  session: { id: 's123', name: '测试/会话:标题', cwd: '/tmp/ws', createdAt: 1700000000000 },
  usage: { inputTokens: 100, outputTokens: 20, cacheHitTokens: 60 },
  events: [
    { seq: 1, t: 'user.msg', payload: { text: '你好世界', source: 'user', attachments: [{ name: 'a.png', kind: 'image', size: 2048 }] } },
    { seq: 2, t: 'llm.response', payload: { raw: { content: '我先读取文件', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"hello.txt"}' } }] }, usage: { inputTokens: 100, outputTokens: 20 } } },
    { seq: 3, t: 'tool.finished', payload: { callId: 'c1', outcome: 'ok', result: 'hello content' } },
    { seq: 4, t: 'llm.response', payload: { raw: { content: '已完成' }, usage: { inputTokens: 120, outputTokens: 10 } } },
  ],
})

describe('会话导出 JSON / Markdown', () => {
  test('JSON 包含完整事件与元信息', () => {
    const data = sample()
    const j = JSON.parse(formatSessionJson(data, new Date('2026-01-02T03:04:05Z')))
    expect(j.format).toBe('aganto.session')
    expect(j.session.id).toBe('s123')
    expect(j.events.length).toBe(4)
    expect(j.usage.cacheHitTokens).toBe(60)
  })

  test('Markdown 包含用户/助手标题、工具摘要与完整结果', () => {
    const md = formatSessionMarkdown(sample(), new Date('2026-01-02T03:04:05Z'))
    expect(md.startsWith('# 测试/会话:标题')).toBe(true)
    expect(md).toContain('## 用户')
    expect(md).toContain('你好世界')
    expect(md).toContain('## 助手')
    expect(md).toContain('Read')
    expect(md).toContain('hello.txt')
    expect(md).toContain('hello content')
    expect(md).toContain('a.png')
  })

  test('文件名清洗非法字符并带扩展名', () => {
    const fn = exportFileName({ name: 'a/b:c*d' }, 'markdown', new Date('2026-01-02T03:04:05Z'))
    expect(fn.endsWith('.md')).toBe(true)
    expect(fn).not.toContain('/')
    expect(fn).not.toContain(':')
  })

  test('未超限优先复制到剪贴板', async () => {
    let copied = ''
    let downloaded = 0
    const r = await deliverSessionExport(sample(), 'json', {
      copyFn: async (t) => { copied = t; return true },
      downloadFn: () => { downloaded++ },
    })
    expect(r.action).toBe('copied')
    expect(copied).toContain('aganto.session')
    expect(downloaded).toBe(0)
  })

  test('超出剪切板字节上限即改为下载文件（Markdown 与 JSON 均适用）', async () => {
    const big = sample()
    big.events[0].payload.text = '很长的内容'.repeat(50_000)
    let downloadedName = ''
    let copied = false
    const r = await deliverSessionExport(big, 'markdown', {
      maxBytes: 1024,
      copyFn: async () => { copied = true; return true },
      downloadFn: (name, content, mime) => { downloadedName = name; expect(content.length).toBeGreaterThan(1000); expect(mime).toContain('markdown') },
    })
    expect(r.action).toBe('downloaded')
    expect(r.reason).toBe('too-large')
    expect(copied).toBe(false)
    expect(downloadedName.endsWith('.md')).toBe(true)
    expect(utf8Bytes('中文')).toBe(6)
  })

  test('剪贴板写入失败时回退下载', async () => {
    let downloaded = false
    const r = await deliverSessionExport(sample(), 'json', {
      copyFn: async () => false,
      downloadFn: () => { downloaded = true },
    })
    expect(r.action).toBe('downloaded')
    expect(r.reason).toBe('clipboard-failed')
    expect(downloaded).toBe(true)
  })
})
