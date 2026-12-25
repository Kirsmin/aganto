import { describe, test, expect } from 'bun:test'
import { baseMessages, renderContext, userMessageContent, IMAGE_PLACEHOLDER } from './index.js'
import { SCHEMA_VERSION, type Event } from '@aganto/schema'

let seq = 0
function ev(t: string, payload: any): Event {
  seq++
  return {
    t, payload, seq, ts: Date.now(), projectId: 'p1', sessionId: 's1',
    runId: 'r1', branchId: 'main', schemaVersion: SCHEMA_VERSION,
  } as Event
}

const img = {
  blobRef: 'a'.repeat(64), name: 'shot.png', mediaType: 'image/png', size: 123,
  kind: 'image' as const,
}
const doc = {
  blobRef: 'b'.repeat(64), name: 'note.md', mediaType: 'text/markdown', size: 10,
  kind: 'document' as const, text: '# 标题\n内容',
}
const cap = { thinking: false, reasoningPassback: 'never' as const, supportsTools: true }
const opts = { systemPrompt: 'sys', capability: cap, toolVersions: {}, modelParams: {} }

describe('用户消息附件投影', () => {
  test('无附件时保持纯文本（兼容旧事件）', () => {
    const r = baseMessages([ev('user.msg', { text: 'hi', source: 'user' })])
    expect(r[0].content).toBe('hi')
  })

  test('图片附件 → 多模态 content parts（占位 URL，发送前由 host 解析）', () => {
    const content = userMessageContent('看这张图', [img]) as any[]
    expect(Array.isArray(content)).toBe(true)
    expect(content[0]).toEqual({ type: 'text', text: '看这张图' })
    expect(content[1].type).toBe('image_url')
    expect(content[1].image_url.url).toContain('aganto-blob:')
  })

  test('文档附件 → 内联文本；仅文档时保持字符串内容', () => {
    const content = userMessageContent('请总结', [doc])
    expect(typeof content).toBe('string')
    expect(content).toContain('请总结')
    expect(content).toContain('[文档附件：note.md]')
    expect(content).toContain('# 标题')
  })

  test('无法解析的文档 → 文本说明占位', () => {
    const bin = { ...doc, name: 'a.pdf', mediaType: 'application/pdf', text: undefined }
    const content = userMessageContent('', [bin]) as string
    expect(content).toContain('a.pdf')
    expect(content).toContain('无法解析')
  })

  test('vision=false：图片附件降级为文本占位，不发送图片 parts', () => {
    seq = 0
    const r = renderContext([ev('user.msg', { text: '看图', source: 'user', attachments: [img] })], opts)
    const user = r.messages.find((m: any) => m.role === 'user')
    expect(typeof user.content).toBe('string')
    expect(user.content).toContain(IMAGE_PLACEHOLDER)
    expect(r.messages.some((m: any) => Array.isArray(m.content))).toBe(false)
  })

  test('vision=true：图片附件以 image_url part 发送', () => {
    seq = 0
    const r = renderContext([ev('user.msg', { text: '', source: 'user', attachments: [img] })], {
      ...opts, capability: { ...cap, vision: true },
    })
    const user = r.messages.find((m: any) => m.role === 'user')
    expect(Array.isArray(user.content)).toBe(true)
    const part = user.content.find((p: any) => p.type === 'image_url')
    expect(part).toBeTruthy()
  })
})
