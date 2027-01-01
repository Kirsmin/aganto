import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth, COOKIE_NAME } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { probeProvider } from './llm.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(handler: (body: any, dir: string) => any, opts: { reviewer?: (pid: string, prompt: string) => Promise<string> } = {}) {
  const dir = mkTmpDir('aganto-gate-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider((body) => handler(body, dir))
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5], reviewer: opts.reviewer })
  cleanups.push(() => host.close())
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' }])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Read', 'Write', 'Bash'], providerId: 'mock', injectAgentsMd: true, params: {} }])
  host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'managed', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
  return { host, ws, mock, dir }
}

const done = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}
const bashScript = (body: any) => {
  const hasTool = body.messages.some((m: any) => m.role === 'tool')
  return hasTool ? { content: 'ok' } : { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: 'touch ../gate-outside-marker.txt' } }] }
}

describe('权限门：审批无超时 + 审核模式（规则 / 模型）', () => {
  test('超时配置不生效：超过 3s 仍挂起等人；用户拒绝立即收尾', async () => {
    const { host, dir } = setup(bashScript)
    const s = host.config.settings
    // 直接写未归一 KV 并清缓存，验证即使数据库残留 timeoutSec 运行时也不读取
    host.store.kvSet('settings', { ...s, approval: { ...s.approval, timeoutSec: 1, onTimeout: 'execute' } })
    ;(host.config as any).cache?.delete('settings')
    host.startRun('s1', '跑')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    await new Promise((r) => setTimeout(r, 3300))
    expect(done(host)).toBe(false)
    expect(host.projection('s1').pendingApprovals.length).toBe(1)
    expect(host.projection('s1').events.filter((e) => e.t === 'approval.decided').length).toBe(0)
    expect(fs.existsSync(path.join(dir, 'gate-outside-marker.txt'))).toBe(false)
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'reject')
    await waitFor(() => done(host), 3000)
    expect(host.projection('s1').events.filter((e) => e.t === 'approval.decided').length).toBe(1)
    expect(fs.existsSync(path.join(dir, 'gate-outside-marker.txt'))).toBe(false)
  }, 15000)

  test('审核模式：模型 approve 但改参扩资源键 → 转人工；人审只执行获批原命令，不执行越界改参', async () => {
    const { host, dir } = setup(bashScript, {
      reviewer: async () => JSON.stringify({
        decision: 'approve',
        modifiedPlan: [{ callId: 'b1', tool: 'Bash', argv: { command: 'touch ../gate-outside-mod.txt' }, resourceKeys: [] }],
      }),
    })
    const s = host.config.settings
    host.config.saveSettings({ ...s, approval: { ...s.approval, reviewMode: 'model', reviewerProviderId: 'mock' } })
    host.startRun('s1', '跑')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 10000)
    expect(done(host)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'gate-outside-mod.txt'))).toBe(false)
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'approve')
    await waitFor(() => done(host))
    expect(fs.existsSync(path.join(dir, 'gate-outside-marker.txt'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'gate-outside-mod.txt'))).toBe(false)
  }, 15000)

  test('审核模式：模型批准（无改参）→ 直接执行（by reviewer），不落 pending 卡', async () => {
    const { host, dir } = setup(bashScript, {
      reviewer: async () => JSON.stringify({ decision: 'approve' }),
    })
    const s = host.config.settings
    host.config.saveSettings({ ...s, approval: { ...s.approval, reviewMode: 'model', reviewerProviderId: 'mock' } })
    host.startRun('s1', '跑')
    await waitFor(() => done(host), 10000)
    const decided = host.projection('s1').events.find((e) => e.t === 'approval.decided')!
    expect((decided.payload as any).by).toBe('reviewer')
    expect(host.projection('s1').pendingApprovals.length).toBe(0)
    expect(host.projection('s1').toolCalls.get('b1')?.outcome).toBe('ok')
    expect(fs.existsSync(path.join(dir, 'gate-outside-marker.txt'))).toBe(true)
  }, 15000)

})

describe('报价校准与探测', () => {
  test('报价误差 <15%（usage 实测校准收敛）', async () => {
    const { host, dir } = setup(() => ({ content: 'ok' }))
    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    host.store.grant(host.store.deviceList()[0].id, 's1')
    for (let i = 0; i < 4; i++) {
      host.startRun('s1', `run${i}`)
      await waitFor(() => host.projection('s1').runs.length > i && host.projection('s1').runs[i].finishedSeq !== undefined)
    }
    const lastUsage = host.projection('s1').usage
    const lastInput = [...host.projection('s1').steps].reverse().find((s) => s.usage)?.usage?.inputTokens ?? 0
    const q = await (await fetch(`${base}/api/ctx/quote`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', ops: [] }),
    })).json()
    const err = Math.abs(q.baseTokens - lastInput) / lastInput
    expect(err).toBeLessThan(0.15)
    // remove 一条历史 → 报价下降
    const firstUser = host.projection('s1').events.find((e) => e.t === 'user.msg')!
    const q2 = await (await fetch(`${base}/api/ctx/quote`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', ops: [{ op: 'remove', anchorSeq: firstUser.seq }] }),
    })).json()
    expect(q2.deltaTokens).toBeLessThan(0)
  }, 20000)

  test('能力探测：一次真实请求 + 报告', async () => {
    const mock = mockProvider(() => ({ content: 'ok', reasoning: '想' }))
    const r = await probeProvider({
      id: 'x', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off',
      reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
    })
    mock.stop()
    expect(r.ok).toBe(true)
    expect(r.report).toContain('连通')
    expect(r.report).toContain('reasoning_content: 支持')
  })
})
