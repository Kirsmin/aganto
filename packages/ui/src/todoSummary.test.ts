import { describe, test, expect } from 'bun:test'
import { todoSummaryOf } from './todoSummary'

describe('任务清单进度摘要', () => {
  test('显示 当前进度 X/Y <当前进行中任务标题>', () => {
    const s = todoSummaryOf([
      { content: '第一步', activeForm: '正在做第一步', status: 'completed' },
      { content: '第二步', activeForm: '正在做第二步', status: 'completed' },
      { content: '编写接口文档', activeForm: '正在编写接口文档', status: 'in_progress' },
      { content: '联调测试', activeForm: '正在联调测试', status: 'pending' },
    ])
    expect(s.done).toBe(2)
    expect(s.total).toBe(4)
    expect(s.title).toBe('编写接口文档')
    expect(s.text).toBe('当前进度 2/4 编写接口文档')
  })

  test('12 项示例与全部完成/无进行中回退', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => ({
      content: `任务${i + 1}`, activeForm: `执行任务${i + 1}`, status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending',
    }))
    expect(todoSummaryOf(twelve).text).toBe('当前进度 2/12 任务3')

    const allDone = twelve.map(t => ({ ...t, status: 'completed' }))
    expect(todoSummaryOf(allDone).title).toBe('全部任务已完成')

    const pendingOnly = [{ content: '待办A', status: 'pending' }, { content: '待办B', status: 'pending' }]
    expect(todoSummaryOf(pendingOnly).text).toBe('当前进度 0/2 待办A')

    expect(todoSummaryOf([]).text).toBe('当前进度 0/0')
  })
})
