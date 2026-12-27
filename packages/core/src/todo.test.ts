import { describe, test, expect } from 'bun:test'
import { EventSchemas, type TodoItem } from '@aganto/schema'
import { fold, Folder } from './fold.js'
import { toolResultText } from './render.js'

let seq = 0
function ev(t: string, payload: any) {
  seq += 1
  return {
    seq, ts: seq, t, projectId: 'p1', sessionId: 's1', runId: 'r1', branchId: 'main', schemaVersion: 1,
    payload: (EventSchemas as any)[t].parse(payload),
  } as any
}

describe('Todo 投影与工具结果文本', () => {
  test('tool.finished.todos 快照随增量 Folder 与一次性 fold 一致；失败调用不改动列表；兼容旧 argv.todos', () => {
    seq = 0
    const start = (callId: string, argv: any) => ev('tool.started', {
      callId, tool: 'TodoWrite', toolVersion: '2', argv, resourceKeys: [], readonly: false, destructive: false,
      intent: { kind: 'none', resourceKeys: [], summary: '' },
    })
    const s1 = start('c1', { todos: [{ content: '旧任务', status: 'pending' }] })
    const f1 = ev('tool.finished', { callId: 'c1', outcome: 'ok', result: 'ok' })
    const snap: TodoItem[] = [{ content: '新任务一', status: 'in_progress', activeForm: '' }]
    const s2 = start('c2', { action: 'start', index: 1 })
    const f2 = ev('tool.finished', { callId: 'c2', outcome: 'ok', result: 'ok', todos: snap })
    const s3 = start('c3', { action: 'complete', index: 99 })
    const f3 = ev('tool.finished', { callId: 'c3', outcome: 'error', error: '序号 99 超出范围' })

    const all = [s1, f1, s2, f2, s3, f3]
    const whole = fold(all)
    expect(whole.todos).toEqual(snap)

    const folder = new Folder()
    folder.push(all.slice(0, 4))
    folder.push(all.slice(4))
    expect(folder.projection.todos).toEqual(snap)
  })

  test('tool.finished schema 保留 todos 快照字段，toolResultText 输出中文说明', () => {
    const todos = [{ content: '甲', status: 'completed' as const, activeForm: '' }]
    const parsed = (EventSchemas as any)['tool.finished'].parse({ callId: 'c', outcome: 'ok', result: '已更新', todos })
    expect(parsed.todos).toEqual(todos)

    const blob = { blobRef: 'ab'.repeat(32), size: 5000, preview: '前部', truncated: true as const }
    const t = toolResultText(blob, 'ok', undefined, true)
    expect(t).toContain('ab'.repeat(32))
    expect(t).toContain('5000')
    expect(t).not.toContain('[truncated:')
    expect(toolResultText(undefined, 'aborted', '手动停止')).toContain('手动停止')
  })
})
