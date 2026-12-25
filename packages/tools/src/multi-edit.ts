import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, findAllOccurrences, lineOfIndex } from './util.js'

type Args = z.infer<typeof ToolParams.MultiEdit>

export const multiEditTool: ToolDef = {
  name: 'MultiEdit',
  description:
    'Apply multiple literal text replacements to one existing UTF-8 file in a single atomic write. Requires the file to have been Read first in this session. Edits are applied sequentially (each sees the result of the previous one); every old_string must match exactly once unless replace_all is true. All matches are validated before anything is written — on any failure nothing changes.',
  params: ToolParams.MultiEdit,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.file_path)]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const p = absPath(ctx, argv.file_path)
    return { kind: 'write-file', resourceKeys: [p], summary: `编辑文件 ${p}（${argv.edits.length} 处替换）` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const p = absPath(ctx, argv.file_path)
    if (!ctx.services.hasRead(p)) {
      return errResult(`MultiEdit refused: ${p} has not been read in this session. You must use the Read tool on this file first before editing it.`)
    }
    let content: string
    try {
      content = await fs.readFile(p, 'utf8')
    } catch {
      return errResult(`MultiEdit failed: file not found: ${p}. Use Write to create a new file.`)
    }
    let cur = content
    let total = 0
    for (let i = 0; i < argv.edits.length; i++) {
      const e = argv.edits[i]
      if (e.old_string === e.new_string) {
        return errResult(`MultiEdit refused: edit #${i + 1} old_string and new_string are identical; nothing would change. No edits were applied.`)
      }
      const matches = findAllOccurrences(cur, e.old_string)
      if (matches.length === 0) {
        return errResult(`MultiEdit failed: edit #${i + 1} old_string not found in ${p} (0 matches, after applying earlier edits). It must match exactly, including whitespace. No edits were applied.`)
      }
      if (matches.length > 1 && !e.replace_all) {
        const lines = matches.map((idx) => lineOfIndex(cur, idx))
        return errResult(`MultiEdit failed: edit #${i + 1} old_string matches ${matches.length} times (lines: ${lines.join(', ')}). Add more context or pass replace_all:true. No edits were applied.`)
      }
      cur = e.replace_all ? cur.split(e.old_string).join(e.new_string) : cur.replace(e.old_string, e.new_string)
      total += matches.length
    }
    await ctx.services.fs.writeFile(p, cur)
    ctx.services.markRead(p)
    return { content: `Applied ${argv.edits.length} edits (${total} replacements) to ${p}` }
  },
}