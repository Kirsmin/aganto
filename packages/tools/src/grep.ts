import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, inlineOrBlob, runProc } from './util.js'

type Args = z.infer<typeof ToolParams.Grep>

const DEFAULT_HEAD_LIMIT = 100

// @vscode/ripgrep 的 rg 二进制靠 postinstall/平台包落盘；若不可用（如无网络导致下载失败），
// 降级为系统 grep -rnE 兼容路径：保持相同输出格式（file:line:content / 文件列表 / file:count）
// 与参数语义（-i、-A/-B/-C、glob→--include、退出码 1=无匹配良性）。
let rgPath: string | null = null
try {
  const req = createRequire(import.meta.url)
  const mod = req('@vscode/ripgrep')
  if (typeof mod?.rgPath === 'string' && fs.existsSync(mod.rgPath)) rgPath = mod.rgPath
} catch {
  rgPath = null
}
// 单二进制模式：host 从内嵌资产解出 rg 后经此注入（或 AGANTO_RG_PATH 环境变量）
if (process.env.AGANTO_RG_PATH && fs.existsSync(process.env.AGANTO_RG_PATH)) rgPath = process.env.AGANTO_RG_PATH
export function setRgPath(p: string | null) {
  if (p && fs.existsSync(p)) rgPath = p
}

export function grepBackend(): 'ripgrep' | 'system-grep' {
  return rgPath ? 'ripgrep' : 'system-grep'
}

/** 当前 rg 二进制路径（Glob 复用）；不可用返回 null */
export function rgBinary(): string | null {
  return rgPath
}

export const grepTool: ToolDef = {
  name: 'Grep',
  description:
    'Search file contents with a ripgrep regular expression. Returns matching lines with line numbers by default (output_mode: content), or file paths (files_with_matches) / per-file counts (count). Supports -i, -n, -A/-B/-C context, glob filtering and head_limit (default 100 lines). Exit code 1 (no matches) is a benign result, not an error.',
  params: ToolParams.Grep,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return [argv.path ? absPath(ctx, argv.path) : ctx.cwd]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const base = argv.path ? absPath(ctx, argv.path) : ctx.cwd
    return { kind: 'none', resourceKeys: [base], summary: `用正则 ${argv.pattern} 搜索内容` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const mode = argv.output_mode ?? 'content'
    const headLimit = argv.head_limit ?? DEFAULT_HEAD_LIMIT
    const target = argv.path ? absPath(ctx, argv.path) : undefined

    const cmd: string[] = []
    if (rgPath) {
      cmd.push(rgPath)
      if (mode === 'files_with_matches') cmd.push('-l')
      else if (mode === 'count') cmd.push('-c')
      else if (argv['-n'] !== false) cmd.push('-n') // content 模式默认开 -n
      if (argv['-i']) cmd.push('-i')
      if (argv['-A'] != null) cmd.push('-A', String(argv['-A']))
      if (argv['-B'] != null) cmd.push('-B', String(argv['-B']))
      if (argv['-C'] != null) cmd.push('-C', String(argv['-C']))
      if (argv.glob) cmd.push('--glob', argv.glob)
      cmd.push('-e', argv.pattern)
      if (target) cmd.push('--', target)
      // 无 path 时 rg 默认递归搜索 cwd
    } else {
      // 降级：系统 grep -r（ERE），语义对齐 rg 常用子集；排除依赖/元数据目录
      cmd.push('grep', '-rE', '--exclude-dir=node_modules', '--exclude-dir=.git', '--exclude-dir=dist', '--exclude-dir=.hg', '--exclude-dir=.svn')
      if (mode === 'files_with_matches') cmd.push('-l')
      else if (mode === 'count') cmd.push('-c')
      else cmd.push('-n')
      if (argv['-i']) cmd.push('-i')
      if (argv['-A'] != null) cmd.push('-A', String(argv['-A']))
      if (argv['-B'] != null) cmd.push('-B', String(argv['-B']))
      if (argv['-C'] != null) cmd.push('-C', String(argv['-C']))
      if (argv.glob) cmd.push(`--include=${argv.glob}`)
      cmd.push('-e', argv.pattern)
      cmd.push('--', target ?? '.')
    }

    const timeoutMs = ctx.deadlineMs > 0 ? ctx.deadlineMs : 120_000
    let r: Awaited<ReturnType<typeof runProc>>
    try {
      r = await runProc(cmd, ctx.cwd, timeoutMs, ctx.signal)
    } catch (e: any) {
      return errResult(`Grep failed to start (${grepBackend()}): ${e?.message ?? e}`)
    }
    if (r.timedOut) return errResult(`Grep timed out after ${timeoutMs}ms`)
    if (ctx.signal.aborted) return errResult('Grep aborted')

    // 退出码 1 = 无匹配（良性，非错误）；>=2 = 真错误（如非法正则）
    if (r.exitCode === 1 || (r.exitCode === 0 && r.stdout.trim() === '')) {
      return { content: 'no matches' }
    }
    if (r.exitCode !== 0) {
      return errResult(`Grep failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`)
    }

    const allLines = r.stdout.replace(/\n$/, '').split('\n')
    let body = allLines
    let suppressed = 0
    if (headLimit > 0 && allLines.length > headLimit) {
      body = allLines.slice(0, headLimit)
      suppressed = allLines.length - headLimit
    }
    let content = body.join('\n')
    if (suppressed > 0) {
      content += `\n[${suppressed} more output lines suppressed by head_limit=${headLimit}]`
    }
    return { content: await inlineOrBlob(content, ctx.services.blobPut) }
  },
}
