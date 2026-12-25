export interface TodoItemLike { content?: string; activeForm?: string; status?: string }

export interface TodoSummary {
  done: number
  total: number
  title: string
  head: string
  text: string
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
  const cur = list.find(t => t.status === 'in_progress')
  let title = cur ? todoItemTitle(cur) : ''
  if (!title && total > 0) {
    title = done === total ? '全部任务已完成' : todoItemTitle(list.find(t => t.status !== 'completed'))
  }
  const head = `当前进度 ${done}/${total}`
  return { done, total, title, head, text: title ? `${head} ${title}` : head }
}
