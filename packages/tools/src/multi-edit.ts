import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolResultValue } from './types.js'
import { absPath, errResult, lineOfIndex, contentHash } from './util.js'
import { decodeTextBytes, materializeContent } from './text-codec.js'
import { editContextHints, normalizeEditNeedle, findMatchesWithMixedFallback } from './edit.js'

type Args = z.infer<typeof ToolParams.MultiEdit>

export const multiEditTool: ToolDef = {
  name: 'MultiEdit',
  description:
    'Apply multiple literal text replacements to one existing text file in a single atomic write. Requires the file to have been Read first in this session. Use LF for pure CRLF files. Edits are applied sequentially; every non-empty old_string must match exactly once unless replace_all is true. All matches are validated before anything is written — on any failure nothing changes.',
  params: ToolParams.MultiEdit,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx) {
    return [absPath(ctx, argv.file_path)]
  },
  intentFor(argv: Args, ctx) {
    const p = absPath(ctx, argv.file_path)
    return { kind: 'write-file', resourceKeys: [p], summary: `编辑文件 ${p}（${argv.edits.length} 处替换）` }
  },
  async execute(argv: Args, ctx): Promise<ToolResultValue> {
    const p = absPath(ctx, argv.file_path)
    let buf: Buffer
    try {
      buf = await fs.readFile(p)
    } catch {
      return errResult(`文件不存在或不可读：${p}。${editContextHints(ctx, p)}`)
    }
    const dec = decodeTextBytes(new Uint8Array(buf))
    if (!dec.ok) return errResult(`${p}：${dec.error}`)
    const fmt = dec.fmt
    if (!ctx.services.hasRead(p, contentHash(fmt.rawText))) {
      return errResult(`已拒绝编辑：本会话尚未用 Read 读取 ${p}（或读取后文件已被修改），请先 Read 该文件再编辑。`)
    }
    let cur = fmt.viewText
    let total = 0
    for (let i = 0; i < argv.edits.length; i++) {
      const e = argv.edits[i]
      if (!e.old_string) return errResult(`第 ${i + 1} 处编辑的 old_string 为空，未写入任何修改。`)
      if (e.old_string === e.new_string) {
        return errResult(`第 ${i + 1} 处编辑的 old_string 与 new_string 完全相同，未写入任何修改。`)
      }
      const needleNorm = normalizeEditNeedle(e.old_string, fmt.lineEnding)
      const found = findMatchesWithMixedFallback(cur, needleNorm, fmt.lineEnding)
      const needle = found.needle
      const matches = found.matches
      if (matches.length === 0) {
        return errResult(`第 ${i + 1} 处编辑的 old_string 在 ${p} 中未找到（0 处匹配，基于前序编辑后的内容），未写入任何修改。`)
      }
      if (matches.length > 1 && !e.replace_all) {
        const lines = matches.map((idx) => lineOfIndex(cur, idx))
        return errResult(`第 ${i + 1} 处编辑的 old_string 匹配 ${matches.length} 次（行号：${lines.join(', ')}），请补充上下文或传 replace_all:true；未写入任何修改。`)
      }
      const repl = normalizeEditNeedle(e.new_string, fmt.lineEnding)
      cur = e.replace_all
        ? cur.split(needle).join(repl)
        : (() => { const idx = cur.indexOf(needle); return cur.slice(0, idx) + repl + cur.slice(idx + needle.length) })()
      total += matches.length
    }
    const mat = materializeContent(cur, fmt)
    await ctx.services.fs.writeFile(p, mat.content, { encoding: fmt.writeEncoding })
    ctx.services.markRead(p, contentHash(mat.rawText))
    return { content: `已编辑 ${p}（${argv.edits.length} 处修改，共替换 ${total} 处）` }
  },
}
