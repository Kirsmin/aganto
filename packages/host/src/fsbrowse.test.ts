import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { browseDir, homeInfo, mkdirDir, suggestEntries, FsBrowseError } from './fsbrowse.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

describe('主机目录浏览 / 搜索 / 新建目录', () => {
  test('browse：点目录排后、realpath 与 parent、根目录 parent=null、isGit/alreadyAdded、错误码', () => {
    const base = mkTmpDir('aganto-fsb-')
    fs.mkdirSync(path.join(base, '.hidden'))
    fs.mkdirSync(path.join(base, 'beta'))
    fs.mkdirSync(path.join(base, 'alpha'))
    fs.mkdirSync(path.join(base, 'alpha', '.git'))
    fs.writeFileSync(path.join(base, 'file.txt'), 'x')
    fs.symlinkSync(path.join(base, 'beta'), path.join(base, 'link-to-beta'))

    const r = browseDir(base, [{ path: path.join(base, 'alpha') }])
    const names = r.entries.map((e) => e.name)
    expect(names.indexOf('.hidden')).toBeGreaterThan(names.indexOf('beta'))
    expect(names).not.toContain('file.txt')
    expect(names).toContain('link-to-beta')
    const alpha = r.entries.find((e) => e.name === 'alpha')!
    expect(alpha.isGit).toBe(true)
    expect(alpha.alreadyAdded).toBe(true)
    expect(r.parent).toBe(fs.realpathSync(path.dirname(base)))
    expect(browseDir('/', []).parent).toBeNull()
    expect(browseDir(undefined, []).path).toBeTruthy()

    let relErr: any
    try { browseDir('relative/path', []) } catch (e) { relErr = e }
    expect(relErr?.status).toBe(400)
    let nfErr: any
    try { browseDir(path.join(base, 'missing-xyz'), []) } catch (e) { nfErr = e }
    expect(nfErr?.status).toBe(404)
    let fileErr: any
    try { browseDir(path.join(base, 'file.txt'), []) } catch (e) { fileErr = e }
    expect(fileErr?.status).toBe(400)
    void FsBrowseError
  })

  test('homeInfo 最近目录去重并限制 8 个', () => {
    const projects = Array.from({ length: 12 }, (_, i) => ({ path: `/tmp/p-${i}`, createdAt: i }))
    projects.push({ path: '/tmp/p-11', createdAt: 100 })
    const r = homeInfo(projects)
    expect(r.home.length).toBeGreaterThan(0)
    expect(r.recentRoots.length).toBe(8)
    expect(new Set(r.recentRoots).size).toBe(8)
    expect(r.recentRoots[0]).toBe('/tmp/p-11')
  })

  test('mkdirDir：非递归创建、名称/父目录/重名错误', () => {
    const base = mkTmpDir('aganto-mkdir-')
    const made = mkdirDir(path.join(base, 'new-dir'))
    expect(fs.existsSync(made.path)).toBe(true)
    for (const bad of ['.', '..', 'relative-dir', `${base}/.`, `${base}/..`]) {
      let err: any
      try { mkdirDir(bad) } catch (e) { err = e }
      expect(err?.status).toBe(400)
    }
    let existErr: any
    try { mkdirDir(path.join(base, 'new-dir')) } catch (e) { existErr = e }
    expect(existErr?.status).toBe(409)
    let parentErr: any
    try { mkdirDir(path.join(base, 'no-parent', 'child')) } catch (e) { parentErr = e }
    expect(parentErr?.status).toBe(404)
  })

  test('suggestEntries：dir/all 过滤、跳过 node_modules/.git、前缀优先', () => {
    const base = mkTmpDir('aganto-sug-')
    fs.mkdirSync(path.join(base, 'src', 'deep-target'), { recursive: true })
    fs.mkdirSync(path.join(base, 'target-dir'))
    fs.mkdirSync(path.join(base, 'node_modules', 'target-pkg'), { recursive: true })
    fs.mkdirSync(path.join(base, '.git', 'objects'), { recursive: true })
    fs.writeFileSync(path.join(base, 'src', 'target-file.ts'), 'x')
    fs.writeFileSync(path.join(base, 'other.txt'), 'x')

    const d = suggestEntries({ root: base, query: 'target', kind: 'dir' })
    const dNames = d.items.map((i) => i.name)
    expect(dNames).toContain('target-dir')
    expect(dNames).toContain('deep-target')
    expect(dNames).not.toContain('target-pkg')
    expect(d.items.every((i) => i.kind === 'directory' && i.path.endsWith('/'))).toBe(true)
    expect(d.items[0].name).toBe('target-dir') // 前缀匹配优先于深层名称包含

    const a = suggestEntries({ root: base, query: 'target', kind: 'all' })
    expect(a.items.some((i) => i.name === 'target-file.ts' && i.kind === 'file')).toBe(true)
    expect(suggestEntries({ root: base, query: '', kind: 'all' }).items.length).toBeGreaterThan(0)
  })

  test('HTTP /api/fs/* 认证、添加项目 realpath 幂等、未知 profileId 400、内置模式默认含 executor', async () => {
    const base = mkTmpDir('aganto-fsapi-')
    const ws = path.join(base, 'repo-dir'); fs.mkdirSync(ws)
    const sub = path.join(base, 'sub-target'); fs.mkdirSync(sub)
    const host = new Host({ dataDir: path.join(base, 'data') })
    cleanups.push(() => { try { host.close() } catch {} })
    const { app, websocket } = buildApp(host, { uiDist: path.join(base, 'none'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const url = `http://127.0.0.1:${server.port}`
    const unauth = await fetch(`${url}/api/fs/browse?path=${encodeURIComponent(base)}`)
    expect(unauth.status).toBe(401)

    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const res = await fetch(`${url}/?token=${token}`, { redirect: 'manual' })
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    const call = async (p: string, method = 'GET', body?: any) => {
      const r = await fetch(`${url}${p}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
      return { status: r.status, json: await r.json().catch(() => null) }
    }
    const b = await call(`/api/fs/browse?path=${encodeURIComponent(base)}`)
    expect(b.status).toBe(200)
    expect(b.json.entries.some((e: any) => e.path === fs.realpathSync(ws))).toBe(true)
    expect(b.json.path).toBe(fs.realpathSync(base))

    const sug = await call(`/api/fs/suggest?root=${encodeURIComponent(base)}&q=sub-tar&kind=dir`)
    expect(sug.json.items.some((i: any) => i.name === 'sub-target')).toBe(true)
    const mk = await call('/api/fs/mkdir', 'POST', { path: path.join(base, 'made-via-http') })
    expect(mk.status).toBe(200)
    expect(fs.existsSync(mk.json.path)).toBe(true)

    const p1 = await call('/api/projects', 'POST', { path: ws })
    const p2 = await call('/api/projects', 'POST', { path: ws })
    expect(p1.json.project.id).toBe(p2.json.project.id)
    expect(p1.json.project.path).toBe(fs.realpathSync(ws))

    const badSess = await call('/api/sessions', 'POST', { projectId: p1.json.project.id, profileId: 'does-not-exist' })
    expect(badSess.status).toBe(400)
    const execSess = await call('/api/sessions', 'POST', { projectId: p1.json.project.id, profileId: 'executor' })
    expect(execSess.status).toBe(200)
    expect(execSess.json.session.profileId).toBe('executor')
  }, 15000)
})
