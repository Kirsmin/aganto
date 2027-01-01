import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth, COOKIE_NAME } from './auth.js'
import { ApprovalDecision } from '@aganto/schema'
import { waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup() {
  const dir = mkTmpDir('aganto-server-')
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [1, 1, 1, 1, 1] })
  cleanups.push(() => host.close())
  host.store.putProject({ id: 'p1', path: dir, name: 'x', permission: 'managed', createdAt: Date.now() })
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

const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0'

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

  test('设备标签为浏览器名（Edge 优先于 Chrome/Safari）；已有有效 cookie 时访问新 token 链接不新增设备', async () => {
    const { base, token, host } = setup()
    const auth = new Auth(host.store)
    // 无 cookie：按 UA 创建设备（Chrome UA 含 Safari，标签应为 Chrome）
    const first = await fetch(`${base}/?token=${token}`, { redirect: 'manual', headers: { 'user-agent': CHROME_UA } })
    expect(first.status).toBe(302)
    const cookie = first.headers.get('set-cookie')!.split(';')[0]
    expect(host.store.deviceList().map((d) => d.label)).toEqual(['Chrome'])
    // 同一浏览器已有有效 cookie：新 token 链接直接 redirect，不消费 token、不新增设备、不覆盖 cookie
    const token2 = auth.newBootstrapToken()
    const reuse = await fetch(`${base}/?token=${token2}`, { redirect: 'manual', headers: { cookie, 'user-agent': CHROME_UA } })
    expect(reuse.status).toBe(302)
    expect(reuse.headers.get('set-cookie')).toBeNull()
    expect(host.store.deviceList().length).toBe(1)
    expect(auth.peekToken()).toBe(token2)
    // 无 cookie 时正常创建：Edge UA 含 Chrome/Safari，标签应为 Edge
    const second = await fetch(`${base}/?token=${token2}`, { redirect: 'manual', headers: { 'user-agent': EDGE_UA } })
    expect(second.status).toBe(302)
    expect(second.headers.get('set-cookie')).toContain(COOKIE_NAME)
    expect(host.store.deviceList().map((d) => d.label)).toEqual(['Chrome', 'Edge'])
    expect(auth.peekToken()).toBeNull()
  })

  test('配对设备 = 全权：已存在会话可直接访问（不再有自授 grant 形式主义）', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.putSession({
      id: 's2', projectId: 'p1', cwd: '/tmp', parentSession: 's1', origin: 'spawn', delegationDepth: 1,
      isSeeded: false, profileId: 'default', name: 'lead/agent-1', branchId: 'main', createdAt: Date.now(),
    })
    expect((await fetch(`${base}/api/session/s2`, { headers: { cookie } })).status).toBe(200)
    expect((await fetch(`${base}/api/session/not-exist`, { headers: { cookie } })).status).toBe(403)
  })

  test('设备撤销仅作用于非当前设备：单个撤销与全部撤销均保留当前设备与当前连接', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.grant(host.store.deviceList()[0].id, 's1')
    host.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'hi', source: 'user' } }])

    // 再配两台其他设备
    const addDevice = async (ua: string) => {
      const t = new Auth(host.store).newBootstrapToken()
      const r = await fetch(`${base}/?token=${t}`, { redirect: 'manual', headers: { 'user-agent': ua } })
      expect(r.status).toBe(302)
      return r.headers.get('set-cookie')!.split(';')[0]
    }
    const cookieB = await addDevice('Mozilla/5.0 Firefox/120.0')
    const cookieC = await addDevice('Mozilla/5.0 Edg/120.0')

    const openWs = (ck: string) => {
      const ws = new WebSocket(`ws${base.slice(4)}/ws`, { headers: { cookie: ck } } as any)
      const state = { ws, closed: false, revoked: false, got: [] as any[] }
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data))
        state.got.push(m)
        if (m.type === 'revoked') state.revoked = true
      }
      ws.onclose = () => { state.closed = true }
      return state
    }
    const a = openWs(cookie), b = openWs(cookieB), c = openWs(cookieC)
    await waitFor(() => [a, b, c].every((x) => x.got.some((m) => m.type === 'hello')))
    const currentId = (await (await fetch(`${base}/api/devices`, { headers: { cookie } })).json() as any).devices.find((d: any) => d.isCurrent).id

    // 1) 尝试撤销当前设备：400，当前设备与 WS 不受影响
    const delCur = await fetch(`${base}/api/devices/${currentId}`, { method: 'DELETE', headers: { cookie } })
    expect(delCur.status).toBe(400)
    expect(host.store.deviceList().some((d) => d.id === currentId)).toBe(true)

    // 2) 撤销非当前设备 B：B 断 WS，当前 A 不断
    const bId = host.store.deviceList().find((d) => d.id !== currentId && d.label === 'Firefox')!.id
    const delB = await fetch(`${base}/api/devices/${bId}`, { method: 'DELETE', headers: { cookie } })
    expect(delB.status).toBe(200)
    await waitFor(() => b.closed && b.revoked)
    expect(a.closed).toBe(false)
    expect(c.closed).toBe(false)

    // 3) 全部撤销（/api/devices 与 /api/devices/all）：仅保留当前设备
    const allRes = await fetch(`${base}/api/devices`, { method: 'DELETE', headers: { cookie } })
    expect(allRes.status).toBe(200)
    const allBody = await allRes.json() as any
    expect(allBody.devices.length).toBe(1)
    expect(allBody.devices[0].id).toBe(currentId)
    expect(allBody.devices[0].isCurrent).toBe(true)
    await waitFor(() => c.closed && c.revoked)
    expect(a.closed).toBe(false)
    const listAfter = await (await fetch(`${base}/api/devices`, { headers: { cookie } })).json() as any
    expect(listAfter.devices.length).toBe(1)
    expect(listAfter.devices[0].isCurrent).toBe(true)

    // 再测 /api/devices/all 路由同样保留当前（只剩自己时也成功）
    const allRoute = await fetch(`${base}/api/devices/all`, { method: 'DELETE', headers: { cookie } })
    expect(allRoute.status).toBe(200)
    expect(a.closed).toBe(false)
    a.ws.close()
  })

  test('多台设备时全部撤销保留当前并断开所有非当前 WS', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const t2 = new Auth(host.store).newBootstrapToken()
    const r2 = await fetch(`${base}/?token=${t2}`, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' } })
    const cookie2 = r2.headers.get('set-cookie')!.split(';')[0]
    const ws1 = new WebSocket(`ws${base.slice(4)}/ws`, { headers: { cookie } } as any)
    const ws2 = new WebSocket(`ws${base.slice(4)}/ws`, { headers: { cookie2 } } as any)
    let closed1 = false, closed2 = false, gotHello = 0
    ws1.onopen = () => { gotHello++ }
    ws2.onopen = () => { gotHello++ }
    ws1.onclose = () => { closed1 = true }
    ws2.onclose = () => { closed2 = true }
    await waitFor(() => gotHello === 2)
    const r = await fetch(`${base}/api/devices/all`, { method: 'DELETE', headers: { cookie } })
    expect(r.status).toBe(200)
    await waitFor(() => closed2)
    expect(closed1).toBe(false)
    expect(host.store.deviceList().length).toBe(1)
    ws1.close()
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
      body: JSON.stringify({ projectId: 'p1', mode: 'workspace' }),
    })
    expect(r.status).toBe(200)
    expect(host.permission('p1')).toBe('workspace')
    // 旧枚举不再被 API 接受（历史数据已在启动迁移中改写）
    const legacy = await fetch(`${base}/api/permission`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'p1', mode: 'manual' }),
    })
    expect(legacy.status).toBe(400)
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
    host.store.putProject({ id: 'p2', path: dir, name: 'y', permission: 'managed', createdAt: Date.now() })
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
    // 配对设备可直接改名（旧版 grant 流程已移除）
    const pr = await fetch(`${base}/api/session/s1`, { method: 'PATCH', headers, body: JSON.stringify({ name: '  新标题  ' }) })
    expect(pr.status).toBe(200)
    expect(host.store.getSession('s1')?.name).toBe('新标题')
    expect((await fetch(`${base}/api/session/s1`, { method: 'PATCH', headers, body: JSON.stringify({ name: '   ' }) })).status).toBe(400)
  })

  test('归档→恢复→删除生命周期；归档阻断发送；删除清理事件与授权并级联子会话', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    host.store.grant(host.store.deviceList()[0].id, 's1')
    host.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'hi', source: 'user' } }])
    host.store.putSession({
      id: 'child1', projectId: 'p1', cwd: '/tmp', parentSession: 's1', origin: 'spawn', delegationDepth: 1,
      isSeeded: false, profileId: 'default', name: 'agent-1', branchId: 'main', createdAt: Date.now(),
    })

    // 归档
    expect((await fetch(`${base}/api/session/s1/retire`, { method: 'POST', headers })).status).toBe(200)
    expect(host.store.getSession('s1')?.retiredAt).toBeGreaterThan(0)
    // 归档后不能发送消息
    expect((await fetch(`${base}/api/run`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', text: 'x', mode: 'queue' }) })).status).toBe(400)

    // 恢复
    const rr = await fetch(`${base}/api/session/s1/restore`, { method: 'POST', headers })
    expect(rr.status).toBe(200)
    expect(host.store.getSession('s1')?.retiredAt).toBeNull()

    // 再归档后删除
    await fetch(`${base}/api/session/s1/retire`, { method: 'POST', headers })
    const dr = await fetch(`${base}/api/session/s1`, { method: 'DELETE', headers })
    expect(dr.status).toBe(200)
    expect(host.store.getSession('s1')).toBeNull()
    expect(host.store.getSession('child1')).toBeNull()
    expect(host.store.sessionEvents('s1')).toEqual([])
    expect((await fetch(`${base}/api/session/s1`, { headers })).status).toBe(403)
    // 删除后运行态访问返回空投影而非抛错
    expect(host.projection('s1').events).toEqual([])
  })

  test('WS 订阅 sessionIds=[] 时不回传其它会话事件；订阅具体会话只回该会话', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.grant(host.store.deviceList()[0].id, 's1')
    host.store.grant(host.store.deviceList()[0].id, 's2')
    host.store.putSession({
      id: 's2', projectId: 'p1', cwd: '/tmp', parentSession: null, origin: 'user', delegationDepth: 0,
      isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
    })
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: 'from s1', source: 'user' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's2', payload: { text: 'from s2', source: 'user' } },
    ])
    const ws = new WebSocket(`ws${base.slice(4)}/ws`, { headers: { cookie } } as any)
    const got: any[] = []
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
    await waitFor(() => got.some((m) => m.type === 'hello'))
    // 空订阅：不回传任何会话事件
    ws.send(JSON.stringify({ type: 'subscribe', cursor: 0, sessionIds: [] }))
    await new Promise((r) => setTimeout(r, 120))
    expect(got.filter((m) => m.type === 'events')).toEqual([])
    // 订阅 s2：只回 s2 的事件
    ws.send(JSON.stringify({ type: 'subscribe', cursor: 0, sessionIds: ['s2'] }))
    await waitFor(() => got.some((m) => m.type === 'events'))
    const evs = got.filter((m) => m.type === 'events').flatMap((m) => m.events)
    expect(evs.length).toBe(1)
    expect(evs[0].sessionId).toBe('s2')
    ws.close()
  })

  test('上下文接口返回角色/完整文本/工具摘要字段；报价差值基于完整渲染管道', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    host.store.grant(host.store.deviceList()[0].id, 's1')
    const longText = '详细内容'.repeat(100)
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: '请读取文件', source: 'user' } },
      { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' } }] }, usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'tool_calls' } },
      { t: 'tool.started', projectId: 'p1', sessionId: 's1', payload: { callId: 'c1', tool: 'Read', toolVersion: '1', argv: { file_path: 'a.txt' }, resourceKeys: [], readonly: true, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '' } } },
      { t: 'tool.finished', projectId: 'p1', sessionId: 's1', payload: { callId: 'c1', outcome: 'ok', result: longText } },
    ])
    const ctx = await (await fetch(`${base}/api/context/s1`, { headers })).json()
    expect(ctx.items.length).toBe(3)
    expect(ctx.items.map((i: any) => i.role)).toEqual(['user', 'assistant', 'tool'])
    const toolItem = ctx.items[2]
    expect(toolItem.toolName).toBe('Read')
    expect(toolItem.toolOutcome).toBe('ok')
    expect(toolItem.text).toBe(longText) // 完整内容不截断
    expect(toolItem.argv ?? toolItem.toolArgv?.file_path).toBe('a.txt')
    expect(ctx.items[1].toolCalls[0].name).toBe('Read')

    // 移除 user 消息后的报价：baseTokens 接近 estimateTokens + 被删消息 token（差值不应出现减去 system prompt 的巨负值）
    const q = await (await fetch(`${base}/api/ctx/quote`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', ops: [{ op: 'remove', anchorSeq: ctx.items[0].seq }] }),
    })).json()
    expect(q.deltaTokens).toBeLessThan(0)
    expect(q.estimateTokens).toBeGreaterThan(q.baseTokens / 2)
    expect(q.baseTokens).toBe(Math.round(ctx.estimateTokens * (host.config.calibration(host.profileFor('s1').providerId || '') || 1)) || q.baseTokens)

    // 归档会话不可裁切
    await fetch(`${base}/api/session/s1/retire`, { method: 'POST', headers })
    const ce = await fetch(`${base}/api/ctxedit`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', op: 'remove', anchorSeq: ctx.items[0].seq }) })
    expect(ce.status).toBe(400)
  })

  test('truncate 报价 inclusive 与真实提交结果完全一致；批量裁切含非法项时整体拒绝零落盘', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    host.store.grant(host.store.deviceList()[0].id, 's1')
    host.commit([1, 2, 3, 4].map((n) => ({
      t: 'user.msg' as const, projectId: 'p1', sessionId: 's1',
      payload: { text: `段落${n} ` + String(n).repeat(1500 + n * 100), source: 'user' as const },
    })))

    const getItems = async () => (await (await fetch(`${base}/api/context/s1`, { headers })).json()).items as any[]
    const before = await getItems()
    expect(before.length).toBe(4)
    const anchorSeq = before[1].seq

    const quote = async (inclusive: boolean) => (await (await fetch(`${base}/api/ctx/quote`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', ops: [{ op: 'truncate', anchorSeq, inclusive }] }),
    })).json())
    const qIncl = await quote(true)
    const qExcl = await quote(false)
    // 含锚点应比不含锚点多保留该条正文的 token
    expect(qIncl.estimateTokens).toBeGreaterThan(qExcl.estimateTokens)

    const tr = await fetch(`${base}/api/ctxedit`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', op: 'truncate', anchorSeq, inclusive: true }),
    })
    expect(tr.status).toBe(200)
    const afterTrunc = await getItems()
    expect(afterTrunc.map((i) => i.seq)).toEqual(before.slice(0, 2).map((i) => i.seq))
    const estAfter = await (await fetch(`${base}/api/context/estimate/s1`, { headers })).json()
    expect(qIncl.estimateTokens).toBe(estAfter.estimateTokens)

    // 批量里第 2 条 op 非法：第一条 remove 也绝不能落盘
    const badBatch = await fetch(`${base}/api/ctxedit`, {
      method: 'POST', headers,
      body: JSON.stringify({ sessionId: 's1', ops: [{ op: 'remove', anchorSeq: before[0].seq }, { op: 'not-an-op', anchorSeq }] }),
    })
    expect(badBatch.status).toBe(400)
    const tooMany = await fetch(`${base}/api/ctxedit`, {
      method: 'POST', headers,
      body: JSON.stringify({ sessionId: 's1', ops: Array.from({ length: 5001 }, () => ({ op: 'remove', anchorSeq })) }),
    })
    expect(tooMany.status).toBe(400)
    const afterBad = await getItems()
    expect(afterBad.map((i) => i.seq)).toEqual(afterTrunc.map((i) => i.seq))
  })

  test('含压缩摘要的批量 remove+truncate：报价与实际提交结果一致，压缩摘要随区间保留/移除', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    host.store.grant(host.store.deviceList()[0].id, 's1')
    const committed = host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: '第一条真实用户请求', source: 'user' } },
      { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: '早期探索输出 '.repeat(300) }, usage: {}, stopReason: 'stop' } },
      { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: '另一段早期探索 '.repeat(200) }, usage: {}, stopReason: 'stop' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 's1', payload: { text: '最近的真实用户请求', source: 'user' } },
      { t: 'llm.response', projectId: 'p1', sessionId: 's1', payload: { raw: { content: '最新回复 '.repeat(100) }, usage: {}, stopReason: 'stop' } },
    ] as any)
    const [u0, a1, a2, uLast, aLast] = committed.map((e) => e.seq)
    host.commit([{
      t: 'ctx.compact', projectId: 'p1', sessionId: 's1',
      payload: { fromSeq: a1, toSeq: a2, summary: '早期探索已压缩摘要', model: 'mock', usage: {}, trigger: 'manual' },
    } as any])

    const getItems = async () => (await (await fetch(`${base}/api/context/s1`, { headers })).json()).items as any[]
    const before = await getItems()
    const compItem = before.find((i) => i.isCompaction)
    expect(compItem).toBeTruthy()
    // 预期保留：u0、压缩摘要 compItem、uLast、aLast（remove 掉 a2 不在 items 中，改用 remove u0? u0 有 uLast 仍可留非摘要 user —— 这里 remove 第一条与最后一条之间不影响 uLast）
    // 批量：移除压缩摘要前的第一条 user? 不删 u0 也行 —— 删 aLast? 用 truncate 在 uLast（含）截掉 aLast，再 remove u0（仍剩 uLast 用户消息）
    const ops = [
      { op: 'remove', anchorSeq: u0 },
      { op: 'truncate', anchorSeq: uLast, inclusive: true },
    ]
    const q = await (await fetch(`${base}/api/ctx/quote`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', ops }),
    })).json()
    expect(q.deltaTokens).toBeLessThan(0)

    const r = await fetch(`${base}/api/ctxedit`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', ops }),
    })
    expect(r.status).toBe(200)
    const after = await getItems()
    expect(after.map((i) => i.seq)).toEqual([compItem.seq, uLast])
    const estAfter = await (await fetch(`${base}/api/context/estimate/s1`, { headers })).json()
    expect(q.estimateTokens).toBe(estAfter.estimateTokens)
  })

  test('回放接口已移除；/api/session/:id 返回 usageSeq 与 usage', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    host.store.grant(host.store.deviceList()[0].id, 's1')
    expect((await fetch(`${base}/api/replay/s1`, { headers: { cookie } })).status).toBe(404)
    const st = await (await fetch(`${base}/api/session/s1`, { headers: { cookie } })).json()
    expect(typeof st.usageSeq).toBe('number')
    expect(st.usage && typeof st.usage.inputTokens === 'number').toBe(true)
  })
})


