import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult } from './util.js'

type Args = z.infer<typeof ToolParams.Read>

const MAX_BYTES = 256 * 1024 // 256KB
const DEFAULT_LIMIT = 2000 // 行

export const readTool: ToolDef = {
  name: 'Read',
  description:
    'Read a UTF-8 text file and return line-numbered content (`     1→line` style). Accepts absolute paths or paths relative to the session cwd. Defaults to 2000 lines / 256KB; larger files return a PARTIAL marker with pagination hints (use offset/limit to read further).',
  params: ToolParams.Read,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.file_path)]
  },
  undoFor() {
    return { kind: 'none', reason: '只读' } as const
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
    // 256KB 字节上限：截断到最后一个完整行，避免切断多字节字符
    let byteTruncated = false
    let buf = raw
    if (raw.length > MAX_BYTES) {
      byteTruncated = true
      buf = raw.subarray(0, MAX_BYTES)
      const lastNl = buf.lastIndexOf(0x0a)
      if (lastNl >= 0) buf = buf.subarray(0, lastNl + 1)
    }
    const text = buf.toString('utf8')
    const allLines = text.split('\n')
    // 文件以 \n 结尾时 split 产生的末尾空行不计入
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()
    const total = allLines.length
    const offset = Math.max(1, argv.offset ?? 1)
    const limit = argv.limit ?? DEFAULT_LIMIT
    const slice = allLines.slice(offset - 1, offset - 1 + limit)
    let out = slice.map((line, i) => `${String(offset + i).padStart(6)}→${line}`).join('\n')
    const shownEnd = offset - 1 + slice.length
    const moreLines = shownEnd < total
    if (moreLines || byteTruncated) {
      const parts: string[] = []
      if (byteTruncated) parts.push(`file exceeds ${MAX_BYTES} bytes; only the first 256KB was read`)
      if (moreLines) parts.push(`showing lines ${offset}-${shownEnd} of ${total}`)
      out += `\n[PARTIAL] ${parts.join('; ')}. Use offset/limit to paginate (e.g. offset=${shownEnd + 1}, limit=${limit}).`
    }
    ctx.services.markRead(p)
    return { content: out }
  },
}
