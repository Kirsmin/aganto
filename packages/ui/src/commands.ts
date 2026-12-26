// Composer 斜杠命令：纯数据 + 纯匹配逻辑（便于 bun test）
export type SlashScope = 'always' | 'session' | 'running'

export interface SlashCommand {
  id: string
  title: string
  hint: string
  icon: string
  kbd?: string
  scope: SlashScope
  /** 命令是否接受自由参数（如 /model gpt-4）；默认 false：必须完全等于命令名才执行 */
  takesArgs?: boolean
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'new', title: '新建会话', hint: '清空当前草稿，开始一段新对话', icon: 'chat-new', kbd: '⌘K', scope: 'always' },
  { id: 'stop', title: '立即停止', hint: '中止正在运行的任务', icon: 'stop', scope: 'running' },
  { id: 'plan', title: '计划模式', hint: '开关计划模式：先调研呈递计划，同意后再改盘', icon: 'layers', scope: 'always' },
  { id: 'usage', title: '会话信息', hint: 'Token 用量、缓存命中率与会话详情', icon: 'activity', scope: 'session' },
  { id: 'context', title: '上下文裁切', hint: '上下文管理：裁切发送给模型的历史，支持角色筛选与工具摘要', icon: 'layers', scope: 'session' },
  { id: 'compact', title: '压缩上下文', hint: '把较早的历史压缩为摘要（可附保留侧重点参数）', icon: 'collapse', scope: 'session', takesArgs: true },
  { id: 'permission', title: '确认方式', hint: '逐步确认 / 敏感操作确认 / 完全权限', icon: 'shield-check', scope: 'always' },
  { id: 'model', title: '选择模型', hint: '选择本次发送使用的模型', icon: 'cpu', scope: 'always' },
  { id: 'fork', title: '分叉会话', hint: '从当前最新进度创建分支会话', icon: 'git-fork', scope: 'session' },
  { id: 'export', title: '导出会话', hint: '导出为 Markdown（可带 json 参数导出 JSON）', icon: 'download', scope: 'session', takesArgs: true },
  { id: 'undo', title: '撤销文件修改', hint: '回滚最近回合的文件改动（校验 hash）', icon: 'undo', scope: 'session' },
  { id: 'archive', title: '归档会话', hint: '归档后可移至「已归档会话」导出、恢复或删除', icon: 'archive', scope: 'session' },
  { id: 'settings', title: '打开设置', hint: '模型服务、工作模式、审批与安全', icon: 'settings', scope: 'always' },
  { id: 'clear', title: '清空输入', hint: '清空当前草稿', icon: 'close', scope: 'always' },
]

const BY_ID: Record<string, SlashCommand> = Object.fromEntries(SLASH_COMMANDS.map(c => [c.id, c]))

export function commandById(id: string): SlashCommand | undefined { return BY_ID[id] }

export interface SlashState { session: boolean; running: boolean }

/**
 * 命令补全查询：只有草稿以 `/` 开头、且尚未输入空格（未进入正文）时才算补全态。
 * 返回 null 表示当前不处于补全态（菜单收起）。
 */
export function slashQuery(draft: string): string | null {
  if (!draft.startsWith('/')) return null
  const first = draft.split('\n')[0]
  if (first.includes(' ')) return null
  return first.slice(1)
}

/** 首段里写出来的命令名（不含参数）；不是 `/xxx` 形态时返回 '' */
export function slashWord(draft: string): string {
  if (!draft.startsWith('/')) return ''
  const first = draft.split('\n')[0].trim()
  const m = first.match(/^\/([\w-]+)(\s[\s\S]*)?$/)
  return m ? m[1].toLowerCase() : ''
}

/** 按当前状态解析出可执行的命令（scope 不满足时视为不可用） */
export function resolveCommand(draft: string, st: SlashState): SlashCommand | null {
  const name = slashWord(draft)
  if (!name) return null
  const cmd = BY_ID[name]
  if (!cmd) return null
  if (cmd.scope === 'session' && !st.session) return null
  if (cmd.scope === 'running' && !st.running) return null
  return cmd
}

/**
 * Enter 该做什么：
 *  - 'run'  : 输入完全等于命令名（或命令名 + 空格参数且该命令支持参数）→ 执行命令
 *  - 'send' : 其它一切（`/u` 这类路径、未知命令、带额外文本）→ 按普通消息发送
 * 绝不因为“模糊匹配到了某个命令”就劫持 Enter。
 */
export function slashEnterAction(draft: string, st: SlashState): { kind: 'run' | 'send'; cmd?: SlashCommand } {
  const cmd = resolveCommand(draft, st)
  if (!cmd) return { kind: 'send' }
  const flat = draft.trim().toLowerCase()
  if (flat === '/' + cmd.id) return { kind: 'run', cmd }
  if (cmd.takesArgs && flat.startsWith('/' + cmd.id + ' ')) return { kind: 'run', cmd }
  return { kind: 'send' }
}

/** Tab 补全：把输入补成选中命令名（不执行） */
export function slashCompletion(cmd: SlashCommand): string {
  return '/' + cmd.id + (cmd.takesArgs ? ' ' : '')
}

export function matchCommands(q: string, opts: SlashState): SlashCommand[] {
  const needle = q.trim().toLowerCase()
  return SLASH_COMMANDS.filter((c) => {
    if (c.scope === 'session' && !opts.session) return false
    if (c.scope === 'running' && !opts.running) return false
    if (!needle) return true
    return c.id.includes(needle) || c.title.toLowerCase().includes(needle) || c.hint.toLowerCase().includes(needle)
  })
}
