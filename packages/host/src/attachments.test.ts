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

// ---------- PDF / DOCX 文本抽取（纯 JS，无外部依赖） ----------
import { deflateRawSync, deflateSync } from 'node:zlib'
import { extractDocxText, extractPdfText, extractAttachmentText, unzipEntry } from './attachments.js'

function makeZip(entries: Array<{ name: string; content: string }>): Uint8Array {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const data = Buffer.from(e.content, 'utf8')
    const comp = deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    chunks.push(local, name, comp)
    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(8, 10)
    cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24)
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42)
    central.push(cen, name)
    offset += 30 + name.length + comp.length
  }
  const cenBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cenBuf.length, 12); eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...chunks, cenBuf, eocd]))
}

function makePdf(textOps: string, flate = false): Uint8Array {
  const content = `BT /F1 12 Tf ${textOps} ET`
  const raw = Buffer.from(content, 'latin1')
  const body = flate ? deflateSync(raw) : raw
  const filter = flate ? '/Filter /FlateDecode ' : ''
  const pdf = `%PDF-1.4\n1 0 obj\n<< /Length ${body.length} ${filter}>>\nstream\n` + body.toString('latin1') + `\nendstream\nendobj\n%%EOF\n`
  return new Uint8Array(Buffer.from(pdf, 'latin1'))
}

describe('PDF / DOCX 二进制文档抽取', () => {
  test('DOCX：从 zip 解出 word/document.xml 并按段落提取文本', () => {
    const docx = makeZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'word/document.xml', content: '<w:document><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p><w:p><w:r><w:t>A &amp; B</w:t></w:r><w:r><w:tab/><w:t>tabbed</w:t></w:r></w:p></w:body></w:document>' },
    ])
    const entry = unzipEntry(docx, 'word/document.xml')
    expect(entry).not.toBeNull()
    const text = extractDocxText(docx)
    expect(text).toContain('Hello DOCX')
    expect(text).toContain('A & B')
    expect(text).toContain('\t')
    expect(text!.split('\n').length).toBeGreaterThanOrEqual(2)
    expect(extractAttachmentText('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx)).toContain('Hello DOCX')
  })

  test('PDF：未压缩与 FlateDecode 内容流均能抽取文本（支持 Tj/TJ/转义/十六进制）', () => {
    const plain = makePdf('(Hello PDF) Tj [(Second) -20 ( line)] TJ')
    expect(extractPdfText(plain)).toContain('Hello PDF')
    expect(extractPdfText(plain)).toContain('Second line')
    const flated = makePdf('(Compressed \\(pdf\\) text) Tj', true)
    const t = extractPdfText(flated)
    expect(t).toContain('Compressed (pdf) text')
    // 十六进制字符串
    const hex = makePdf('<48656c6c6f> Tj')
    expect(extractPdfText(hex)).toContain('Hello')
    expect(extractAttachmentText('doc.pdf', 'application/pdf', flated)).toContain('Compressed')
    // 非 PDF 不误判
    expect(extractPdfText(new TextEncoder().encode('not a pdf'))).toBeUndefined()
  })
})
