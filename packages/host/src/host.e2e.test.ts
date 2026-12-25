import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor, type ScriptStep } from './mock-provider.js'
import type { Project, SessionHeader } from '@aganto/schema'
import { newId } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(handler: (body: any, i: number) => ScriptStep) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-e2e-'))
  const dataDir = path.join(dir, 'data')
  const workspace = path.join(dir, 'ws')
  fs.mkdirSync(workspace)
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'off', reasoningPassback: 'always', supportsTools: true,
    cacheUsageFields: 'none', ignoredParams: [], toolChoiceRestricted: false,
  }])
  host.config.saveProfiles([{
    id: 'default', name: '默认', systemPrompt: '你是测试助手',
    tools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'git', 'Delete', 'Move', 'TodoWrite', 'expand', 'subagent', 'send_message', 'list_agents'],
    providerId: 'mock', params: {},
  }])
  const project: Project = { id: 'p1', path: workspace, name: 'ws', permission: 'auto', createdAt: Date.now() }
  host.store.putProject(project)
  const session: SessionHeader = {
    id: 's1', projectId: 'p1', cwd: workspace, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now(),
  }
  host.store.putSession(session)
  return { host, workspace, dataDir, mock, session }
}

const lastUser = (body: any): string => {
  const users = body.messages.filter((m: any) => m.role === 'user')
  return users[users.length - 1]?.content ?? ''
}
const finished = (host: Host, sid = 's1') => {
  const p = host.projection(sid)
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

describe('e2e：读→plan→人审→Edit→diff（首个 demo）', () => {
  test('manual 档：阻塞→人审→执行→journal→diff', async () => {
    const file = 'a.txt'
    const { host, workspace } = setup((body) => {
      const u = lastUser(body)
      if (u === '改文件') {
        const tools = body.messages.filter((m: any) => m.role === 'tool').length
        if (tools === 0) return { toolCalls: [{ id: 'c1', name: 'Read', args: { file_path: file } }] }
        if (tools === 1) return { toolCalls: [{ id: 'c2', name: 'Edit', args: { file_path: file, old_string: 'hello', new_string: 'world' } }] }
        return { content: '完成' }
      }
      return { content: '完成' }
    })
    fs.writeFileSync(path.join(workspace, file), 'hello aganto')
    host.store.commit([{ t: 'permission.change', projectId: 'p1', sessionId: 's1', payload: { from: 'auto', to: 'manual', by: 'user' } }])
    host.startRun('s1', '改文件')
    // Read 只读免审；Edit 阻塞
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    const pa = host.projection('s1').pendingApprovals[0]
    expect(pa.items.some((i) => i.tool === 'Edit')).toBe(true)
    expect(pa.reasons.length).toBeGreaterThan(0)
    const r = host.decideApproval(pa.approvalId, 'approve', undefined, false)
    expect(r.ok).toBe(true)
    await waitFor(() => finished(host))
    expect(fs.readFileSync(path.join(workspace, file), 'utf8')).toBe('world aganto')
    const proj = host.projection('s1')
    expect(proj.runs[0].finalText).toBe('完成')
    // approval.decided + tool.started + intent 同事务：seq 相邻
    const decided = proj.events.find((e) => e.t === 'approval.decided')!
    const startedEdit = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'c2')!
    expect(startedEdit.seq).toBe(decided.seq + 1)
    const journal = host.store.journalForCall('c2')
    expect(journal.some((j) => j.kind === 'intent')).toBe(true)
    expect(journal.some((j) => j.kind === 'result' && j.postHash)).toBe(true)
    // diff 副产品
    const diff = host.diff('s1', 'c2')!
    expect(diff.diff).toContain('-hello aganto')
    expect(diff.diff).toContain('+world aganto')
  })

  test('auto 档：项目内 Bash 免审；越界拦截；命令记忆精确免审', async () => {
    const { host, workspace } = setup((body) => {
      const u = lastUser(body)
      if (u === '写') {
        const done = body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'w1')
        return done ? { content: 'ok' } : { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'x.txt', content: 'hi' } }] }
      }
      if (u === 'bash') {
        const done = body.messages.some((m: any) => m.role === 'tool' && String(m.content).includes('bash-ok'))
        return done ? { content: 'done' } : { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: 'echo bash-ok' } }] }
      }
      if (u === '越界' || u === '越界2') {
        const cid = u === '越界' ? 'b2' : 'b3'
        const done = body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === cid)
        return done ? { content: 'done' } : { toolCalls: [{ id: cid, name: 'Bash', args: { command: 'cat /etc/hostname' } }] }
      }
      return { content: 'ok' }
    })
    host.startRun('s1', '写')
    await waitFor(() => finished(host))
    expect(fs.readFileSync(path.join(workspace, 'x.txt'), 'utf8')).toBe('hi')
    expect(host.projection('s1').pendingApprovals.length).toBe(0) // auto 非敏感免审

    // 项目内 Bash：免审直接执行
    host.startRun('s1', 'bash')
    await waitFor(() => host.projection('s1').runs.length >= 2 && host.projection('s1').runs[1].finishedSeq !== undefined)
    expect(host.projection('s1').toolCalls.get('b1')?.outcome).toBe('ok')
    expect(host.projection('s1').pendingApprovals.length).toBe(0)

    // 越界路径：拦截人审；remember 按命令精确记忆
    host.startRun('s1', '越界')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    const pa = host.projection('s1').pendingApprovals[0]
    expect(pa.reasons.join()).toContain('workspace 外路径')
    host.decideApproval(pa.approvalId, 'approve', undefined, true)
    await waitFor(() => host.projection('s1').runs.length >= 3 && host.projection('s1').runs[2].finishedSeq !== undefined)

    // 相同命令：记忆命中免审（by memory）
    host.startRun('s1', '越界2')
    await waitFor(() => host.projection('s1').runs.length >= 4 && host.projection('s1').runs[3].finishedSeq !== undefined)
    const decided = host.projection('s1').events.filter((e) => e.t === 'approval.decided')
    expect((decided[decided.length - 1].payload as any).by).toBe('memory')
  })

  test('拒绝：模型收到结构化拒绝结果', async () => {
    const { host } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool && lastUser(body) === '删') return { toolCalls: [{ id: 'd1', name: 'Bash', args: { command: 'rm -rf /' } }] }
      return { content: '已放弃' }
    })
    host.startRun('s1', '删')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'reject')
    await waitFor(() => finished(host))
    const fin = host.projection('s1').toolCalls.get('d1')!
    expect(fin.outcome).toBe('aborted')
    expect(fin.error).toContain('拒绝')
  })
})

