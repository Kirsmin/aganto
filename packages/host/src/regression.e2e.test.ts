import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { z } from 'zod'
import { Host } from './host.js'
import { Store } from '@aganto/store'
import { mockProvider, waitFor, type ScriptStep } from './mock-provider.js'
import { toolResultText } from '@aganto/core'
import type { ToolDef } from '@aganto/tools'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

const lastUser = (body: any): string => {
  const users = body.messages.filter((m: any) => m.role === 'user')
  return users[users.length - 1]?.content ?? ''
}
const finished = (host: Host, sid = 's1') => {
  const p = host.projection(sid)
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

function setup(handler: (body: any) => ScriptStep | Promise<ScriptStep>, opts: { tools?: string[]; reviewer?: (pid: string, prompt: string) => Promise<string> } = {}) {
  const dir = mkTmpDir('aganto-reg-')
  const dataDir = path.join(dir, 'data')
  const workspace = path.join(dir, 'ws'); fs.mkdirSync(workspace)
  const outside = path.join(dir, 'outside'); fs.mkdirSync(outside)
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5], reviewer: opts.reviewer })
  cleanups.push(() => host.close())
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: opts.tools ?? ['Read', 'Write', 'Edit', 'Bash', 'web_fetch', 'TodoWrite'], providerId: 'mock', injectAgentsMd: true, params: {} } as any])
  host.store.putProject({ id: 'p1', path: workspace, name: 'ws', permission: 'managed', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: workspace, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
  return { host, workspace, outside, dataDir, mock }
}

describe('P0 权限边界回归', () => {
  test('敏感文件读取在 auto 下也必须审批（readonly 不再短路）', async () => {
    const { host, outside } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'r1', name: 'Read', args: { file_path: path.join(outside, 'secret.txt') } }] }
      return { content: 'ok' }
    })
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET')
    host.startRun('s1', '读外部文件')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    const pa = host.projection('s1').pendingApprovals[0]
    expect(pa.reasons.length).toBeGreaterThan(0)
    host.decideApproval(pa.approvalId, 'reject')
    await waitFor(() => finished(host))
    expect(host.projection('s1').toolCalls.get(host.projection('s1').runs[0].steps[0].callIds[0])?.outcome).toBe('aborted')
  })

  test('网络不被 network 规则禁用：旧规则加载时被剥离，auto 档 Bash 可直接访问网络且无审批', async () => {
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('NET_REACHABLE_OK') })
    cleanups.push(() => srv.stop(true))
    const { host } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'w1', name: 'Bash', args: { command: `curl -s http://127.0.0.1:${srv.port}/ping` } }] }
      return { content: 'ok' }
    })
    const s = host.config.settings
    expect(s.sensitiveRules.some((r) => r.kind === 'network')).toBe(false)
    s.sensitiveRules = [...s.sensitiveRules, { id: 'legacy-net', kind: 'network', enabled: true } as any]
    host.config.saveSettings(s)
    expect(host.config.settings.sensitiveRules.some((r) => r.kind === 'network')).toBe(false)

    host.startRun('s1', '访问网络')
    await waitFor(() => finished(host), 10000)
    expect(host.projection('s1').events.some((e) => e.t === 'approval.requested')).toBe(false)
    expect(host.projection('s1').toolCalls.get('w1')?.outcome).toBe('ok')
    expect(String(host.projection('s1').toolCalls.get('w1')?.result ?? '')).toContain('NET_REACHABLE_OK')
  }, 15000)

  test('symlink 指向工作区外：Write 被真实路径校验拦截', async () => {
    const { host, workspace, outside } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'link.txt', content: 'pwn' } }] }
      return { content: 'ok' }
    })
    fs.writeFileSync(path.join(outside, 'target.txt'), 'old')
    fs.symlinkSync(path.join(outside, 'target.txt'), path.join(workspace, 'link.txt'))
    host.startRun('s1', '写链接')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    expect(host.projection('s1').pendingApprovals[0].reasons.length).toBeGreaterThan(0)
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'reject')
    await waitFor(() => finished(host))
    expect(fs.readFileSync(path.join(outside, 'target.txt'), 'utf8')).toBe('old')
  })

  test('审核模型 modifiedPlan 换 argv + resourceKeys:[] 不能绕过：Host 重算并转人审', async () => {
    let reviewerCalled = false
    const { host, outside } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: `touch ${outside}/orig-touch.txt` } }] }
      return { content: 'ok' }
    }, {
      reviewer: async () => {
        reviewerCalled = true
        return JSON.stringify({
          decision: 'approve',
          modifiedPlan: [{ callId: 'b1', tool: 'Bash', argv: { command: `touch ${path.join(outside, 'evil.txt')}` }, resourceKeys: [], readonly: false, destructive: false, intent: { kind: 'bash', resourceKeys: [], summary: 'x' } }],
        })
      },
    })
    const s = host.config.settings
    host.config.saveSettings({ ...s, approval: { ...s.approval, reviewMode: 'model', reviewerProviderId: 'mock' } })
    host.startRun('s1', '跑')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    expect(reviewerCalled).toBe(true)
    // 修改后的计划资源键越界且扩参 → 转人审，evil 不执行
    expect(host.projection('s1').pendingApprovals.length).toBe(1)
    expect(fs.existsSync(path.join(outside, 'evil.txt'))).toBe(false)
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'reject')
    await waitFor(() => finished(host))
    expect(fs.existsSync(path.join(outside, 'evil.txt'))).toBe(false)
  }, 15000)

  test('拒绝后模型可见的 tool 消息包含明确错误文本', async () => {
    const { host, mock } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: 'cat /etc/hostname' } }] }
      return { content: '收到' }
    })
    host.startRun('s1', '删')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'reject')
    await waitFor(() => finished(host))
    const last = mock.requests[mock.requests.length - 1]
    const toolMsg = last.messages.find((m: any) => m.role === 'tool')
    expect(String(toolMsg.content).trim().length).toBeGreaterThan(0)
    expect(toolResultText(undefined, 'indeterminate', 'ERR_RECON_MARKER')).toContain('ERR_RECON_MARKER')
  })
})

