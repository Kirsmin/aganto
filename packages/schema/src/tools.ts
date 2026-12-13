import { z } from 'zod'

// 14 内置工具参数（snake_case，命名对齐 Claude Code）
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
    op: z.enum(['status', 'diff', 'log', 'show', 'add', 'commit', 'branch', 'switch', 'stash', 'blame', 'restore']),
    paths: z.array(z.string()).optional(),
    message: z.string().optional(),
    ref: z.string().optional(),
    staged: z.boolean().optional(),
    name: z.string().optional(),
    limit: z.number().optional(),
    all: z.boolean().optional(),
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
  expand: z.object({ ref: z.string(), offset: z.number().optional(), limit: z.number().optional() }),
  subagent: z.object({
    description: z.string(),
    prompt: z.string(),
    name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
    run_in_background: z.boolean().optional(),
    mode: z.enum(['fork', 'spawn']).optional(),
  }),
  send_message: z.object({ agent_id: z.string(), message: z.string() }),
  list_agents: z.object({ scope: z.enum(['children', 'descendants']).default('children') }),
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
      return need(!!a.message, 'commit 需要 message') ?? { ok: true }
    case 'branch':
      return { ok: true } // 无 name = 列出
    case 'switch':
      return need(!!(a.name || a.ref), 'switch 需要 name 或 ref') ?? { ok: true }
    case 'stash':
      return { ok: true }
    case 'restore':
      return need(!!a.paths?.length, 'restore 需要 paths') ?? { ok: true }
  }
}

// git op → 可逆性
export const GIT_UNDO: Record<string, 'readonly' | 'restore' | 'compensate' | 'none'> = {
  status: 'readonly', diff: 'readonly', log: 'readonly', show: 'readonly', blame: 'readonly',
  add: 'restore', commit: 'restore', branch: 'restore', stash: 'restore',
  switch: 'compensate', restore: 'none',
}

export const GIT_FORBIDDEN = ['push --force', 'reset --hard', 'clean -fd', 'filter-branch', 'rebase', 'worktree', 'bisect']

// Bash 硬禁止模式（git 危险操作走人审而非直接禁；这些在 git 工具中不存在 op）
export const TOOL_VERSION = '1'
