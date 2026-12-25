import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, findAllOccurrences, lineOfIndex, contentHash } from './util.js'

type Args = z.infer<typeof ToolParams.Edit>

export const editTool: ToolDef = {
  name: 'Edit',
  description:
    'Edit an existing UTF-8 text file by replacing literal text. Requires the file to have been Read first in this session. old_string must match exactly once unless replace_all is true; ambiguous matches report the line number of every occurrence.',
  params: ToolParams.Edit,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.file_path)]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const p = absPath(ctx, argv.file_path)
    return {
      kind: 'write-file',
      resourceKeys: [p],
      summary: `编辑文件 ${p}（${argv.replace_all ? '全部' : '精确唯一'}替换）`,
    }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const p = absPath(ctx, argv.file_path)
    if (argv.old_string === argv.new_string) {
      return errResult('Edit refused: old_string and new_string are identical; nothing would change.')
    }
    let content: string
    try {
      content = await fs.readFile(p, 'utf8')
    } catch {
      return errResult(`Edit failed: file not found: ${p}. Use Write to create a new file.`)
    }
    // Edit 先 Read（session 内门控）+ 新鲜度校验：文件在 Read 后被外部改动则要求重新 Read
    if (!ctx.services.hasRead(p, contentHash(content))) {
      return errResult(
        `Edit refused: ${p} has not been read in this session, or it changed since the last Read. Use the Read tool on this file first (again) before editing it.`,
      )
    }
    const matches = findAllOccurrences(content, argv.old_string)
    if (matches.length === 0) {
      return errResult(
        `Edit failed: old_string not found in ${p} (0 matches). It must match exactly, including whitespace and indentation.`,
      )
    }
    if (matches.length > 1 && !argv.replace_all) {
      const lines = matches.map((i) => lineOfIndex(content, i))
      return errResult(
        `Edit failed: old_string matches ${matches.length} times in ${p} (lines: ${lines.join(', ')}). Add more surrounding context to make it unique, or pass replace_all:true.`,
      )
    }
    // 用切片拼接而不是 String.replace：避免 new_string 里的 $& / $' / $` / $$ 被当成替换模式展开
    const updated = argv.replace_all
      ? content.split(argv.old_string).join(argv.new_string)
      : (() => { const idx = content.indexOf(argv.old_string); return content.slice(0, idx) + argv.new_string + content.slice(idx + argv.old_string.length) })()
    await ctx.services.fs.writeFile(p, updated)
    ctx.services.markRead(p, contentHash(updated)) // 内容已变化，刷新读取状态与 hash
    const n = matches.length
    return { content: `Edited ${p} (${n} replacement${n > 1 ? 's' : ''})` }
  },
}
