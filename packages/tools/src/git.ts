import * as path from 'node:path'
import { ToolParams, TOOL_VERSION, validateGitOp, GIT_READONLY_OPS, GIT_DESTRUCTIVE_OPS, GIT_NETWORK_OPS } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { absPath, errResult, inlineOrBlob, runProc } from './util.js'

type Args = z.infer<typeof ToolParams.git>

/** buildGitArgs 结果：ok=true 时 args 为可直接 spawn 的 git 参数（不含 'git'） */
export type GitArgResult = { ok: true; args: string[] } | { ok: false; error: string }

/** push 远端：只允许已配置 remote 的短名，禁止 URL / 路径 / flag（阻断向外服端点推送） */
export const GIT_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** push refspec：只允许分支/tag/refs 名；'+' 开头=强制更新、含 ':'=refspec（可删远端分支），均被拒绝 */
export const GIT_PUSH_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/**
 * 纯函数：把 argv 编译成 git 参数数组，并做注入校验。
 * 抽出以便单测（execute 必须调用它）。所有传给 git 的字符串参数都不得以 '-' 开头，
 * 且路径统一放在 `--` 之后，避免被解析为选项。
 */
export function buildGitArgs(argv: Args, paths: string[] = argv.paths ?? []): GitArgResult {
  const op = argv.op
  const fail = (error: string): GitArgResult => ({ ok: false, error })
  const ok = (args: string[]): GitArgResult => ({ ok: true, args })

  const safe = (kind: string, value: string | undefined, re?: RegExp): string | null => {
    if (value === undefined) return null
    if (value === '') return `git ${op}：${kind} 不能为空`
    if (value.startsWith('-')) {
      return `git ${op}：${kind} 不能以 "-" 开头（禁止选项注入）：${JSON.stringify(value)}`
    }
    if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
      return `git ${op}：${kind} 不能包含空白或控制字符：${JSON.stringify(value)}`
    }
    if (re && !re.test(value)) {
      return `git ${op}：${kind} 格式非法，须匹配 ${re}（不允许 ":"、"+"、前导 "-" 和空格）：${JSON.stringify(value)}`
    }
    return null
  }

  const badPaths = paths.filter((p) => p === '' || p.startsWith('-'))
  if (badPaths.length) return fail(`git ${op}：路径不能为空或以 "-" 开头：${JSON.stringify(badPaths[0])}`)
  const withDash = (extra: string[]): string[] => (paths.length ? [...extra, '--', ...paths] : extra)

  switch (op) {
    case 'status':
      return ok(withDash(['status', '--porcelain=v1', '-b']))
    case 'diff':
      // 默认完整 diff；staged → --cached
      return ok(withDash(['diff', ...(argv.staged ? ['--cached'] : [])]))
    case 'log': {
      const e = safe('ref', argv.ref)
      if (e) return fail(e)
      const limit = Math.max(1, Math.floor(argv.limit ?? 20))
      return ok(withDash(['log', '--oneline', '-n', String(limit), ...(argv.ref ? [argv.ref] : [])]))
    }
    case 'show': {
      const ref = argv.ref ?? 'HEAD'
      const e = safe('ref', ref)
      if (e) return fail(e)
      return ok(withDash(['show', ref]))
    }
    case 'ls-remote': {
      const remote = argv.remote ?? 'origin'
      const eRemote = safe('remote', remote, GIT_REMOTE_RE)
      if (eRemote) return fail(eRemote)
      const eRef = safe('ref', argv.ref)
      if (eRef) return fail(eRef)
      // `--` 必须在 <repository> 之前，隔开仓库名与可选 refs 过滤 pattern（如 refs/tags/*）
      return ok(['ls-remote', '--', remote, ...(argv.ref ? [argv.ref] : [])])
    }
    case 'add':
      // 永远带 -- ；无 paths 时 all:true → -A
      return paths.length ? ok(['add', '--', ...paths]) : ok(['add', '-A'])
    case 'commit': {
      // paths 生效：git commit -m msg -- <paths> 只提交这些路径
      return ok(withDash([
        'commit',
        ...(argv.amend ? ['--amend'] : []),
        ...(argv.message ? ['-m', argv.message] : ['--no-edit']),
      ]))
    }
    case 'branch': {
      // 无 name = 列出；有 name = 创建
      const e = safe('name', argv.name)
      if (e) return fail(e)
      return ok(argv.name ? ['branch', argv.name] : ['branch', ...(argv.all ? ['-a'] : [])])
    }
    case 'switch': {
      const target = argv.name ?? argv.ref
      const e = safe('name', target)
      if (e) return fail(e)
      // create:true 走 `git switch -c`：即使工作区脏也不会丢改动（改动随分支带过去），
      // 所以不做脏树检测；非 create 的切换由 execute 先跑脏树检测再执行。
      return ok(argv.create ? ['switch', '-c', target!] : ['switch', target!])
    }
    case 'stash': {
      if (argv.ref === 'pop') return ok(['stash', 'pop'])
      // ref 只用于判断 pop，其它值不进 argv；paths 可选 → 限定范围
      return paths.length ? ok(['stash', 'push', '--', ...paths]) : ok(['stash', 'push'])
    }
    case 'blame': {
      if (!paths.length) return fail('git blame：至少需要一个文件路径')
      return ok(['blame', '--', paths[0]])
    }
    case 'restore': {
      if (!paths.length) return fail('git restore：需要 paths 参数')
      return ok(['restore', ...(argv.staged ? ['--staged'] : []), '--', ...paths])
    }
    case 'push': {
      const remote = argv.remote ?? 'origin'
      const eRemote = safe('remote', remote, GIT_REMOTE_RE)
      if (eRemote) return fail(eRemote)
      const eRef = safe('ref', argv.ref, GIT_PUSH_REF_RE)
      if (eRef) return fail(eRef)
      // 永不 force：--force/--force-with-lease/--mirror/--all/-f 以 '-' 开头已被拒绝，
      // '+ref' 强推与 'ref:' 删除远端被 GIT_PUSH_REF_RE 拒绝；`--` 再挡一层选项解析。
      return ok(['push', '--', remote, ...(argv.ref ? [argv.ref] : [])])
    }
    default:
      return fail(`不支持的 git 操作：${JSON.stringify((argv as any).op)}`)
  }
}

