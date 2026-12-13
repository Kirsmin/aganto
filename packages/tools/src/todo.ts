import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolResultValue } from './types.js'

type Args = z.infer<typeof ToolParams.TodoWrite>

export const todoWriteTool: ToolDef = {
  name: 'TodoWrite',
  description:
    'Record and update the session task list (todos). Returns a text confirmation; the host folds todos from events and the UI renders them. No filesystem side effects.',
  params: ToolParams.TodoWrite,
  version: TOOL_VERSION,
  // CONTRACT §1：TodoWrite readonly=false，但 undo:none(reason:'状态展示，无副作用')
  // → host 视为免审白名单（TodoWrite/expand/list_agents）
  readonly: false,
  resourceKeys(): string[] {
    return []
  },
  undoFor() {
    return { kind: 'none', reason: '状态展示，无副作用' } as const
  },
  intentFor(argv: Args) {
    const n = argv.todos?.length ?? 0
    return { kind: 'none', resourceKeys: [], summary: `更新任务列表（${n} 项）` }
  },
  async execute(argv: Args): Promise<ToolResultValue> {
    // 参数已由 host 用 ToolParams.TodoWrite (zod) 校验；这里做防御性检查
    if (!Array.isArray(argv.todos)) {
      return { content: 'TodoWrite failed: todos must be an array', isError: true }
    }
    const n = argv.todos.length
    const done = argv.todos.filter((t) => t.status === 'completed').length
    const doing = argv.todos.filter((t) => t.status === 'in_progress').length
    return { content: `Todos updated (${n} items: ${done} completed, ${doing} in_progress, ${n - done - doing} pending)` }
  },
}
