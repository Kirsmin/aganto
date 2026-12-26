import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { mkTmpDir } from './test-utils.js'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { Settings } from '@aganto/schema'
import type { ToolContext } from '@aganto/tools'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup() {
  const dir = mkTmpDir('aganto-sup-')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws)
  const mock = mockProvider((body) => {
    const users = (body.messages || []).filter((m: any) => m.role === 'user')
    const last = String(users[users.length - 1]?.content ?? '')
    if (body.stream === false) return { content: '标题' }
    if (last.includes('改为B')) return { content: 'B方向完成' }
    if (last.includes('慢任务')) return { content: '慢任务最终结果', chunks: 8, chunkDelayMs: 45 }
    return { content: `答:${last.slice(0, 24)}` }
  }, { models: ['main-model', 'sub-model'] })
  cleanups.push(() => mock.stop())
  const mock2 = mockProvider(() => ({ content: '二号服务答复' }), { models: ['m2', 'm2-pro'] })
  cleanups.push(() => mock2.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([
    {
      id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'main-model', models: [
        { model: 'main-model' },
        { model: 'sub-model', thinking: 'low', contextWindow: 64000, thinkingLevels: { low: { reasoning_effort: 'minimal' } } },
      ],
      thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'deepseek', ignoredParams: [], vision: false, apiStyle: 'chat',
      thinkingLevels: { low: { reasoning_effort: 'low' } },
    },
    {
      id: 'mock2', baseURL: mock2.url, apiKey: 'k2', model: 'm2', models: [{ model: 'm2' }, { model: 'm2-pro' }], thinking: 'off', reasoningPassback: 'always',
      supportsTools: true, cacheUsageFields: 'openai', ignoredParams: [], vision: false, apiStyle: 'chat',
    },
  ])
  host.config.saveProfiles([{ id: 'default', name: '默认', systemPrompt: 'sys', tools: ['subagent'], providerId: 'mock2', injectAgentsMd: false, params: { temperature: 0.7 } }])
  host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'auto', createdAt: Date.now() })
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0,
    isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
  })
  return { host, mock, mock2, ws }
}

function toolCtx(host: Host, sessionId = 's1'): ToolContext {
  return host.makeToolContext(sessionId, new AbortController().signal, 60_000, [])
}

function toolText(r: any): string {
  return typeof r.content === 'string' ? r.content : r.content.preview
}

const runsDone = (host: Host, sid: string) => {
  const rs = host.projection(sid).runs
  return rs.length > 0 && rs.every((r) => r.finishedSeq !== undefined)
}

describe('子代理独立模型与工作模式解耦', () => {
  test('设置子代理默认模型生效（含模型级 thinkingLevels 覆盖、无 temperature）；工具 model 参数可跨 Provider 匹配', async () => {
    const { host, mock, mock2 } = setup()
    const st = Settings.parse(host.config.settings)
    st.subagent.providerId = 'mock'
    st.subagent.model = 'sub-model'
    host.config.saveSettings(st)

    const a = await host.subagentCreate('s1', { description: 'A', prompt: '任务A', mode: 'spawn', background: true, isolation: 'shared' })
    await waitFor(() => runsDone(host, a.childId))
    const startedA = host.projection(a.childId).events.find((e) => e.t === 'run.started')!
    expect((startedA.payload as any).model).toBe('sub-model')
    expect((startedA.payload as any).providerId).toBe('mock')
    const chatA = mock.requests.find((r: any) => r.stream !== false && r.messages.some((m: any) => String(m.content).includes('任务A')))
    expect(chatA.model).toBe('sub-model')
    expect(chatA.reasoning_effort).toBe('minimal') // 模型条目覆盖 Provider 同档位 reasoning_effort=low
    expect(chatA.temperature).toBeUndefined()

    const b = await host.subagentCreate('s1', { description: 'B', prompt: '任务B', model: 'm2-pro', mode: 'spawn', background: true, isolation: 'shared' })
    await waitFor(() => runsDone(host, b.childId))
    const startedB = host.projection(b.childId).events.find((e) => e.t === 'run.started')!
    expect((startedB.payload as any).providerId).toBe('mock2')
    expect((startedB.payload as any).model).toBe('m2-pro')
    expect(mock2.requests.some((r: any) => r.model === 'm2-pro')).toBe(true)
  })

  test('未配置子代理模型时继承主会话当前模型（而非工作模式 providerId），后续 send_message 轮次保持同一模型', async () => {
    const { host } = setup()
    host.setSessionModelSelection('s1', 'mock', 'sub-model')
    const child = await host.subagentCreate('s1', { description: 'c', prompt: '第一轮', mode: 'spawn', background: true, isolation: 'shared' })
    await waitFor(() => runsDone(host, child.childId) && !host.runtime(child.childId).activeRun)
    await host.agentSend('s1', child.childId, '第二轮追问')
    await waitFor(() => host.projection(child.childId).runs.length >= 2 && runsDone(host, child.childId))
    const started = host.projection(child.childId).events.filter((e) => e.t === 'run.started')
    expect(started.length).toBe(2)
    for (const e of started) {
      expect((e.payload as any).model).toBe('sub-model')
      expect((e.payload as any).providerId).toBe('mock')
    }
    expect(host.store.getSession(child.childId)?.modelName).toBe('sub-model')
    // 主会话工作模式里写了 providerId=mock2 也不影响主会话所选模型（未显式覆盖时）
    host.setSessionModelSelection('s1', 'mock', 'sub-model')
    host.startRun('s1', '主会话继续')
    await waitFor(() => runsDone(host, 's1'))
    expect(host.projection('s1').events.find((e) => e.t === 'run.started')).toBeTruthy()
    const lastStart = host.projection('s1').events.filter((e) => e.t === 'run.started').pop()!
    expect((lastStart.payload as any).providerId).toBe('mock')
    expect((lastStart.payload as any).model).toBe('sub-model')
  })

  test('旧配置缓存枚举读取兼容且保存归一 default；models 首项同步默认 model', () => {
    const { host } = setup()
    expect(host.config.providers[0].cacheUsageFields).toBe('default')
    expect(host.config.providers[0].model).toBe('main-model')
    expect(host.config.providers[0].models?.length).toBe(2)
  })
})

