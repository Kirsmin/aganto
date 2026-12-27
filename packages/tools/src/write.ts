import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, contentHash } from './util.js'

type Args = z.infer<typeof ToolParams.Write>

export const writeTool: ToolDef = {
  name: 'Write',
  description:
    'Create or fully replace a UTF-8 text file. Parent directories are created automatically; the actual write goes through the journalled atomic-write service (temp + fsync + rename).',
  params: ToolParams.Write,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [absPath(ctx, argv.file_path)]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const p = absPath(ctx, argv.file_path)
    return { kind: 'write-file', resourceKeys: [p], summary: `写入文件 ${p}（${Buffer.byteLength(argv.content)} 字节）` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const p = absPath(ctx, argv.file_path)
    // 覆盖已存在文件前必须 Read（与系统提示词一致；新建文件不受限）
    let existing: string | null = null
    try { existing = await fs.readFile(p, 'utf8') } catch { existing = null }
    if (existing !== null && !ctx.services.hasRead(p, contentHash(existing))) {
      return errResult(`已拒绝写入：${p} 已存在，但本会话尚未用 Read 读取（或读取后已被修改），请先 Read 再覆盖。`)
    }
    // 自动建父目录；原子写由 services.fs.writeFile 负责
    try {
      await fs.mkdir(path.dirname(p), { recursive: true })
    } catch (e: any) {
      return errResult(`创建父目录失败（${p}）：${e?.message ?? e}`)
    }
    try {
      await ctx.services.fs.writeFile(p, argv.content)
    } catch (e: any) {
      return errResult(`写入失败（${p}）：${e?.message ?? e}`)
    }
    ctx.services.markRead(p, contentHash(argv.content))
    return { content: `已写入 ${p}（${Buffer.byteLength(argv.content)} 字节）` }
  },
}
