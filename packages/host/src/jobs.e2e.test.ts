import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth, COOKIE_NAME } from './auth.js'
import { Store } from '@aganto/store'
import { readProcStat, isProcessAlive } from './jobs.js'
import { mockProvider, waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function spawnSleep(sec = 30) {
  const proc = Bun.spawn(['bash', '-c', `sleep ${sec}`], { stdout: 'ignore', stderr: 'ignore', detached: true } as any)
  cleanups.push(() => { try { process.kill(-proc.pid, 'SIGKILL') } catch {}; try { proc.kill('SIGKILL') } catch {} })
  return proc
}

function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-jobs-'))
  const dataDir = path.join(dir, 'data')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider((body) => {
    const hasTool = body.messages.some((m: any) => m.role === 'tool')
    if (!hasTool) return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: 'echo job-started; sleep 0.2; echo job-done', run_in_background: true } }] }
    return { content: 'ok' }
  })
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Bash'], providerId: 'mock', injectAgentsMd: true, params: {} } as any])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
  return { host, dataDir, ws, mock, dir }
}

describe('背景任务持久化与孤儿清理', () => {
  test('后台 Bash 启动落库、结束更新（含输出与退出码）', async () => {
    const { host } = setupHost()
    host.startRun('s1', '后台任务')
    await waitFor(() => host.listJobs('s1').length === 1)
    const row0 = host.listJobs('s1')[0]
    expect(row0.command).toContain('job-started')
    expect(row0.sessionId).toBe('s1')
    await waitFor(() => host.store.jobGet(row0.id)?.done === true, 10000)
    const row = host.store.jobGet(row0.id)!
    expect(row.exitCode).toBe(0)
    expect(row.status).toBe('exited')
    expect(row.pid).toBeGreaterThan(0)
    const detail = host.jobDetails(row0.id)!
    expect(detail.output).toContain('job-started')
    expect(detail.done).toBe(true)
    expect(detail.outputUnavailable).toBe(false)
  }, 15000)

  test('Host 启动清理孤儿：只杀 startTicks 校验通过的本人进程，PID 复用不误杀', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-jobs-orphan-'))
    const dataDir = path.join(dir, 'data')
    const verified = spawnSleep()
    const stat = readProcStat(verified.pid)!
    const unrelated = spawnSleep()
    const unrelatedStat = readProcStat(unrelated.pid)!
    const s = new Store(dataDir)
    const base = { projectId: 'p1', command: 'sleep 30', cwd: dir, done: false, exitCode: null, status: 'running', startedAt: Date.now() }
    s.jobPut({ ...base, jobId: 'j-verified', sessionId: 's1', pid: verified.pid, pgid: stat.pgid, startTicks: stat.startTicks })
    s.jobPut({ ...base, jobId: 'j-reused', sessionId: 's1', pid: unrelated.pid, pgid: unrelatedStat.pgid, startTicks: String(BigInt(unrelatedStat.startTicks) + 999n) })
    s.jobPut({ ...base, jobId: 'j-dead', sessionId: 's1', pid: 999999, pgid: 999999, startTicks: '12345' })
    s.close()

    const host = new Host({ dataDir })
    cleanups.push(() => { try { host.close() } catch {} })
    await waitFor(() => !isProcessAlive(verified.pid), 5000)
    expect(isProcessAlive(unrelated.pid)).toBe(true) // 绝不误杀
    expect(host.store.jobGet('j-verified')).toMatchObject({ done: true, status: 'orphaned' })
    expect(host.store.jobGet('j-reused')).toMatchObject({ done: true, status: 'lost' })
    expect(host.store.jobGet('j-dead')).toMatchObject({ done: true, status: 'lost' })
    // 记录能恢复列出
    expect(host.listJobs('s1').map((j) => j.id).sort()).toEqual(['j-dead', 'j-reused', 'j-verified'])
  }, 15000)

  test('/api/jobs 按会话过滤、详情与终止', async () => {
    const { host, dir } = setupHost()
    const s2 = 's2'
    host.store.putSession({ id: s2, projectId: 'p1', cwd: path.join(dir, 'ws'), parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'other', branchId: 'main', createdAt: Date.now() })
    const live = spawnSleep()
    const stat = readProcStat(live.pid)!
    const rowBase = { projectId: 'p1', command: 'sleep 30', cwd: path.join(dir, 'ws'), pid: live.pid, pgid: stat.pgid, startTicks: stat.startTicks, startedAt: Date.now(), done: false, exitCode: null, status: 'running' }
    host.store.jobPut({ ...rowBase, jobId: 'j-s1', sessionId: 's1' })
    host.store.jobPut({ ...rowBase, jobId: 'j-s2', sessionId: s2, pid: null, pgid: null, startTicks: null })

    const auth = new Auth(host.store)
    const token = auth.newBootstrapToken()
    const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    expect(cookie.startsWith(COOKIE_NAME)).toBe(true)

    const list = await (await fetch(`${base}/api/jobs?sessionId=s1`, { headers: { cookie } })).json()
    expect(list.jobs.length).toBe(1)
    expect(list.jobs[0]).toMatchObject({ id: 'j-s1', sessionId: 's1', status: 'running', done: false })
    const all = await (await fetch(`${base}/api/jobs`, { headers: { cookie } })).json()
    expect(all.jobs.map((j: any) => j.id).sort()).toEqual(['j-s1', 'j-s2'])

    // 详情：无内存输出时明确标注
    const detail = await (await fetch(`${base}/api/jobs/j-s2`, { headers: { cookie } })).json()
    expect(detail.outputUnavailable).toBe(true)
    expect(detail.command).toBe('sleep 30')

    // 终止经校验的运行中任务 → 进程被杀、DB 更新
    const killed = await (await fetch(`${base}/api/jobs/j-s1/kill`, { method: 'POST', headers: { cookie } })).json()
    expect(killed).toMatchObject({ ok: true, alreadyDone: false, killed: true })
    await waitFor(() => !isProcessAlive(live.pid), 5000)
    expect(host.store.jobGet('j-s1')).toMatchObject({ done: true, status: 'killed', exitCode: -9 })
    // 已结束再 kill → alreadyDone
    const again = await (await fetch(`${base}/api/jobs/j-s1/kill`, { method: 'POST', headers: { cookie } })).json()
    expect(again.alreadyDone).toBe(true)
  }, 15000)
})
