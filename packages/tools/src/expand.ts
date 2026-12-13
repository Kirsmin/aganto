import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.expand>

const DEFAULT_LIMIT = 2000

export const expandTool: ToolDef = {
  name: 'expand',
  description:
    'Expand a blob reference (from a truncated tool result) and return its content sliced by lines: offset (1-based, default 1) and limit (default 2000 lines).',
  params: ToolParams.expand,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    // blob ref 不是文件系统路径，无资源键
    return []
  },
  undoFor() {
    return { kind: 'none', reason: '只读' } as const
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
    const lines = content.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const total = lines.length
    const offset = Math.max(1, argv.offset ?? 1)
    const limit = argv.limit ?? DEFAULT_LIMIT
    const slice = lines.slice(offset - 1, offset - 1 + limit)
    let out = slice.join('\n')
    const shownEnd = offset - 1 + slice.length
    if (shownEnd < total) {
      out += `\n[PARTIAL] showing lines ${offset}-${shownEnd} of ${total}; use offset=${shownEnd + 1} to continue.`
    }
    return { content: out }
  },
}