describe('中断与队列', () => {
  test('hard 中断：abort HTTP + 合成 result + interrupted', async () => {
    const { host } = setup(() => ({ content: 'x'.repeat(300), chunks: 30, chunkDelayMs: 30 }))
    host.startRun('s1', '慢任务')
    await waitFor(() => host.projection('s1').events.some((e) => e.t === 'llm.request'))
    await new Promise((r) => setTimeout(r, 100))
    host.interrupt('s1', 'hard')
    await waitFor(() => finished(host))
    expect(host.projection('s1').runs[0].stopReason).toBe('interrupted')
  })

  test('soft 中断：跑完当前 tool 后停', async () => {
    const { host, workspace } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 's.txt', content: 'soft' } }] }
      return { content: '不应到达', delayMs: 400 }
    })
    host.startRun('s1', '软')
    // 等第二个 Step 的 llm.request 出现（tool 已跑完），在响应延迟窗口内软中断
    await waitFor(() => host.projection('s1').events.filter((e) => e.t === 'llm.request').length >= 2)
    host.interrupt('s1', 'soft')
    await waitFor(() => finished(host))
    expect(fs.readFileSync(path.join(workspace, 's.txt'), 'utf8')).toBe('soft')
    expect(host.projection('s1').runs[0].stopReason).toBe('interrupted')
  })

  test('队列：busy 排队，run 结束自动推进；可编辑可取消', async () => {
    const { host } = setup((body) => ({ content: `回复:${lastUser(body)}`, delayMs: 60 }))
    host.startRun('s1', '第一')
    const q = host.enqueueOrStart('s1', '第二', 'queue')
    expect(q.queued).toBeDefined()
    host.store.queueEdit(q.queued!.id, '第二改')
    await waitFor(() => host.projection('s1').runs.length >= 2 && finished(host))
    await waitFor(() => host.projection('s1').runs[1]?.finishedSeq !== undefined)
    const texts = host.projection('s1').events.filter((e) => e.t === 'user.msg').map((e) => (e.payload as any).text)
    expect(texts).toContain('第二改')
  })

  test('队列立即发送 sendQueueNow：运行中在当前步骤结束后立即插入，无需等待整个 run 结束', async () => {
    const { host, workspace } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'r1', name: 'Read', args: { file_path: 'x.txt' } }], delayMs: 30 }
      return { content: `最终:${lastUser(body)}`, delayMs: 30 }
    })
    fs.writeFileSync(path.join(workspace, 'x.txt'), 'hi')
    host.startRun('s1', '第一轮')
    const q = host.enqueueOrStart('s1', '插队消息', 'queue').queued!
    expect(host.store.queueList('p1').length).toBe(1)
    host.sendQueueNow(q.id)
    await waitFor(() => finished(host))
    const p = host.projection('s1')
    expect(p.runs.length).toBe(1)
    const texts = p.events.filter((e) => e.t === 'user.msg').map((e) => (e.payload as any).text)
    expect(texts).toEqual(['第一轮', '插队消息'])
  })
})

