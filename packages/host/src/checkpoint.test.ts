import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { mkTmpDir } from './test-utils.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup() {
  const dir = mkTmpDir('aganto-ckpt-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider((body) => {
    if (body.stream === false) return { content: '标题' }
    const users = body.messages.filter((m: any) => m.role === 'user')
    const prompt = String(users[users.length - 1]?.content ?? '')
    let lastUserIdx = -1
    for (let i = body.messages.length - 1; i >= 0; i--) if (body.messages[i].role === 'user') { lastUserIdx = i; break }
    const toolMsgs = body.messages.slice(lastUserIdx + 1).filter((m: any) => m.role === 'tool').length
    if (prompt.includes('写初始')) {
      if (toolMsgs === 0) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'a.txt', content: 'hello\n' } }] }
      return { content: 'ok1' }
    }
    if (prompt.includes('修改')) {
      if (toolMsgs === 0) return { toolCalls: [{ id: 'r1', name: 'Read', args: { file_path: 'a.txt' } }] }
      if (toolMsgs === 1) return { toolCalls: [{ id: 'e1', name: 'Edit', args: { file_path: 'a.txt', old_string: 'hello', new_string: 'changed' } }] }
      return { content: 'ok2' }
    }
    if (prompt.includes('移动')) {
      if (toolMsgs === 0) return { toolCalls: [{ id: 'm1', name: 'Move', args: { source: 'a.txt', destination: 'b.txt' } }] }
      return { content: 'ok3' }
    }
    if (prompt.includes('双写')) {
      if (toolMsgs === 0) return { toolCalls: [
        { id: 'x1', name: 'Write', args: { file_path: 'x.txt', content: 'x' } },
        { id: 'x2', name: 'Write', args: { file_path: 'y.txt', content: 'y' } },
      ] }
      return { content: 'ok4' }
    }
    if (prompt.includes('删除')) {
      if (toolMsgs === 0) return { toolCalls: [{ id: 'd1', name: 'Delete', args: { file_path: 'b.txt' } }] }
      return { content: 'ok5' }
    }
    return { content: 'other' }
  })
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Read', 'Write', 'Edit', 'Delete', 'Move'], providerId: 'mock', injectAgentsMd: false, params: {} } as any])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's1', branchId: 'main', createdAt: Date.now() })
  return { host, ws, dir, mock }
}

const runDone = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}
async function runPrompt(host: Host, prompt: string) {
  const before = host.projection('s1').runs.length
  host.startRun('s1', prompt)
  await waitFor(() => host.projection('s1').runs.length > before && runDone(host), 15000)
  return host.projection('s1').runs[host.projection('s1').runs.length - 1]
}

describe('Checkpoints：回合级文件回滚', () => {
  test('Edit 回合撤销恢复前像；再撤销 Write 回合删除新建文件', async () => {
    const { host, ws } = setup()
    const r1 = await runPrompt(host, '写初始')
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('hello\n')
    const r2 = await runPrompt(host, '修改')
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('changed\n')
    const u1 = host.undoRun('s1')
    expect(u1).toMatchObject({ ok: true, restored: 1 })
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('hello\n')
    const u2 = host.undoRun('s1', { runId: r1.runId })
    expect(u2).toMatchObject({ ok: true, restored: 1 })
    expect(fs.existsSync(path.join(ws, 'a.txt'))).toBe(false)
    // 再次撤销同一回合：当前状态已非 postHash → 冲突拒绝
    const u3 = host.undoRun('s1', { runId: r2.runId })
    expect(u3.ok).toBe(false)
    expect(u3.error).toContain('冲突')
  }, 20000)

  test('Move 回合撤销：恢复源文件并移除目标文件', async () => {
    const { host, ws } = setup()
    await runPrompt(host, '写初始')
    await runPrompt(host, '移动')
    expect(fs.existsSync(path.join(ws, 'a.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8')).toBe('hello\n')
    const u = host.undoRun('s1')
    expect(u).toMatchObject({ ok: true, restored: 2 })
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('hello\n')
    expect(fs.existsSync(path.join(ws, 'b.txt'))).toBe(false)
  }, 20000)

  test('Delete 回合撤销：从 journal 前像恢复被删文件', async () => {
    const { host, ws } = setup()
    await runPrompt(host, '写初始')
    // 先移动到 b.txt 再由删除回合删除（复用已有 mock 流程）
    await runPrompt(host, '移动')
    await runPrompt(host, '删除')
    expect(fs.existsSync(path.join(ws, 'b.txt'))).toBe(false)
    const u = host.undoRun('s1')
    expect(u).toMatchObject({ ok: true, restored: 1 })
    expect(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8')).toBe('hello\n')
  }, 20000)

  test('多文件原子校验：任一文件被外部修改 → 整个撤销拒绝、不做部分回滚', async () => {
    const { host, ws } = setup()
    await runPrompt(host, '双写')
    expect(fs.readFileSync(path.join(ws, 'x.txt'), 'utf8')).toBe('x')
    fs.writeFileSync(path.join(ws, 'y.txt'), 'tampered')
    const u = host.undoRun('s1')
    expect(u.ok).toBe(false)
    expect(u.error).toContain('冲突')
    expect(u.conflicts?.length).toBe(1)
    // 两文件均保持原样（无部分回滚）
    expect(fs.readFileSync(path.join(ws, 'x.txt'), 'utf8')).toBe('x')
    expect(fs.readFileSync(path.join(ws, 'y.txt'), 'utf8')).toBe('tampered')
  }, 20000)

  test('POST /api/checkpoint/undo：成功 200；冲突 409', async () => {
    const { host, ws, dir } = setup()
    await runPrompt(host, '写初始')
    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    const okRes = await fetch(`${base}/api/checkpoint/undo`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 's1' }) })
    expect(okRes.status).toBe(200)
    expect((await okRes.json()).ok).toBe(true)
    expect(fs.existsSync(path.join(ws, 'a.txt'))).toBe(false)
    // 冲突：手动创建 a.txt（不是该回合写入后的状态）
    fs.writeFileSync(path.join(ws, 'a.txt'), 'manual')
    const conflict = await fetch(`${base}/api/checkpoint/undo`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 's1' }) })
    expect(conflict.status).toBe(409)
    const body = await conflict.json()
    expect(body.ok).toBe(false)
    expect(body.error).toContain('冲突')
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('manual')
  }, 20000)
})
