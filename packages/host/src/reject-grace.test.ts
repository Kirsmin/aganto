import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor, type ScriptStep } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

async function setup(
  handler: (body: any) => ScriptStep,
  opts: { permission?: 'manual' | 'auto' | 'full'; tools?: string[]; rejectGraceMs?: number; reviewer?: (pid: string, prompt: string) => Promise<string> } = {},
) {
  const dir = mkTmpDir('aganto-grace-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
  const mock = mockProvider((body) => {
    if (body.stream === false) return { content: '自动标题' }
    return handler(body)
  })
  cleanups.push(() => mock.stop())
  const host = new Host({
    dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5],
    ...(opts.rejectGraceMs !== undefined ? { rejectGraceMs: opts.rejectGraceMs } : {}),
    ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
  })
  cleanups.push(() => host.close())
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' }])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: opts.tools ?? ['Write', 'Bash', 'Read'], providerId: 'mock', injectAgentsMd: false, params: {} }])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: opts.permission ?? 'manual', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })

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
  const latestRunFinished = (sid = 's1', prevCount = 0) => {
    const runs = host.projection(sid).runs
    return runs.length > prevCount && runs[runs.length - 1].finishedSeq !== undefined
  }
  return { host, ws, http, mock, latestRunFinished }
}

const hasTool = (body: any, id: string) => (body.messages as any[]).some((m) => m.role === 'tool' && m.tool_call_id === id)
const decidedEvents = (host: Host, approvalId: string, sid = 's1'): any[] =>
  host.projection(sid).events.filter((e) => e.t === 'approval.decided' && e.payload.approvalId === approvalId)

