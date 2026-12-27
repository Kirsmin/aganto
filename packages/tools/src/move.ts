import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult } from './util.js'

type Args = z.infer<typeof ToolParams.Move>

export const moveTool: ToolDef = {
  name: 'Move',
  description:
    'Move/rename a file via the journalled fs service (pre-image recorded for diff/audit). Refuses to overwrite an existing destination.',
  params: ToolParams.Move,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.source), absPath(ctx, argv.destination)]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const src = absPath(ctx, argv.source)
    const dst = absPath(ctx, argv.destination)
    return { kind: 'move-file', resourceKeys: [src, dst], summary: `移动文件 ${src} → ${dst}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const src = absPath(ctx, argv.source)
    const dst = absPath(ctx, argv.destination)
    if (src === dst) return errResult(`源路径与目标路径相同，无需移动：${src}`)
    // 目标存在 → 报错（不覆盖）
    try {
      await fs.stat(dst)
      return errResult(`目标已存在，拒绝覆盖：${dst}`)
    } catch {
      /* 不存在，符合预期 */
    }
    try {
      await ctx.services.fs.moveFile(src, dst)
      return { content: `已移动 ${src} → ${dst}` }
    } catch (e: any) {
      return errResult(`移动失败（${src} → ${dst}）：${e?.message ?? e}`)
    }
  },
}
