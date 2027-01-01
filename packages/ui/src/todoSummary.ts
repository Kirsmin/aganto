export interface TodoItemLike { content?: string; activeForm?: string; status?: string }

export interface TodoSummary {
  done: number
  total: number
  title: string
  head: string
  text: string
  activeTitles: string[]
  /** 底部进度条展示的任务标题：所有进行中任务；无进行中时回退到下一待办/完成提示 */
  displayTitles: string[]
}

/** 展示排序：进行中置顶、待办居中、已完成移到最后；同状态保持原始相对顺序 */
export function sortTodosForDisplay<T extends { status?: string }>(todos: T[] | null | undefined): T[] {
  const rank = (s?: string) => (s === 'in_progress' ? 0 : s === 'completed' ? 2 : 1)
  return (Array.isArray(todos) ? todos : [])
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (rank(a.t?.status) - rank(b.t?.status)) || (a.i - b.i))
    .map((x) => x.t)
}

export function todoItemTitle(t: TodoItemLike | undefined): string {
  if (!t) return ''
  return String(t.content || t.activeForm || '').trim()
}

/** 当前进度 X/Y <进度标题>：优先取进行中的任务标题；全部完成/无进行中时给出合理回退 */
export function todoSummaryOf(todos: TodoItemLike[] | null | undefined): TodoSummary {
  const list = Array.isArray(todos) ? todos.filter(Boolean) : []
  const total = list.length
  const done = list.filter(t => t.status === 'completed').length
  const activeTitles = list.filter(t => t.status === 'in_progress').map(todoItemTitle).filter(Boolean)
  const cur = list.find(t => t.status === 'in_progress')
  let title = cur ? todoItemTitle(cur) : ''
  if (!title && total > 0) {
    title = done === total ? '全部任务已完成' : todoItemTitle(list.find(t => t.status !== 'completed'))
  }
  const displayTitles = activeTitles.length ? activeTitles : (title ? [title] : [])
  const head = `当前进度 ${done}/${total}`
  return { done, total, title, head, text: title ? `${head} ${title}` : head, activeTitles, displayTitles }
}

/** 以服务端全量投影 todos @ base.seq 为基准，续算其后成功的 TodoWrite tool.finished（含旧事件 argv.todos 回退） */
export function deriveTodos(events: any[], base: { todos: any[]; seq: number }): any[] {
  let cur = Array.isArray(base?.todos) ? base.todos : []
  const baseSeq = base?.seq || 0
  const startedByCall = new Map<string, any>()
  const todoCalls = new Set<string>()
  for (const ev of events || []) {
    if (ev?.t === 'tool.started' && ev?.payload?.tool === 'TodoWrite' && typeof ev.payload.callId === 'string') {
      todoCalls.add(ev.payload.callId)
      startedByCall.set(ev.payload.callId, ev.payload.argv || {})
    }
  }
  for (const ev of events || []) {
    if (ev?.t !== 'tool.finished') continue
    const seq = typeof ev.seq === 'number' ? ev.seq : 0
    if (seq <= baseSeq) continue
    const p = ev.payload || {}
    if (!todoCalls.has(p.callId) || p.outcome !== 'ok') continue
    if (Array.isArray(p.todos)) cur = p.todos
    else {
      const a = startedByCall.get(p.callId)
      if (Array.isArray(a?.todos)) cur = a.todos
    }
  }
  return cur
}
