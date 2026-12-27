import * as fs from 'node:fs/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, findAllOccurrences, lineOfIndex, contentHash } from './util.js'
import { decodeTextBytes, materializeContent } from './text-codec.js'

type Args = z.infer<typeof ToolParams.Edit>

export function editContextHints(ctx: ToolContext, filePath: string): string {
  const hasWrite = ctx.enabledTools ? ctx.enabledTools.includes('Write') : true
  const createHint = hasWrite ? `如需新建文件请用 Write：${filePath}` : `如需新建文件请用 Bash（当前会话未启用 Write 工具）：${filePath}`
  return createHint
}

export function normalizeEditNeedle(s: string, lineEnding: 'lf' | 'crlf' | 'mixed'): string {
  return lineEnding === 'crlf' ? s.replaceAll('\r\n', '\n') : s
}

export function findMatchesWithMixedFallback(content: string, needle: string, lineEnding: string): { needle: string; matches: number[] } {
  const matches = findAllOccurrences(content, needle)
  if (matches.length === 0 && lineEnding === 'mixed' && needle.includes('\\r')) {
    const unescaped = needle.replaceAll('\\r', '\r')
    const m2 = findAllOccurrences(content, unescaped)
    if (m2.length > 0) return { needle: unescaped, matches: m2 }
  }
  return { needle, matches }
}

export const editTool: ToolDef = {
  name: 'Edit',
  description:
    'Edit an existing text file by exact literal replacement. Requires the file to have been Read first in this session. Drop the line-number prefix and arrow; match only file content. Use LF for pure CRLF files (written back as CRLF). old_string must be non-empty and match exactly once unless replace_all is true; ambiguous matches report candidate line numbers.',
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
    if (!argv.old_string) return errResult('old_string 不能为空。')
    if (argv.old_string === argv.new_string) {
      return errResult('old_string 与 new_string 完全相同，内容不会变化。')
    }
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
    let needle = normalizeEditNeedle(argv.old_string, fmt.lineEnding)
    const found = findMatchesWithMixedFallback(fmt.viewText, needle, fmt.lineEnding)
    needle = found.needle
    const matches = found.matches
    if (matches.length === 0) {
      return errResult(`在 ${p} 中未找到 old_string（0 处匹配），请精确匹配空白与缩进（文件内容可能已变化，可先重新 Read）。`)
    }
    if (matches.length > 1 && !argv.replace_all) {
      const lines = matches.map((i) => lineOfIndex(fmt.viewText, i))
      return errResult(`old_string 在 ${p} 中匹配到 ${matches.length} 处（行号：${lines.join(', ')}），请补充上下文使其唯一，或传 replace_all:true。`)
    }
    const repl = normalizeEditNeedle(argv.new_string, fmt.lineEnding)
    const updatedView = argv.replace_all
      ? fmt.viewText.split(needle).join(repl)
      : (() => { const idx = fmt.viewText.indexOf(needle); return fmt.viewText.slice(0, idx) + repl + fmt.viewText.slice(idx + needle.length) })()
    const mat = materializeContent(updatedView, fmt)
    await ctx.services.fs.writeFile(p, mat.content, { encoding: fmt.writeEncoding })
    ctx.services.markRead(p, contentHash(mat.rawText))
    const n = matches.length
    return { content: `已编辑 ${p}（替换 ${n} 处）` }
  },
}
