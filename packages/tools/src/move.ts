import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult } from './util.js'

type Args = z.infer<typeof ToolParams.Move>

export const moveTool: ToolDef = {
  name: 'Move',
  description:
    'Move/rename a file via the journalled fs service (pre-image recorded; exactly restorable through undo). Refuses to overwrite an existing destination.',
  params: ToolParams.Move,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.source), absPath(ctx, argv.destination)]
  },
  undoFor() {
    return { kind: 'restore', fidelity: 'exact' } as const
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const src = absPath(ctx, argv.source)
    const dst = absPath(ctx, argv.destination)
    return { kind: 'move-file', resourceKeys: [src, dst], summary: `移动文件 ${src} → ${dst}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const src = absPath(ctx, argv.source)
    const dst = absPath(ctx, argv.destination)
    if (src === dst) return errResult(`Move refused: source and destination are the same path: ${src}`)
    // 目标存在 → 报错（不覆盖）
    try {
      await fs.stat(dst)
      return errResult(`Move refused: destination already exists: ${dst}`)
    } catch {
      /* 不存在，符合预期 */
    }
    try {
      await ctx.services.fs.moveFile(src, dst)
      return { content: `Moved ${src} → ${dst}` }
    } catch (e: any) {
      return errResult(`Move failed (${src} → ${dst}): ${e?.message ?? e}`)
    }
  },
}