describe('崩溃恢复', () => {
  test('kill 后重启：indeterminate 对账 + 待审保持待审 + 绝不自动执行', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-recover-'))
    const dataDir = path.join(dir, 'data')
    const host1 = new Host({ dataDir, retryDelays: [1, 1, 1, 1, 1] })
    host1.store.putProject({ id: 'p1', path: dir, name: 'x', permission: 'auto', createdAt: Date.now() })
    host1.store.putSession({
      id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0,
      isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now(),
    })
    fs.writeFileSync(path.join(dir, 'f.txt'), 'before')
    // 模拟崩溃现场：run.started + tool.started(intent) 无 finished；另一 plan 待审
    const { events } = host1.store.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { text: 'x', source: 'user' } },
      { t: 'run.started', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { profileId: 'default', model: 'm', providerId: 'pr' } },
    ])
    const pre = fs.readFileSync(path.join(dir, 'f.txt'))
    const { hashBytes } = await import('./fsjournal.js')
    host1.store.commit([
      { t: 'tool.started', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { callId: 'c1', tool: 'Write', toolVersion: '1', argv: { file_path: 'f.txt', content: 'after' }, resourceKeys: [path.join(dir, 'f.txt')], undo: { kind: 'restore', fidelity: 'exact' }, intent: { kind: 'write-file', resourceKeys: [path.join(dir, 'f.txt')], summary: '写' } } },
    ], [{ callId: 'c1', txId: 'tx', projectId: 'p1', sessionId: 's1', kind: 'intent', path: path.join(dir, 'f.txt'), resourceKey: path.join(dir, 'f.txt'), preHash: hashBytes(pre), preBlobRef: host1.store.blobPut(pre), existed: true }])
    host1.close()
    // 模拟写入已应用但结果未记录
    fs.writeFileSync(path.join(dir, 'f.txt'), 'after')
    const host2 = new Host({ dataDir, retryDelays: [1, 1, 1, 1, 1] })
    cleanups.push(() => host2.close())
    host2.recoverOnStartup()
    const proj = host2.projection('s1')
    const fin = proj.toolCalls.get('c1')!
    expect(fin.outcome).toBe('indeterminate')
    expect(fin.error).toContain('已应用')
    expect(proj.runs[0].stopReason).toBe('error')
    expect(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8')).toBe('after') // 绝不自动 undo
  })
})

