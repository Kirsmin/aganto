import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { GIT_READONLY_OPS } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) { try { c() } catch {} }
})

async function setup(opts: {
  tools?: string[]; permission?: 'readonly' | 'workspace' | 'full' | 'managed'; profileId?: string; providerId?: string; injectAgentsMd?: boolean; interactive?: boolean
  handler?: (body: any) => any
} = {}) {
  const dir = mkTmpDir('aganto-plan-test-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
  const pid = opts.profileId ?? 'default'
  let handler: (body: any) => any = opts.handler ?? (() => ({ content: 'ok' }))
  const mock = mockProvider((body) => {
    if (body.stream === false) return { content: '自动标题' }
    return handler(body)
  })
  cleanups.push(() => mock.stop())
  const dataDir = path.join(dir, 'data')
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5], interactive: opts.interactive })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off',
    reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none',
    ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  host.config.saveProfiles([{
    id: pid, name: pid, systemPrompt: 'sys', tools: opts.tools ?? ['Read', 'Write', 'Edit', 'Bash'],
    providerId: opts.providerId ?? 'mock', injectAgentsMd: opts.injectAgentsMd ?? false, params: {},
  }])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: opts.permission ?? 'managed', createdAt: Date.now() })
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: pid, name: '', branchId: 'main', createdAt: Date.now(),
  })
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
  const runFinished = () => {
    const p = host.projection('s1')
    return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
  }
  const setHandler = (fn: (body: any) => any) => { handler = fn }
  return { host, ws, dir, dataDir, mock, http, runFinished, setHandler }
}

function toolIdsIn(body: any): Set<string> {
  return new Set((body.messages as any[]).filter((m) => m.role === 'tool').map((m) => m.tool_call_id))
}
function toolNamesIn(body: any): string[] {
  return (body.tools ?? []).map((t: any) => t.function?.name)
}

describe('执行器内置模式与 provider 回退', () => {
  test('执行器工具集严格四项、无 skill 时不注入技能索引、providerId 空回退首个 provider 并生成标题', async () => {
    const { host, ws, mock, runFinished } = await setup({
      profileId: 'executor', tools: ['Bash', 'Read', 'Edit', 'git'], providerId: '',
      handler: () => ({ content: 'done' }),
    })
    fs.mkdirSync(path.join(ws, '.aganto', 'skills', 'demo'), { recursive: true })
    fs.writeFileSync(path.join(ws, '.aganto', 'skills', 'demo', 'SKILL.md'), '---\nname: demo-skill\ndescription: SKILL_INDEX_MARKER_XYZ\n---\nbody\n')
    host.startRun('s1', 'hi')
    await waitFor(runFinished, 10000)
    await waitFor(() => host.store.getSession('s1')!.name === '自动标题', 10000)
    const chatReq = mock.requests.find((b) => b.stream !== false)!
    expect(toolNamesIn(chatReq)).toEqual(['Bash', 'Read', 'Edit', 'git', 'request_permission'])
    const sys = String(chatReq.messages.find((m: any) => m.role === 'system')?.content ?? '')
    expect(sys).not.toContain('SKILL_INDEX_MARKER_XYZ')
    expect(host.config.providerForProfile(host.profileFor('s1'))?.id).toBe('mock')
    expect(host.profileFor('s1').tools).toEqual(['Bash', 'Read', 'Edit', 'git'])
  })

  test('内置模式一次性播种：旧库补 executor，用户删除后不复活、ensureBuiltinProfiles 可找回', () => {
    const { host, dataDir } = await0Setup()
    expect(host.config.profile('default')).toBeTruthy()
    expect(host.config.profile('executor')).toBeTruthy()
    host.config.saveProfiles(host.config.profiles.filter((p) => p.id !== 'executor'))
    host.close()
    const h2 = new Host({ dataDir })
    cleanups.push(() => { try { h2.close() } catch {} })
    expect(h2.config.profile('executor')).toBeNull()
    h2.config.ensureBuiltinProfiles()
    expect(h2.config.profile('executor')?.tools).toEqual(['Bash', 'Read', 'Edit', 'git'])
  })
})

