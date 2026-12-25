import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { COMPACT_MAX_TOKENS } from './compact.js'
import { renderContext } from '@aganto/core'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(opts: { contextWindow?: number; historyRounds?: number } = {}) {
  const dir = mkTmpDir('aganto-compact-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider((body: any) => {
    const all = JSON.stringify(body.messages ?? [])
    if (body.stream === false) {
      if (all.includes('压缩较早的对话历史')) return { content: '这是旧历史摘要' }
      return { content: '会话标题' }
    }
    if (all.includes('[上下文摘要')) return { content: '压缩后回答' }
    return { content: '普通回答' }
  })
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'high', reasoningPassback: 'always', supportsTools: true,
    cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
    ...(opts.contextWindow ? { contextWindow: opts.contextWindow, defaultMaxTokens: 512 } : {}),
    thinkingOn: { reasoning_effort: 'high' }, thinkingOff: { enable_thinking: false },
  } as any])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: [], providerId: 'mock', injectAgentsMd: true, params: {} } as any])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })
  return { host, mock, dir, ws }
}

const finished = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

describe('摘要式上下文压缩（auto / manual / 仍超报错）', () => {
  test('超预算：确定性裁剪后仍超 → 用当前 provider 强制 thinking off 生成摘要 → commit ctx.compact → 保留最新请求并继续', async () => {
    const { host, mock } = setup({ contextWindow: 6000, historyRounds: 6 })
    const events: any[] = []
    for (let i = 1; i <= 6; i++) {
      events.push(
        { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: `历史问题${i} ` + '甲'.repeat(900), source: 'user' } },
        { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: `历史回答${i} ` + '乙'.repeat(900) }, usage: { inputTokens: 10, outputTokens: 10 }, stopReason: 'stop' } },
      )
    }
    host.commit(events)
    host.startRun('s1', '最新问题-必须保留')
    await waitFor(() => finished(host), 15000)
    const proj = host.projection('s1')
    expect(proj.runs[proj.runs.length - 1].finalText).toBe('压缩后回答')
    // 事件落盘可回放
    const compacts = proj.events.filter((e) => e.t === 'ctx.compact') as any[]
    expect(compacts.length).toBe(1)
    const cp = compacts[0].payload
    expect(cp.trigger).toBe('auto')
    expect(cp.model).toBe('mock-model')
    expect(cp.summary).toBe('这是旧历史摘要')
    expect(cp.usage.inputTokens).toBeGreaterThan(0)
    expect(cp.fromSeq).toBeGreaterThan(0)
    expect(cp.toSeq).toBeGreaterThanOrEqual(cp.fromSeq)

    // 摘要请求体：stream=false、小预算、强制 thinking off（不发送 thinkingOn 字段，应用 thinkingOff）
    const summaryReq = mock.requests.find((r: any) => r.stream === false && JSON.stringify(r.messages).includes('压缩较早的对话历史'))
    expect(summaryReq).toBeTruthy()
    expect(summaryReq.max_tokens).toBe(COMPACT_MAX_TOKENS)
    expect(summaryReq.reasoning_effort).toBeUndefined()
    expect(summaryReq.enable_thinking).toBe(false)
    const promptText = String(summaryReq.messages[0].content)
    expect(promptText).toContain('历史问题1')
    expect(promptText).toContain('历史回答6')

    // 压缩后的主请求：带摘要 + 最新用户请求，不再带旧消息正文
    const mainReq = mock.requests.filter((r: any) => r.stream !== false).pop()!
    const mainText = JSON.stringify(mainReq.messages)
    expect(mainText).toContain('[上下文摘要')
    expect(mainText).toContain('这是旧历史摘要')
    expect(mainText).toContain('最新问题-必须保留')
    expect(mainText).not.toContain('甲'.repeat(200))
    expect(mainText).not.toContain('乙'.repeat(200))

    // 事件可回放：从 event log 重新渲染仍得到摘要 + 最新请求
    const replay = renderContext(host.store.sessionEvents('s1') as any, {
      systemPrompt: 's', capability: { thinking: true, reasoningPassback: 'always', supportsTools: true },
      toolVersions: {}, modelParams: {},
    })
    const texts = replay.anchored.map((m: any) => String(m.content))
    expect(texts.some((t) => t.includes('[上下文摘要') && t.includes('这是旧历史摘要'))).toBe(true)
    expect(texts).toContain('最新问题-必须保留')
  }, 20000)

  test('手动 POST /api/compact/:sessionId 触发摘要；再次压缩已只剩摘要则明确报错', async () => {
    const { host, mock, dir } = setup()
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: '第一问', source: 'user' } },
      { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: '第一答' }, usage: { inputTokens: 5, outputTokens: 5 }, stopReason: 'stop' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: '第二问', source: 'user' } },
      { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: '第二答' }, usage: { inputTokens: 5, outputTokens: 5 }, stopReason: 'stop' } },
    ])
    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    const cookie = res.headers.get('set-cookie')!.split(';')[0]

    const r = await fetch(`${base}/api/compact/s1`, { method: 'POST', headers: { cookie } })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.ok).toBe(true)
    expect(j.summary).toBe('这是旧历史摘要')
    expect(j.seq).toBeGreaterThan(0)
    const cp = host.projection('s1').events.find((e) => e.t === 'ctx.compact') as any
    expect(cp.payload.trigger).toBe('manual')
    expect(cp.payload.fromSeq).toBe(1)
    expect(cp.payload.toSeq).toBe(2) // 折叠第一轮（user+response），第二问保留
    expect(host.store.sessionEvents('s1').some((e) => e.t === 'ctx.compact')).toBe(true)
    // 手动压缩请求同样强制 thinking off
    const sreq = mock.requests.find((r: any) => r.stream === false && JSON.stringify(r.messages).includes('压缩较早的对话历史'))!
    expect(sreq.reasoning_effort).toBeUndefined()
    expect(sreq.enable_thinking).toBe(false)
    // 再次压缩：旧历史只剩一条摘要 → 400
    const r2 = await fetch(`${base}/api/compact/s1`, { method: 'POST', headers: { cookie } })
    expect(r2.status).toBe(400)
    const j2 = await r2.json()
    expect(j2.ok).toBeFalsy()
    expect(host.projection('s1').events.filter((e) => e.t === 'ctx.compact').length).toBe(1)
  }, 15000)

  test('不可压缩仍超预算：明确报错（不静默截断，不无限压缩）', async () => {
    const { host } = setup({ contextWindow: 1000 })
    host.startRun('s1', '长'.repeat(6000))
    await waitFor(() => finished(host), 15000)
    const proj = host.projection('s1')
    const last = proj.runs[proj.runs.length - 1]
    expect(last.stopReason).toBe('error')
    expect(String(last.error ?? '').length).toBeGreaterThan(0)
    expect(proj.events.some((e) => e.t === 'ctx.compact')).toBe(false)
  }, 15000)
})
