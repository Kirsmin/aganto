import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.expand>

const DEFAULT_LIMIT = 2000
const MAX_OUT_CHARS = 26_000
const DEFAULT_CHAR_LIMIT = 20_000

export const expandTool: ToolDef = {
  name: 'expand',
  description:
    'Expand a blob reference (from a truncated tool result). Line mode: offset (1-based, default 1) + limit (default 2000 lines). Char mode: char_offset (0-based) + char_limit (default 20000, max 26000). Each call is capped so the returned window always fits in model context; the footer gives the exact next offset. Over-long single lines switch to a char window automatically.',
  params: ToolParams.expand,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    // blob ref 不是文件系统路径，无资源键
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `展开 blob 内容 ${argv.ref}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    let content: string
    try {
      content = await ctx.services.blobGet(argv.ref)
    } catch (e: any) {
      return errResult(`expand failed: blob not found for ref ${argv.ref}: ${e?.message ?? e}`)
    }
    const totalChars = content.length
    if (argv.char_offset !== undefined || argv.char_limit !== undefined) {
      const start = Math.max(0, Math.floor(argv.char_offset ?? 0))
      const limit = Math.min(Math.max(1, Math.floor(argv.char_limit ?? DEFAULT_CHAR_LIMIT)), MAX_OUT_CHARS)
      if (start >= totalChars) return { content: `[END] char_offset ${start} >= total ${totalChars}` }
      const end = Math.min(totalChars, start + limit)
      let out = content.slice(start, end)
      if (end < totalChars) out += `\n[PARTIAL] showing chars ${start}-${end} of ${totalChars}; next char_offset=${end}`
      return { content: out }
    }
    const lines = content.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const totalLines = lines.length
    const offset = Math.max(1, Math.floor(argv.offset ?? 1))
    const limit = Math.max(1, Math.floor(argv.limit ?? DEFAULT_LIMIT))
    if (offset > totalLines && totalLines > 0) {
      return errResult(`expand failed: offset ${offset} exceeds total lines ${totalLines} (blob ${totalChars} chars)`)
    }
    const outLines: string[] = []
    let chars = 0
    let endLine = offset - 1
    const last = Math.min(totalLines, offset - 1 + limit)
    for (let i = offset - 1; i < last; i++) {
      const line = lines[i]
      if (chars + line.length + 1 > MAX_OUT_CHARS) {
        if (outLines.length === 0) {
          // 单行超过单页上限：按字符窗口返回，并告知下一次 char_offset
          let lineStart = 0
          for (let k = 0; k < i; k++) lineStart += lines[k].length + 1
          const end = Math.min(totalChars, lineStart + MAX_OUT_CHARS)
          let out = content.slice(lineStart, end)
          if (end < totalChars) out += `\n[PARTIAL] line ${i + 1} is too long; showing chars ${lineStart}-${end} of ${totalChars}. Next: expand({ref:"${argv.ref}", char_offset:${end}, char_limit:${DEFAULT_CHAR_LIMIT}})`
          return { content: out }
        }
        break
      }
      outLines.push(line)
      chars += line.length + 1
      endLine = i + 1
    }
    let out = outLines.join('\n')
    if (endLine < totalLines) out += `\n[PARTIAL] showing lines ${offset}-${endLine} of ${totalLines}; use offset=${endLine + 1} to continue.`
    return { content: out }
  },
}
