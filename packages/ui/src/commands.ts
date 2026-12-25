// Composer 斜杠命令：纯数据 + 纯匹配逻辑（便于 bun test）
export type SlashScope = 'always' | 'session' | 'running'

export interface SlashCommand {
  id: string
  title: string
  hint: string
  icon: string
  kbd?: string
  scope: SlashScope
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'new', title: '新建会话', hint: '清空当前草稿，开始一段新对话', icon: 'chat-new', kbd: '⌘K', scope: 'always' },
  { id: 'stop', title: '立即停止', hint: '中止正在运行的任务', icon: 'stop', scope: 'running' },
  { id: 'usage', title: '会话信息', hint: 'Token 用量、缓存命中率与会话详情', icon: 'activity', scope: 'session' },
  { id: 'context', title: '上下文裁切', hint: '上下文管理：裁切发送给模型的历史，支持角色筛选与工具摘要', icon: 'layers', scope: 'session' },
  { id: 'permission', title: '确认方式', hint: '逐步确认 / 敏感操作确认 / 完全自动', icon: 'shield-check', scope: 'always' },
  { id: 'model', title: '选择模型服务', hint: '仅覆盖本次发送使用的服务', icon: 'cpu', scope: 'always' },
  { id: 'archive', title: '归档会话', hint: '归档后可移至「已归档会话」导出、恢复或删除', icon: 'archive', scope: 'session' },
  { id: 'settings', title: '打开设置', hint: '模型服务、工作模式、审批与安全', icon: 'settings', scope: 'always' },
  { id: 'clear', title: '清空输入', hint: '清空当前草稿', icon: 'close', scope: 'always' },
]

const BY_ID: Record<string, SlashCommand> = Object.fromEntries(SLASH_COMMANDS.map(c => [c.id, c]))

export function commandById(id: string): SlashCommand | undefined { return BY_ID[id] }

/**
 * 逗号分隔的命令查询：只有草稿以 `/` 开头、且尚未输入空格（未进入正文）时才算命令态。
 * 返回 null 表示当前不处于命令态。
 */
export function slashQuery(draft: string): string | null {
  if (!draft.startsWith('/')) return null
  const first = draft.split('\n')[0]
  if (first.includes(' ')) return null
  return first.slice(1)
}

export function matchCommands(q: string, opts: { session: boolean; running: boolean }): SlashCommand[] {
  const needle = q.trim().toLowerCase()
  return SLASH_COMMANDS.filter((c) => {
    if (c.scope === 'session' && !opts.session) return false
    if (c.scope === 'running' && !opts.running) return false
    if (!needle) return true
    return c.id.includes(needle) || c.title.toLowerCase().includes(needle) || c.hint.toLowerCase().includes(needle)
  })
}
