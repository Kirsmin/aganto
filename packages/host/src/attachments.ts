// 输入框附件：上传元信息、类型判定与文档文本抽取（图片字节永远走 blob CAS）
import * as path from 'node:path'
import { inflateRawSync, inflateSync } from 'node:zlib'
import type { UserAttachment } from '@aganto/schema'

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 // 单文件 20MB
export const MAX_DOCUMENT_TEXT = 64 * 1024 // 文档抽取文本最多 64K 字符
export const MAX_ATTACHMENTS = 20

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

const EXT_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.json': 'application/json', '.jsonl': 'application/json', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain', '.yaml': 'text/yaml', '.yml': 'text/yaml', '.xml': 'text/xml', '.html': 'text/html',
  '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript',
  '.ts': 'text/typescript', '.tsx': 'text/typescript', '.jsx': 'text/javascript', '.vue': 'text/plain',
  '.py': 'text/x-python', '.go': 'text/x-go', '.rs': 'text/x-rust', '.java': 'text/x-java', '.kt': 'text/x-kotlin',
  '.c': 'text/x-c', '.h': 'text/x-c', '.cc': 'text/x-c++', '.cpp': 'text/x-c++', '.cs': 'text/x-csharp',
  '.sh': 'text/x-shellscript', '.bash': 'text/x-shellscript', '.zsh': 'text/x-shellscript',
  '.sql': 'text/x-sql', '.toml': 'text/plain', '.ini': 'text/plain', '.env': 'text/plain',
}

export function sanitizeFileName(name: string): string {
  const base = path.basename(String(name || '').replace(/\\/g, '/'))
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return (clean || 'file').slice(0, 200)
}

export function mediaTypeFromName(name: string, fallback = ''): string {
  const raw0 = (fallback || '').split(';')[0].trim().toLowerCase()
  const raw = raw0 === 'image/jpg' || raw0 === 'image/pjpeg' ? 'image/jpeg' : raw0
  if (raw && raw !== 'application/octet-stream') return raw
  const ext = path.extname(String(name || '')).toLowerCase()
  return EXT_MEDIA_TYPES[ext] || 'application/octet-stream'
}

export function attachmentKind(mediaType: string, name = ''): 'image' | 'document' {
  const mime = mediaTypeFromName(name, mediaType)
  return (IMAGE_MEDIA_TYPES as readonly string[]).includes(mime) ? 'image' : 'document'
}

/** 文本类文档 → UTF-8 文本；含 NUL / 非法 UTF-8 视为二进制，返回 undefined */
export function extractDocumentText(bytes: Uint8Array): string | undefined {
  // 只解码前 256KB 字节（远大于 64K 字符上限），避免大文件全量解码
  const slice = bytes.length > 256 * 1024 ? bytes.slice(0, 256 * 1024) : bytes
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(slice)
  } catch {
    return undefined
  }
  if (text.includes('\u0000')) return undefined
  if (text.length > MAX_DOCUMENT_TEXT) return text.slice(0, MAX_DOCUMENT_TEXT) + '\n…[文本过长，已截断]'
  return text
}


// ---------- 二进制文档文本抽取（DOCX / PDF，纯 JS，无外部依赖） ----------
function decodeXmlEntities(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

function truncateDocText(text: string): string {
  if (text.length <= MAX_DOCUMENT_TEXT) return text
  return text.slice(0, MAX_DOCUMENT_TEXT) + '\n…[文本过长，已截断]'
}

/** 从 zip 字节中解出指定条目（DOCX 为 zip；支持 stored/deflate） */
export function unzipEntry(bytes: Uint8Array, entryName: string): Buffer | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) return null
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8')
    if (name === entryName) {
      if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) return null
      const lNameLen = buf.readUInt16LE(localOff + 26)
      const lExtraLen = buf.readUInt16LE(localOff + 28)
      const start = localOff + 30 + lNameLen + lExtraLen
      const data = buf.subarray(start, start + compSize)
      try {
        if (method === 0) return data
        if (method === 8) return inflateRawSync(data)
      } catch { return null }
      return null
    }
    off += 46 + nameLen + extraLen + commentLen
  }
  return null
}

/** DOCX 文本：word/document.xml 去标签（段落换行、tab） */
export function extractDocxText(bytes: Uint8Array): string | undefined {
  const xmlBuf = unzipEntry(bytes, 'word/document.xml')
  if (!xmlBuf) return undefined
  let xml = xmlBuf.toString('utf8')
  xml = xml.replace(/<w:tab[^>]*\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<\/w:p>/g, '\n')
  xml = decodeXmlEntities(xml.replace(/<[^>]+>/g, ''))
  const text = xml.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
  return text ? truncateDocText(text) : undefined
}

