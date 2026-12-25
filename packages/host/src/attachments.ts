// 输入框附件：上传元信息、类型判定与文档文本抽取（图片字节永远走 blob CAS）
import * as path from 'node:path'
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

/** 上传结果 → UserAttachment（文档立即抽取文本，受限长度；图片不抽） */
export function buildAttachment(blobRef: string, name: string, mediaType: string, bytes: Uint8Array): UserAttachment {
  const safeName = sanitizeFileName(name)
  const mime = mediaTypeFromName(safeName, mediaType)
  const kind = attachmentKind(mime, safeName)
  const att: UserAttachment = { blobRef, name: safeName, mediaType: mime, size: bytes.length, kind }
  if (kind === 'document') {
    const text = extractDocumentText(bytes)
    if (text !== undefined) att.text = text
  }
  return att
}

/** 发送前补齐文档文本（客户端只上传 blob 与元信息；文本始终由 host 从 blob 抽取） */
export function enrichAttachment(att: UserAttachment, getBytes: (ref: string) => Uint8Array): UserAttachment {
  if (att.kind !== 'document') return { ...att, text: undefined }
  if (att.text !== undefined) return att
  try {
    const text = extractDocumentText(getBytes(att.blobRef))
    return text === undefined ? att : { ...att, text }
  } catch {
    return att
  }
}
