import { describe, test, expect } from 'bun:test'
import { isImageResult, blobImageSrc, isBlob, sessionTitle, fmtBytes } from './utils'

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

describe('会话标题与附件大小', () => {
  test('空标题 / 历史占位名显示「无会话」', () => {
    expect(sessionTitle('')).toBe('无会话')
    expect(sessionTitle(null)).toBe('无会话')
    expect(sessionTitle('lead')).toBe('无会话')
    expect(sessionTitle('session-3')).toBe('无会话')
    expect(sessionTitle('修复输入框')).toBe('修复输入框')
    expect(sessionTitle('lead/agent-1')).toBe('agent-1')
    expect(sessionTitle('修复输入框/agent-1')).toBe('修复输入框/agent-1')
  })
  test('fmtBytes 展示 B / KB / MB', () => {
    expect(fmtBytes(0)).toBe('0 B')
    expect(fmtBytes(512)).toBe('512 B')
    expect(fmtBytes(2048)).toBe('2.0 KB')
    expect(fmtBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