describe('主代理监视与操作子代理', () => {
  test('启用 subagent 的旧模式自动获得监督工具；list_agents/agent_output 报告真实进度、模型与结果', async () => {
    const { host } = setup()
    const names = host.buildToolList('s1').map((t) => t.name)
    expect(names).toContain('subagent')
    expect(names).toContain('agent_output')
    expect(names).toContain('agent_control')
    expect(names).toContain('list_agents')

    const ctx = toolCtx(host)
    const subTool = host.builtin.get('subagent')!
    const listTool = host.builtin.get('list_agents')!
    const outTool = host.builtin.get('agent_output')!

    const spawn = await subTool.execute({ description: '慢活', prompt: '慢任务1', run_in_background: true, isolation: 'shared' }, ctx)
    expect(spawn.isError).toBeFalsy()
    const childId = /childId (\S+)\)/.exec(toolText(spawn))?.[1] || ''
    expect(childId).toBeTruthy()

    const lst = toolText(await listTool.execute({ scope: 'children' }, ctx))
    expect(lst).toContain(childId)
    expect(lst).toContain('MODEL')
    expect(lst).toContain('main-model')

    // 短超时等待：超时返回当前进度快照，不中断子代理
    const shortWait = await outTool.execute({ agent_id: childId, wait: true, timeout_ms: 100 }, ctx)
    expect(shortWait.isError).toBeFalsy()
    expect(toolText(shortWait)).toContain('wait timed out')
    expect(host.runtime(childId).activeRun).toBeTruthy()

    const settled = await outTool.execute({ agent_id: 'agent-1', wait: true, timeout_ms: 8000 }, ctx)
    expect(settled.isError).toBeFalsy()
    expect(toolText(settled)).toContain('慢任务最终结果')
    expect(host.store.getSession(childId)?.retiredAt ?? null).toBeNull()
  }, 15000)

  test('agent_control 硬中断并下发新指令；retire 归档终止；越权操作祖先/他人子树被拒绝', async () => {
    const { host } = setup()
    const ctx = toolCtx(host)
    const subTool = host.builtin.get('subagent')!
    const ctlTool = host.builtin.get('agent_control')!
    const outTool = host.builtin.get('agent_output')!

    const spawn = await subTool.execute({ description: '长任务', prompt: '慢任务2', run_in_background: true, isolation: 'shared' }, ctx)
    const childId = /childId (\S+)\)/.exec(toolText(spawn))?.[1] || ''
    await waitFor(() => host.projection(childId).events.some((e) => e.t === 'llm.request'))

    // 后代不能通过 agent_control 操作父级 lead
    const forbidSelf = await ctlTool.execute({ agent_id: 'lead', action: 'retire' }, toolCtx(host, childId))
    expect(forbidSelf.isError).toBe(true)

    const redir = await ctlTool.execute({ agent_id: childId, action: 'interrupt', level: 'hard', message: '改为B方案' }, ctx)
    expect(redir.isError).toBeFalsy()
    await waitFor(() => {
      const p = host.projection(childId)
      const last = p.runs[p.runs.length - 1]
      return p.runs.length >= 2 && last?.finishedSeq !== undefined && !host.runtime(childId).activeRun
    }, 10000)
    const proj = host.projection(childId)
    expect(proj.runs[0].stopReason).toBe('interrupted')
    expect(proj.runs[proj.runs.length - 1].finalText).toBe('B方向完成')
    expect(proj.events.some((e) => e.t === 'user.msg' && (e.payload as any).text === '改为B方案')).toBe(true)

    const ret = await ctlTool.execute({ agent_id: childId, action: 'retire', reason: '任务完成清理' }, ctx)
    expect(ret.isError).toBeFalsy()
    expect(host.store.getSession(childId)?.retiredAt).toBeTruthy()

    const afterRetire = await outTool.execute({ agent_id: childId }, ctx)
    expect(toolText(afterRetire)).toContain('retired')
  }, 20000)

  test('agentSend 在子会话被硬停（queueHold）后仍能唤醒空闲子代理', async () => {
    const { host } = setup()
    const child = await host.subagentCreate('s1', { description: 'c', prompt: '初始', mode: 'spawn', background: true, isolation: 'shared' })
    await waitFor(() => runsDone(host, child.childId) && !host.runtime(child.childId).activeRun)
    host.interrupt(child.childId, 'hard', { tree: false })
    expect(host.runtime(child.childId).queueHold).toBe(true)
    await host.agentSend('s1', child.childId, '新指令继续')
    await waitFor(() => host.projection(child.childId).runs.length >= 2 && runsDone(host, child.childId))
    expect(host.projection(child.childId).events.some((e) => e.t === 'user.msg' && (e.payload as any).text === '新指令继续')).toBe(true)
  }, 15000)
})

