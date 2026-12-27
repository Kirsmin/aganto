import { ToolParams, TOOL_VERSION, applyTodoWrite, formatTodoList } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.TodoWrite>

export const todoWriteTool: ToolDef = {
  name: 'TodoWrite',
  description:
    'Manage the session task list with four actions: action="set" (更新列表) creates a new plan or overwrites the whole list via todos ([{content, status?, activeForm?}], [] clears); action="revise" (修正列表) edits the current list via edits ([{index, content?, status?, activeForm?}]), remove (indices) and/or append (new title strings); action="start" (开始某项) marks item(s) in_progress via index or indices (UI shows a running spinner); action="complete" (完成某项) marks item(s) completed via index or indices. All indices are 1-based against the list before the call; revise applies edits → remove → append. Returns concise Chinese confirmation and the updated numbered list; no filesystem side effects. Use it to track complex multi-step tasks and keep statuses in sync with actual progress.',
  params: ToolParams.TodoWrite,
  version: TOOL_VERSION,
  // 纯状态展示，无副作用 → host 免审白名单
  readonly: false,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    const a = argv.action ?? 'set'
    const summary = a === 'revise' ? '修正任务列表'
      : a === 'start' ? `开始任务（第 ${argv.index ?? (argv.indices ?? []).join('、')} 项）`
      : a === 'complete' ? `完成任务（第 ${argv.index ?? (argv.indices ?? []).join('、')} 项）`
      : `更新任务列表（${argv.todos?.length ?? 0} 项）`
    return { kind: 'none', resourceKeys: [], summary }
  },
  async execute(argv: Args, ctx): Promise<ToolResultValue> {
    const current = ctx.services.getTodos?.() ?? []
    const r = applyTodoWrite(current, argv)
    if (!r.ok) return errResult(r.error)
    const list = formatTodoList(r.todos)
    return {
      content: `${r.summary}。${list ? `\n${list}` : ''}`,
      todos: r.todos,
    }
  },
}
