import * as path from 'node:path'
import { ToolParams, TOOL_VERSION, validateGitOp, GIT_READONLY_OPS, GIT_DESTRUCTIVE_OPS, GIT_NETWORK_OPS } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, inlineOrBlob, runProc } from './util.js'

type Args = z.infer<typeof ToolParams.git>

export const gitTool: ToolDef = {
  name: 'git',
  description:
    'Run safe git operations (status/diff/log/show/add/commit/branch/switch/stash/blame/restore/push) against the session cwd repository via the git CLI. Dangerous operations (push --force, reset --hard, rebase, ...) have no op and are unreachable. switch refuses a dirty working tree (pass create:true to create-and-switch a new branch). commit supports amend:true. push (never forced) goes to origin by default and requires approval. restore discards working-tree changes and requires approval.',
  params: ToolParams.git,
  version: TOOL_VERSION,
  // readonly 是静态属性；只读 op 由 readonlyFor 按参数表达
  readonly: false,
  readonlyFor(argv: Args) {
    return GIT_READONLY_OPS.has(argv.op)
  },
  destructiveFor(argv: Args) {
    return GIT_DESTRUCTIVE_OPS.has(argv.op)
  },
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    const paths = (argv.paths ?? []).map((p) => absPath(ctx, p))
    if (paths.length) return paths
    const gitDir = path.join(ctx.cwd, '.git')
    return GIT_READONLY_OPS.has(argv.op) ? [gitDir] : [gitDir, ctx.cwd]
  },
  intentFor(argv: Args, ctx: ToolContext) {
    return {
      kind: GIT_NETWORK_OPS.has(argv.op) ? 'network' : 'git',
      resourceKeys: gitTool.resourceKeys(argv, ctx),
      summary: `执行 git ${argv.op}${argv.ref ? ` ${argv.ref}` : ''}${argv.paths?.length ? `（${argv.paths.length} 个路径）` : ''}`,
    }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const v = validateGitOp(argv)
    if (!v.ok) {
      return errResult(`Invalid git ${argv.op}: ${v.repair}`)
    }
    const paths = (argv.paths ?? []).map((p) => absPath(ctx, p))
    const timeoutMs = ctx.deadlineMs > 0 ? ctx.deadlineMs : 120_000

    let args: string[]
    switch (argv.op) {
      case 'status':
        args = ['status', '--porcelain=v1', '-b', ...(paths.length ? ['--', ...paths] : [])]
        break
      case 'diff':
        // 默认完整 diff；staged → --cached
        args = ['diff', ...(argv.staged ? ['--cached'] : []), ...(paths.length ? ['--', ...paths] : [])]
        break
      case 'log':
        args = [
          'log',
          '--oneline',
          '-n',
          String(argv.limit ?? 20),
          ...(argv.ref ? [argv.ref] : []),
          ...(paths.length ? ['--', ...paths] : []),
        ]
        break
      case 'show':
        args = ['show', argv.ref ?? 'HEAD', ...(paths.length ? ['--', ...paths] : [])]
        break
      case 'add':
        args = paths.length ? ['add', '--', ...paths] : ['add', '-A']
        break
      case 'commit':
        args = ['commit', ...(argv.amend ? ['--amend'] : []), ...(argv.message ? ['-m', argv.message] : ['--no-edit'])]
        break
      case 'branch':
        // 无 name = 列出；有 name = 创建
        args = argv.name ? ['branch', argv.name] : ['branch', ...(argv.all ? ['-a'] : [])]
        break
      case 'switch': {
        if (argv.create) {
          args = ['switch', '-c', argv.name ?? argv.ref!]
          break
        }
        // 工作区脏 → 拒绝（脏树上切分支可能丢改动）
        const st = await runProc(['git', 'status', '--porcelain'], ctx.cwd, timeoutMs, ctx.signal)
        if (st.exitCode !== 0) {
          return errResult(`git switch failed: cannot inspect working tree:\n${(st.stderr || st.stdout).trim()}`)
        }
        if (st.stdout.trim().length > 0) {
          return errResult(
            'git switch refused: working tree has uncommitted changes. Commit them (git commit) or stash (git stash) before switching branches.\nDirty entries:\n' +
              st.stdout.trim(),
          )
        }
        args = ['switch', argv.name ?? argv.ref!]
        break
      }
      case 'stash':
        // 无参 push；ref==='pop' 时 pop
        args = argv.ref === 'pop' ? ['stash', 'pop'] : ['stash', 'push']
        break
      case 'blame':
        args = ['blame', ...(paths.length ? ['--', paths[0]] : [])]
        break
      case 'restore':
        args = ['restore', ...(argv.staged ? ['--staged'] : []), '--', ...paths]
        break
      case 'push':
        // 永不 force；默认 origin + 当前分支
        args = ['push', argv.remote ?? 'origin', ...(argv.ref ? [argv.ref] : [])]
        break
      default:
        return errResult(`Unsupported git op: ${(argv as any).op}`)
    }

    const r = await runProc(['git', ...args], ctx.cwd, timeoutMs, ctx.signal)
    if (r.timedOut) return errResult(`git ${argv.op} timed out after ${timeoutMs}ms`)
    if (ctx.signal.aborted) return errResult(`git ${argv.op} aborted`)
    if (r.exitCode !== 0) {
      return errResult(
        `git ${argv.op} failed (exit ${r.exitCode}):\n${(r.stderr || r.stdout).trim()}`,
      )
    }
    const out = (r.stdout + (r.stderr ? (r.stdout && !r.stdout.endsWith('\n') ? '\n' : '') + r.stderr : '')).trimEnd()
    const content = out.length ? out : `git ${argv.op} completed (no output)`
    return { content: await inlineOrBlob(content, ctx.services.blobPut) }
  },
}