import { buildApp } from './server.js'
import { Auth, COOKIE_NAME } from './auth.js'

describe('模型列表与按次模型 HTTP 接口', () => {
  test('自动拉取 /models（掩码 key 回填）、/api/run model 参数与 PATCH 会话模型', async () => {
    const { host, mock } = setup()
    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const { app, websocket } = buildApp(host, { uiDist: path.join(mkTmpDir('ui-'), 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const login = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    expect(cookie.startsWith(COOKIE_NAME)).toBe(true)
    const headers = { cookie, 'content-type': 'application/json' }

    const saved = host.config.providers[0]
    const fetched = await (await fetch(`${base}/api/providers/models`, {
      method: 'POST', headers,
      body: JSON.stringify({ ...saved, apiKey: `****${'k'.slice(-4)}` }),
    })).json()
    expect(fetched.ok).toBe(true)
    expect(fetched.models).toEqual(['main-model', 'sub-model'])
    expect(mock.modelRequests.at(-1)?.authorization).toBe('Bearer k')

    const r1 = await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ sessionId: 's1', text: '指定 sub-model', providerIdOverride: 'mock', model: 'sub-model' }),
    })
    expect(r1.status).toBe(200)
    await waitFor(() => runsDone(host, 's1'))
    expect(host.projection('s1').runs[0]).toBeTruthy()
    const start1 = host.projection('s1').events.filter((e) => e.t === 'run.started').at(-1)!
    expect((start1.payload as any).model).toBe('sub-model')

    const patch = await fetch(`${base}/api/session/s1`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ modelProviderId: 'mock2', modelName: 'm2' }),
    })
    expect(patch.status).toBe(200)
    expect(host.store.getSession('s1')?.modelProviderId).toBe('mock2')

    const badPatch = await fetch(`${base}/api/session/s1`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ modelProviderId: 'does-not-exist' }),
    })
    expect(badPatch.status).toBe(400)

    await fetch(`${base}/api/run`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', text: '沿用会话模型' }) })
    await waitFor(() => runsDone(host, 's1') && host.projection('s1').runs.length >= 2)
    const start2 = host.projection('s1').events.filter((e) => e.t === 'run.started').at(-1)!
    expect((start2.payload as any).providerId).toBe('mock2')
    expect((start2.payload as any).model).toBe('m2')
  }, 15000)
})
