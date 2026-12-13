import { describe, expect, test } from 'bun:test'
import { subagentTool } from './subagent.js'
import { sendMessageTool } from './send-message.js'
import { listAgentsTool } from './list-agents.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('subagent', () => {
  test('非 background → awaitSettled 返回最终文本', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    stub.settleResult = { stopReason: 'stop', finalText: 'task done: 42' }
    const r = await subagentTool.execute(
      { description: 'count things', prompt: 'count them all', name: 'counter' },
      ctx,
    )
    expect(r.isError).toBeFalsy()
    expect(text(r)).toBe('agent counter settled (stop):\ntask done: 42')
    expect(stub.created[0]).toEqual({
      description: 'count things',
      prompt: 'count them all',
      name: 'counter',
      mode: 'spawn',
      background: false,
    })
  })

  test('background → 返回 childId+name+提示，不等待', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const r = await subagentTool.execute(
      { description: 'long job', prompt: 'work', run_in_background: true, mode: 'fork' },
      ctx,
    )
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('child_1')
    expect(text(r)).toContain('agent-1')
    expect(text(r)).toContain('background')
    expect(stub.created[0].mode).toBe('fork')
    expect(stub.created[0].background).toBe(true)
  })

  test('readonly=true；undo none', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(subagentTool.readonly).toBe(true)
    expect((await subagentTool.undoFor({}, ctx)).kind).toBe('none')
    expect(subagentTool.resourceKeys({}, ctx)).toEqual([])
  })
})

describe('send_message', () => {
  test('投递并返回 messageId 确认', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const r = await sendMessageTool.execute({ agent_id: 'reviewer', message: 'please check' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('msg_1')
    expect(text(r)).toContain('reviewer')
    expect(stub.sent).toEqual([{ to: 'reviewer', text: 'please check' }])
  })

  test('readonly=true；undo none（已投递不可撤回）', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(sendMessageTool.readonly).toBe(true)
    expect((await sendMessageTool.undoFor({}, ctx)).kind).toBe('none')
  })
})

describe('list_agents', () => {
  test('格式化表格（name/status/label）', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    stub.agentRows = [
      { id: 'c1', name: 'lead', label: 'Lead Agent', status: 'running', mode: 'spawn' },
      { id: 'c2', name: 'lead/reviewer', label: 'Code Reviewer', status: 'idle', mode: 'fork' },
    ]
    const r = await listAgentsTool.execute({ scope: 'descendants' }, ctx)
    expect(r.isError).toBeFalsy()
    const t = text(r)
    expect(t).toContain('NAME')
    expect(t).toContain('STATUS')
    expect(t).toContain('LABEL')
    expect(t).toContain('lead/reviewer')
    expect(t).toContain('Code Reviewer')
    expect(t).toContain('idle')
  })

  test('空列表 → 良性提示', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await listAgentsTool.execute({ scope: 'children' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('No agents found')
  })

  test('readonly=true', () => {
    expect(listAgentsTool.readonly).toBe(true)
  })
})
