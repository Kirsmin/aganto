import { describe, test, expect, afterEach } from 'bun:test'
import * as path from 'node:path'
import { mkTmpDir } from './test-utils.js'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) { try { c() } catch {} }
})

async function setupExportSession() {
  const dir = mkTmpDir('aganto-export-test-')
  const host = new Host({ dataDir: path.join(dir, 'data'), interactive: true })
  cleanups.push(() => { try { host.close() } catch {} })
  host.store.putProject({ id: 'p1', path: dir, name: 'proj', permission: 'managed', createdAt: Date.now() })
  for (const id of ['s1', 's2']) {
    host.store.putSession({
      id, projectId: 'p1', cwd: dir, parentSession: null, origin: 'user',
      delegationDepth: 0, isSeeded: false, profileId: 'default', name: id, branchId: 'main', createdAt: Date.now(),
    })
  }

  const bigResultText = 'FULL_RESULT_BODY_' + 'x'.repeat(50_000)
  const bigBlobRef = host.store.blobPut(bigResultText)
  const longMsgText = 'LONG_USER_MESSAGE_' + 'y'.repeat(1000)
  const msgBlobRef = host.store.blobPut(JSON.stringify({ role: 'user', content: longMsgText }))

  // 交错提交 s2 干扰事件与 s1 事件，使 seq 全局交错
  for (let i = 0; i < 150; i++) {
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's2', runId: null, payload: { text: `noise-${i}`, source: 'user' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', runId: null, payload: { text: `msg-${i}`, source: 'user' } },
    ])
  }
  host.commit([
    { t: 'tool.finished', projectId: 'p1', sessionId: 's1', runId: null, payload: { callId: 'c_big', outcome: 'ok', result: { blobRef: bigBlobRef, size: bigResultText.length, preview: 'PREVIEW_ONLY', truncated: true } } },
    { t: 'llm.request', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { ctxHash: 'h1', model: 'm', raw: { model: 'm', messages: [{ $blob: msgBlobRef }], tools: [] } } },
    { t: 'llm.response', projectId: 'p1', sessionId: 's1', runId: 'r1', payload: { raw: { content: 'ok' }, stopReason: 'stop', usage: { inputTokens: 321, outputTokens: 45, cacheHitTokens: 100, cacheMissTokens: 221 } } },
  ])
  const s1ExpectedCount = host.store.sessionEventCounts()['s1']
  const s1MaxSeq = Math.max(...(host.store.sessionEvents(s1Id()).map((e) => e.seq)))

  const auth = new Auth(host.store)
  const token = auth.newBootstrapToken()
  const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
  cleanups.push(() => server.stop(true))
  const res = await fetch(`http://127.0.0.1:${server.port}/?token=${token}`, { redirect: 'manual' })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  const get = (p: string) => fetch(`http://127.0.0.1:${server.port}${p}`, { headers: { cookie } })

  function s1Id() { return 's1' }
  return { host, get, s1ExpectedCount, s1MaxSeq, bigResultText, longMsgText }
}

describe('会话完整导出（游标分页 + 流式 JSONL）', () => {
  test('store.sessionEventsPage 只取本会话事件且游标分页不串台、hasMore 精确', async () => {
    const { host, s1ExpectedCount, s1MaxSeq } = await setupExportSession()
    let after = 0
    const seqs: number[] = []
    let guard = 0
    while (true) {
      if (++guard > 100) throw new Error('分页未终止')
      const p = host.store.sessionEventsPage('s1', after, 7)
      for (const e of p.events) {
        expect(e.sessionId).toBe('s1')
        seqs.push(e.seq)
      }
      if (!p.hasMore) {
        expect(p.events.length).toBeGreaterThan(0)
        break
      }
      after = p.events[p.events.length - 1].seq
    }
    expect(seqs.length).toBe(s1ExpectedCount)
    expect(new Set(seqs).size).toBe(seqs.length)
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1])
    const tail = host.store.sessionEventsPage('s1', s1MaxSeq, 10)
    expect(tail.events).toEqual([])
    expect(tail.hasMore).toBe(false)
  })

  test('分页导出 API 跨多页完整无重无漏、默认展开大工具结果 blob、includeRaw 还原 llm.request 消息与用量', async () => {
    const { get, s1ExpectedCount, bigResultText, longMsgText } = await setupExportSession()
    let fromSeq = 0
    const all: any[] = []
    let sessionMeta: any = null
    let usage: any = null
    let pages = 0
    while (true) {
      const r = await (await get(`/api/session/s1/export?fromSeq=${fromSeq}&limit=50`)).json()
      pages++
      if (fromSeq === 0) { sessionMeta = r.session; usage = r.usage }
      expect(Array.isArray(r.events)).toBe(true)
      all.push(...r.events)
      if (!r.hasMore) break
      expect(r.nextSeq).toBeGreaterThan(fromSeq)
      fromSeq = r.nextSeq
    }
    expect(pages).toBeGreaterThanOrEqual(4)
    expect(all.length).toBe(s1ExpectedCount)
    expect(sessionMeta.id).toBe('s1')
    expect(usage.inputTokens).toBe(321)
    expect(usage.outputTokens).toBe(45)
    expect(usage.cacheMissTokens).toBe(221)

    const bigEv = all.find((e) => e.t === 'tool.finished' && e.payload.callId === 'c_big')
    expect(bigEv.payload.result).toBe(bigResultText)

    const reqLight = all.find((e) => e.t === 'llm.request')
    expect(reqLight.payload.raw.messages).toEqual([])
    expect(reqLight.payload.raw.messageCount).toBe(1)

    // includeRaw=1 时还原完整消息快照（找到 llm.request 所在页拉取）
    const rRaw = await (await get(`/api/session/s1/export?fromSeq=${reqLight.seq - 1}&limit=5&includeRaw=1`)).json()
    const reqFull = rRaw.events.find((e: any) => e.t === 'llm.request')
    expect(reqFull.payload.raw.messages[0].content).toBe(longMsgText)
  }, 20000)

  test('流式 JSONL 导出：每行独立可 JSON.parse、无半截 JSON、包含全部本会话事件与展开后大结果', async () => {
    const { get, s1ExpectedCount, bigResultText } = await setupExportSession()
    const res = await get('/api/session/s1/export?format=jsonl')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('ndjson')
    const text = await res.text()
    expect(text.endsWith('\n')).toBe(true)
    const lines = text.slice(0, -1).split('\n')
    expect(lines.length).toBe(s1ExpectedCount)
    const parsed = lines.map((l) => JSON.parse(l))
    for (let i = 0; i < parsed.length; i++) {
      expect(parsed[i].sessionId).toBe('s1')
      if (i > 0) expect(parsed[i].seq).toBeGreaterThan(parsed[i - 1].seq)
    }
    const big = parsed.find((e) => e.t === 'tool.finished' && e.payload.callId === 'c_big')
    expect(big.payload.result).toBe(bigResultText)
  }, 20000)

  test('未 grant 的会话拒绝导出', async () => {
    const dir = mkTmpDir('aganto-export-auth-')
    const host = new Host({ dataDir: path.join(dir, 'data') })
    cleanups.push(() => host.close())
    const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const r = await fetch(`http://127.0.0.1:${server.port}/api/session/nonexistent/export`)
    expect(r.status).toBe(401)
  })
})
