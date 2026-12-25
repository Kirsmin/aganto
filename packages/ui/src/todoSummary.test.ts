import { describe, test, expect } from 'bun:test'
import { todoSummaryOf } from './todoSummary'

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
