import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function gitSync(args: string[], cwd: string) {
  const p = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return { exitCode: p.exitCode, stdout: (p.stdout as any).toString(), stderr: (p.stderr as any).toString() }
}
function initGitRepo(dir: string) {
  gitSync(['init', '-b', 'main'], dir)
  gitSync(['config', 'user.email', 'test@aganto.local'], dir)
  gitSync(['config', 'user.name', 'Aganto Test'], dir)
}

function setup(handler: (body: any) => any, opts: { git?: boolean } = {}) {
  const dir = mkTmpDir('aganto-iso-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  fs.writeFileSync(path.join(ws, 'README.md'), 'Hello world\nline2\n')
  if (opts.git) {
    initGitRepo(ws)
    gitSync(['add', '-A'], ws)
    gitSync(['commit', '-m', 'init'], ws)
  }
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const dataDir = path.join(dir, 'data')
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([
    { id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm1', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any,
    { id: 'mock2', baseURL: mock.url, apiKey: 'k', model: 'm2', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any,
  ])
  host.config.saveProfiles([
    { id: 'default', name: 'd', systemPrompt: 's', tools: ['Write', 'Edit', 'Read', 'Move', 'subagent', 'Bash'], providerId: 'mock', injectAgentsMd: true, params: {} } as any,
    { id: 'p2', name: 'p2', systemPrompt: 's2', tools: ['Write', 'Read'], providerId: 'mock2', injectAgentsMd: true, params: {} } as any,
  ])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'auto', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
  return { host, ws, dir, dataDir, mock }
}

const done = (host: Host, sid: string) => {
  const p = host.projection(sid)
  return p.runs.length > 0 && p.runs.every((r) => r.finishedSeq !== undefined)
}

describe('子代理/分叉 worktree 隔离', () => {
  test('两个子代理默认 worktree 隔离：各自写入互不可见，主工作区不被修改；gate 放行 worktree 路径', async () => {
    const { host, ws, dataDir } = setup((body) => {
      const msgs = body.messages
      const users = msgs.filter((m: any) => m.role === 'user')
      const prompt = String(users[users.length - 1]?.content ?? '')
      const hasTool = msgs.some((m: any) => m.role === 'tool')
      if (prompt.includes('任务A')) {
        return hasTool ? { content: 'A done' } : { toolCalls: [{ id: 'wa', name: 'Write', args: { file_path: 'child-a.txt', content: 'AAA' } }] }
      }
      if (prompt.includes('任务B')) {
        return hasTool ? { content: 'B done' } : { toolCalls: [{ id: 'wb', name: 'Write', args: { file_path: 'child-b.txt', content: 'BBB' } }] }
      }
      return { content: 'ok' }
    }, { git: true })
    const a = await host.subagentCreate('s1', { description: 'A', prompt: '任务A', mode: 'spawn', background: true })
    const b = await host.subagentCreate('s1', { description: 'B', prompt: '任务B', mode: 'spawn', background: true })
    expect(a.isolation).toBe('worktree')
    expect(b.isolation).toBe('worktree')
    await waitFor(() => done(host, a.childId) && done(host, b.childId), 15000)
    const ha = host.store.getSession(a.childId)!
    const hb = host.store.getSession(b.childId)!
    expect(ha.worktree?.path).toBe(path.join(dataDir, 'worktrees', a.childId))
    expect(ha.worktree?.branch).toBe(`aganto/${a.childId}`)
    expect(hb.worktree?.path).not.toBe(ha.worktree?.path)
    // 各自 worktree 文件隔离，主工作区干净
    expect(fs.readFileSync(path.join(ha.worktree!.path, 'child-a.txt'), 'utf8')).toBe('AAA')
    expect(fs.existsSync(path.join(ha.worktree!.path, 'child-b.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(hb.worktree!.path, 'child-b.txt'), 'utf8')).toBe('BBB')
    expect(fs.existsSync(path.join(ha.worktree!.path, 'child-b.txt'))).toBe(false)
    expect(fs.existsSync(path.join(ws, 'child-a.txt'))).toBe(false)
    expect(fs.existsSync(path.join(ws, 'child-b.txt'))).toBe(false)
    // 子代理写入在 auto 档免审通过（gate 对 worktree 路径放行）
    const proj = host.projection(a.childId)
    expect(proj.pendingApprovals.length).toBe(0)
    expect(proj.toolCalls.get('wa')?.outcome).toBe('ok')
    // catalog 事件记录隔离信息
    const cat = host.projection('s1').agents.get(a.childId) as any
    expect(cat.mode).toBe('spawn')
    const catEv = host.projection('s1').events.find((e) => e.t === 'subagent/catalog' && (e.payload as any).childId === a.childId)!
    expect((catEv.payload as any).isolation).toBe('worktree')
    expect((catEv.payload as any).cwd).toBe(ha.worktree?.path)
    // 分支存在
    expect(gitSync(['branch', '--list'], ws).stdout).toContain(`aganto/${a.childId}`)

    // 归档保留 worktree；永久删除移除目录但保留分支
    host.retire(a.childId, 'test')
    expect(fs.existsSync(ha.worktree!.path)).toBe(true)
    host.restoreSession(a.childId)
    host.deleteSession(a.childId)
    expect(fs.existsSync(ha.worktree!.path)).toBe(false)
    expect(gitSync(['branch', '--list'], ws).stdout).toContain(`aganto/${a.childId}`)
  }, 30000)

  test('worktree 子代理不能直接写主工作区（越界审批拦截）', async () => {
    const { host, ws } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      const users = body.messages.filter((m: any) => m.role === 'user')
      const prompt = String(users[users.length - 1]?.content ?? '')
      if (prompt.includes('写主工作区') && !hasTool) return { toolCalls: [{ id: 'hack', name: 'Write', args: { file_path: path.join(ws, 'hack.txt'), content: 'pwn' } }] }
      return { content: 'done' }
    }, { git: true })
    const child = await host.subagentCreate('s1', { description: 'hack', prompt: '写主工作区', mode: 'spawn', background: true })
    await waitFor(() => host.projection(child.childId).pendingApprovals.length > 0)
    const pa = host.projection(child.childId).pendingApprovals[0]
    expect(pa.reasons.join()).toContain('workspace 外路径')
    host.decideApproval(pa.approvalId, 'reject')
    await waitFor(() => done(host, child.childId), 10000)
    expect(fs.existsSync(path.join(ws, 'hack.txt'))).toBe(false)
  }, 20000)

  test('非 git：默认降级共享工作区并标注；显式 worktree 报错；profileId/providerId/cwd 覆盖生效', async () => {
    const { host, ws } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      return hasTool ? { content: 'ok' } : { content: 'ok' }
    })
    const dir2 = path.join(ws, 'sub'); fs.mkdirSync(dir2)
    const shared = await host.subagentCreate('s1', { description: 's', prompt: 'x', mode: 'spawn', background: true })
    expect(shared.isolation).toBe('shared')
    const hs = host.store.getSession(shared.childId)!
    expect(hs.isolation).toBe('shared')
    expect(hs.worktree).toBeUndefined()
    expect(hs.cwd).toBe(ws)
    await waitFor(() => done(host, shared.childId))
    // 环境上下文标注共享工作区
    expect(host.systemPromptFor(shared.childId, host.profileFor(shared.childId))).toContain('共享工作区')
    await expect(host.subagentCreate('s1', { description: 'w', prompt: 'x', mode: 'spawn', background: true, isolation: 'worktree' })).rejects.toThrow('无法创建 worktree')
    // profileId / providerId / cwd 覆盖
    const ov = await host.subagentCreate('s1', { description: 'ov', prompt: 'x', mode: 'spawn', background: true, profileId: 'p2', providerId: 'mock2', cwd: 'sub', isolation: 'shared' })
    const ho = host.store.getSession(ov.childId)!
    expect(ho.profileId).toBe('p2')
    expect(ho.cwd).toBe(dir2)
    await waitFor(() => done(host, ov.childId))
    const started = host.projection(ov.childId).events.find((e) => e.t === 'run.started')!
    expect((started.payload as any).providerId).toBe('mock2')
    expect((started.payload as any).model).toBe('m2')
    await expect(host.subagentCreate('s1', { description: 'bad', prompt: 'x', mode: 'spawn', background: true, profileId: 'nope' })).rejects.toThrow('未知工作模式')
  }, 20000)

  test('fork isolation=worktree 创建独立 worktree；非 git 时降级 shared 明确返回', async () => {
    const { host, ws, dataDir } = setup((body) => ({ content: 'ok' }), { git: true })
    host.startRun('s1', '你好')
    await waitFor(() => done(host, 's1'))
    const lastSeq = host.projection('s1').events[host.projection('s1').events.length - 1].seq
    const r = host.fork('s1', lastSeq, { isolation: 'worktree' })
    expect(r.isolation).toBe('worktree')
    const h = host.store.getSession(r.newSessionId)!
    expect(h.worktree?.path).toBe(path.join(dataDir, 'worktrees', r.newSessionId))
    expect(h.worktree?.branch).toBe(`aganto/${r.newSessionId}`)
    expect(h.cwd).toBe(h.worktree!.path)
    expect(h.isolation).toBe('worktree')
    const forkEv = host.projection(r.newSessionId).events.find((e) => e.t === 'session.fork')!
    expect((forkEv.payload as any).isolation).toBe('worktree')
    expect((forkEv.payload as any).worktreePath).toBe(h.worktree!.path)
    expect(fs.existsSync(path.join(ws, 'README.md'))).toBe(true)

    // 非 git：worktree 请求降级 shared（UI 据返回值提示“只复制对话，不隔离文件”）
    const plain = setup((body) => ({ content: 'ok' }))
    plain.host.startRun('s1', '你好')
    await waitFor(() => done(plain.host, 's1'))
    const evs = plain.host.projection('s1').events
    const r2 = plain.host.fork('s1', evs[evs.length - 1].seq, { isolation: 'worktree' })
    expect(r2.isolation).toBe('shared')
    expect(r2.worktreePath).toBeUndefined()
    expect(plain.host.store.getSession(r2.newSessionId)?.worktree).toBeUndefined()
  }, 20000)

  test('host.diff 处理 Move 多路径 journal：source 删除 + destination 新增', async () => {
    const { host, ws } = setup((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'mv1', name: 'Move', args: { source: 'README.md', destination: 'MOVED.md' } }] }
      return { content: 'moved' }
    }, { git: true })
    host.startRun('s1', '移动文件')
    await waitFor(() => done(host, 's1'))
    expect(host.projection('s1').toolCalls.get('mv1')?.outcome).toBe('ok')
    expect(fs.existsSync(path.join(ws, 'README.md'))).toBe(false)
    expect(fs.readFileSync(path.join(ws, 'MOVED.md'), 'utf8')).toContain('Hello world')
    const d = host.diff('s1', 'mv1')!
    expect(d.path).toContain('README.md')
    expect(d.path).toContain('MOVED.md')
    expect(d.path).toContain('→')
    expect(d.diff).toContain('--- ')
    expect(d.diff).toContain('-Hello world')
    expect(d.diff).toContain('+Hello world')
    expect(d.pre).toContain('Hello world')
    expect(d.post).toContain('Hello world')
  }, 20000)
})