function await0Setup() {
  const dir = mkTmpDir('aganto-seed-')
  const host = new Host({ dataDir: path.join(dir, 'data') })
  cleanups.push(() => { try { host.close() } catch {} })
  return { host, dataDir: path.join(dir, 'data') }
}

describe('计划模式：present_plan 与权限硬策略保护', () => {
  test('开启计划模式：Write 与非只读 Bash 被策略拒绝不写盘；按钮同意后同轮退出并写入文件', async () => {
    const { host, ws, http, runFinished, setHandler } = await setup({
      tools: ['Read', 'Write', 'Edit', 'Bash'],
    })
    const toolsAfterApproval: string[][] = []
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('c_w') && !ids.has('c_b')) {
        return { toolCalls: [
          { id: 'c_w', name: 'Write', args: { file_path: 'forbidden.txt', content: 'bad' } },
          { id: 'c_b', name: 'Bash', args: { command: 'echo bad > bash-bad.txt' } },
        ] }
      }
      if (!ids.has('c_pp')) {
        return { toolCalls: [{ id: 'c_pp', name: 'present_plan', args: { plan: '1. 创建 approved.txt' } }] }
      }
      toolsAfterApproval.push(toolNamesIn(body))
      if (!ids.has('c_write')) {
        return { toolCalls: [{ id: 'c_write', name: 'Write', args: { file_path: 'approved.txt', content: 'ok-value' } }] }
      }
      return { content: 'done' }
    })

    host.setPlanMode('s1', true)
    expect(host.planModeEffective('s1')).toBe(true)
    host.startRun('s1', '执行任务')
    await waitFor(() => host.projection('s1').pendingPlan !== null, 10000)

    expect(fs.existsSync(path.join(ws, 'forbidden.txt'))).toBe(false)
    expect(fs.existsSync(path.join(ws, 'bash-bad.txt'))).toBe(false)
    expect(host.projection('s1').pendingApprovals.length).toBe(0)
    expect(host.projection('s1').pendingPlan!.plan).toContain('approved.txt')
    expect(host.runtime('s1').activeRun?.status).toBe('waiting-approval')

    const st = await http('/api/session/s1')
    expect(st.status).toBe(200)
    expect(st.body.planMode).toBe(true)
    const planId = st.body.pendingPlan.planId as string

    const dec = await http('/api/plan', 'POST', { planId, decision: 'approve' })
    expect(dec.status).toBe(200)
    expect(dec.body.planMode).toBe(false)
    await waitFor(runFinished, 10000)

    expect(fs.readFileSync(path.join(ws, 'approved.txt'), 'utf8')).toBe('ok-value')
    expect(fs.existsSync(path.join(ws, 'forbidden.txt'))).toBe(false)
    expect(fs.existsSync(path.join(ws, 'bash-bad.txt'))).toBe(false)
    expect(toolsAfterApproval.length).toBeGreaterThan(0)
    // 用户要求：run 内一旦包含 present_plan 就不撤回（获批后由策略拒绝重复呈递）
    for (const names of toolsAfterApproval) expect(names).toContain('present_plan')
    expect(host.planModeEffective('s1')).toBe(false)
    expect(host.projection('s1').pendingPlan).toBeNull()

    const evs = host.projection('s1').events
    const offSeq = evs.find((e) => e.t === 'session.plan_mode' && e.payload.enabled === false)!.seq
    const writeStartSeq = evs.find((e) => e.t === 'tool.started' && e.payload.callId === 'c_write')!.seq
    expect(offSeq).toBeLessThan(writeStartSeq)
  }, 20000)

  test('计划模式呈递计划前可弹窗 ask_user_question 澄清（不被只读策略拦截，退出提问后仍保持计划模式）', async () => {
    // 刻意不在 profile.tools 里配 ask_user_question：计划模式下 Host 动态注入，且 policyFor 放行
    const { host, http, runFinished, setHandler } = await setup({
      permission: 'full', tools: ['Read'], injectAgentsMd: false,
    })
    let questionToolResult = ''
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('q_plan')) {
        return { toolCalls: [{ id: 'q_plan', name: 'ask_user_question', args: { questions: [{ question: '选哪种截断语义？', header: '语义', options: [{ label: '截掉范围' }, { label: '只保留范围' }], multi_select: false }] } }] }
      }
      if (!ids.has('pp_after_q')) {
        const tm = (body.messages as any[]).find((m) => m.role === 'tool' && m.tool_call_id === 'q_plan')
        questionToolResult = String(tm?.content ?? '')
        return { toolCalls: [{ id: 'pp_after_q', name: 'present_plan', args: { plan: '按所选语义实现' } }] }
      }
      return { content: '计划执行完毕' }
    })

    host.setPlanMode('s1', true)
    host.startRun('s1', '先问清楚再出计划')
    await waitFor(() => host.projection('s1').pendingQuestion !== null, 10000)
    expect(host.projection('s1').toolCalls.get('q_plan')?.finishedSeq).toBeUndefined()
    expect(host.projection('s1').pendingApprovals.length).toBe(0)
    expect(host.planModeEffective('s1')).toBe(true)

    const qid = host.projection('s1').pendingQuestion!.questionId
    const qr = await http('/api/question', 'POST', { questionId: qid, outcome: 'answered', answers: { '选哪种截断语义？': '截掉范围' } })
    expect(qr.status).toBe(200)

    await waitFor(() => host.projection('s1').pendingPlan !== null, 10000)
    expect(host.projection('s1').toolCalls.get('q_plan')?.outcome).toBe('ok')
    expect(JSON.parse(questionToolResult).answers['选哪种截断语义？']).toBe('截掉范围')
    expect(host.planModeEffective('s1')).toBe(true)
    expect(host.projection('s1').pendingQuestion).toBeNull()

    const planId = host.projection('s1').pendingPlan!.planId
    const dec = await http('/api/plan', 'POST', { planId, decision: 'approve' })
    expect(dec.status).toBe(200)
    await waitFor(runFinished, 10000)
  }, 20000)

  test('退回修改携带 feedback 给模型且保持计划模式；批准后恢复写权限；执行器模式下自动有 present_plan', async () => {
    const { host, ws, runFinished, setHandler } = await setup({
      profileId: 'executor', tools: ['Bash', 'Read', 'Edit', 'git'],
    })
    let sawFeedback = false
    setHandler((body) => {
      const ids = toolIdsIn(body)
      const fbText = (body.messages as any[]).filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n')
      if (!ids.has('pp1')) return { toolCalls: [{ id: 'pp1', name: 'present_plan', args: { plan: 'v1' } }] }
      if (!ids.has('bad_bash')) return { toolCalls: [{ id: 'bad_bash', name: 'Bash', args: { command: 'touch via-bash.txt' } }] }
      if (!ids.has('pp2')) {
        if (fbText.includes('FB_UNIQUE_777')) sawFeedback = true
        return { toolCalls: [{ id: 'pp2', name: 'present_plan', args: { plan: 'v2' } }] }
      }
      if (!ids.has('ok_bash')) {
        return { toolCalls: [{ id: 'ok_bash', name: 'Bash', args: { command: "printf 'yes' > approved-via-bash.txt" } }] }
      }
      return { content: 'done' }
    })
    host.setPlanMode('s1', true)
    expect(host.buildToolList('s1').map((t) => t.name)).toContain('present_plan')
    expect(GIT_READONLY_OPS.has('status')).toBe(true)
    host.startRun('s1', '跑')
    await waitFor(() => host.projection('s1').pendingPlan !== null, 10000)
    expect(await readPlanCallId(host)).toBe('pp1')
    const r1 = host.decidePlan((host.projection('s1').pendingPlan as any).planId, 'reject', 'FB_UNIQUE_777 需要改目录')
    expect(r1.ok).toBe(true)
    expect(r1.planMode).toBe(true)
    await waitFor(() => host.projection('s1').pendingPlan?.callId === 'pp2', 10000)
    expect(sawFeedback).toBe(true)
    expect(fs.existsSync(path.join(ws, 'via-bash.txt'))).toBe(false)
    host.decidePlan(host.projection('s1').pendingPlan!.planId, 'approve')
    await waitFor(runFinished, 10000)
    expect(fs.readFileSync(path.join(ws, 'approved-via-bash.txt'), 'utf8')).toBe('yes')
  }, 20000)

  test('permission=full 与审批记忆均不能绕过计划模式封锁和按钮确认', async () => {
    const { host, ws, runFinished, setHandler } = await setup({
      permission: 'full', tools: ['Write', 'Bash'],
    })
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('fw')) return { toolCalls: [{ id: 'fw', name: 'Write', args: { file_path: 'full-forbidden.txt', content: 'x' } }] }
      if (!ids.has('fpp')) return { toolCalls: [{ id: 'fpp', name: 'present_plan', args: { plan: 'full plan' } }] }
      if (!ids.has('fok')) return { toolCalls: [{ id: 'fok', name: 'Write', args: { file_path: 'full-allowed.txt', content: 'yes' } }] }
      return { content: 'ok' }
    })
    host.setPlanMode('s1', true)
    host.startRun('s1', 'full 下计划模式')
    await waitFor(() => host.projection('s1').pendingPlan !== null, 10000)
    await new Promise((r) => setTimeout(r, 200))
    expect(host.projection('s1').runs[0].finishedSeq).toBeUndefined() // 未被 full 自动放行
    expect(fs.existsSync(path.join(ws, 'full-forbidden.txt'))).toBe(false)
    expect(host.projection('s1').events.some((e) => e.t === 'approval.decided' && e.payload.decision === 'approve')).toBe(false)
    host.decidePlan(host.projection('s1').pendingPlan!.planId, 'approve')
    await waitFor(runFinished, 10000)
    expect(fs.readFileSync(path.join(ws, 'full-allowed.txt'), 'utf8')).toBe('yes')
  }, 20000)

  test('无沙箱时计划模式 fail-closed：只读命令直接在本机执行，非只读命令拒绝不写盘', async () => {
    const { host, ws, runFinished, setHandler } = await setup({
      tools: ['Bash'],
    })
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('ro')) return { toolCalls: [{ id: 'ro', name: 'Bash', args: { command: 'ls' } }] }
      if (!ids.has('w1')) return { toolCalls: [{ id: 'w1', name: 'Bash', args: { command: 'echo x > no-sandbox-out.txt' } }] }
      return { content: 'fin' }
    })
    host.setPlanMode('s1', true)
    host.startRun('s1', '无沙箱计划')
    await waitFor(runFinished, 10000)
    expect(host.projection('s1').toolCalls.get('ro')?.outcome).toBe('ok')
    expect(host.projection('s1').toolCalls.get('w1')?.outcome).toBe('error')
    expect(fs.existsSync(path.join(ws, 'no-sandbox-out.txt'))).toBe(false)
    expect(host.projection('s1').events.some((e) => e.t === 'approval.decided' && e.payload.decision === 'approve')).toBe(false)
  }, 20000)

  test('软中断与宿主重启后不残留 pendingPlan；计划模式开关在重启后保留', async () => {
    const s = await setup({ tools: ['Read', 'Write'] })
    s.setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('pp_a')) return { toolCalls: [{ id: 'pp_a', name: 'present_plan', args: { plan: '待中断计划' } }] }
      return { content: 'after' }
    })
    s.host.setPlanMode('s1', true)
    s.host.startRun('s1', 't')
    await waitFor(() => s.host.projection('s1').pendingPlan !== null, 10000)
    s.host.interrupt('s1', 'soft')
    await waitFor(s.runFinished, 10000)
    expect(s.host.projection('s1').pendingPlan).toBeNull()
    expect(s.host.planModeEffective('s1')).toBe(true)

    // 模拟崩溃重启（close 后新 Host recoverOnStartup）
    s.host.close()
    const h2 = new Host({ dataDir: s.dataDir, retryDelays: [5] })
    cleanups.push(() => { try { h2.close() } catch {} })
    h2.recoverOnStartup()
    expect(h2.projection('s1').pendingPlan).toBeNull()
    expect(h2.projection('s1').planMode).toBe(true)
    expect(h2.planModeEffective('s1')).toBe(true)
  }, 25000)
})

