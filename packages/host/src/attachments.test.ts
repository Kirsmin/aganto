import { describe, test, expect } from 'bun:test'
import {
  attachmentKind, buildAttachment, enrichAttachment, extractDocumentText,
  mediaTypeFromName, sanitizeFileName, MAX_DOCUMENT_TEXT,
} from './attachments.js'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

describe('附件类型与文本抽取', () => {
  test('文件名/扩展名推断 mediaType 与 kind', () => {
    expect(mediaTypeFromName('a.PNG')).toBe('image/png')
    expect(mediaTypeFromName('note.md')).toBe('text/markdown')
    expect(mediaTypeFromName('blob', 'image/jpeg; charset=binary')).toBe('image/jpeg')
    expect(attachmentKind('image/png')).toBe('image')
    expect(attachmentKind('image/jpeg')).toBe('image')
    expect(attachmentKind('image/svg+xml')).toBe('document')
    expect(attachmentKind('application/pdf')).toBe('document')
  })

  test('sanitizeFileName 去掉路径与控制字符', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd')
    expect(sanitizeFileName('C:\\tmp\\a.txt')).toBe('a.txt')
    expect(sanitizeFileName('')).toBe('file')
    expect(sanitizeFileName('a\u0000b\u0001.txt')).toBe('ab.txt')
  })

  test('文本文档抽取：UTF-8 正常；超长截断；二进制/NUL 返回 undefined', () => {
    expect(extractDocumentText(new TextEncoder().encode('# 标题\n内容'))).toBe('# 标题\n内容')
    const long = 'x'.repeat(MAX_DOCUMENT_TEXT + 100)
    const cut = extractDocumentText(new TextEncoder().encode(long))!
    expect(cut.length).toBeLessThan(long.length)
    expect(cut).toContain('已截断')
    expect(extractDocumentText(PNG)).toBeUndefined()
    expect(extractDocumentText(new TextEncoder().encode('a\u0000b'))).toBeUndefined()
  })

  test('buildAttachment：图片不抽文本；文档带 text；enrichAttachment 从 blob 补齐', () => {
    const img = buildAttachment('a'.repeat(64), 'shot.png', 'image/png', PNG)
    expect(img.kind).toBe('image')
    expect(img.text).toBeUndefined()
    expect(img.size).toBe(PNG.length)
    const doc = buildAttachment('b'.repeat(64), 'note.txt', 'text/plain', new TextEncoder().encode('hello'))
    expect(doc.kind).toBe('document')
    expect(doc.text).toBe('hello')
    // 客户端只传元信息：host 侧从 blob 重新抽取
    const bare = { ...doc, text: undefined }
    expect(enrichAttachment(bare, () => new TextEncoder().encode('补全文本')).text).toBe('补全文本')
    expect(enrichAttachment(img, () => PNG).text).toBeUndefined()
  })
})
