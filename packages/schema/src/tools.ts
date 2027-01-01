import { z } from 'zod'
import { TodoWriteParams } from './todo.js'
import { PermissionMode } from './config.js'

export const QuestionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().default(''),
})
export type QuestionOption = z.infer<typeof QuestionOptionSchema>

export const QuestionItemSchema = z.object({
  question: z.string().min(1),
  header: z.string().max(12).default(''),
  options: z.array(QuestionOptionSchema).min(2).max(4),
  multi_select: z.boolean().default(false),
})
export type QuestionItem = z.infer<typeof QuestionItemSchema>

export const QuestionListSchema = z.array(QuestionItemSchema).min(1).max(4)

export function questionUniquenessError(questions: QuestionItem[]): string | null {
  const qs = new Set<string>()
  for (const q of questions) {
    if (qs.has(q.question)) return `问题文本重复：${q.question}`
    qs.add(q.question)
    const labels = new Set<string>()
    for (const o of q.options) {
      if (labels.has(o.label)) return `选项标签重复：${o.label}（问题：${q.question}）`
      labels.add(o.label)
    }
  }
  return null
}

export const ToolParams = {
  Read: z.object({
    file_path: z.string(),
    offset: z.number().int().refine((n) => n !== 0).optional(),
    limit: z.number().int().min(1).optional(),
    char_offset: z.number().int().min(0).optional(),
  }),
  Edit: z.object({
    file_path: z.string(),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  MultiEdit: z.object({
    file_path: z.string(),
    edits: z.array(z.object({
      old_string: z.string().min(1),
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
    cwd: z.string().optional(),
    timeout: z.number().int().min(1).optional(),
    description: z.string().optional(),
    run_in_background: z.boolean().optional(),
  }),
  git: z.object({
    op: z.enum(['status', 'diff', 'log', 'show', 'ls-remote', 'add', 'commit', 'branch', 'switch', 'stash', 'blame', 'restore', 'push']),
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
  TodoWrite: TodoWriteParams,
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
    providerId: z.string().optional(), // 子代理使用的模型服务 id（缺省用子代理默认模型设置或父会话模型）
    model: z.string().optional(), // 子代理使用的模型名（providerId 省略时自动匹配包含该模型的服务）
    cwd: z.string().optional(), // 子代理工作目录（相对父 cwd 或绝对路径）
    isolation: z.enum(['shared', 'worktree']).optional(), // 文件隔离：git 仓库缺省 worktree，非 git 降级 shared
  }),
  send_message: z.object({ agent_id: z.string(), message: z.string() }),
  list_agents: z.object({ scope: z.enum(['children', 'descendants']).default('children') }),
  agent_output: z.object({
    agent_id: z.string(), // 子代理 id、完整名或局部名（须为当前会话的后代代理）
    wait: z.boolean().optional(), // 等待当前 run 结算后返回（超时返回当前进度，不中断子代理）
    timeout_ms: z.number().int().min(100).max(120_000).optional(), // wait=true 时的最长等待毫秒数，默认 30000
    limit: z.number().int().min(1).max(50).optional(), // 最近活动摘要条数，默认 12
  }),
  agent_control: z.object({
    agent_id: z.string(), // 子代理 id、完整名或局部名（须为当前会话的后代代理）
    action: z.enum(['interrupt', 'retire']), // interrupt 中止当前执行；retire 归档并终止该子代理及后代
    level: z.enum(['soft', 'hard']).optional(), // interrupt 强度：soft 当前步骤后停，hard 立即中止（默认 hard）
    message: z.string().optional(), // interrupt 后可选立即下发的新指令（子代理将以该指令开启新一轮执行）
    reason: z.string().optional(), // retire 原因
  }),
  job_output: z.object({
    job_id: z.string(),
    offset: z.number().int().min(0).optional(), // 字符偏移，增量读取
  }),
  job_kill: z.object({ job_id: z.string() }),
  web_fetch: z.object({
    url: z.string(),
    max_chars: z.number().int().min(100).optional(),
  }),
  present_plan: z.object({
    plan: z.string().min(1),
  }),
  ask_user_question: z.object({
    questions: QuestionListSchema,
  }),
  request_permission: z.object({
    mode: PermissionMode,
    reason: z.string().max(1000).optional(),
  }),
} as const

export type ToolName = keyof typeof ToolParams
export type ToolArgs<T extends ToolName> = z.infer<(typeof ToolParams)[T]>

// git op 组合校验（服务端），非法返回结构化 repair 提示
export function validateGitOp(a: z.infer<typeof ToolParams.git>): { ok: true } | { ok: false; repair: string } {
  const need = (cond: boolean, msg: string) => (cond ? null : { ok: false as const, repair: msg })
  switch (a.op) {
    case 'status': case 'diff': case 'blame': case 'ls-remote':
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
export const GIT_READONLY_OPS = new Set(['status', 'diff', 'log', 'show', 'blame', 'ls-remote'])
export const GIT_DESTRUCTIVE_OPS = new Set(['restore']) // 丢弃工作区改动，不可逆
export const GIT_NETWORK_OPS = new Set(['push'])

export const GIT_FORBIDDEN = ['push --force', 'reset --hard', 'clean -fd', 'filter-branch', 'rebase', 'worktree', 'bisect']

export const TOOL_VERSION = '2'