async function readPlanCallId(host: Host): Promise<string | undefined> {
  return host.projection('s1').pendingPlan?.callId
}

describe('结构化提问 ask_user_question 与无头/子会话隔离', () => {
  test('auto 档提问免普通审批并返回 answers JSON', async () => {
    const { host, http, runFinished, setHandler } = await setup({ tools: ['Read', 'ask_user_question'], permission: 'managed' })
    let answerContent = ''
    const qText = '选择数据库'
    setHandler((body) => {
      const tm = (body.messages as any[]).find((m) => m.role === 'tool')
      if (!tm) return { toolCalls: [{ id: 'q1', name: 'ask_user_question', args: { questions: [{ question: qText, header: 'DB', options: [{ label: 'PG' }, { label: 'MySQL' }], multi_select: false }] } }] }
      answerContent = String(tm.content)
      return { content: 'done' }
    })
    host.startRun('s1', '需要选择')
    await waitFor(() => host.projection('s1').pendingQuestion !== null, 10000)
    expect(host.projection('s1').pendingApprovals.length).toBe(0)
    const qid = host.projection('s1').pendingQuestion!.questionId
    const r = await http('/api/question', 'POST', { questionId: qid, outcome: 'answered', answers: { [qText]: 'PG' } })
    expect(r.status).toBe(200)
    await waitFor(runFinished, 10000)
    expect(JSON.parse(answerContent).answers[qText]).toBe('PG')
  }, 20000)

  test('full 档允许 ask_user_question：挂起等待用户点击回答并返回 answers；子会话与无头模式不提供该工具', async () => {
    const { host, http, runFinished, setHandler } = await setup({ tools: ['Read', 'ask_user_question'], permission: 'full' })
    const qText = '完全权限下选择哪个方向'
    let answerContent = ''
    setHandler((body) => {
      const tm = (body.messages as any[]).find((m) => m.role === 'tool')
      if (!tm) return { toolCalls: [{ id: 'qfull', name: 'ask_user_question', args: { questions: [{ question: qText, header: 'Q', options: [{ label: '方案A' }, { label: '方案B' }], multi_select: false }] } }] }
      answerContent = String(tm.content)
      return { content: '已根据选择继续' }
    })
    host.startRun('s1', 'full 提问')
    await waitFor(() => host.projection('s1').pendingQuestion !== null, 10000)
    await new Promise((r) => setTimeout(r, 120))
    expect(host.projection('s1').pendingQuestion).not.toBeNull()
    expect(host.projection('s1').pendingApprovals.length).toBe(0)
    expect(host.projection('s1').toolCalls.get('qfull')?.finishedSeq).toBeUndefined()
    const qid = host.projection('s1').pendingQuestion!.questionId
    const r = await http('/api/question', 'POST', { questionId: qid, outcome: 'answered', answers: { [qText]: '方案B' } })
    expect(r.status).toBe(200)
    await waitFor(runFinished, 10000)
    expect(JSON.parse(answerContent).answers[qText]).toBe('方案B')
    expect(host.projection('s1').toolCalls.get('qfull')?.outcome).toBe('ok')

    expect(host.buildToolList('s1').map((t) => t.name)).toContain('ask_user_question')
    host.store.putSession({
      id: 'child1', projectId: 'p1', cwd: host.store.getSession('s1')!.cwd, parentSession: 's1', origin: 'spawn',
      delegationDepth: 1, isSeeded: false, profileId: 'default', name: 'a', branchId: 'main', createdAt: Date.now(),
    })
    expect(host.buildToolList('child1').map((t) => t.name)).not.toContain('ask_user_question')
  }, 20000)

  test('interactive:false 无头模式禁用计划模式与交互工具', () => {
    const { host } = await0SetupInteractiveFalse()
    expect(host.planModeEffective('s1')).toBe(false)
    expect(() => host.setPlanMode('s1', true)).toThrow()
    expect(host.buildToolList('s1').map((t) => t.name)).not.toContain('ask_user_question')
  })
})