function decodePdfLiteral(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') { out += ch; continue }
    const n = raw[++i]
    if (n === undefined) break
    if (n === 'n') out += '\n'
    else if (n === 'r') out += '\r'
    else if (n === 't') out += '\t'
    else if (n === 'b') out += '\b'
    else if (n === 'f') out += '\f'
    else if (n === '(' || n === ')' || n === '\\') out += n
    else if (n >= '0' && n <= '7') {
      let oct = n
      for (let k = 0; k < 2 && raw[i + 1] >= '0' && raw[i + 1] <= '7'; k++) oct += raw[++i]
      out += String.fromCharCode(parseInt(oct, 8))
    } else if (n === '\n') { /* 续行 */ }
    else out += n
  }
  return out
}

function extractPdfContentText(content: string): string {
  const lines: string[] = []
  const blocks = content.match(/BT[\s\S]*?ET/g) ?? []
  for (const block of blocks) {
    let cur = ''
    const tokens = block.match(/\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|\bT[jJdD*']|\bET\b/g) ?? []
    for (const tk of tokens) {
      if (tk.startsWith('(')) { cur += decodePdfLiteral(tk.slice(1, -1)); continue }
      if (tk.startsWith('<')) {
        const hex = tk.slice(1, -1).replace(/\s+/g, '')
        let s = ''
        for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16))
        cur += s
        continue
      }
      if (tk === 'Tj' || tk === 'TJ' || tk === "'" || tk === '"') {
        if (cur.trim()) lines.push(cur.trim())
        cur = ''
      }
    }
    if (cur.trim()) lines.push(cur.trim())
  }
  return lines.join('\n')
}

/** PDF 文本：扫描 stream（支持 FlateDecode）中的 BT…ET 文本操作符；复杂 CMap 字体可能不完整 */
export function extractPdfText(bytes: Uint8Array): string | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const head = buf.subarray(0, 5).toString('latin1')
  if (head !== '%PDF-') return undefined
  const parts: string[] = []
  let idx = 0
  for (let guard = 0; guard < 500; guard++) {
    const s = buf.indexOf('stream', idx, 'latin1')
    if (s < 0) break
    let dataStart = s + 6
    if (buf[dataStart] === 0x0d) dataStart++
    if (buf[dataStart] === 0x0a) dataStart++
    const e = buf.indexOf('endstream', dataStart, 'latin1')
    if (e < 0) break
    idx = e + 9
    const dictStart = Math.max(0, s - 2048)
    const dict = buf.subarray(dictStart, s).toString('latin1')
    const raw = buf.subarray(dataStart, e)
    let content: string | null = null
    if (/\/FlateDecode/.test(dict)) {
      try { content = inflateSync(raw).toString('latin1') } catch { content = null }
    } else if (!/\/Filter/.test(dict)) {
      content = raw.toString('latin1')
    }
    if (!content) continue
    if (!/BT[\s\S]*ET/.test(content)) continue
    const text = extractPdfContentText(content)
    if (text.trim()) parts.push(text)
  }
  const out = parts.join('\n').trim()
  return out ? truncateDocText(out) : undefined
}

/** 附件文档文本统一入口：PDF/DOCX 走二进制抽取，其余文本类 UTF-8 解码 */
export function extractAttachmentText(name: string, mediaType: string, bytes: Uint8Array): string | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return extractPdfText(bytes)
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    const docx = extractDocxText(bytes)
    if (docx !== undefined) return docx
  }
  return extractDocumentText(bytes)
}

/** 上传结果 → UserAttachment（文档立即抽取文本，受限长度；图片不抽） */
export function buildAttachment(blobRef: string, name: string, mediaType: string, bytes: Uint8Array): UserAttachment {
  const safeName = sanitizeFileName(name)
  const mime = mediaTypeFromName(safeName, mediaType)
  const kind = attachmentKind(mime, safeName)
  const att: UserAttachment = { blobRef, name: safeName, mediaType: mime, size: bytes.length, kind }
  if (kind === 'document') {
    const text = extractAttachmentText(safeName, mime, bytes)
    if (text !== undefined) att.text = text
  }
  return att
}

/** 发送前补齐文档文本（客户端只上传 blob 与元信息；文本始终由 host 从 blob 抽取） */
export function enrichAttachment(att: UserAttachment, getBytes: (ref: string) => Uint8Array): UserAttachment {
  if (att.kind !== 'document') return { ...att, text: undefined }
  if (att.text !== undefined) return att
  try {
    const text = extractAttachmentText(att.name, att.mediaType, getBytes(att.blobRef))
    return text === undefined ? att : { ...att, text }
  } catch {
    return att
  }
}
