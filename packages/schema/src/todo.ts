import { z } from 'zod'

export const TodoStatus = z.enum(['pending', 'in_progress', 'completed'])
export type TodoStatus = z.infer<typeof TodoStatus>

export const TodoItemSchema = z.object({
  content: z.string().min(1),
  status: TodoStatus.default('pending'),
  activeForm: z.string().default(''),
})
export type TodoItem = z.infer<typeof TodoItemSchema>

export const TodoWriteAction = z.enum(['set', 'revise', 'start', 'complete'])
export type TodoWriteAction = z.infer<typeof TodoWriteAction>

export const TodoWriteParams = z.object({
  action: TodoWriteAction.default('set').describe('操作类型：set=更新列表（创建新计划/整体重排，覆盖原列表），revise=修正列表（局部修改当前列表），start=开始某项（标为进行中），complete=完成某项（标为已完成）。缺省为 set。'),
  todos: z.array(TodoItemSchema).optional().describe('action=set 时必填：完整的新任务列表，覆盖旧列表（传空数组可清空）。每项含 content（任务描述），可选 status（默认 pending）、activeForm。'),
  edits: z.array(z.object({
    index: z.number().int().min(1).describe('目标任务序号（从 1 开始，基于调用前列表）'),
    content: z.string().min(1).optional().describe('新的任务描述（可选）'),
    activeForm: z.string().optional().describe('进行中的展示文案（可选）'),
    status: TodoStatus.optional().describe('新状态：pending / in_progress / completed（可选）'),
  })).min(1).optional().describe('action=revise 可选：按序号修改现有任务的内容或状态。'),
  remove: z.array(z.number().int().min(1)).min(1).optional().describe('action=revise 可选：要删除的任务序号列表（基于调用前列表，从 1 开始，最后执行删除）。'),
  append: z.array(z.string().min(1)).min(1).optional().describe('action=revise 可选：追加到列表末尾的新任务标题（状态为 pending）。'),
  index: z.number().int().min(1).optional().describe('action=start/complete 可选：单个目标任务序号（从 1 开始）。'),
  indices: z.array(z.number().int().min(1)).min(1).optional().describe('action=start/complete 可选：目标任务序号数组（从 1 开始），可与 index 并用。'),
})
export type TodoWriteArgs = z.infer<typeof TodoWriteParams>

export type TodoItemLike = { content?: unknown; status?: unknown; activeForm?: unknown }

const STATUS_LABEL: Record<string, string> = {
  pending: '待办',
  in_progress: '进行中',
  completed: '已完成',
}

export function todoStatusLabel(status: unknown): string {
  return STATUS_LABEL[String(status)] ?? '待办'
}

export function normalizeTodoItems(items: readonly TodoItemLike[] | undefined | null): TodoItem[] {
  if (!Array.isArray(items)) return []
  const out: TodoItem[] = []
  for (const raw of items) {
    const content = String(raw?.content ?? '').trim()
    if (!content) continue
    const st = raw?.status === 'completed' || raw?.status === 'in_progress' ? raw.status : 'pending'
    out.push({ content, status: st, activeForm: String(raw?.activeForm ?? '') })
  }
  return out
}

/** 编号从 1 开始的紧凑文本清单，供工具返回与 system-reminder 使用 */
export function formatTodoList(todos: readonly TodoItemLike[]): string {
  return (todos ?? []).map((t, i) => `${i + 1}. [${todoStatusLabel(t.status)}] ${String(t.content ?? '')}`).join('\n')
}

export type TodoApplyResult =
  | { ok: true; todos: TodoItem[]; summary: string }
  | { ok: false; error: string }

/**
 * TodoWrite 四操作的纯函数状态转换：成功返回完整新列表与中文摘要，失败返回中文错误（不改动 current）。
 * revise 的 edits/remove 序号均基于调用前列表，执行顺序为 edits → remove → append。
 */
