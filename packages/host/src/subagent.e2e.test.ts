import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(delayMs = 0) {
  const dir = mkTmpDir('aganto-sa-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider((body) => {
    const users = body.messages.filter((m: any) => m.role === 'user')
    const u = users[users.length - 1]?.content ?? ''
    return { content: `答:${u.slice(0, 20)}`, delayMs }
  })
  cleanups.push(() => mock.stop())
  const mock2 = mockProvider(() => ({ content: '换模型答复' }))
  cleanups.push(() => mock2.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([
    { id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm1', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' },
    { id: 'mock2', baseURL: mock2.url, apiKey: 'k', model: 'm2', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' },
  ])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['subagent', 'send_message', 'list_agents'], providerId: 'mock', injectAgentsMd: true, params: {} }])
  host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'auto', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
  return { host, ws }
}

const allDone = (host: Host, sid: string) => {
  const p = host.projection(sid)
  return p.runs.length > 0 && p.runs.every((r) => r.finishedSeq !== undefined)
}

describe('SubAgent 补充验收', () => {
  test('fork 种子 = 父日志截到最后已完成 Run（绝不截半截）', async () => {
    const { host } = setup()
    host.startRun('s1', '父任务一')
    await waitFor(() => allDone(host, 's1'))
    const { childId } = await host.subagentCreate('s1', { description: 'fork', prompt: '基于上下文继续', mode: 'fork', background: true })
    await waitFor(() => allDone(host, childId))
    const childEvents = host.projection(childId).events
    // 种子含父的 user.msg 与 run.finished，且带 seed causationId
    const seeded = childEvents.filter((e) => e.causationId?.startsWith('seed:'))
    expect(seeded.some((e) => e.t === 'user.msg' && (e.payload as any).text === '父任务一')).toBe(true)
    expect(seeded.some((e) => e.t === 'run.finished')).toBe(true)
    expect(host.store.getSession(childId)?.isSeeded).toBe(true)
    // 父 catalog mode=fork
    expect(host.projection('s1').agents.get(childId)?.mode).toBe('fork')
  })

  test('并发容量 8：运行中耗尽拒绝；结算后释放可再建', async () => {
    const { host } = setup(600)
    const ids: string[] = []
    for (let i = 0; i < 8; i++) {
      const { childId } = await host.subagentCreate('s1', { description: `t${i}`, prompt: `任务${i}`, mode: 'spawn', background: true })
      ids.push(childId)
    }
    await expect(host.subagentCreate('s1', { description: 't9', prompt: 'x', mode: 'spawn', background: true })).rejects.toThrow('上限')
    // 结算后容量释放（无需退役）
    await waitFor(() => ids.every((id) => {
      const p = host.projection(id)
      return p.runs.length > 0 && p.runs.every((r) => r.finishedSeq !== undefined)
    }), 15000)
    const { childId } = await host.subagentCreate('s1', { description: 't9', prompt: 'x', mode: 'spawn', background: true })
    expect(childId).toBeTruthy()
  }, 30000)

  test('子→父 send_message（相邻双向）', async () => {
    const { host } = setup()
    const { childId } = await host.subagentCreate('s1', { description: 't', prompt: '干活', mode: 'spawn', background: true })
    await waitFor(() => allDone(host, childId) && allDone(host, 's1'))
    const r = await host.agentSend(childId, 'lead', '向父汇报')
    expect(r.messageId).toBeTruthy()
    await waitFor(() => host.projection('s1').events.some((e) => e.t === 'user.msg' && (e.payload as any).source === 'agent-message' && (e.payload as any).text === '向父汇报'))
  }, 15000)

  test('what-if：fork 后换模型重跑（providerIdOverride）', async () => {
    const { host } = setup()
    host.startRun('s1', '原问题')
    await waitFor(() => allDone(host, 's1'))
    const seq = host.projection('s1').runs[0].userSeq!
    const { newSessionId } = host.fork('s1', seq - 1) // 截到 user.msg 之前 → 空历史
    host.startRun(newSessionId, '原问题', { providerIdOverride: 'mock2' })
    await waitFor(() => allDone(host, newSessionId))
    expect(host.projection(newSessionId).runs[0].finalText).toBe('换模型答复')
    const started = host.projection(newSessionId).events.find((e) => e.t === 'run.started')!
    expect((started.payload as any).providerId).toBe('mock2')
  }, 15000)

  test('子 Session 跟随项目权限档位，人类可调整整棵树', async () => {
    const { host } = setup()
    host.store.commit([{ t: 'permission.change', projectId: 'p1', sessionId: 's1', payload: { from: 'auto', to: 'manual', by: 'user' } }])
    const { childId } = await host.subagentCreate('s1', { description: 't', prompt: 'x', mode: 'spawn', background: true })
    await waitFor(() => allDone(host, childId) && allDone(host, 's1'))
    expect(host.sessionPermission(childId)).toBe('manual')
    // 人类把项目切 full：子会话立即跟随（不再有不可调整的固定权限）
    host.store.commit([{ t: 'permission.change', projectId: 'p1', sessionId: 's1', payload: { from: 'manual', to: 'full', by: 'user' } }])
    expect(host.permission('p1')).toBe('full')
    expect(host.sessionPermission(childId)).toBe('full')
    expect(host.systemPromptFor(childId, host.profileFor(childId))).not.toContain('权限档位固定')
  }, 15000)
})
