import { z } from 'zod'

// 18 内置工具参数（snake_case，命名对齐 Claude Code）
export const ToolParams = {
  Read: z.object({
    file_path: z.string(),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).optional(),
  }),
  Edit: z.object({
    file_path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  MultiEdit: z.object({
    file_path: z.string(),
    edits: z.array(z.object({
      old_string: z.string(),
      new_string: z.string(),
      replace_all: z.boolean().optional(),
    })).min(1),
  }),
  Write: z.object({ file_path: z.string(), content: z.string() }),
  Glob: z.object({ pattern: z.string(), path: z.string().optional(), limit: z.number().int().optional() }),
  Grep: z.object({
    pattern: z.string(), path: z.string().optional(), glob: z.string().optional(),
    output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
    '-i': z.boolean().optional(), '-n': z.boolean().optional(),
    '-A': z.number().optional(), '-B': z.number().optional(), '-C': z.number().optional(),
    head_limit: z.number().optional(),
  }),
  Bash: z.object({
    command: z.string(),
    timeout: z.number().optional(),
    description: z.string().optional(),
    run_in_background: z.boolean().optional(),
  }),
  git: z.object({
    op: z.enum(['status', 'diff', 'log', 'show', 'add', 'commit', 'branch', 'switch', 'stash', 'blame', 'restore', 'push']),
    paths: z.array(z.string()).optional(),
    message: z.string().optional(),
    ref: z.string().optional(),
    staged: z.boolean().optional(),
    name: z.string().optional(),
    limit: z.number().optional(),
    all: z.boolean().optional(),
    create: z.boolean().optional(), // switch -c：创建并切换
    amend: z.boolean().optional(), // commit --amend
    remote: z.string().optional(), // push 远端，默认 origin
  }),
  Delete: z.object({ file_path: z.string() }),
  Move: z.object({ source: z.string(), destination: z.string() }),
  TodoWrite: z.object({
    todos: z.array(z.object({
      content: z.string(),
      status: z.enum(['pending', 'in_progress', 'completed']),
      activeForm: z.string(),
    })),
  }),
  skill: z.object({ name: z.string() }),
  expand: z.object({
    ref: z.string(),
    offset: z.number().optional(),
    limit: z.number().optional(),
    char_offset: z.number().int().min(0).optional(),
    char_limit: z.number().int().min(1).optional(),
  }),
  subagent: z.object({
    description: z.string(),
    prompt: z.string(),
    name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
    run_in_background: z.boolean().optional(),
    mode: z.enum(['fork', 'spawn']).optional(),
    profileId: z.string().optional(), // 子代理使用的工作模式（缺省继承父会话）
    providerId: z.string().optional(), // 子代理使用的模型服务（缺省继承父 run 覆盖）
    cwd: z.string().optional(), // 子代理工作目录（相对父 cwd 或绝对路径）
    isolation: z.enum(['shared', 'worktree']).optional(), // 文件隔离：git 仓库缺省 worktree，非 git 降级 shared
  }),
  send_message: z.object({ agent_id: z.string(), message: z.string() }),
  list_agents: z.object({ scope: z.enum(['children', 'descendants']).default('children') }),
  job_output: z.object({
    job_id: z.string(),
    offset: z.number().int().min(0).optional(), // 字符偏移，增量读取
  }),
  job_kill: z.object({ job_id: z.string() }),
  web_fetch: z.object({
    url: z.string(),
    max_chars: z.number().int().min(100).optional(),
  }),
} as const

export type ToolName = keyof typeof ToolParams
export type ToolArgs<T extends ToolName> = z.infer<(typeof ToolParams)[T]>

// git op 组合校验（服务端），非法返回结构化 repair 提示
export function validateGitOp(a: z.infer<typeof ToolParams.git>): { ok: true } | { ok: false; repair: string } {
  const need = (cond: boolean, msg: string) => (cond ? null : { ok: false as const, repair: msg })
  switch (a.op) {
    case 'status': case 'diff': case 'blame':
      return { ok: true }
    case 'log': case 'show':
      return { ok: true }
    case 'add':
      return need(!!(a.paths?.length || a.all), 'add 需要 paths 或 all:true') ?? { ok: true }
    case 'commit':
      return need(!!(a.message || a.amend), 'commit 需要 message（或 amend:true 沿用上次 message）') ?? { ok: true }
    case 'branch':
      return { ok: true } // 无 name = 列出
    case 'switch':
      return need(!!(a.name || a.ref), 'switch 需要 name 或 ref') ?? { ok: true }
    case 'stash':
      return { ok: true }
    case 'restore':
      return need(!!a.paths?.length, 'restore 需要 paths') ?? { ok: true }
    case 'push':
      return { ok: true } // 默认 origin + 当前分支；禁止 force
  }
}

// git op 分类（替代已移除的 GIT_UNDO）
export const GIT_READONLY_OPS = new Set(['status', 'diff', 'log', 'show', 'blame'])
export const GIT_DESTRUCTIVE_OPS = new Set(['restore']) // 丢弃工作区改动，不可逆
export const GIT_NETWORK_OPS = new Set(['push'])

export const GIT_FORBIDDEN = ['push --force', 'reset --hard', 'clean -fd', 'filter-branch', 'rebase', 'worktree', 'bisect']

export const TOOL_VERSION = '2'