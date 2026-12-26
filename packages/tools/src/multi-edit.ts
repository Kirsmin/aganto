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
      return errResult(`MultiEdit failed: file not found or unreadable: ${p}. ${editContextHints(ctx, p)}.`)
    }
    const dec = decodeTextBytes(new Uint8Array(buf))
    if (!dec.ok) return errResult(`MultiEdit failed on ${p}: ${dec.error}`)
    const fmt = dec.fmt
    if (!ctx.services.hasRead(p, contentHash(fmt.rawText))) {
      return errResult(`MultiEdit refused: ${p} has not been read in this session, or it changed since the last Read. Use the Read tool on this file first (again) before editing it.`)
    }
    let cur = fmt.viewText
    let total = 0
    for (let i = 0; i < argv.edits.length; i++) {
      const e = argv.edits[i]
      if (!e.old_string) return errResult(`MultiEdit refused: edit #${i + 1} old_string must not be empty. No edits were applied.`)
      if (e.old_string === e.new_string) {
        return errResult(`MultiEdit refused: edit #${i + 1} old_string and new_string are identical; nothing would change. No edits were applied.`)
      }
      const needleNorm = normalizeEditNeedle(e.old_string, fmt.lineEnding)
      const found = findMatchesWithMixedFallback(cur, needleNorm, fmt.lineEnding)
      const needle = found.needle
      const matches = found.matches
      if (matches.length === 0) {
        return errResult(`MultiEdit failed: edit #${i + 1} old_string not found in ${p} (0 matches, after applying earlier edits). It must match exactly, including whitespace. No edits were applied.`)
      }
      if (matches.length > 1 && !e.replace_all) {
        const lines = matches.map((idx) => lineOfIndex(cur, idx))
        return errResult(`MultiEdit failed: edit #${i + 1} old_string matches ${matches.length} times (lines: ${lines.join(', ')}). Add more context or pass replace_all:true. No edits were applied.`)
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
    return { content: `Applied ${argv.edits.length} edits (${total} replacements) to ${p}` }
  },
}