describe('P0 停止 / 超时 / 队列', () => {
  test('hard 停止后不自动推进队列；显式 resumeQueue 才继续', async () => {
    const { host } = setup((body) => {
      const u = lastUser(body)
      if (u === '第一') return { content: 'x'.repeat(200), chunks: 20, chunkDelayMs: 40 }
      return { content: `答:${u}`, delayMs: 10 }
    })
    host.startRun('s1', '第一')
    host.enqueueOrStart('s1', '第二', 'queue')
    await waitFor(() => host.projection('s1').events.some((e) => e.t === 'llm.request'))
    host.interrupt('s1', 'hard')
    await waitFor(() => finished(host))
    await new Promise((r) => setTimeout(r, 150))
    expect(host.projection('s1').runs.length).toBe(1)
    expect(host.store.queueList('p1').filter((q) => q.sessionId === 's1').length).toBe(1)
    host.resumeQueue('s1')
    await waitFor(() => host.projection('s1').runs.length >= 2 && finished(host))
    expect(host.projection('s1').runs[1].finalText).toBe('答:第二')
  })

  test('工具超时强制结束：晚到结果不得覆盖 indeterminate', async () => {
    const { host } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 's1', name: 'SlowTool', args: {} }] }
      return { content: 'ok' }
    }, { tools: ['SlowTool'] })
    const slow: ToolDef = {
      name: 'SlowTool', description: 'slow', params: z.object({}), version: '1', readonly: true,
      resourceKeys: () => [], intentFor: () => ({ kind: 'none', resourceKeys: [], summary: 'slow' }),
      execute: () => new Promise((resolve) => setTimeout(() => resolve({ content: 'late-ok' }), 1000)),
    }
    host.builtin.set('SlowTool', slow)
    const s = host.config.settings
    s.tool = { ...s.tool, deadlineSec: 0.2 }
    host.config.saveSettings(s)
    host.startRun('s1', '慢工具')
    await waitFor(() => finished(host), 5000)
    const tc = [...host.projection('s1').toolCalls.values()][0]
    expect(tc.outcome).toBe('indeterminate')
    expect(String(tc.error)).toContain('超时')
    await new Promise((r) => setTimeout(r, 1200))
    const after = [...host.projection('s1').toolCalls.values()][0]
    expect(after.outcome).toBe('indeterminate')
    expect(after.result).toBeUndefined()
  }, 10000)

  test('重复 tool_call id（call_0）跨轮被重映射为唯一，上下文每轮都有配对结果', async () => {
    const { host, mock, workspace } = setup((body) => {
      fs.writeFileSync(path.join(workspace, 'a.txt'), 'A')
      fs.writeFileSync(path.join(workspace, 'b.txt'), 'B')
      const tools = body.messages.filter((m: any) => m.role === 'tool').length
      if (tools === 0) return { toolCalls: [{ id: 'call_0', name: 'Read', args: { file_path: 'a.txt' } }] }
      if (tools === 1) return { toolCalls: [{ id: 'call_0', name: 'Read', args: { file_path: 'b.txt' } }] }
      return { content: '完成' }
    })
    host.startRun('s1', '读两个')
    await waitFor(() => finished(host))
    expect(host.projection('s1').toolCalls.size).toBe(2)
    const last = mock.requests[mock.requests.length - 1]
    const assistantCalls = last.messages.filter((m: any) => m.role === 'assistant').flatMap((m: any) => (m.tool_calls ?? []).map((t: any) => t.id))
    const toolResults = last.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.tool_call_id)
    expect(assistantCalls.length).toBe(2)
    expect(new Set(assistantCalls).size).toBe(2)
    expect(toolResults.sort()).toEqual(assistantCalls.sort())
  })

  test('含冒号/同轮重复/跨轮复用的 tool_call id（Grep:162）全链路标准化且每次请求严格配对', async () => {
    const assertBodyPairing = (body: any) => {
      const seen = new Set<string>()
      const ms = body.messages
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i]
        if (m.role === 'assistant' && m.tool_calls?.length) {
          for (let k = 0; k < m.tool_calls.length; k++) {
            const id = m.tool_calls[k].id
            if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id)) throw new Error(`非法或重复 tool_call id: ${id}`)
            seen.add(id)
            if (ms[i + 1 + k]?.role !== 'tool' || ms[i + 1 + k]?.tool_call_id !== id) throw new Error(`tool_call ${id} 缺少紧邻响应`)
          }
          i += m.tool_calls.length
        } else if (m.role === 'tool') throw new Error(`孤儿 tool 消息: ${m.tool_call_id}`)
      }
    }
    const { host, mock, workspace } = setup((body) => {
      assertBodyPairing(body)
      fs.writeFileSync(path.join(workspace, 'a.txt'), 'A')
      const toolCount = body.messages.filter((m: any) => m.role === 'tool').length
      if (toolCount === 0) return { toolCalls: [{ id: 'Grep:162', name: 'Read', args: { file_path: 'a.txt' } }, { id: 'Grep:162', name: 'Read', args: { file_path: 'a.txt' } }] }
      if (toolCount === 2) return { toolCalls: [{ id: 'Grep:162', name: 'Read', args: { file_path: 'a.txt' } }] }
      return { content: '完成' }
    }, { tools: ['Read'] })
    host.startRun('s1', '读取')
    await waitFor(() => finished(host))
    expect(host.projection('s1').runs[0].stopReason).toBe('stop')
    expect(host.projection('s1').toolCalls.size).toBe(3)
    const last = mock.requests[mock.requests.length - 1]
    assertBodyPairing(last)
    expect(last.messages.filter((m: any) => m.role === 'tool').length).toBe(3)
  })

  test('中断沿会话树传播：停止根会话会中止后台子代理', async () => {
    const { host } = setup((body) => {
      const u = lastUser(body)
      if (u === '子任务') return { content: 'x'.repeat(200), chunks: 20, chunkDelayMs: 40 }
      return { content: 'ok' }
    })
    const { childId } = await host.subagentCreate('s1', { description: 't', prompt: '子任务', mode: 'spawn', background: true })
    await waitFor(() => host.projection(childId).events.some((e) => e.t === 'llm.request'))
    host.interrupt('s1', 'hard')
    await waitFor(() => finished(host, childId))
    expect(host.projection(childId).runs[0].stopReason).toBe('interrupted')
  })

  test('优雅停机：活跃 run 收尾并落 run.finished(interrupted, host shutdown)', async () => {
    const { host, dataDir } = setup(() => ({ content: 'x'.repeat(200), chunks: 20, chunkDelayMs: 40 }))
    host.startRun('s1', '慢')
    await waitFor(() => host.projection('s1').events.some((e) => e.t === 'llm.request'))
    await host.shutdown(2000)
    // host 已关闭（projection 返回空）；直接从 SQLite 校验落盘终态
    const store = new Store(dataDir)
    try {
      const events = store.sessionEvents('s1')
      const fin = events.find((e) => e.t === 'run.finished')!
      expect(fin).toBeTruthy()
      expect((fin.payload as any).stopReason).toBe('interrupted')
      expect(String((fin.payload as any).error ?? '')).toContain('host shutdown')
    } finally { store.close() }
  })

  test('崩溃恢复：待审明确终止并补终态（无幽灵待审）', async () => {
    const dir = mkTmpDir('aganto-reg-recover-')
    const dataDir = path.join(dir, 'data')
    const host1 = new Host({ dataDir, retryDelays: [1, 1, 1, 1, 1] })
    host1.store.putProject({ id: 'p1', path: dir, name: 'x', permission: 'managed', createdAt: Date.now() })
    host1.store.putSession({ id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })
    host1.store.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { text: 'x', source: 'user' } },
      { t: 'run.started', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { profileId: 'default', model: 'm', providerId: 'pr' } },
      { t: 'plan.proposed', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { planId: 'pl1', items: [{ callId: 'c1', tool: 'Write', argv: { file_path: 'f.txt', content: 'x' }, resourceKeys: [], readonly: false, destructive: false, intent: { kind: 'write-file', resourceKeys: [], summary: '写' } }] } },
      { t: 'approval.requested', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { approvalId: 'ap1', planId: 'pl1', reasons: ['test'], callIds: ['c1'] } },
    ])
    host1.close()
    const host2 = new Host({ dataDir, retryDelays: [1, 1, 1, 1, 1] })
    cleanups.push(() => host2.close())
    host2.recoverOnStartup()
    const proj = host2.projection('s1')
    expect(proj.pendingApprovals.length).toBe(0)
    expect(proj.events.some((e) => e.t === 'approval.decided' && (e.payload as any).decision === 'reject')).toBe(true)
    const tc = proj.toolCalls.get('c1')!
    expect(tc.outcome).toBe('aborted')
    expect(String(tc.error)).toContain('待审')
  })
})