function await0SetupInteractiveFalse() {
  const { host } = (() => {
    const dir = mkTmpDir('aganto-noninter-')
    const h = new Host({ dataDir: path.join(dir, 'data'), interactive: false })
    cleanups.push(() => { try { h.close() } catch {} })
    h.store.putProject({ id: 'p1', path: dir, name: 'w', permission: 'managed', createdAt: Date.now() })
    h.store.putSession({
      id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user',
      delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's', branchId: 'main', createdAt: Date.now(),
    })
    return { host: h }
  })()
  return { host }
}

describe('Bash/git 快照 journal 与回合撤销、审批拒绝 feedback、只读 Bash 免审', () => {
  test('Bash 多文件改动记录 journal/diff 并可整组撤销；外部干预时冲突拒绝', async () => {
    const { host, ws, runFinished, setHandler } = await setup({ permission: 'full', tools: ['Bash'] })
    fs.writeFileSync(path.join(ws, 'a.txt'), 'pre\n')
    fs.writeFileSync(path.join(ws, 'del.txt'), 'del-pre\n')
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('sh1')) return { toolCalls: [{ id: 'sh1', name: 'Bash', args: { command: "printf 'post\\n' > a.txt && printf 'new\\n' > new.txt && rm del.txt" } }] }
      return { content: 'done' }
    })
    host.startRun('s1', 'bash 改动')
    await waitFor(runFinished, 10000)
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('post\n')
    const entries = host.store.journalForCall('sh1')
    expect(entries.length).toBeGreaterThan(0)
    const d = host.diff('s1', 'sh1')
    expect(d).not.toBeNull()
    expect(d!.diff).toContain('a.txt')
    expect(d!.diff).toContain('new.txt')
    expect(d!.diff).toContain('del.txt')

    const u = host.undoRun('s1', {})
    expect(u.ok).toBe(true)
    expect(u.restored).toBe(3)
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('pre\n')
    expect(fs.existsSync(path.join(ws, 'new.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(ws, 'del.txt'), 'utf8')).toBe('del-pre\n')

    // 冲突：外部修改后再撤销同一回合被拒绝
    const u2setup = await setup({ permission: 'full', tools: ['Bash'] })
    fs.writeFileSync(path.join(u2setup.ws, 'a.txt'), 'before\n')
    u2setup.setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('sh1')) return { toolCalls: [{ id: 'sh1', name: 'Bash', args: { command: "printf 'after\\n' > a.txt" } }] }
      return { content: 'done' }
    })
    u2setup.host.startRun('s1', 'bash 改动')
    await waitFor(u2setup.runFinished, 10000)
    fs.writeFileSync(path.join(u2setup.ws, 'a.txt'), 'external\n')
    const u2 = u2setup.host.undoRun('s1', {})
    expect(u2.ok).toBe(false)
    expect(u2.conflicts?.length).toBe(1)
    expect(fs.readFileSync(path.join(u2setup.ws, 'a.txt'), 'utf8')).toBe('external\n')
  }, 20000)

  test('审批拒绝 feedback 进入模型工具结果，被拒绝的 Write 不落盘', async () => {
    const { host, ws, runFinished, setHandler } = await setup({ permission: 'managed', tools: ['Write'] })
    host.config.saveSettings({
      ...host.config.settings,
      sensitiveRules: [...host.config.settings.sensitiveRules, { id: 'never-rule', kind: 'path-glob', pattern: '**/never.txt', enabled: true }],
    })
    let sawFeedback = false
    setHandler((body) => {
      const tm = (body.messages as any[]).find((m) => m.role === 'tool')
      if (!tm) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'never.txt', content: 'x' } }] }
      if (String(tm.content).includes('FEEDBACK_TOKEN_99')) sawFeedback = true
      return { content: '理解，不改了' }
    })
    host.startRun('s1', '写文件')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 10000)
    const apId = host.projection('s1').pendingApprovals[0].approvalId
    expect(host.decideApproval(apId, 'reject', undefined, false, 'user', 'FEEDBACK_TOKEN_99 换文件名').ok).toBe(true)
    await waitFor(runFinished, 10000)
    expect(sawFeedback).toBe(true)
    expect(fs.existsSync(path.join(ws, 'never.txt'))).toBe(false)
    const ev = host.projection('s1').events.find((e) => e.t === 'approval.decided')!
    expect((ev.payload as any).feedback).toBe('FEEDBACK_TOKEN_99 换文件名')
  }, 20000)

  test('只读 Bash（ls/cat/git status）在 manual/auto 下免审且 PlanItem.readonly 保持 false（独占）', async () => {
    const { host, runFinished, setHandler } = await setup({ permission: 'managed', tools: ['Bash', 'Read'] })
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('ls1')) return { toolCalls: [{ id: 'ls1', name: 'Bash', args: { command: 'ls -la' } }] }
      return { content: 'ok' }
    })
    host.startRun('s1', '列出文件')
    await waitFor(runFinished, 10000)
    expect(host.projection('s1').events.some((e) => e.t === 'approval.requested')).toBe(false)
    expect(host.projection('s1').toolCalls.get('ls1')?.outcome).toBe('ok')
    expect(host.projection('s1').toolCalls.get('ls1')?.readonly).toBe(false)
  }, 20000)
})


