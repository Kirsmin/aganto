import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

describe('usage 增量统计', () => {
  test('/api/usage 不在每次请求全量 fold；新会话累加、分叉不重复计费', async () => {
    const dir = mkTmpDir('aganto-usage-e2e-')
    const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
    const mock = mockProvider(() => ({ content: 'hi' }))
    cleanups.push(() => mock.stop())
    const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
    cleanups.push(() => { try { host.close() } catch {} })
    host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
    host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Read'], providerId: 'mock', injectAgentsMd: true, params: {} } as any])
    host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
    const mkSession = (id: string) => host.store.putSession({ id, projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })
    mkSession('s1')
    const finished = (sid: string) => { const p = host.projection(sid); return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined }

    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    const usage = async () => (await fetch(`${base}/api/usage?projectId=p1`, { headers: { cookie } })).json()

    expect((await usage()).inputTokens).toBe(0)
    host.startRun('s1', '你好')
    await waitFor(() => finished('s1'))
    const u1 = await usage()
    expect(u1.inputTokens).toBeGreaterThan(0)
    expect(u1.byModel['mock-model'].inputTokens).toBe(u1.inputTokens)

    // 分叉：复制 llm.response 但 usage 归零 → 不重复计费
    const last = host.projection('s1').events[host.projection('s1').events.length - 1]
    const { newSessionId } = host.fork('s1', last.seq)
    const u2 = await usage()
    expect(u2.inputTokens).toBe(u1.inputTokens)
    expect(u2.outputTokens).toBe(u1.outputTokens)

    // 新会话继续正常累加
    mkSession('s2')
    host.startRun('s2', '再来')
    await waitFor(() => finished('s2'))
    const u3 = await usage()
    expect(u3.inputTokens).toBe(u1.inputTokens * 2)
    expect(u3.byModel['mock-model'].inputTokens).toBe(u3.inputTokens)
    expect(newSessionId).toBeTruthy()
  }, 15000)
})
