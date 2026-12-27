import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, contentHash } from './util.js'
import { decodeTextBytes, renderLineForRead } from './text-codec.js'

type Args = z.infer<typeof ToolParams.Read>

const MAX_OUT_CHARS = 26_000
const DEFAULT_LIMIT = 2000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const IMAGE_MEDIA_TYPES: Record<string, 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
}

export const readTool: ToolDef = {
  name: 'Read',
  description:
    'Read a UTF-8 or UTF-16 text file and return line-numbered content (`     1→line` style). Accepts absolute paths or paths relative to the session cwd. offset (default 1) may be negative to read from the end (-100 = last 100 lines); char_offset (0-based, forward reads only) resumes within the first line for very long lines. Defaults to 2000 lines capped at ~26k chars; [PARTIAL] and [LINE TRUNCATED] footers give exact Read continuation arguments. Images (png/jpg/jpeg/webp/gif, max 8MB) are returned as viewable images when vision is supported, otherwise a placeholder.',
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
    let st
    try {
      st = await fs.stat(p)
    } catch {
      return errResult(`文件不存在或不可读：${p}`)
    }
    if (st.isDirectory()) return errResult(`路径是目录而非文件：${p}（目录请用 Bash ls 或 Glob 查看）`)
    if (!st.isFile()) return errResult(`不是普通文件：${p}`)
    let raw: Buffer
    try {
      raw = await fs.readFile(p)
    } catch {
      return errResult(`文件不存在或不可读：${p}`)
    }
    const mediaType = IMAGE_MEDIA_TYPES[path.extname(p).toLowerCase()]
    if (mediaType) {
      if (raw.length > MAX_IMAGE_BYTES) {
        return errResult(`图片过大：${raw.length} 字节（上限 ${MAX_IMAGE_BYTES} 字节），请先压缩或缩小后再读。`)
      }
      const blobRef = await ctx.services.blobPut(new Uint8Array(raw))
      ctx.services.markRead(p)
      return { content: { kind: 'image', blobRef, mediaType, size: raw.length, path: p } }
    }
    const dec = decodeTextBytes(new Uint8Array(raw))
    if (!dec.ok) return errResult(`${p}：${dec.error}`)
    const fmt = dec.fmt
    const allLines = fmt.viewText.split('\n')
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()
    const total = allLines.length
    const rawOffset = argv.offset ?? 1
    if (total === 0) {
      ctx.services.markRead(p, contentHash(fmt.rawText))
      return { content: `空文件（0 行，${raw.length} 字节）：${p}` }
    }
    if (argv.char_offset !== undefined && rawOffset < 0) {
      return errResult('char_offset 仅支持正向读取（offset 为正数）。')
    }
    let offset = rawOffset
    let limit = argv.limit ?? DEFAULT_LIMIT
    if (rawOffset < 0) {
      const tailCount = Math.abs(rawOffset)
      offset = Math.max(1, total - tailCount + 1)
      if (argv.limit === undefined) limit = tailCount
    }
    limit = Math.max(1, limit)
    if (offset > total) {
      return errResult(`offset ${rawOffset} 超出总行数 ${total}（${p}，共 ${raw.length} 字节），请使用 1~${total} 之间的行号或负数尾部偏移。`)
    }

    const outLines: string[] = []
    let chars = 0
    let shownEnd = offset - 1
    let nextCharOffset: number | null = null
    const last = Math.min(total, offset - 1 + limit)
    const firstCharOffset = argv.char_offset ?? 0

    for (let i = offset - 1; i < last; i++) {
      const lineNo = i + 1
      const fullText = renderLineForRead(allLines[i], fmt.lineEnding)
      const charStart = i === offset - 1 ? Math.min(firstCharOffset, fullText.length) : 0
      const piece = fullText.slice(charStart)
      const prefix = `${String(lineNo).padStart(6)}→`
      if (chars + prefix.length + piece.length + 1 <= MAX_OUT_CHARS) {
        outLines.push(prefix + piece)
        chars += prefix.length + piece.length + 1
        shownEnd = i + 1
        continue
      }
      if (outLines.length === 0) {
        const avail = Math.max(1000, MAX_OUT_CHARS - prefix.length - 400)
        outLines.push(prefix + piece.slice(0, avail))
        chars = MAX_OUT_CHARS - 400
        shownEnd = i + 1
        if (charStart + avail < fullText.length) nextCharOffset = charStart + avail
      }
      break
    }

    const mixedNote = fmt.lineEnding === 'mixed' ? '（混合换行：\\r 显示为字面两字符，Edit 时请传真实 \\r 字符）' : ''
    let out = outLines.join('\n')
    if (nextCharOffset !== null) {
      out += `\n[LINE TRUNCATED] 第 ${offset} 行过长，剩余部分从字符 ${nextCharOffset} 继续${mixedNote}；续读参数：Read offset=${offset}, char_offset=${nextCharOffset}, limit=1`
    } else if (shownEnd < total) {
      out += `\n[PARTIAL] 已显示第 ${offset}-${shownEnd} 行（共 ${total} 行，${raw.length} 字节）${mixedNote}；续读参数：Read offset=${shownEnd + 1}, limit=${limit}`
    }
    ctx.services.markRead(p, contentHash(fmt.rawText))
    return { content: out }
  },
}
