import { describe, test, expect } from 'bun:test'
import { isImageResult, blobImageSrc, isBlob, tailEllipsis } from './utils'

describe('tailEllipsis 保尾截断', () => {
  test('短文本不截断；长文本保留末尾且以 ... 开头', () => {
    expect(tailEllipsis('short', 28)).toBe('short')
    const full = 'qianwen/deepseek-v4.1-flash-1214'
    const out = tailEllipsis(full, 20)
    expect(out.startsWith('...')).toBe(true)
    expect(out.length).toBe(20)
    expect(out.slice(3)).toBe(full.slice(-17))
    expect(tailEllipsis(full)).toBe(tailEllipsis(full, 28))
  })
})

describe('图片结果识别', () => {
  const img = { kind: 'image', blobRef: 'a'.repeat(64), mediaType: 'image/png', size: 10, path: '/ws/a.png' }
  test('isImageResult 只认 kind=image + blobRef', () => {
    expect(isImageResult(img)).toBe(true)
    expect(isImageResult('text')).toBe(false)
    expect(isImageResult(null)).toBe(false)
    expect(isImageResult({ blobRef: 'x', preview: 'p', size: 1, truncated: true })).toBe(false)
    expect(isBlob(img)).toBe(false)
  })
  test('blobImageSrc 生成同源 API URL（ref/mime 转义）', () => {
    expect(blobImageSrc(img)).toBe(`/api/blob-image/${'a'.repeat(64)}?mime=image%2Fpng`)
  })
})
