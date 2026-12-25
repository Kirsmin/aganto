import { describe, test, expect } from 'bun:test'
import { renderContext, toolResultText, blobImageUrl, parseBlobImageUrl, lintMessages, IMAGE_PLACEHOLDER, TOOL_IMAGE_NOTE, type OpenAIMessage } from './index.js'
import { isImageResult, SCHEMA_VERSION, type Event } from '@aganto/schema'

let seq = 0
function ev(t: string, payload: any): Event {
  seq++
  return {
    t, payload, seq, ts: Date.now(), projectId: 'p1', sessionId: 's1',
    runId: 'r1', branchId: 'main', schemaVersion: SCHEMA_VERSION,
  } as Event
}

const img = { kind: 'image' as const, blobRef: 'f'.repeat(64), mediaType: 'image/png' as const, size: 1234, path: '/ws/a.png' }
const cap = { thinking: false, reasoningPassback: 'never' as const, supportsTools: true }
const opts = { systemPrompt: 'sys', capability: cap, toolVersions: { Read: '1' }, modelParams: {} }

function imageEvents(): Event[] {
  seq = 0
  return [
    ev('user.msg', { text: '看图', source: 'user' }),
    ev('llm.response', {
      raw: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.png"}' } }] },
      usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'tool_calls',
    }),
    ev('tool.finished', { callId: 'c1', outcome: 'ok', result: img }),
    ev('llm.response', { raw: { role: 'assistant', content: '图里是猫' }, usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'stop' }),
  ]
}

describe('图片多模态投影', () => {
  test('isImageResult / blobImageUrl 往返', () => {
    expect(isImageResult(img)).toBe(true)
    expect(isImageResult('text')).toBe(false)
    expect(isImageResult({ blobRef: 'x', size: 1, preview: 'p', truncated: true })).toBe(false)
    const url = blobImageUrl(img.blobRef, img.mediaType)
    expect(parseBlobImageUrl(url)).toEqual({ ref: img.blobRef, mediaType: 'image/png' })
    expect(parseBlobImageUrl('https://x/a.png')).toBeNull()
  })

  test('toolResultText：图片 → 文本占位（含路径/mime/大小）', () => {
    const t = toolResultText(img, 'ok')
    expect(t).toContain('[image]')
    expect(t).toContain('/ws/a.png')
    expect(t).toContain('image/png')
    expect(t).toContain('1234')
  })

  test('vision=false：图片降级为文本占位，不出现 content parts', () => {
    const r = renderContext(imageEvents(), opts)
    const tool = r.messages.find((m: any) => m.role === 'tool')
    expect(typeof tool.content).toBe('string')
    expect(tool.content).toContain(IMAGE_PLACEHOLDER)
    expect(r.messages.some((m: any) => Array.isArray(m.content))).toBe(false)
  })

  test('vision=true：tool 消息保持纯文本，图片抽出为紧随其后的 user 消息（chat 方言兼容）', () => {
    const r = renderContext(imageEvents(), { ...opts, capability: { ...cap, vision: true } })
    const i = r.messages.findIndex((m: any) => m.role === 'tool')
    expect(typeof r.messages[i].content).toBe('string')
    expect(r.messages[i].content).toContain(TOOL_IMAGE_NOTE)
    const next = r.messages[i + 1]
    expect(next.role).toBe('user')
    expect(Array.isArray(next.content)).toBe(true)
    const imgPart = next.content.find((p: any) => p.type === 'image_url')
    expect(imgPart.image_url.url).toBe(blobImageUrl(img.blobRef, 'image/png'))
    // 图片消息之后才是下一条 assistant
    expect(r.messages[i + 2].role).toBe('assistant')
  })

  test('lint 幂等：vision=true 二次 lint 不重复抽图', () => {
    const capV = { ...cap, vision: true }
    const once = lintMessages([
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: blobImageUrl('a'.repeat(64), 'image/png') } }] },
    ] as OpenAIMessage[], capV)
    const twice = lintMessages(once, capV)
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once))
  })

  test('lint：孤儿 tool 图片结果丢弃；synthetic result 不受影响', () => {
    const r = lintMessages([
      { role: 'tool', tool_call_id: 'orphan', content: [{ type: 'image_url', image_url: { url: blobImageUrl('b'.repeat(64), 'image/png') } }] },
      { role: 'user', content: 'hi' },
    ] as OpenAIMessage[], { ...cap, vision: true })
    expect(r.length).toBe(1)
    expect(r[0].role).toBe('user')
  })
})