describe('SubAgent', () => {
  test('spawn + catalog + 结算通知父级 + list_agents + 容量拒绝', async () => {
    const { host } = setup((body) => {
      const u = lastUser(body)
      if (u === '派子代理') {
        const hasTool = body.messages.some((m: any) => m.role === 'tool')
        return hasTool ? { content: '父完成' } : { toolCalls: [{ id: 'sa1', name: 'subagent', args: { description: '子任务', prompt: '你是子代理', run_in_background: true } }] }
      }
      if (u === '你是子代理') return { content: '子完成' }
      if (u.startsWith('agent ')) return { content: '父收到结算' }
      return { content: 'ok' }
    })
    host.startRun('s1', '派子代理')
    await waitFor(() => host.projection('s1').agents.size > 0)
    const childId = [...host.projection('s1').agents.keys()][0]
    await waitFor(() => finished(host, childId))
    // 结算无条件通知父级（subagent-settled 源）
    await waitFor(() => host.projection('s1').events.some((e) => e.t === 'user.msg' && (e.payload as any).source === 'subagent-settled'))
    await waitFor(() => host.projection('s1').runs.every((r) => r.finishedSeq !== undefined))
    const settled = host.projection('s1').events.find((e) => e.t === 'user.msg' && (e.payload as any).source === 'subagent-settled')!
    expect((settled.payload as any).text).toContain('子完成')
    // 深度 1：子不能再派
    await expect(host.subagentCreate(childId, { description: 'x', prompt: 'x', mode: 'spawn', background: true })).rejects.toThrow('深度')
    // 退役 tombstone
    host.retire(childId, 'done')
    expect(host.projection('s1').agents.get(childId)?.retired).toBe('done')
    expect(host.agentList('s1', 'children').length).toBe(0)
  })

  test('send_message：inbox 先落盘；相邻血缘限制', async () => {
    const { host } = setup(() => ({ content: 'ok' }))
    const { childId } = await host.subagentCreate('s1', { description: 't', prompt: '干活', mode: 'spawn', background: true })
    await waitFor(() => finished(host, childId))
    await waitFor(() => host.projection('s1').runs.every((r) => r.finishedSeq !== undefined))
    const r = await host.agentSend('s1', childId, '继续干')
    expect(r.messageId).toBeTruthy()
    const accepted = host.projection(childId).events.find((e) => e.t === 'message.accepted')!
    expect((accepted.payload as any).text).toBe('继续干')
    await waitFor(() => host.projection(childId).inboxPending.length === 0) // 已消费
    await expect(host.agentSend(childId, '不存在的孙', 'x')).rejects.toThrow()
  })
})

describe('分叉与回放', () => {
  test('fork 复制历史到新 branch；replay 不调模型', async () => {
    const { host, mock } = setup(() => ({ content: '答复' }))
    host.startRun('s1', '问题')
    await waitFor(() => finished(host))
    const reqCount = mock.requests.length
    const seq = host.projection('s1').runs[0].finishedSeq!
    const { newSessionId } = host.fork('s1', seq)
    const forked = host.projection(newSessionId)
    expect(forked.events.some((e) => e.t === 'session.fork')).toBe(true)
    expect(forked.events[0].branchId).not.toBe('main')
    expect(forked.runs[0].finalText).toBe('答复')
    const replay = host.replay(newSessionId)
    expect(replay.steps.length).toBe(1)
    expect(mock.requests.length).toBe(reqCount) // 未调模型
  })
})