export function applyTodoWrite(current: readonly TodoItemLike[] | undefined | null, argv: any): TodoApplyResult {
  const list = normalizeTodoItems(current)
  const action = String(argv?.action ?? 'set')
  const withCurrent = (msg: string): TodoApplyResult => ({
    ok: false,
    error: list.length ? `${msg}\n当前列表（序号从 1 开始）：\n${formatTodoList(list)}` : msg,
  })

  if (action === 'set') {
    if (!Array.isArray(argv?.todos)) return { ok: false, error: '「更新列表」(action=set) 需要提供 todos 数组。' }
    const rawItems = argv.todos as TodoItemLike[]
    for (let i = 0; i < rawItems.length; i++) {
      if (!String(rawItems[i]?.content ?? '').trim()) return { ok: false, error: `第 ${i + 1} 项任务描述 content 不能为空。` }
      const st = rawItems[i]?.status
      if (st !== undefined && st !== 'pending' && st !== 'in_progress' && st !== 'completed') {
        return { ok: false, error: `第 ${i + 1} 项 status 无效：${String(st)}（可选 pending / in_progress / completed）。` }
      }
    }
    const todos = normalizeTodoItems(rawItems)
    return {
      ok: true,
      todos,
      summary: todos.length ? `已更新任务列表（共 ${todos.length} 项，已覆盖原列表）` : '已清空任务列表',
    }
  }

  if (action === 'revise') {
    if (!list.length) return withCurrent('当前任务列表为空，无法修正；请先用 action="set"（更新列表）创建列表。')
    const edits: any[] = Array.isArray(argv?.edits) ? argv.edits : []
    const remove: number[] = Array.isArray(argv?.remove) ? argv.remove : []
    const append: string[] = Array.isArray(argv?.append) ? argv.append : []
    if (!edits.length && !remove.length && !append.length) {
      return withCurrent('「修正列表」(action=revise) 至少需要一项修改：edits（改内容/状态）、remove（删除序号）或 append（追加任务）。')
    }
    for (const e of edits) {
      const idx = e?.index
      if (!Number.isInteger(idx) || idx < 1 || idx > list.length) {
        return withCurrent(`edits 中的序号 ${String(idx)} 超出范围（当前共 ${list.length} 项，序号从 1 开始）。`)
      }
      if (e.content !== undefined && !String(e.content ?? '').trim()) {
        return withCurrent(`第 ${idx} 项的新 content 不能为空。`)
      }
      if (e.status !== undefined && e.status !== 'pending' && e.status !== 'in_progress' && e.status !== 'completed') {
        return withCurrent(`第 ${idx} 项的 status 无效：${String(e.status)}。`)
      }
    }
    for (const r of remove) {
      if (!Number.isInteger(r) || r < 1 || r > list.length) {
        return withCurrent(`remove 中的序号 ${String(r)} 超出范围（当前共 ${list.length} 项，序号从 1 开始）。`)
      }
    }
    for (let i = 0; i < append.length; i++) {
      if (!String(append[i] ?? '').trim()) return withCurrent(`append 第 ${i + 1} 条任务标题不能为空。`)
    }

    const next: TodoItem[] = list.map((t) => ({ ...t }))
    for (const e of edits) {
      const item = next[e.index - 1]
      if (e.content !== undefined) item.content = String(e.content).trim()
      if (e.activeForm !== undefined) item.activeForm = String(e.activeForm)
      if (e.status !== undefined) item.status = e.status as TodoStatus
    }
    if (remove.length) {
      const rm = new Set(remove)
      for (let i = next.length; i >= 1; i--) if (rm.has(i)) next.splice(i - 1, 1)
    }
    for (const a of append) next.push({ content: String(a).trim(), status: 'pending', activeForm: '' })
    return { ok: true, todos: next, summary: `已修正任务列表（当前共 ${next.length} 项）` }
  }

  if (action === 'start' || action === 'complete') {
    if (!list.length) return withCurrent('当前任务列表为空，请先用 action="set"（更新列表）创建任务列表。')
    const rawTargets: unknown[] = [
      ...(argv?.index !== undefined && argv?.index !== null ? [argv.index] : []),
      ...(Array.isArray(argv?.indices) ? argv.indices : []),
    ]
    const targets = [...new Set(rawTargets.filter((n) => Number.isInteger(n)).map((n) => Number(n)))].sort((a, b) => a - b)
    if (!targets.length) return withCurrent('请提供要操作的序号 index（或 indices 数组，从 1 开始）。')
    for (const idx of targets) {
      if (idx < 1 || idx > list.length) {
        return withCurrent(`序号 ${idx} 超出范围（当前共 ${list.length} 项，序号从 1 开始）。`)
      }
    }
    const next = list.map((t, i) => (targets.includes(i + 1) ? { ...t, status: (action === 'start' ? 'in_progress' : 'completed') as TodoStatus } : { ...t }))
    const doneCount = next.filter((t) => t.status === 'completed').length
    const label = action === 'start' ? '已开始' : '已完成'
    return {
      ok: true,
      todos: next,
      summary: `${label}第 ${targets.join('、')} 项（当前进度 ${doneCount}/${list.length}）`,
    }
  }

  return { ok: false, error: `未知的 TodoWrite action：${action}（可选 set / revise / start / complete）。` }
}
