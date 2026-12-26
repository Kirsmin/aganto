import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import type { Project, SessionHeader } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

async function setup(handler: (body: any) => any, tools = ['Read', 'Bash'], injectAgentsMd = true) {
  const dir = mkTmpDir('aganto-hf-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
  const mock = mockProvider((body) => body.stream === false ? { content: '标题' } : handler(body))
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off',
    reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none',
    ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  host.config.saveProfiles([
    { id: 'default', name: '默认', systemPrompt: 's1', tools, providerId: 'mock', injectAgentsMd, params: {} },
    { id: 'executor', name: '执行器', systemPrompt: '极简', tools: ['Bash', 'Read', 'Edit', 'git'], providerId: 'mock', injectAgentsMd: false, params: {} },
  ])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() } as Project)
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'orig-name', branchId: 'main', createdAt: Date.now(),
  } as SessionHeader)
  const auth = new Auth(host.store)
  const token = auth.newBootstrapToken()
  const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
  cleanups.push(() => server.stop(true))
  const base = `http://127.0.0.1:${server.port}`
  const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  host.store.grant(host.store.deviceList()[0].id, 's1')
  const http = async (p: string, method = 'GET', body?: any) => {
    const r = await fetch(`${base}${p}`, {
      method, headers: { cookie, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  const runDone = () => {
    const runs = host.projection('s1').runs
    return runs.length > 0 && runs[runs.length - 1].finishedSeq !== undefined
  }
  return { host, ws, mock, http, runDone }
}

describe('AGENTS.md 子目录/变更动态提醒', () => {
  test('首次读取子目录文件后下一轮收到子目录 AGENTS.md（source=system-reminder）；外部变更后再提醒；直接 Read 过的 AGENTS.md 不重复', async () => {
    const rootMarker = 'ROOT_AGENTS_MARKER_AAA'
    const subMarker = 'SUB_AGENTS_MARKER_BBB'
    const directMarker = 'DIRECT_READ_AGENTS_CCC'
    const { host, ws, runDone } = await setup((body) => {
      const tcount = (body.messages as any[]).filter((m) => m.role === 'tool').length
      if (tcount === 0) return { toolCalls: [{ id: 'r1', name: 'Read', args: { file_path: 'sub/a.txt' } }] }
      if (tcount === 1) {
        return { toolCalls: [{ id: 'r2', name: 'Read', args: { file_path: 'direct/AGENTS.md' } }] }
      }
      if (tcount === 2) {
        return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: "printf 'ROOT_CHANGED_MARKER_DDD\\n' > AGENTS.md" } }] }
      }
      return { content: 'done' }
    }, ['Read', 'Bash'], true)
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), rootMarker + '\n')
    fs.mkdirSync(path.join(ws, 'sub'))
    fs.writeFileSync(path.join(ws, 'sub', 'AGENTS.md'), subMarker + '\n')
    fs.writeFileSync(path.join(ws, 'sub', 'a.txt'), 'hello\n')
    fs.mkdirSync(path.join(ws, 'direct'))
    fs.writeFileSync(path.join(ws, 'direct', 'AGENTS.md'), directMarker + '\n')
    fs.writeFileSync(path.join(ws, 'direct', 'other.txt'), 'x\n')

    host.startRun('s1', '读文件')
    await waitFor(runDone, 15000)

    const reminderEvents = host.projection('s1').events.filter((e) => e.t === 'user.msg' && e.payload.source === 'system-reminder')
    const joined = reminderEvents.map((e: any) => e.payload.text).join('\n')
    expect(joined).toContain(subMarker)
    expect(joined).toContain('ROOT_CHANGED_MARKER_DDD')
    expect(joined).not.toContain(rootMarker + '\n项目') // 初始 root 不应重复提醒
    // direct/AGENTS.md 被模型主动 Read 过 -> 不因探测再次作为新发现注入（正文不会出现在 reminder 文本中）
    expect(joined).not.toContain(directMarker)
  }, 20000)
})