describe('上下文编辑', () => {
  test('remove 中插纠偏生效于下一次请求', async () => {
    const { host, mock } = setup((body) => ({ content: `看到${body.messages.filter((m: any) => m.role === 'user').length}条用户消息` }))
    host.startRun('s1', '错误指令')
    await waitFor(() => finished(host))
    const badSeq = host.projection('s1').events.find((e) => e.t === 'user.msg')!.seq
    host.commit([{ t: 'ctx.edit', projectId: 'p1', sessionId: 's1', payload: { op: 'remove', anchorSeq: badSeq } }])
    host.startRun('s1', '正确指令')
    await waitFor(() => host.projection('s1').runs.length >= 2 && host.projection('s1').runs[1].finishedSeq !== undefined)
    const lastReq = mock.requests[mock.requests.length - 1]
    const texts = lastReq.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content)
    expect(texts).not.toContain('错误指令')
    expect(texts).toContain('正确指令')
  })
})

describe('并行工具执行', () => {
  test('同批只读工具并行：started 同事务提交，全部 ok', async () => {
    const { host, workspace } = setup((body) => {
      const done = body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'r2')
      if (!done) return { toolCalls: [
        { id: 'r1', name: 'Read', args: { file_path: 'a.txt' } },
        { id: 'r2', name: 'Read', args: { file_path: 'b.txt' } },
      ] }
      return { content: '完成' }
    })
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'A')
    fs.writeFileSync(path.join(workspace, 'b.txt'), 'B')
    host.startRun('s1', '并行读')
    await waitFor(() => finished(host))
    const proj = host.projection('s1')
    expect(proj.toolCalls.get('r1')?.outcome).toBe('ok')
    expect(proj.toolCalls.get('r2')?.outcome).toBe('ok')
    // 同一批次的 tool.started 在一次 commit 中提交 → seq 相邻
    const s1 = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'r1')!
    const s2 = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'r2')!
    expect(Math.abs(s1.seq - s2.seq)).toBe(1)
  })

  test('资源键不相交的写入并行；同路径写入顺序', async () => {
    const { host, workspace } = setup((body) => {
      const done = body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'w2')
      if (!done) return { toolCalls: [
        { id: 'w1', name: 'Write', args: { file_path: 'x.txt', content: 'X' } },
        { id: 'w2', name: 'Write', args: { file_path: 'y.txt', content: 'Y' } },
      ] }
      const done2 = body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'w3')
      if (!done2) return { toolCalls: [
        { id: 'w3', name: 'Write', args: { file_path: 'x.txt', content: 'X2' } },
        { id: 'w4', name: 'Write', args: { file_path: 'x.txt', content: 'X3' } },
      ] }
      return { content: '完成' }
    })
    host.startRun('s1', '写')
    await waitFor(() => finished(host))
    const proj = host.projection('s1')
    expect(proj.toolCalls.get('w1')?.outcome).toBe('ok')
    expect(proj.toolCalls.get('w2')?.outcome).toBe('ok')
    const s1 = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'w1')!
    const s2 = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'w2')!
    expect(Math.abs(s1.seq - s2.seq)).toBe(1) // 不相交 → 同批
    const s3 = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'w3')!
    const s4 = proj.events.find((e) => e.t === 'tool.started' && (e.payload as any).callId === 'w4')!
    expect(Math.abs(s3.seq - s4.seq)).toBeGreaterThan(1) // 同路径 → 分批顺序
    expect(fs.readFileSync(path.join(workspace, 'x.txt'), 'utf8')).toBe('X3')
  })
})

describe('insert 边界', () => {
  test('run 结束后残留的 insert 项自动推进为新 run', async () => {
    const { host } = setup((body) => ({ content: `答:${lastUser(body)}`, delayMs: 150 }))
    host.startRun('s1', '第一')
    await waitFor(() => host.projection('s1').events.some((e) => e.t === 'llm.request'))
    host.enqueueOrStart('s1', '插入消息', 'insert')
    await waitFor(() => host.projection('s1').runs.length >= 2 && host.projection('s1').runs[1].finishedSeq !== undefined)
    expect(host.projection('s1').runs[1].finalText).toBe('答:插入消息')
    expect(host.store.queueList('p1').length).toBe(0)
  })
})
