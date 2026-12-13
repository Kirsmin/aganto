import { describe, expect, test } from 'bun:test'
import { inlineOrBlob, INLINE_LIMIT, PREVIEW_LIMIT } from './util.js'

describe('inlineOrBlob', () => {
  test('<=30000 字符 → 原字符串', async () => {
    const s = 'x'.repeat(INLINE_LIMIT)
    const out = await inlineOrBlob(s, async (d) => `ref:${d.length}`)
    expect(out).toBe(s)
  })

  test('>30000 字符 → blobRef + size + 前 2000 预览 + truncated:true', async () => {
    const s = 'y'.repeat(INLINE_LIMIT + 1)
    let stored = ''
    const out = await inlineOrBlob(s, async (d) => {
      stored = d
      return 'blob_abc123'
    })
    expect(typeof out).toBe('object')
    const blob = out as { blobRef: string; size: number; preview: string; truncated: true }
    expect(blob.blobRef).toBe('blob_abc123')
    expect(blob.size).toBe(INLINE_LIMIT + 1)
    expect(blob.preview).toBe('y'.repeat(PREVIEW_LIMIT))
    expect(blob.truncated).toBe(true)
    expect(stored).toBe(s) // 完整内容交给 blob
  })

  test('空字符串 → 原样', async () => {
    expect(await inlineOrBlob('', async () => 'ref')).toBe('')
  })
})
