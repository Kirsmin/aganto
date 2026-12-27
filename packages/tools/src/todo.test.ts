import { describe, test, expect } from 'bun:test'
import { ToolParams } from '@aganto/schema'
import { todoWriteTool } from './todo.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: { content: any }): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

async function setupTodo(initial: any[] = []) {
  const dir = await makeTmpDir()
  const { ctx, stub } = makeCtx(dir)
  stub.todos = initial
  const run = async (raw: any) => {
    const parsed = ToolParams.TodoWrite.safeParse(raw)
    if (!parsed.success) throw new Error('schema parse failed: ' + parsed.error.message)
    const r = await todoWriteTool.execute(parsed.data, ctx)
    // 模拟宿主把成功结果快照写入投影（下一次 execute 的 getTodos 读取）
    if (!r.isError && r.todos) stub.todos = r.todos
    return r
  }
  return { run, stub, ctx }
}

describe('TodoWrite 四种操作与中文返回', () => {
  test('set（更新列表）覆盖原列表并兼容旧参数（缺省 action/status/activeForm）', async () => {
    const { run, stub } = await setupTodo([{ content: '旧任务', status: 'completed', activeForm: '' }])
    const r = await run({ todos: [{ content: '  第一步  ' }, { content: '第二步', status: 'in_progress' }] })
    expect(r.isError).toBeFalsy()
    expect(r.todos).toEqual([
      { content: '第一步', status: 'pending', activeForm: '' },
      { content: '第二步', status: 'in_progress', activeForm: '' },
    ])
    expect(stub.todos).toEqual(r.todos!)
    expect(text(r)).toContain('2')
    expect(text(r)).not.toMatch(/Todos updated|pending|in_progress/)

    const cleared = await run({ action: 'set', todos: [] })
    expect(cleared.isError).toBeFalsy()
    expect(cleared.todos).toEqual([])
  })

  test('start / complete 支持 index 与 indices，返回带序号的最新清单供后续引用', async () => {
    const { run } = await setupTodo()
    await run({ todos: [{ content: 'A' }, { content: 'B' }, { content: 'C' }] })

    const s = await run({ action: 'start', index: 2 })
    expect(s.isError).toBeFalsy()
    expect(s.todos!.map((t) => t.status)).toEqual(['pending', 'in_progress', 'pending'])
    expect(text(s)).toContain('2. [进行中] B')

    const c = await run({ action: 'complete', index: 1, indices: [1, 3] })
    expect(c.isError).toBeFalsy()
    expect(c.todos!.map((t) => t.status)).toEqual(['completed', 'in_progress', 'completed'])
    expect(c.todos!.length).toBe(3)
  })

  test('revise 按调用前序号执行 edits → remove → append', async () => {
    const { run } = await setupTodo()
    await run({ todos: [{ content: 'A' }, { content: 'B' }, { content: 'C' }, { content: 'D' }] })
    const r = await run({
      action: 'revise',
      edits: [{ index: 2, content: 'B-改' }, { index: 3, status: 'in_progress' }],
      remove: [1, 4],
      append: ['E-新增'],
    })
    expect(r.isError).toBeFalsy()
    expect(r.todos).toEqual([
      { content: 'B-改', status: 'pending', activeForm: '' },
      { content: 'C', status: 'in_progress', activeForm: '' },
      { content: 'E-新增', status: 'pending', activeForm: '' },
    ])
  })

  test('非法序号或空列表操作时返回 isError 且不修改列表，附带当前编号清单便于自纠', async () => {
    const { run, stub } = await setupTodo()
    await run({ todos: [{ content: 'A' }, { content: 'B' }] })
    const before = structuredClone(stub.todos)

    const badStart = await run({ action: 'start', index: 99 })
    expect(badStart.isError).toBe(true)
    expect(badStart.todos).toBeUndefined()
    expect(text(badStart)).toContain('99')
    expect(text(badStart)).toContain('1. ')
    expect(stub.todos).toEqual(before)

    const badRevise = await run({ action: 'revise', remove: [2], edits: [{ index: 5, content: 'X' }] })
    expect(badRevise.isError).toBe(true)
    expect(stub.todos).toEqual(before)

    const emptyRevise = await run({ action: 'revise' })
    expect(emptyRevise.isError).toBe(true)
    expect(stub.todos).toEqual(before)
  })

  test('TodoWrite resourceKeys 为空（无文件副作用）', async () => {
    const { ctx } = await setupTodo()
    expect(todoWriteTool.resourceKeys({ action: 'start', index: 1 }, ctx)).toEqual([])
  })
})