describe('计划批复：同意并附带补充说明', () => {
  test('approve 携带 feedback 退出计划模式、计划不重写，补充说明在同轮工具结果送达模型', async () => {
    const { host, ws, http, runFinished, setHandler } = await setup({ tools: ['Read', 'Write'] })
    const NOTE = 'APPROVE_NOTE_555 先跑类型检查再提交'
    let approveToolResult = ''
    let sysHasPlanAfterApprove: boolean | null = null

    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('pp_approve_note')) {
        return { toolCalls: [{ id: 'pp_approve_note', name: 'present_plan', args: { plan: '1. 实现功能\n2. 验证' } }] }
      }
      const toolMsg = (body.messages as any[]).find((m) => m.role === 'tool' && m.tool_call_id === 'pp_approve_note')
      approveToolResult = String(toolMsg?.content ?? '')
      sysHasPlanAfterApprove = String((body.messages as any[]).find((m) => m.role === 'system')?.content ?? '').includes('当前处于计划模式')
      if (!ids.has('w_note_exec')) {
        return { toolCalls: [{ id: 'w_note_exec', name: 'Write', args: { file_path: 'note-exec.txt', content: 'executed' } }] }
      }
      return { content: '执行完成' }
    })

    host.setPlanMode('s1', true)
    host.startRun('s1', '先做计划')
    await waitFor(() => host.projection('s1').pendingPlan !== null, 10000)
    const planId = host.projection('s1').pendingPlan!.planId

    const dec = await http('/api/plan', 'POST', { planId, decision: 'approve', feedback: NOTE })
    expect(dec.status).toBe(200)
    expect(dec.body.planMode).toBe(false)
    await waitFor(runFinished, 10000)

    expect(approveToolResult).toContain(NOTE)
    expect(sysHasPlanAfterApprove === false).toBe(true)
    expect(fs.readFileSync(path.join(ws, 'note-exec.txt'), 'utf8')).toBe('executed')

    const evs = host.projection('s1').events
    const decided = evs.find((e) => e.t === 'plan.decided')
    expect(decided && decided.t === 'plan.decided' ? decided.payload.decision : null).toBe('approve')
    expect(decided && decided.t === 'plan.decided' ? decided.payload.feedback : null).toBe(NOTE)
    expect(evs.filter((e) => e.t === 'plan.presented').length).toBe(1) // 没有要求模型重写计划
    expect(evs.some((e) => e.t === 'session.plan_mode' && e.payload.enabled === false && e.payload.reason === 'approved')).toBe(true)
  }, 20000)
})