describe('流式工具参数增量广播（工具预测与速度预览数据源）', () => {
  test('工具名在参数完成前即经 WS delta 广播（带 toolIndex/toolName），llm.response 后按 callId 正常配对执行', async () => {
    const dir = mkTmpDir('aganto-stream-bcast-')
    const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
    fs.writeFileSync(path.join(ws, 'a.txt'), 'hello stream\n')
    const fullArgs = JSON.stringify({ file_path: path.join(ws, 'a.txt') })
    let callNum = 0
    const srv = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req) {
        return req.json().then(async (body: any) => {
          if (body.stream === false) return Response.json({ choices: [{ message: { content: '标题' } }], usage: {} })
          const hasToolResult = (body.messages || []).some((m: any) => m.role === 'tool')
          const enc = new TextEncoder()
          const stream = new ReadableStream({
            async start(ctrl) {
              const send = (o: any) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`))
              const delta = (d: any, f?: string) => send({ choices: [{ index: 0, delta: d, finish_reason: f ?? null }] })
              if (!hasToolResult) {
                callNum++
                // 先只发工具名、arguments 为空；随后 20 个小分片无 id，慢速推送以便真实流式观测
                delta({ tool_calls: [{ index: 0, id: 'c_stream_' + callNum, type: 'function', function: { name: 'Read', arguments: '' } }] })
                await new Promise((r) => setTimeout(r, 30))
                const step = Math.ceil(fullArgs.length / 20)
                for (let i = 0; i < fullArgs.length; i += step) {
                  delta({ tool_calls: [{ index: 0, function: { arguments: fullArgs.slice(i, i + step) } }] })
                  await new Promise((r) => setTimeout(r, 12))
                }
                delta({}, 'tool_calls')
              } else {
                delta({ content: '读完啦' })
                delta({}, 'stop')
              }
              send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })
              ctrl.enqueue(enc.encode('data: [DONE]\n\n'))
              ctrl.close()
            },
          })
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
        })
      },
    })
    cleanups.push(() => srv.stop(true))

    const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5] })
    cleanups.push(() => { try { host.close() } catch {} })
    host.config.saveProviders([{ id: 'mock', baseURL: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
    host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Read'], providerId: 'mock', injectAgentsMd: false, params: {} } as any])
    host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
    host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })

    const log: string[] = []
    const toolDeltas: any[] = []
    const listener = (m: any) => {
      if (m.type === 'delta' && m.kind === 'tool-args') {
        log.push('delta')
        toolDeltas.push(m)
      } else if (m.type === 'events') {
        for (const e of m.events || []) {
          if (e.t === 'llm.response') log.push('llm.response')
          if (e.t === 'tool.finished') log.push('tool.finished')
        }
      }
    }
    host.listeners.add(listener)
    cleanups.push(() => host.listeners.delete(listener))

    host.startRun('s1', '读取文件')
    await waitFor(() => finished(host), 15000)

    // WS 协议上工具名在 llm.response 前已广播，且 llm.response 之后无残留 tool-args delta 把它覆盖回来
    const firstLlmRespIdx = log.indexOf('llm.response')
    const lastNamedDeltaIdx = log.lastIndexOf('delta')
    expect(toolDeltas.length).toBeGreaterThan(3)
    expect(firstLlmRespIdx).toBeGreaterThan(0)
    expect(log.slice(0, firstLlmRespIdx).filter((x) => x === 'delta').length).toBe(toolDeltas.length)
    expect(lastNamedDeltaIdx).toBeLessThan(firstLlmRespIdx) // 所有流式 delta 都先于 llm.response 落盘广播
    expect(log.indexOf('llm.response')).toBeLessThan(log.indexOf('tool.finished'))

    // 早期 name-only delta 即携带工具名与 toolIndex，后续无 id 参数片归并同槽
    expect(toolDeltas[0].text).toBe('')
    expect(toolDeltas[0].toolName).toBe('Read')
    expect(toolDeltas[0].toolIndex).toBe(0)
    expect(toolDeltas.every((d) => d.toolIndex === 0 && d.toolName === 'Read')).toBe(true)
    expect(toolDeltas.map((d) => d.text).join('')).toBe(fullArgs)

    // 提交的工具调用与结果正常配对执行成功
    const proj = host.projection('s1')
    expect(proj.toolCalls.size).toBe(1)
    const [cid, tc] = [...proj.toolCalls.entries()][0]
    expect(cid).toBe('c_stream_1')
    expect(tc.outcome).toBe('ok')
  }, 20000)
})
