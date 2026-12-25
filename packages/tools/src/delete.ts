import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult } from './util.js'

type Args = z.infer<typeof ToolParams.Delete>

export const deleteTool: ToolDef = {
  name: 'Delete',
  description:
    'Delete a file permanently (the pre-image is journalled for diff/audit only). Destructive: requires user approval in auto mode.',
  params: ToolParams.Delete,
  version: TOOL_VERSION,
  readonly: false,
  destructiveFor() {
    return true
  },
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.file_path)]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const p = absPath(ctx, argv.file_path)
    return { kind: 'delete-file', resourceKeys: [p], summary: `删除文件 ${p}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const p = absPath(ctx, argv.file_path)
    try {
      const meta = await ctx.services.fs.deleteFile(p)
      return { content: meta.existed ? `Deleted ${p}` : `Deleted ${p} (file did not exist)` }
    } catch (e: any) {
      return errResult(`Delete failed for ${p}: ${e?.message ?? e}`)
    }
  },
}