/** 脏树检测（switch 前）：porcelain v1 默认包含 untracked（`??`），与提示文案一致 */
async function dirtyTreeError(ctx: ToolContext, timeoutMs: number): Promise<string | null> {
  const st = await runProc(['git', 'status', '--porcelain'], ctx.cwd, timeoutMs, ctx.signal)
  if (st.exitCode !== 0) {
    return `git switch 中止：无法检查工作区状态：\n${(st.stderr || st.stdout).trim()}`
  }
  if (st.stdout.trim().length > 0) {
    return (
      'git switch 被拒绝：工作区有未提交改动（含未跟踪文件）。请先提交（git commit）或暂存（git stash），或传 create:true 携带改动新建分支。\n未提交条目：\n' +
      st.stdout.trim()
    )
  }
  return null
}

export const gitTool: ToolDef = {
  name: 'git',
  description:
    'Run safe git operations (status/diff/log/show/ls-remote/add/commit/branch/switch/stash/blame/restore/push) against the session cwd repository via the git CLI. ls-remote queries remote refs read-only (optional remote short name, default origin; optional ref pattern such as refs/tags/*). Every argument is validated: ref/name/remote must not start with "-", push refs may not contain ":" or "+" and push remotes must be a plain configured remote name (no URLs), so option injection (--force, --mirror, --all, +ref:...) is refused; paths are always passed after "--". commit honours paths (commits only those paths, like `git commit -- <paths>`); commit amend:true rewrites history and is treated as destructive (needs approval in auto mode). switch refuses a dirty working tree (untracked included) unless you pass create:true. push is never forced and goes to origin by default. Operations with no op (reset --hard, clean -fd, rebase, filter-branch, worktree, bisect) are unreachable.',
  params: ToolParams.git,
  version: TOOL_VERSION,
  // readonly 是静态属性；只读 op 由 readonlyFor 按参数表达
  readonly: false,
  readonlyFor(argv: Args) {
    return GIT_READONLY_OPS.has(argv.op)
  },
  destructiveFor(argv: Args) {
    // GIT_DESTRUCTIVE_OPS 在 schema 里是静态集合；amend 改写历史在这里按参数补判
    if (argv.op === 'commit' && argv.amend) return true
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
      return errResult(`git ${argv.op} 参数错误：${v.repair}`)
    }
    const paths = (argv.paths ?? []).map((p) => absPath(ctx, p))
    const timeoutMs = ctx.deadlineMs > 0 ? ctx.deadlineMs : 120_000

    const built = buildGitArgs(argv, paths)
    if (!built.ok) return errResult(built.error)
    let args = built.args

    if (argv.op === 'switch' && !argv.create) {
      // 工作区脏 → 拒绝（脏树上切分支可能丢改动）
      const dirty = await dirtyTreeError(ctx, timeoutMs)
      if (dirty) return errResult(dirty)
    }

    const r = await runProc(['git', ...args], ctx.cwd, timeoutMs, ctx.signal)
    if (r.timedOut) return errResult(`git ${argv.op} 超时（${timeoutMs}ms）`)
    if (ctx.signal.aborted) return errResult(`git ${argv.op} 已中断`)
    if (r.exitCode !== 0) {
      return errResult(
        `git ${argv.op} 失败（退出码 ${r.exitCode}）：\n${(r.stderr || r.stdout).trim()}`,
      )
    }
    const out = (r.stdout + (r.stderr ? (r.stdout && !r.stdout.endsWith('\n') ? '\n' : '') + r.stderr : '')).trimEnd()
    const content = out.length ? out : `git ${argv.op} 执行完成（无输出）`
    return { content: await inlineOrBlob(content, ctx.services.blobPut) }
  },
}