describe('插件上传 API', () => {
  test('上传插件文件落盘并注册配置；重复 id 报错；文件名清洗防路径穿越', async () => {
    const { base, token, host } = setup()
    const cookie = await bootstrap(base, token)
    const src = '// uploaded plugin\n'
    const fd = new FormData()
    fd.append('file', new File([src], 'my-plugin.ts', { type: 'text/typescript' }))
    const r = await fetch(`${base}/api/plugins/upload`, { method: 'POST', headers: { cookie }, body: fd })
    expect(r.status).toBe(200)
    const j = await r.json()
    const entry = j.plugins.find((p: any) => p.id === 'my-plugin')
    expect(entry).toBeTruthy()
    const saved = path.join(host.dataDir, 'plugins', 'my-plugin.ts')
    expect(entry.command).toBe('bun')
    expect(entry.args).toEqual([saved])
    expect(entry.autoStart).toBe(false)
    expect(fs.readFileSync(saved, 'utf8')).toBe(src)
    expect(host.config.plugins.some((p) => p.id === 'my-plugin' && p.command === 'bun' && p.args[0] === saved)).toBe(true)

    // 重复 id：400 且不覆盖配置
    const fd2 = new FormData()
    fd2.append('file', new File(['other'], 'my-plugin.ts'))
    const dup = await fetch(`${base}/api/plugins/upload`, { method: 'POST', headers: { cookie }, body: fd2 })
    expect(dup.status).toBe(400)
    expect(host.config.plugins.filter((p) => p.id === 'my-plugin').length).toBe(1)
    expect(fs.readFileSync(saved, 'utf8')).toBe(src)

    // 路径穿越文件名被清洗到 plugins 目录内
    const fd3 = new FormData()
    fd3.append('file', new File(['evil'], '../../evil.ts'))
    const trav = await fetch(`${base}/api/plugins/upload`, { method: 'POST', headers: { cookie }, body: fd3 })
    expect(trav.status).toBe(200)
    expect(fs.existsSync(path.join(host.dataDir, 'plugins', 'evil.ts'))).toBe(true)
    expect(fs.existsSync(path.join(path.dirname(host.dataDir), 'evil.ts'))).toBe(false)

    // 未认证 401；缺文件 400
    const fd4 = new FormData()
    fd4.append('file', new File(['x'], 'a.ts'))
    expect((await fetch(`${base}/api/plugins/upload`, { method: 'POST', body: fd4 })).status).toBe(401)
    expect((await fetch(`${base}/api/plugins/upload`, { method: 'POST', headers: { cookie }, body: new FormData() })).status).toBe(400)
  })
})

describe('D13 pause/resume 清理与审批 wire 收紧', () => {
  test('旧 /api/pause、/api/resume 已删除（404），队列暂停走 queue/resume', async () => {
    const { base, token } = setup()
    const cookie = await bootstrap(base, token)
    const headers = { cookie, 'content-type': 'application/json' }
    for (const path of ['/api/pause', '/api/resume']) {
      const r = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 's1' }) })
      expect(r.status).toBe(404)
    }
    expect((await fetch(`${base}/api/session/s1/queue/resume`, { method: 'POST', headers })).status).toBe(200)
  })

  test('ApprovalDecision 用户 API 不含 modifiedPlan（未知字段被剥离）', () => {
    const parsed = ApprovalDecision.parse({ approvalId: 'a1', decision: 'approve', remember: true, modifiedPlan: [{ callId: 'c1', tool: 'Bash', argv: {} }] })
    expect(parsed).toEqual({ approvalId: 'a1', decision: 'approve', remember: true })
    expect('modifiedPlan' in parsed).toBe(false)
  })
})
