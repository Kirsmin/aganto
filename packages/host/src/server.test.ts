import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth, COOKIE_NAME } from './auth.js'
import { waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-server-'))
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [1, 1, 1, 1, 1] })
  cleanups.push(() => host.close())
  host.store.putProject({ id: 'p1', path: dir, name: 'x', permission: 'auto', createdAt: Date.now() })
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0,
    isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now(),
  })
  const auth = new Auth(host.store)
  const token = auth.newBootstrapToken()
  const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
  cleanups.push(() => server.stop(true))
  const base = `http://127.0.0.1:${server.port}`
  return { host, token, base, dir }
}

async function bootstrap(base: string, token: string): Promise<string> {
  const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
  expect(res.status).toBe(302)
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  expect(cookie.startsWith(COOKIE_NAME)).toBe(true)
  return cookie
}

describe('认证与 API', () => {
  test('bootstrap token 一次性；cookie  thereafter；未认证 401', async () => {
    const { base, token } = setup()
    expect((await fetch(`${base}/api/bootstrap-state`)).status).toBe(401)
    const cookie = await bootstrap(base, token)
    const ok = await fetch(`${base}/api/bootstrap-state`, { headers: { cookie } })
    expect(ok.status).toBe(200)
    const state = await ok.json()
    expect(state.projects.length).toBe(1)
    // token 已作废
    const again = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    expect(again.status).not.toBe(302)
    // Referrer-Policy
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer')
  })

  test('grant 鉴权：未 grant 的 session 403；grant 后可读', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.putSession({
      id: 's2', projectId: 'p1', cwd: '/tmp', parentSession: 's1', origin: 'spawn', delegationDepth: 1,
      isSeeded: false, profileId: 'default', name: 'lead/agent-1', branchId: 'main', createdAt: Date.now(),
    })
    expect((await fetch(`${base}/api/session/s2`, { headers: { cookie } })).status).toBe(403)
    await fetch(`${base}/api/session/s2/grant`, { method: 'POST', headers: { cookie } })
    expect((await fetch(`${base}/api/session/s2`, { headers: { cookie } })).status).toBe(200)
  })

  test('设备撤销立即断 WS', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.grant(host.store.deviceList()[0].id, 's1')
    host.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'hi', source: 'user' } }])
    const ws = new WebSocket(`ws${base.slice(4)}/ws`, { headers: { cookie } } as any)
    const got: any[] = []
    let closed = false
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
    ws.onclose = () => { closed = true }
    await waitFor(() => got.some((m) => m.type === 'hello'))
    ws.send(JSON.stringify({ type: 'subscribe', cursor: 0, sessionIds: ['s1'] }))
    await waitFor(() => got.some((m) => m.type === 'events' && m.events.length > 0))
    // 撤销
    const deviceId = host.store.deviceList()[0].id
    await fetch(`${base}/api/devices/${deviceId}`, { method: 'DELETE', headers: { cookie } })
    await waitFor(() => closed)
    expect(got.some((m) => m.type === 'revoked')).toBe(true)
  })

  test('WS 断线补齐：cursor 之后的事件回放', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.grant(host.store.deviceList()[0].id, 's1')
    const events = host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'a', source: 'user' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'b', source: 'user' } },
    ])
    const ws = new WebSocket(`ws${base.slice(4)}/ws`, { headers: { cookie } } as any)
    const got: any[] = []
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
    await waitFor(() => got.some((m) => m.type === 'hello'))
    ws.send(JSON.stringify({ type: 'subscribe', cursor: events[0].seq, sessionIds: ['s1'] }))
    await waitFor(() => got.some((m) => m.type === 'events'))
    const evs = got.find((m) => m.type === 'events').events
    expect(evs.length).toBe(1)
    expect(evs[0].payload.text).toBe('b')
    // 实时追加
    host.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'c', source: 'user' } }])
    await waitFor(() => got.filter((m) => m.type === 'events').length >= 2)
    ws.close()
  })

  test('权限切换 API：permission.change by user', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const r = await fetch(`${base}/api/permission`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'p1', mode: 'manual' }),
    })
    expect(r.status).toBe(200)
    expect(host.permission('p1')).toBe('manual')
  })

  test('新建项目不自动创建会话；无会话时也可切换权限；sessions 返回 eventCount', async () => {
    const { base, token, host, dir } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    const r = await fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ path: dir }) })
    expect(r.status).toBe(200)
    const list = await (await fetch(`${base}/api/sessions?projectId=p1`, { headers: { cookie } })).json()
    expect(list.sessions.length).toBe(1)
    expect(list.sessions[0].eventCount).toBe(0)
    // 无 lead session 的项目切换权限
    host.store.putProject({ id: 'p2', path: dir, name: 'y', permission: 'auto', createdAt: Date.now() })
    const pr = await fetch(`${base}/api/permission`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'p2', mode: 'full' }) })
    expect(pr.status).toBe(200)
    expect(host.permission('p2')).toBe('full')
  })

  test('队列立即发送 API：空闲时移出队列并直接启动 run', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    host.store.grant(host.store.deviceList()[0].id, 's1')
    host.store.queuePush({ id: 'q1', projectId: 'p1', sessionId: 's1', text: '空闲立即发', mode: 'queue', createdAt: Date.now() })
    const r1 = await fetch(`${base}/api/queue/q1/send`, { method: 'POST', headers })
    expect(r1.status).toBe(200)
    const j1 = await r1.json()
    expect(j1.ok).toBe(true)
    expect(typeof j1.runId).toBe('string')
    expect(host.store.queueGet('q1')).toBeNull()
    const texts = host.projection('s1').events.filter((e) => e.t === 'user.msg').map((e: any) => e.payload.text)
    expect(texts).toContain('空闲立即发')
    expect((await fetch(`${base}/api/queue/not-exist/send`, { method: 'POST', headers })).status).toBe(404)
  })

  test('设置 messaging.defaultMode 默认 queue，可保存为 insert', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    expect(host.config.settings.messaging.defaultMode).toBe('queue')
    const cur = host.config.settings
    const r = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers,
      body: JSON.stringify({ ...cur, messaging: { defaultMode: 'insert' } }),
    })
    expect(r.status).toBe(200)
    expect(host.config.settings.messaging.defaultMode).toBe('insert')
  })
})

