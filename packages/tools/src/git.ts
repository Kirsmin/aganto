import * as path from 'node:path'
import { ToolParams, TOOL_VERSION, validateGitOp, GIT_UNDO } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, inlineOrBlob, runProc } from './util.js'

type Args = z.infer<typeof ToolParams.git>

const isReadonly = (op: string) => GIT_UNDO[op] === 'readonly'

/** undo 能力映射（GIT_UNDO → UndoCapability） */
export function undoForGitOp(op: string) {
  switch (GIT_UNDO[op]) {
    case 'readonly':
      return { kind: 'none', reason: '只读' } as const
    case 'restore':
      return { kind: 'restore', fidelity: 'exact' } as const
    case 'compensate':
      return { kind: 'compensate', fidelity: 'semantic', requiresConfirm: true } as const
    case 'none':
    default:
      return { kind: 'none', reason: 'git restore 丢弃工作区改动不可逆' } as const
  }
}

export const gitTool: ToolDef = {
  name: 'git',
  description:
    'Run safe git operations (status/diff/log/show/add/commit/branch/switch/stash/blame/restore) against the session cwd repository via the git CLI. Dangerous operations (push --force, reset --hard, rebase, ...) have no op and are unreachable. switch is refused when the working tree is dirty; restore is irreversible by design.',
  params: ToolParams.git,
  version: TOOL_VERSION,
  // GIT_FORBIDDEN 特性无对应 op，天然不可达。
  // readonly 是静态属性、无法按 op 变化，故为 false；
  // 只读 op 由 undoFor 返回 {kind:'none', reason:'只读'} 表达，host 据此免审。
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    const paths = (argv.paths ?? []).map((p) => absPath(ctx, p))
    if (paths.length) return paths
    const gitDir = path.join(ctx.cwd, '.git')
    // 无 paths 的写 op → git 目录 + unknown（副作用不可静态分析）
    return isReadonly(argv.op) ? [gitDir] : [gitDir, 'unknown']
  },
  undoFor(argv: Args) {
    return undoForGitOp(argv.op)
  },
  intentFor(argv: Args, ctx: ToolContext) {
    return {
      kind: 'git',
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
        args = ['commit', '-m', argv.message!]
        break
      case 'branch':
        // 无 name = 列出；有 name = 创建
        args = argv.name ? ['branch', argv.name] : ['branch', ...(argv.all ? ['-a'] : [])]
        break
      case 'switch': {
        // 工作区脏 → 拒绝（switch 是 compensate 级操作，脏树上切分支可能丢改动）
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
    const out = r.stdout.trimEnd()
    const content = out.length ? out : `git ${argv.op} completed (no output)`
    return { content: await inlineOrBlob(content, ctx.services.blobPut) }
  },
}
