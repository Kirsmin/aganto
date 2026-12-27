import { describe, test, expect } from 'bun:test'
import { todoSummaryOf, deriveTodos } from './todoSummary'

describe('任务清单进度摘要', () => {
  test('统计完成数/总数并取进行中条目', () => {
    const s = todoSummaryOf([
      { content: '第一步', activeForm: '正在做第一步', status: 'completed' },
      { content: '第二步', activeForm: '正在做第二步', status: 'completed' },
      { content: '编写接口文档', activeForm: '正在编写接口文档', status: 'in_progress' },
      { content: '联调测试', activeForm: '正在联调测试', status: 'pending' },
    ])
    expect(s.done).toBe(2)
    expect(s.total).toBe(4)
    expect(s.title).toBe('编写接口文档')
  })

  test('12 项示例与全部完成/无进行中回退', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => ({
      content: `任务${i + 1}`, activeForm: `执行任务${i + 1}`, status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending',
    }))
    expect(todoSummaryOf(twelve)).toMatchObject({ done: 2, total: 12, title: '任务3' })

    const allDone = twelve.map(t => ({ ...t, status: 'completed' }))
    expect(todoSummaryOf(allDone)).toMatchObject({ done: 12, total: 12 })

    const pendingOnly = [{ content: '待办A', status: 'pending' }, { content: '待办B', status: 'pending' }]
    expect(todoSummaryOf(pendingOnly)).toMatchObject({ done: 0, total: 2, title: '待办A' })

    expect(todoSummaryOf([])).toMatchObject({ done: 0, total: 0 })
  })
})

describe('deriveTodos：服务端基准 + 增量事件', () => {
  test('以 baseSeq 水位过滤旧事件，并用 tool.finished 快照处理 start/complete/revise', () => {
    const base = { todos: [{ content: '基准项', status: 'pending', activeForm: '' }], seq: 20 }
    const events = [
      // callId 'started-before-base' 的 tool.started 位于 seq<=baseSeq 区间，仍应被识别为 TodoWrite
      { seq: 3, t: 'tool.started', payload: { callId: 'started-before-base', tool: 'TodoWrite', argv: { action: 'start', index: 1 } } },
      { seq: 5, t: 'tool.started', payload: { callId: 'old', tool: 'TodoWrite', argv: { todos: [{ content: '很旧的列表', status: 'pending' }] } } },
      { seq: 21, t: 'tool.finished', payload: { callId: 'started-before-base', outcome: 'ok', todos: [{ content: '完成态快照', status: 'completed' }] } },
      { seq: 22, t: 'tool.finished', payload: { callId: 'unknown', outcome: 'ok', todos: [{ content: '非 TodoWrite', status: 'pending' }] } },
    ]
    expect(deriveTodos(events, base)).toEqual([{ content: '完成态快照', status: 'completed' }])
  })

  test('失败的 TodoWrite 不改列表；兼容没有 todos 快照的旧 tool.finished 事件', () => {
    const base = { todos: [{ content: '原项', status: 'pending', activeForm: '' }], seq: 0 }
    const events = [
      { seq: 1, t: 'tool.started', payload: { callId: 'c1', tool: 'TodoWrite', argv: { todos: [{ content: '旧写法列表', status: 'completed' }] } } },
      { seq: 2, t: 'tool.finished', payload: { callId: 'c1', outcome: 'ok', result: 'ok' } },
      { seq: 3, t: 'tool.started', payload: { callId: 'c2', tool: 'TodoWrite', argv: { action: 'start', index: 99 } } },
      { seq: 4, t: 'tool.finished', payload: { callId: 'c2', outcome: 'error', error: '序号越界' } },
    ]
    expect(deriveTodos(events, base)).toEqual([{ content: '旧写法列表', status: 'completed' }])
  })
})
