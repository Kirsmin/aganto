import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(handler: (body: any) => any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-git-'))
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const git = (args: string[]) => Bun.spawnSync(['git', ...args], { cwd: ws })
  git(['init', '-q']); git(['config', 'user.email', 't@t']); git(['config', 'user.name', 't'])
  fs.writeFileSync(path.join(ws, 'f.txt'), 'v1')
  git(['add', '-A']); git(['commit', '-q', '-m', 'init'])
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], toolChoiceRestricted: false }])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Read', 'Write', 'git', 'Bash'], providerId: 'mock', params: {} }])
  host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'auto', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
  return { host, ws, git }
}

const done = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

describe('git 工具可逆性路由（auto 档）', () => {
  test('status 只读免审；add/commit restore 免审；undo commit 回退', async () => {
    const { host, ws, git } = setup((body) => {
      const tools = body.messages.filter((m: any) => m.role === 'tool').length
      if (tools === 0) return { toolCalls: [{ id: 'g1', name: 'git', args: { op: 'status' } }] }
      if (tools === 1) {
        fs.writeFileSync(path.join(ws, 'f.txt'), 'v2')
        return { toolCalls: [{ id: 'g2', name: 'git', args: { op: 'add', paths: ['f.txt'] } }] }
      }
      if (tools === 2) return { toolCalls: [{ id: 'g3', name: 'git', args: { op: 'commit', message: 'second' } }] }
      return { content: '完成' }
    })
    host.startRun('s1', '提交改动')
    await waitFor(() => done(host))
    const proj = host.projection('s1')
    expect(proj.pendingApprovals.length).toBe(0) // 全程免审
    expect(proj.toolCalls.get('g1')?.outcome).toBe('ok')
    expect(proj.toolCalls.get('g3')?.outcome).toBe('ok')
    expect(git(['log', '--oneline']).stdout.toString().trim().split('\n').length).toBe(2)
    // undo commit → reset --soft HEAD~1
    const r = host.undo('s1', ['g3'], undefined, false)
    expect(r.results.find((x) => x.callId === 'g3')?.status).toBe('restored')
    expect(git(['log', '--oneline']).stdout.toString().trim().split('\n').length).toBe(1)
  })

  test('switch 脏树拒绝；干净树 compensate 需确认后回切', async () => {
    const { host, ws, git } = setup((body) => {
      const tools = body.messages.filter((m: any) => m.role === 'tool').length
      if (tools === 0) return { toolCalls: [{ id: 'g1', name: 'git', args: { op: 'branch', name: 'feat' } }] }
      if (tools === 1) return { toolCalls: [{ id: 'g2', name: 'git', args: { op: 'switch', name: 'feat' } }] }
      return { content: 'ok' }
    })
    host.startRun('s1', '切分支')
    await waitFor(() => done(host))
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.toString().trim()).toBe('feat')
    // compensate 未确认 → skipped
    const r1 = host.undo('s1', ['g2'], undefined, false)
    expect(r1.results.find((x) => x.callId === 'g2')?.status).toBe('skipped')
    // 确认后回切
    const r2 = host.undo('s1', ['g2'], undefined, true)
    expect(r2.results.find((x) => x.callId === 'g2')?.status).toBe('compensated')
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.toString().trim()).toMatch(/^(master|main)$/)
  })

  test('restore op = none → auto 档拦截人审', async () => {
    const { host, ws } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) {
        fs.writeFileSync(path.join(ws, 'f.txt'), 'dirty')
        return { toolCalls: [{ id: 'g1', name: 'git', args: { op: 'restore', paths: ['f.txt'] } }] }
      }
      return { content: 'ok' }
    })
    host.startRun('s1', '丢弃改动')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0)
    expect(host.projection('s1').pendingApprovals[0].reasons.join()).toContain('不可逆')
    host.decideApproval(host.projection('s1').pendingApprovals[0].approvalId, 'reject')
    await waitFor(() => done(host))
    expect(fs.readFileSync(path.join(ws, 'f.txt'), 'utf8')).toBe('dirty')
  })
})
