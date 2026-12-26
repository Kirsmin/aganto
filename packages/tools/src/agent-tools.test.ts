import { describe, expect, test } from 'bun:test'
import { agentOutputTool } from './agent-output.js'
import { agentControlTool } from './agent-control.js'
import { makeCtx, makeTmpDir } from './testutil.js'
import type { AgentInspectResult } from './types.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

const snap: AgentInspectResult = {
  id: 'c_1', name: 'lead/reviewer', label: '审查代码', status: 'running', mode: 'spawn',
  model: 'm-x', providerId: 'p1', lastActivity: '正在执行工具 Read', pendingApprovals: 0,
  finalText: '部分结论', recent: ['[助手] 先看文件', '[工具请求] Read(...)'], createdAt: 1, lastEventTs: 9,
  usage: { inputTokens: 120, outputTokens: 30, cacheHitTokens: 80, cacheMissTokens: 40 },
}

describe('agent_output 工具', () => {
  test('无 wait 时走 inspect 并格式化进度/模型/最近活动/结果', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const svc = ctx.services.subagents
    let inspected: any[] = []
    svc.inspect = (key, limit) => { inspected.push([key, limit]); return snap }
    const r = await agentOutputTool.execute({ agent_id: 'reviewer', limit: 5 }, ctx)
    expect(r.isError).toBeFalsy()
    expect(inspected).toEqual([['reviewer', 5]])
    const t = text(r)
    expect(t).toContain('lead/reviewer')
    expect(t).toContain('m-x')
    expect(t).toContain('部分结论')
    expect(t).toContain('正在执行工具 Read')
  })

  test('wait=true 走 wait 并标记超时未打断；服务抛错返回 isError', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const svc = ctx.services.subagents
    svc.inspect = () => { throw new Error('should not call inspect when wait') }
    svc.wait = async (_key, timeoutMs) => ({ ...snap, waitTimedOut: timeoutMs === 500, status: timeoutMs === 500 ? 'running' : 'idle' })
    const r1 = await agentOutputTool.execute({ agent_id: 'c_1', wait: true, timeout_ms: 500 }, ctx)
    expect(text(r1)).toContain('wait timed out')
    const r2 = await agentOutputTool.execute({ agent_id: 'c_1', wait: true, timeout_ms: 900 }, ctx)
    expect(text(r2)).not.toContain('wait timed out')

    svc.inspect = () => { throw new Error('not found child') }
    const bad = await agentOutputTool.execute({ agent_id: 'nope' }, ctx)
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain('not found child')
  })

  test('参数边界校验：timeout_ms 上限与 limit 范围', () => {
    expect(agentOutputTool.params.safeParse({ agent_id: 'a', timeout_ms: 999_999 }).success).toBe(false)
    expect(agentOutputTool.params.safeParse({ agent_id: 'a', limit: 0 }).success).toBe(false)
    expect(agentOutputTool.params.safeParse({ agent_id: 'a', wait: true }).success).toBe(true)
  })
})

describe('agent_control 工具', () => {
  test('interrupt 默认 level=hard 并透传 message；retire 透传 reason', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const svc = ctx.services.subagents
    const calls: any[] = []
    svc.interrupt = async (key, level, msg) => { calls.push(['i', key, level, msg]); return { id: key, name: 'childA', wasRunning: true } }
    svc.retire = (key, reason) => { calls.push(['r', key, reason]); return { id: key, name: 'childA' } }
    const r1 = await agentControlTool.execute({ agent_id: 'childA', action: 'interrupt', message: '换方向' }, ctx)
    expect(r1.isError).toBeFalsy()
    expect(calls[0]).toEqual(['i', 'childA', 'hard', '换方向'])
    const r2 = await agentControlTool.execute({ agent_id: 'childA', action: 'retire', reason: 'done' }, ctx)
    expect(r2.isError).toBeFalsy()
    expect(calls[1]).toEqual(['r', 'childA', 'done'])
  })

  test('非法 action 拒绝；目标不存在返回 isError', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(agentControlTool.params.safeParse({ agent_id: 'a', action: 'kill' }).success).toBe(false)
    ctx.services.subagents.retire = () => { throw new Error('not a descendant') }
    const r = await agentControlTool.execute({ agent_id: 'lead', action: 'retire' }, ctx)
    expect(r.isError).toBe(true)
  })
})
