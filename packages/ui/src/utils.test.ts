import { describe, test, expect } from 'bun:test'
import { isImageResult, blobImageSrc, isBlob } from './utils'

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
