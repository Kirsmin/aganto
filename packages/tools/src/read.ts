import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, contentHash } from './util.js'

type Args = z.infer<typeof ToolParams.Read>

const MAX_OUT_CHARS = 26_000 // 单页模型可见字符上限（保证整页完整进入上下文，不被 Host 截断）
const DEFAULT_LIMIT = 2000 // 行
const MAX_IMAGE_BYTES = 8 * 1024 * 1024 // 8MB：超过则拒绝（base64 后更大，防撑爆请求）

const IMAGE_MEDIA_TYPES: Record<string, 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
}

export const readTool: ToolDef = {
  name: 'Read',
  description:
    'Read a UTF-8 text file and return line-numbered content (`     1→line` style). Accepts absolute paths or paths relative to the session cwd. Defaults to 2000 lines, but each page is capped at ~26k characters so the full returned page always fits in the model context; the PARTIAL footer reports the exact lines shown, the real total line count, and the next offset. Over-long single lines are truncated with an expand(ref, char_offset) continuation. Image files (png/jpg/jpeg/webp/gif, max 8MB) are returned as viewable images when the model supports vision, otherwise as a text placeholder.',
  params: ToolParams.Read,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.file_path)]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const p = absPath(ctx, argv.file_path)
    return { kind: 'none', resourceKeys: [p], summary: `读取文件 ${p}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const p = absPath(ctx, argv.file_path)
    let raw: Buffer
    try {
      raw = await fs.readFile(p)
    } catch {
      return errResult(`File not found or unreadable: ${p}`)
    }
    // 图片：按扩展名识别，字节走 blob CAS，结果只带引用与元信息
    const mediaType = IMAGE_MEDIA_TYPES[path.extname(p).toLowerCase()]
    if (mediaType) {
      if (raw.length > MAX_IMAGE_BYTES) {
        return errResult(`Image too large: ${raw.length} bytes (max ${MAX_IMAGE_BYTES}). Resize or compress it first.`)
      }
      const blobRef = await ctx.services.blobPut(new Uint8Array(raw))
      ctx.services.markRead(p)
      return { content: { kind: 'image', blobRef, mediaType, size: raw.length, path: p } }
    }
    const text = raw.toString('utf8')
    const allLines = text.split('\n')
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()
    const total = allLines.length
    const offset = Math.max(1, argv.offset ?? 1)
    const limit = argv.limit ?? DEFAULT_LIMIT
    if (offset > total && total > 0) {
      return errResult(`Read failed: offset ${offset} exceeds total lines ${total} in ${p} (file has ${raw.length} bytes). Use offset between 1 and ${total}.`)
    }
    const outLines: string[] = []
    let chars = 0
    let shownEnd = offset - 1
    let truncatedLine: { lineNo: number; blobRef: string; totalChars: number; shownChars: number } | null = null
    const last = Math.min(total, offset - 1 + limit)
    for (let i = offset - 1; i < last; i++) {
      const numbered = `${String(i + 1).padStart(6)}→${allLines[i]}`
      if (chars + numbered.length + 1 > MAX_OUT_CHARS) {
        if (outLines.length === 0) {
          // 单行本身就超过模型单页上限：给出按字符的精确续读入口
          const prefix = `${String(i + 1).padStart(6)}→`
          const avail = Math.max(1000, MAX_OUT_CHARS - prefix.length)
          const line = allLines[i]
          const blobRef = await ctx.services.blobPut(line)
          outLines.push(prefix + line.slice(0, avail))
          chars = MAX_OUT_CHARS
          shownEnd = i + 1
          truncatedLine = { lineNo: i + 1, blobRef, totalChars: line.length, shownChars: avail }
        }
        break
      }
      outLines.push(numbered)
      chars += numbered.length + 1
      shownEnd = i + 1
    }
    let out = outLines.join('\n')
    if (truncatedLine) {
      out += `\n[LINE TRUNCATED] line ${truncatedLine.lineNo} has ${truncatedLine.totalChars} chars; showing first ${truncatedLine.shownChars}. Continue with expand({ref:"${truncatedLine.blobRef}", char_offset:${truncatedLine.shownChars}, char_limit:20000}).`
    }
    if (shownEnd < total) {
      out += `\n[PARTIAL] showing lines ${offset}-${shownEnd} of ${total} (${raw.length} bytes). Next: Read offset=${shownEnd + 1}, limit=${limit}.`
    }
    ctx.services.markRead(p, contentHash(text))
    return { content: out }
  },
}