describe('图片 blob 服务', () => {
  test('/api/blob-image/:ref 返回字节与 content-type；mime 白名单；未知 ref 404', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const ref = host.store.blobPut(bytes)
    const ok = await fetch(`${base}/api/blob-image/${ref}?mime=image/png`, { headers: { cookie } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(Buffer.from(bytes))
    const bad = await fetch(`${base}/api/blob-image/${ref}?mime=text/html`, { headers: { cookie } })
    expect(bad.status).toBe(400)
    const missing = await fetch(`${base}/api/blob-image/${'0'.repeat(64)}`, { headers: { cookie } })
    expect(missing.status).toBe(404)
    const unauth = await fetch(`${base}/api/blob-image/${ref}`)
    expect(unauth.status).toBe(401)
  })
})

describe('长会话分页 API', () => {
  test('tail 首屏窗口 + before 向前翻页；缺省仍全量（兼容）', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    await fetch(`${base}/api/session/s1/grant`, { method: 'POST', headers: { cookie } })
    for (let i = 1; i <= 10; i++) {
      host.store.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: `m${i}`, source: 'user' } }])
    }
    // 全量（旧客户端）
    const full = await (await fetch(`${base}/api/session/s1`, { headers: { cookie } })).json()
    expect(full.events.length).toBe(10)
    expect(full.hasMore).toBe(false)
    // tail=4：最近 4 条 + hasMore
    const tail = await (await fetch(`${base}/api/session/s1?tail=4`, { headers: { cookie } })).json()
    expect(tail.events.map((e: any) => e.seq)).toEqual([7, 8, 9, 10])
    expect(tail.hasMore).toBe(true)
    expect(tail.session.id).toBe('s1')
    // before 翻页：只回事件页
    const older = await (await fetch(`${base}/api/session/s1?before=7&limit=3`, { headers: { cookie } })).json()
    expect(older.events.map((e: any) => e.seq)).toEqual([4, 5, 6])
    expect(older.hasMore).toBe(true)
    const first = await (await fetch(`${base}/api/session/s1?before=4&limit=3`, { headers: { cookie } })).json()
    expect(first.events.map((e: any) => e.seq)).toEqual([1, 2, 3])
    expect(first.hasMore).toBe(false)
    // cursor 增量语义不变
    const inc = await (await fetch(`${base}/api/session/s1?cursor=8`, { headers: { cookie } })).json()
    expect(inc.events.map((e: any) => e.seq)).toEqual([9, 10])
  })
})

