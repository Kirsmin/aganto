import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, runProc } from './util.js'
import { rgBinary } from './grep.js'

type Args = z.infer<typeof ToolParams.Glob>

const DEFAULT_LIMIT = 100
const TIMEOUT_MS = 30_000
const COLLECT_CAP = 50_000 // 内存保护：最多收集的匹配数

export const globTool: ToolDef = {
  name: 'Glob',
  description:
    'Find files whose paths match a glob pattern (e.g. "**/*.ts"), relative to the session cwd or the optional path directory. Returns up to `limit` (default 100) relative paths, newest first by modification time. Respects .gitignore when ripgrep is available; node_modules and .git are always ignored. Scan times out after 30s.',
  params: ToolParams.Glob,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [argv.path ? absPath(ctx, argv.path) : ctx.cwd]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const base = argv.path ? absPath(ctx, argv.path) : ctx.cwd
    return { kind: 'none', resourceKeys: [base], summary: `按模式 ${argv.pattern} 查找文件名` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const cwd = argv.path ? absPath(ctx, argv.path) : ctx.cwd
    const limit = argv.limit ?? DEFAULT_LIMIT
    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(cwd)
    } catch {
      return errResult(`Glob failed: directory not found: ${cwd}`)
    }
    if (!stat.isDirectory()) return errResult(`Glob failed: not a directory: ${cwd}`)

    const matches: string[] = []
    let timedOut = false
    const rg = rgBinary()
    if (rg) {
      // rg --files：遵守 .gitignore，隐藏文件包含但排除 .git/node_modules
      const r = await runProc(
        [rg, '--files', '--hidden', '--glob', '!.git', '--glob', '!node_modules', '--glob', argv.pattern, '.'],
        cwd, TIMEOUT_MS, ctx.signal,
      ).catch((e: any) => ({ exitCode: 2, stdout: '', stderr: String(e?.message ?? e), timedOut: false }))
      timedOut = r.timedOut
      if (r.exitCode >= 2) return errResult(`Glob failed for pattern "${argv.pattern}": ${r.stderr.trim()}`)
      for (const line of r.stdout.split('\n')) {
        if (!line) continue
        matches.push(line.replace(/^\.\//, ''))
        if (matches.length >= COLLECT_CAP) break
      }
    } else {
      const glob = new Bun.Glob(argv.pattern)
      const started = Date.now()
      const iter = glob.scan({ cwd, dot: true, onlyFiles: true, absolute: false })
      try {
        for await (const rel of iter) {
          if (Date.now() - started > TIMEOUT_MS) {
            timedOut = true
            break
          }
          const segs = rel.split('/')
          if (segs.some((s) => s === 'node_modules' || s === '.git')) continue
          matches.push(rel)
          if (matches.length >= COLLECT_CAP) break
        }
      } catch (e: any) {
        return errResult(`Glob failed for pattern "${argv.pattern}": ${e?.message ?? e}`)
      } finally {
        try {
          await iter.return?.()
        } catch {
          /* ignore */
        }
      }
    }

    // 按 mtime 排序（新→旧），同 mtime 按路径字典序保证稳定
    const withMtime = await Promise.all(
      matches.map(async (rel) => {
        try {
          const st = await fs.stat(path.join(cwd, rel))
          return { rel, m: st.mtimeMs }
        } catch {
          return { rel, m: 0 }
        }
      }),
    )
    withMtime.sort((a, b) => b.m - a.m || a.rel.localeCompare(b.rel))
    const shown = withMtime.slice(0, limit)
    if (shown.length === 0) {
      return {
        content:
          `No files matched pattern "${argv.pattern}" under ${cwd}.` +
          (timedOut ? ' (scan timed out after 30s)' : ''),
      }
    }
    let out = shown.map((x) => x.rel).join('\n')
    const notes: string[] = []
    if (withMtime.length > shown.length) {
      notes.push(
        `${withMtime.length - shown.length} more matches not shown (limit=${limit}; results ordered by mtime, newest first)`,
      )
    }
    if (timedOut) notes.push('scan timed out after 30s; results may be incomplete')
    if (notes.length) out += `\n[${notes.join('; ')}]`
    return { content: out }
  },
}