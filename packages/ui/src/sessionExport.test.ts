import { describe, test, expect } from 'bun:test'
import {
  formatSessionJson, formatSessionMarkdown, formatSessionJsonl, exportFileName, deliverSessionExport, utf8Bytes, exportScopeChildIds,
  fetchAllSessionEvents,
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
    expect(md).toContain('你好世界')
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

  test('主会话 Markdown 附带子代理段落：分隔线 + 子会话事件，且主对话仍在', () => {
    const data = {
      ...sample(),
      children: [{
        session: { id: 'child1', name: 'lead/worker' },
        usage: { inputTokens: 5, outputTokens: 3, cacheHitTokens: 1 },
        events: [
          { seq: 1, t: 'user.msg', payload: { text: '子任务指令文本', source: 'user' } },
          { seq: 2, t: 'llm.response', payload: { raw: { content: '子任务完成回复' } } },
        ],
      }],
    }
    const md = formatSessionMarkdown(data, new Date('2026-01-02T03:04:05Z'))
    expect(md).toContain('你好世界') // 主会话对话
    expect(md).toContain('子任务指令文本')
    expect(md).toContain('子任务完成回复')
    expect(md).toContain('`child1`')
    // 主段落与子段落之间有水平分隔线
    expect(md.split('\n---\n').length).toBe(2)
    // 子段落标题在分隔线之后
    expect(md.indexOf('`child1`')).toBeGreaterThan(md.indexOf('\n---\n'))
  })

  test('主会话 JSON 附带 children 事件；无 children 时不输出该字段', () => {
    const data = { ...sample(), children: [{ session: { id: 'c1' }, events: [{ seq: 1, t: 'user.msg', payload: { text: 'x' } }] }] }
    const j = JSON.parse(formatSessionJson(data))
    expect(j.children.length).toBe(1)
    expect(j.children[0].session.id).toBe('c1')
    expect(j.children[0].events.length).toBe(1)
    const plain = JSON.parse(formatSessionJson(sample()))
    expect('children' in plain).toBe(false)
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

describe('导出作用域（子会话只导出自己，主会话含后代）', () => {
  const sessions = [
    { id: 'root', createdAt: 1 },
    { id: 'c1', parentSession: 'root', createdAt: 2 },
    { id: 'c2', parentSession: 'root', createdAt: 3 },
    { id: 'g1', parentSession: 'c1', createdAt: 4 },
    { id: 'other', createdAt: 5 },
  ]
  test('主会话返回全部后代（BFS、按创建时间）', () => {
    expect(exportScopeChildIds({ id: 'root' }, sessions)).toEqual(['c1', 'c2', 'g1'])
  })
  test('子会话导出只含自己：不附带任何后代/兄弟', () => {
    expect(exportScopeChildIds({ id: 'c1', parentSession: 'root' }, sessions)).toEqual([])
    expect(exportScopeChildIds({ id: 'g1', parentSession: 'c1' }, sessions)).toEqual([])
  })
  test('无会话或无后代返回空；父子环不死循环', () => {
    expect(exportScopeChildIds(null, sessions)).toEqual([])
    expect(exportScopeChildIds({ id: 'other' }, sessions)).toEqual([])
    const cyc = [{ id: 'a', parentSession: 'b' }, { id: 'b', parentSession: 'a' }]
    expect(exportScopeChildIds({ id: 'a' }, cyc)).toEqual(['b'])
  })
})

describe('长会话完整导出：游标分页拉取与 JSONL', () => {
  test('fetchAllSessionEvents 跨多页拉齐全部事件并按 seq 升序返回', async () => {
    const pages = [
      { events: [{ seq: 2, t: 'user.msg' }, { seq: 4, t: 'user.msg' }], nextSeq: 4, hasMore: true, session: { id: 's1' }, usage: { inputTokens: 10 } },
      { events: [{ seq: 6, t: 'user.msg' }, { seq: 8, t: 'user.msg' }], nextSeq: 8, hasMore: true },
      { events: [{ seq: 9, t: 'run.finished' }], nextSeq: 9, hasMore: false },
    ]
    let idx = 0
    const fromSeqs: number[] = []
    const res = await fetchAllSessionEvents('s1', async (_sid, fromSeq) => {
      fromSeqs.push(fromSeq)
      return pages[idx++]
    })
    expect(fromSeqs).toEqual([0, 4, 8])
    expect(res.events.map((e) => e.seq)).toEqual([2, 4, 6, 8, 9])
    expect(res.session?.id).toBe('s1')
    expect(res.usage?.inputTokens).toBe(10)
  })

  test('游标未前进或 hasMore 却返回空页时抛错中止，绝不返回部分截断数据', async () => {
    await expect(fetchAllSessionEvents('s1', async () => ({
      events: [{ seq: 5 }], nextSeq: 5, hasMore: true,
    }))).rejects.toThrow()

    let call = 0
    await expect(fetchAllSessionEvents('s1', async () => {
      call++
      if (call === 1) return { events: [{ seq: 5 }], nextSeq: 5, hasMore: true }
      return { events: [], nextSeq: 5, hasMore: true }
    })).rejects.toThrow()

    await expect(fetchAllSessionEvents('s1', async () => null as any)).rejects.toThrow()
  })

  test('formatSessionJsonl 每行独立 JSON 可解析、主/子事件按 seq 升序且保留 sessionId，空事件返回空串', () => {
    const text = formatSessionJsonl({
      session: { id: 'main' },
      events: [{ seq: 3, sessionId: 'main', t: 'user.msg', payload: { text: 'a' } }, { seq: 1, sessionId: 'main', t: 'user.msg', payload: { text: 'b\n含换行' } }],
      children: [{ session: { id: 'child' }, events: [{ seq: 2, sessionId: 'child', t: 'tool.finished', payload: {} }] }],
    })
    const lines = text.slice(0, -1).split('\n')
    expect(lines.length).toBe(3)
    const objs = lines.map((l) => JSON.parse(l))
    expect(objs.map((o) => o.seq)).toEqual([1, 2, 3])
    expect(objs[1].sessionId).toBe('child')
    expect(objs[0].payload.text).toBe('b\n含换行')
    expect(formatSessionJsonl({ session: { id: 'x' }, events: [] })).toBe('')
  })

  test('JSONL 文件名扩展名为 .jsonl 且始终走文件下载不复制剪贴板', async () => {
    expect(exportFileName({ name: 's' }, 'jsonl', new Date('2026-01-02T03:04:05Z')).endsWith('.jsonl')).toBe(true)
    let downloadedName = ''
    let downloadedContent = ''
    let copied = false
    const r = await deliverSessionExport(sample(), 'jsonl', {
      copyFn: async () => { copied = true; return true },
      downloadFn: (fn, content) => { downloadedName = fn; downloadedContent = content },
    })
    expect(r.action).toBe('downloaded')
    expect(copied).toBe(false)
    expect(downloadedName.endsWith('.jsonl')).toBe(true)
    const lines = downloadedContent.trimEnd().split('\n')
    expect(lines.length).toBe(4)
    for (const l of lines) JSON.parse(l)
  })
})