describe('附件上传 API 与会话命名', () => {
  test('上传文档（multipart）：进 blob CAS，返回元信息与抽取文本；图片不抽文本', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const fd = new FormData()
    fd.append('file', new File(['hello doc\n第二行'], 'note.txt', { type: 'text/plain' }))
    const r = await fetch(`${base}/api/upload`, { method: 'POST', headers: { cookie }, body: fd })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.attachment.name).toBe('note.txt')
    expect(j.attachment.kind).toBe('document')
    expect(j.attachment.mediaType).toBe('text/plain')
    expect(j.attachment.text).toContain('hello doc')
    expect(j.attachment.blobRef).toMatch(/^[0-9a-f]{64}$/)
    expect(host.store.blobExists(j.attachment.blobRef)).toBe(true)
    expect(host.store.blobGet(j.attachment.blobRef)).toBe('hello doc\n第二行')

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const fd2 = new FormData()
    fd2.append('file', new File([png], 'shot.png', { type: 'image/png' }))
    const r2 = await fetch(`${base}/api/upload`, { method: 'POST', headers: { cookie }, body: fd2 })
    const j2 = await r2.json()
    expect(j2.attachment.kind).toBe('image')
    expect(j2.attachment.mediaType).toBe('image/png')
    expect(j2.attachment.text).toBeUndefined()
    expect(Buffer.from(host.store.blobGetBytes(j2.attachment.blobRef))).toEqual(Buffer.from(png))
  })

  test('上传鉴权与错误输入：未登录 401；缺文件 400；JSON base64 也可上传', async () => {
    const { base, token } = setup()
    const fd = new FormData()
    fd.append('file', new File(['x'], 'a.txt', { type: 'text/plain' }))
    expect((await fetch(`${base}/api/upload`, { method: 'POST', body: fd })).status).toBe(401)
    const cookie = await bootstrap(base, token)
    const bad = await fetch(`${base}/api/upload`, { method: 'POST', headers: { cookie }, body: new FormData() })
    expect(bad.status).toBe(400)
    const b64 = Buffer.from('JSON 上传文本').toString('base64')
    const r = await fetch(`${base}/api/upload`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'j.md', mediaType: 'text/markdown', dataBase64: b64 }),
    })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.attachment.text).toBe('JSON 上传文本')
    expect(j.attachment.kind).toBe('document')
  })

  test('新建会话不再预置 lead/session-N；PATCH 改名并广播会话更新', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    const r = await fetch(`${base}/api/sessions`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'p1', profileId: 'default' }) })
    expect(r.status).toBe(200)
    const { session } = await r.json()
    expect(session.name).toBe('')
    expect(session.name).not.toBe('lead')
    // 未 grant 不可改名
    expect((await fetch(`${base}/api/session/s1`, { method: 'PATCH', headers, body: JSON.stringify({ name: 'x' }) })).status).toBe(403)
    await fetch(`${base}/api/session/s1/grant`, { method: 'POST', headers: { cookie } })
    const pr = await fetch(`${base}/api/session/s1`, { method: 'PATCH', headers, body: JSON.stringify({ name: '  新标题  ' }) })
    expect(pr.status).toBe(200)
    expect(host.store.getSession('s1')?.name).toBe('新标题')
    expect((await fetch(`${base}/api/session/s1`, { method: 'PATCH', headers, body: JSON.stringify({ name: '   ' }) })).status).toBe(400)
  })
})