describe('PATCH 会话工作模式/目录与上下文接口口径', () => {
  test('空闲切换 profileId 立即持久化并发 session.config；未知 profile 与运行中切换拒绝且不部分写入', async () => {
    const { host, http } = await setup((body) => {
      if (body.stream === false) return { content: 't' }
      return { content: 'ok', holdMs: 600 }
    })
    const r1 = await http('/api/session/s1', 'PATCH', { profileId: 'executor' })
    expect(r1.status).toBe(200)
    expect(r1.body.profileId).toBe('executor')
    expect(host.store.getSession('s1')?.profileId).toBe('executor')
    expect(host.projection('s1').events.some((e) => e.t === 'session.config' && (e.payload as any).profileId === 'executor')).toBe(true)

    const bad = await http('/api/session/s1', 'PATCH', { profileId: 'nope-profile' })
    expect(bad.status).toBe(400)
    expect(host.store.getSession('s1')?.profileId).toBe('executor')

    host.startRun('s1', '保持忙碌')
    await waitFor(() => !!host.runtime('s1').activeRun, 5000)
    const busy = await http('/api/session/s1', 'PATCH', { profileId: 'default' })
    expect(busy.status).toBe(400)
    expect(host.store.getSession('s1')?.profileId).toBe('executor')
    await waitFor(() => host.projection('s1').runs.some((r) => r.finishedSeq !== undefined), 8000)

    const atomic = await http('/api/session/s1', 'PATCH', { name: 'should-not-apply', cwd: path.join(host.store.getSession('s1')!.cwd, 'no-such-dir-xyz') })
    expect(atomic.status).toBe(400)
    expect(host.store.getSession('s1')?.name).toBe('orig-name')
  }, 15000)

  test('/api/interrupt hard + text（中断并发送）不被 queueHold 卡住，插入文本随后自动执行', async () => {
    const seenTexts: string[] = []
    const { host, http } = await setup((body) => {
      if (body.stream === false) return { content: 't' }
      const users = (body.messages as any[]).filter((m) => m.role === 'user').map((m) => String(m.content))
      seenTexts.push(users[users.length - 1] || '')
      if (users[users.length - 1]?.includes('FOLLOW_UP_TOKEN_555')) return { content: 'second done' }
      return { content: 'first part', holdMs: 800 }
    })
    host.startRun('s1', 'FIRST_TASK_TOKEN')
    await waitFor(() => !!host.runtime('s1').activeRun, 5000)
    const r = await http('/api/interrupt', 'POST', { sessionId: 's1', level: 'hard', text: 'FOLLOW_UP_TOKEN_555 继续' })
    expect(r.status).toBe(200)
    await waitFor(() => host.projection('s1').runs.filter((x) => x.finishedSeq !== undefined).length >= 2, 15000)
    expect(host.projection('s1').events.some((e) => e.t === 'user.msg' && e.payload.text.includes('FOLLOW_UP_TOKEN_555'))).toBe(true)
    expect(host.projection('s1').runs.some((r) => r.finishedSeq !== undefined && r.finalText === 'second done')).toBe(true)
    expect(seenTexts.some((t) => t.includes('FOLLOW_UP_TOKEN_555'))).toBe(true)
  }, 20000)

  test('/api/context items 应用 ctx.compact 折叠并标记 isCompaction，removedCount 只统计 ctx.edit 移除', async () => {
    const { host, http } = await setup(() => ({ content: 'x' }))
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: null, payload: { text: 'm1', source: 'user' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: null, payload: { text: 'm2', source: 'user' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: null, payload: { text: 'm3', source: 'user' } },
    ])
    const evs = host.projection('s1').events
    const s1seq = evs.find((e) => e.t === 'user.msg')!.seq
    const s3seq = [...evs].reverse().find((e) => e.t === 'user.msg')!.seq
    host.commit([{
      t: 'ctx.compact', projectId: 'p1', sessionId: 's1', runId: null,
      payload: { summary: 'compressed summary body', fromSeq: s1seq, toSeq: s3seq, model: 'm', usage: {}, trigger: 'manual' } as any,
    }])
    // 移除一条 ctx.edit
    const extra = host.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: null, payload: { text: 'm4', source: 'user' } }])[0]
    host.commit([{ t: 'ctx.edit', projectId: 'p1', sessionId: 's1', runId: null, payload: { op: 'remove', anchorSeq: extra.seq } }])

    const r = await http('/api/context/s1')
    expect(r.status).toBe(200)
    const items = r.body.items as any[]
    expect(items.some((i) => i.isCompaction)).toBe(true)
    expect(items.filter((i) => i.isCompaction).length).toBe(1)
    expect(items.some((i) => i.seq === s1seq && !i.isCompaction)).toBe(false)
    expect(items.some((i) => String(i.text).includes('m4'))).toBe(false)
    expect(r.body.removedCount).toBe(1)
    expect(r.body.compactedCount).toBeGreaterThanOrEqual(3)
  }, 15000)
})

describe('思考档位运行覆盖', () => {
  test('/api/run 的 thinking 覆盖作用于立即运行与持久化队列项，未指定时沿用模型/服务默认', async () => {
    const { host, http, mock } = await setup((body) => {
      const lastUser = [...body.messages].reverse().find((m: any) => m.role === 'user')?.content || ''
      return { content: 'ok', delayMs: String(lastUser).includes('THINK_SLOW_FIRST') ? 200 : 0 }
    })
    const p = host.config.providers[0]
    host.config.saveProviders([{
      ...p, thinking: 'high',
      thinkingLevels: {
        off: { enable_thinking: false },
        low: { reasoning_effort: 'low' },
        high: { reasoning_effort: 'high' },
      },
    }])

    const r1 = await http('/api/run', 'POST', { sessionId: 's1', text: 'THINK_SLOW_FIRST', mode: 'queue', thinking: 'off' })
    expect(r1.status).toBe(200)
    const r2 = await http('/api/run', 'POST', { sessionId: 's1', text: 'THINK_QUEUED_SECOND', mode: 'queue', thinking: 'low' })
    expect(r2.status).toBe(200)
    expect(r2.body.queued).toBeTruthy()
    expect(host.store.queueGet(r2.body.queued.id)?.thinkingOverride).toBe('low')

    await waitFor(() => host.projection('s1').runs.filter((r) => r.finishedSeq !== undefined).length >= 2 && host.store.queueList('p1').length === 0, 10000)
    const r3 = await http('/api/run', 'POST', { sessionId: 's1', text: 'THINK_DEFAULT_THIRD', mode: 'queue' })
    expect(r3.status).toBe(200)
    await waitFor(() => host.projection('s1').runs.filter((r) => r.finishedSeq !== undefined).length >= 3, 10000)

    const lastUserText = (b: any) => String([...(b.messages || [])].reverse().find((m: any) => m.role === 'user')?.content || '')
    const streamBodies = mock.requests.filter((b) => b.stream === true)
    const b1 = streamBodies.find((b) => lastUserText(b).includes('THINK_SLOW_FIRST'))
    const b2 = streamBodies.find((b) => lastUserText(b).includes('THINK_QUEUED_SECOND'))
    const b3 = streamBodies.find((b) => lastUserText(b).includes('THINK_DEFAULT_THIRD'))
    expect(b1?.enable_thinking).toBe(false)
    expect(b1?.reasoning_effort).toBeUndefined()
    expect(b2?.reasoning_effort).toBe('low')
    expect(b3?.reasoning_effort).toBe('high')
  }, 20000)
})