describe('拒绝挽回 3 秒倒计时窗口', () => {
  test('默认 rejectGraceMs 为 3000；拒绝后窗口内不落 decided 不结束 run，倒计时到期仅落一条 reject', async () => {
    const { host, ws, http, mock, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'w1')) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'never-grace.txt', content: 'x' } }] }
      return { content: 'got-reject' }
    })
    expect(host.rejectGraceMs).toBe(3000)
    host.startRun('s1', '写文件')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 5000)
    const approvalId = host.projection('s1').pendingApprovals[0].approvalId

    const t0 = Date.now()
    const r = await http('/api/approval', 'POST', { approvalId, decision: 'reject' })
    expect(r.status).toBe(200)
    await new Promise((r) => setTimeout(r, 200))
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(latestRunFinished('s1')).toBe(false)
    expect(host.projection('s1').pendingApprovals.length).toBe(1)
    expect(decidedEvents(host, approvalId).length).toBe(0)
    expect(host.approvalGate.graceMapForSession('s1')[approvalId]).toBeGreaterThan(Date.now())
    expect(fs.existsSync(path.join(ws, 'never-grace.txt'))).toBe(false)

    await waitFor(() => latestRunFinished('s1'), 8000)
    const elapsed = Date.now() - t0
    expect(elapsed).toBeGreaterThanOrEqual(2900)
    expect(elapsed).toBeLessThan(6500)
    const decs = decidedEvents(host, approvalId)
    expect(decs.length).toBe(1)
    expect(decs[0].payload.decision).toBe('reject')
    expect(fs.existsSync(path.join(ws, 'never-grace.txt'))).toBe(false)
    expect(host.approvalGate.graceMapForSession('s1')).toEqual({})
    const toolMsgs = (mock.requests.at(-1).messages as any[]).filter((m) => m.role === 'tool')
    expect(toolMsgs.length).toBe(1)
  }, 15000)

  test('倒计时内点同意一次取消拒绝并执行写入；只落一条 approve', async () => {
    const { host, ws, http, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'w1')) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'rescued.txt', content: 'RESCUED' } }] }
      return { content: 'done' }
    })
    host.startRun('s1', '写')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 5000)
    const approvalId = host.projection('s1').pendingApprovals[0].approvalId

    await http('/api/approval', 'POST', { approvalId, decision: 'reject' })
    await waitFor(() => !!host.approvalGate.graceMapForSession('s1')[approvalId], 1000)
    const r = await http('/api/approval', 'POST', { approvalId, decision: 'approve' })
    expect(r.status).toBe(200)

    await waitFor(() => latestRunFinished('s1'), 8000)
    expect(fs.readFileSync(path.join(ws, 'rescued.txt'), 'utf8')).toBe('RESCUED')
    const decs = decidedEvents(host, approvalId)
    expect(decs.length).toBe(1)
    expect(decs[0].payload.decision).toBe('approve')
    expect(host.approvalGate.graceMapForSession('s1')).toEqual({})
  }, 15000)

  test('倒计时内第二次拒绝立即收尾，不等满剩余倒计时', async () => {
    const { host, ws, http, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'w1')) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'twice-no.txt', content: 'x' } }] }
      return { content: 'done' }
    })
    host.startRun('s1', '写')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 5000)
    const approvalId = host.projection('s1').pendingApprovals[0].approvalId

    await http('/api/approval', 'POST', { approvalId, decision: 'reject' })
    await waitFor(() => !!host.approvalGate.graceMapForSession('s1')[approvalId], 1000)
    const t1 = Date.now()
    await http('/api/approval', 'POST', { approvalId, decision: 'reject' })
    await waitFor(() => latestRunFinished('s1'), 2000)
    expect(Date.now() - t1).toBeLessThan(1500)
    expect(fs.existsSync(path.join(ws, 'twice-no.txt'))).toBe(false)
    expect(decidedEvents(host, approvalId).length).toBe(1)
    expect(decidedEvents(host, approvalId)[0].payload.decision).toBe('reject')
  }, 10000)

  test('倒计时窗口内硬中断立即结束，不等待 3 秒且无残留 waiter/timer', async () => {
    const { host, http, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'w1')) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'abort-grace.txt', content: 'x' } }] }
      return { content: 'done' }
    }, { rejectGraceMs: 3000 })
    host.startRun('s1', '写')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 5000)
    const approvalId = host.projection('s1').pendingApprovals[0].approvalId
    await http('/api/approval', 'POST', { approvalId, decision: 'reject' })
    await waitFor(() => !!host.approvalGate.graceMapForSession('s1')[approvalId], 1000)

    host.interrupt('s1', 'hard')
    await waitFor(() => latestRunFinished('s1'), 1200)
    expect(host.runtimes.get('s1')?.approvalWaiters.size ?? 0).toBe(0)
    expect(host.approvalGate.graceMapForSession('s1')).toEqual({})
  }, 10000)

  test('本次会话始终同意：本会话后续同类免审、不写入项目记忆表、不串到其他会话', async () => {
    const handler = (body: any): ScriptStep => {
      const users = (body.messages as any[]).filter((m) => m.role === 'user').map((m) => String(m.content))
      const lastUser = users[users.length - 1] ?? ''
      if (lastUser.includes('DO_A2')) {
        if (!hasTool(body, 'ta2')) return { toolCalls: [{ id: 'ta2', name: 'Write', args: { file_path: 'sub/a.txt', content: 'A2' } }] }
        return { content: 'done-A2' }
      }
      if (lastUser.includes('DO_A')) {
        if (!hasTool(body, 'ta')) return { toolCalls: [{ id: 'ta', name: 'Write', args: { file_path: 'sub/a.txt', content: 'A' } }] }
        return { content: 'done-A' }
      }
      if (lastUser.includes('DO_C')) {
        if (!hasTool(body, 'tc')) return { toolCalls: [{ id: 'tc', name: 'Write', args: { file_path: 'sub/a.txt', content: 'C' } }] }
        return { content: 'done-C' }
      }
      return { content: 'ok' }
    }
    const { host, ws, http } = await setup(handler, { permission: 'manual', tools: ['Write'] })
    host.store.putSession({ id: 's2', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })
    host.store.grant(host.store.deviceList()[0].id, 's2')

    host.startRun('s1', 'DO_A')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 5000)
    const ap1 = host.projection('s1').pendingApprovals[0].approvalId
    const r1 = await http('/api/approval', 'POST', { approvalId: ap1, decision: 'approve', sessionRemember: true })
    expect(r1.status).toBe(200)
    await waitFor(() => host.projection('s1').runs.at(-1)?.finishedSeq !== undefined, 8000)
    expect(fs.readFileSync(path.join(ws, 'sub/a.txt'), 'utf8')).toBe('A')
    expect(host.store.memoryList('p1').length).toBe(0)

    const prevRuns = host.projection('s1').runs.length
    host.startRun('s1', 'DO_A2')
    await waitFor(() => {
      const runs = host.projection('s1').runs
      return runs.length > prevRuns && runs[runs.length - 1].finishedSeq !== undefined
    }, 8000)
    expect(fs.readFileSync(path.join(ws, 'sub/a.txt'), 'utf8')).toBe('A2')

    host.startRun('s2', 'DO_C')
    await waitFor(() => host.projection('s2').pendingApprovals.length > 0, 5000)
    expect(fs.readFileSync(path.join(ws, 'sub/a.txt'), 'utf8')).toBe('A2')
    const ap2 = host.projection('s2').pendingApprovals[0].approvalId
    await http('/api/approval', 'POST', { approvalId: ap2, decision: 'approve' })
    await waitFor(() => host.projection('s2').runs.at(-1)?.finishedSeq !== undefined, 8000)
    expect(host.projection('s2').pendingApprovals.length).toBe(0)
    expect(decidedEvents(host, ap2, 's2').some((e) => e.payload.decision === 'approve')).toBe(true)
  }, 20000)

  test('审核模型 reject 进入倒计时；POST /api/permission 切到 full 立即放行执行', async () => {
    const { host, ws, http, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'w1')) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'reviewer-rescued.txt', content: 'FROM_FULL' } }] }
      return { content: 'done' }
    }, {
      permission: 'manual',
      tools: ['Write'],
      rejectGraceMs: 4000,
      reviewer: async () => JSON.stringify({ decision: 'reject' }),
    })
    const s = host.config.settings
    s.approval = { timeoutSec: 1, onTimeout: 'reviewer', reviewerProviderId: 'mock' }
    host.config.saveSettings(s)

    host.startRun('s1', '写')
    await waitFor(() => Object.keys(host.approvalGate.graceMapForSession('s1')).length > 0, 4000)
    expect(latestRunFinished('s1')).toBe(false)
    expect(fs.existsSync(path.join(ws, 'reviewer-rescued.txt'))).toBe(false)
    const approvalId = host.projection('s1').pendingApprovals[0].approvalId

    const pr = await http('/api/permission', 'POST', { projectId: 'p1', mode: 'full' })
    expect(pr.status).toBe(200)
    await waitFor(() => latestRunFinished('s1'), 2000)
    expect(fs.readFileSync(path.join(ws, 'reviewer-rescued.txt'), 'utf8')).toBe('FROM_FULL')
    const decs = decidedEvents(host, approvalId)
    expect(decs.length).toBe(1)
    expect(decs[0].payload.decision).toBe('approve')
    expect(host.approvalGate.graceMapForSession('s1')).toEqual({})
  }, 15000)

  test('切权限不会关闭或代答正在等待的 ask_user_question 提问', async () => {
    const qText = '继续吗？'
    const { host, http, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'q1')) {
        return { toolCalls: [{ id: 'q1', name: 'ask_user_question', args: { questions: [{ question: qText, options: [{ label: '是' }, { label: '否' }] }] } }] }
      }
      return { content: 'answered-done' }
    }, { permission: 'manual', tools: ['ask_user_question'] })

    host.startRun('s1', '问用户')
    await waitFor(() => !!host.projection('s1').pendingQuestion, 5000)
    await http('/api/permission', 'POST', { projectId: 'p1', mode: 'full' })
    await new Promise((r) => setTimeout(r, 150))
    expect(host.projection('s1').pendingQuestion?.questions[0]?.question).toBe(qText)
    expect(latestRunFinished('s1')).toBe(false)
    const qid = host.projection('s1').pendingQuestion!.questionId
    await http('/api/question', 'POST', { questionId: qid, outcome: 'answered', answers: { [qText]: '是' } })
    await waitFor(() => latestRunFinished('s1'), 5000)
  }, 12000)

  test('策略硬拒绝段：3 秒窗口内同意一次可单次执行，计划模式开关本身不被关闭', async () => {
    const { host, ws, http, latestRunFinished } = await setup((body) => {
      if (!hasTool(body, 'b1')) return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: 'touch policy-rescued.txt' } }] }
      return { content: 'ran-after-rescue' }
    }, { permission: 'full', tools: ['Bash'] })

    host.setPlanMode('s1', true)
    host.startRun('s1', '计划模式下尝试写')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 5000)
    const approvalId = host.projection('s1').pendingApprovals[0].approvalId
    expect(host.toolExecutor.policyRescuePending.has(approvalId)).toBe(true)
    expect(fs.existsSync(path.join(ws, 'policy-rescued.txt'))).toBe(false)

    await http('/api/approval', 'POST', { approvalId, decision: 'approve' })
    await waitFor(() => latestRunFinished('s1'), 8000)
    expect(fs.existsSync(path.join(ws, 'policy-rescued.txt'))).toBe(true)
    expect(host.planModeEffective('s1')).toBe(true)
    expect(decidedEvents(host, approvalId).length).toBe(1)
    expect(host.approvalGate.graceMapForSession('s1')).toEqual({})
  }, 15000)
})
