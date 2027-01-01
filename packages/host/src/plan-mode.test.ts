import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { GIT_READONLY_OPS } from '@aganto/schema'
import { resetSystemdRunCache } from '@aganto/tools'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) { try { c() } catch {} }
})

async function setup(opts: {
  tools?: string[]; permission?: 'readonly' | 'workspace' | 'full' | 'managed'; profileId?: string; providerId?: string; injectAgentsMd?: boolean; interactive?: boolean
  handler?: (body: any) => any
  reviewer?: (providerId: string, prompt: string) => Promise<string>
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
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5], interactive: opts.interactive, ...(opts.reviewer ? { reviewer: opts.reviewer } : {}) })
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

function tcResultText(host: Host, callId: string): string {
  const tc = host.projection('s1').toolCalls.get(callId)
  const r: any = tc?.result
  if (typeof r === 'string') return r
  if (r && typeof r === 'object') return String(r.preview ?? '')
  return String(tc?.error ?? '')
}

const gitSyncIn = (args: string[], cwd: string) => {
  const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(new TextDecoder().decode(r.stderr))
}

describe('计划模式只读沙箱放开与保护路径挂起队列', () => {
  test('非白名单命令（含命令替换/变量）与 git ls-remote 在计划模式直接沙箱执行，不弹审批', async () => {
    const { host, ws, runFinished, setHandler } = await setup({
      permission: 'managed', tools: ['Bash', 'git'],
    })
    // 本地 bare remote，离线可重复
    const bare = path.join(path.dirname(ws), 'origin.git')
    gitSyncIn(['init', '--bare', bare], path.dirname(ws))
    gitSyncIn(['init'], ws)
    gitSyncIn(['config', 'user.email', 't@t'], ws)
    gitSyncIn(['config', 'user.name', 't'], ws)
    fs.writeFileSync(path.join(ws, 'a.txt'), 'a')
    gitSyncIn(['add', '.'], ws)
    gitSyncIn(['commit', '-m', 'init'], ws)
    gitSyncIn(['tag', 'v9.9.9'], ws)
    gitSyncIn(['remote', 'add', 'origin', bare], ws)
    gitSyncIn(['push', 'origin', 'HEAD', '--tags'], ws)

    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('sh_var')) {
        return { toolCalls: [
          { id: 'sh_var', name: 'Bash', args: { command: 'r=$(bun -e "console.log(40+2)"); echo "RES=$r"' } },
          { id: 'git_ls', name: 'git', args: { op: 'ls-remote', ref: 'refs/tags/*' } },
        ] }
      }
      return { content: '调研完毕' }
    })

    host.setPlanMode('s1', true)
    host.startRun('s1', '调研')
    await waitFor(runFinished, 15000)

    const tc = host.projection('s1').toolCalls
    expect(tc.get('sh_var')?.outcome).toBe('ok')
    expect(tcResultText(host, 'sh_var')).toContain('RES=42')
    expect(tc.get('git_ls')?.outcome).toBe('ok')
    expect(tcResultText(host, 'git_ls')).toContain('refs/tags/v9.9.9')
    expect(host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('a')
  }, 20000)

  test('策略放开后前台写与 run_in_background 后台写均被只读沙箱强制拦截（不落盘、不弹黑名单审批）', async () => {
    const { host, ws, runFinished, setHandler } = await setup({
      permission: 'full', tools: ['Bash'],
    })
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('fg_w')) {
        return { toolCalls: [
          { id: 'fg_w', name: 'Bash', args: { command: `bun -e "require('fs').writeFileSync('fg-evil.txt', 'bad')"` } },
          { id: 'bg_w', name: 'Bash', args: { command: 'echo bad > bg-evil.txt', run_in_background: true } },
        ] }
      }
      return { content: 'done' }
    })

    host.setPlanMode('s1', true)
    host.startRun('s1', '试写')
    await waitFor(runFinished, 15000)

    expect(host.projection('s1').toolCalls.get('fg_w')?.outcome).toBe('error')
    expect(host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)
    await waitFor(() => {
      const jobs = [...host.jobs.values()].filter((j) => j.sessionId === 's1')
      return jobs.length > 0 && jobs.every((j) => j.done)
    }, 10000)
    expect(fs.existsSync(path.join(ws, 'fg-evil.txt'))).toBe(false)
    expect(fs.existsSync(path.join(ws, 'bg-evil.txt'))).toBe(false)
  }, 20000)

  test('默认 planRegionBlacklist 为空不拦截；配置后命中项挂起等待人工，批准后仍在只读沙箱执行', async () => {
    const { host, ws, http, runFinished, setHandler } = await setup({
      permission: 'full', tools: ['Bash'],
    })
    const secretFile = path.join(ws, 'secret.key')
    fs.writeFileSync(secretFile, 'TOKEN_VALUE_XYZ')

    // 默认未配置规则：直接读，不挂起
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('pre_read')) return { toolCalls: [{ id: 'pre_read', name: 'Bash', args: { command: `cat ${secretFile}` } }] }
      return { content: 'ok' }
    })
    expect(host.config.settings.planRegionBlacklist).toEqual([])
    host.setPlanMode('s1', true)
    host.startRun('s1', '默认读')
    await waitFor(runFinished, 10000)
    expect(host.projection('s1').toolCalls.get('pre_read')?.outcome).toBe('ok')
    expect(host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)

    // 用户自己写入保护路径
    host.config.saveSettings({ ...host.config.settings, planRegionBlacklist: [secretFile] })
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('ap_read')) return { toolCalls: [{ id: 'ap_read', name: 'Bash', args: { command: `cat ${secretFile}` } }] }
      return { content: 'ok' }
    })
    const countBefore = host.projection('s1').runs.length
    host.startRun('s1', '受保护读')
    await waitFor(() => host.pendingApprovalsList().length === 1, 10000)

    // 挂起期间未执行、无结果落盘
    expect(host.projection('s1').toolCalls.get('ap_read')?.finishedSeq).toBeUndefined()
    const pend = host.pendingApprovalsList()[0]
    expect(pend.reasons.join(' ')).toContain(secretFile)
    expect(host.runtime('s1').activeRun?.status).toBe('waiting-approval')

    const dec = await http('/api/approval', 'POST', { approvalId: pend.approvalId, decision: 'approve' })
    expect(dec.status).toBe(200)
    await waitFor(() => host.projection('s1').runs.length === countBefore + 1 && runFinished(), 10000)
    expect(host.projection('s1').toolCalls.get('ap_read')?.outcome).toBe('ok')
    expect(tcResultText(host, 'ap_read')).toContain('TOKEN_VALUE_XYZ')
    expect(fs.existsSync(secretFile)).toBe(true)
  }, 20000)

  test('挂起队列：拒绝命中组只跳过该组并透传 feedback，后续未命中命令照常执行', async () => {
    const { host, ws, http, runFinished, setHandler } = await setup({
      permission: 'full', tools: ['Bash'],
    })
    const secretFile = path.join(ws, 'secret.key')
    fs.writeFileSync(secretFile, 'S3CR3T')
    host.config.saveSettings({ ...host.config.settings, planRegionBlacklist: [secretFile] })

    let sawToolResults: any[] = []
    setHandler((body) => {
      const ids = toolIdsIn(body)
      if (!ids.has('hit_a')) {
        return { toolCalls: [
          { id: 'hit_a', name: 'Bash', args: { command: `cat ${secretFile}` } },
          { id: 'ok_b', name: 'Bash', args: { command: 'bun -e "console.log(\'AFTER_REJECT_OK\')"' } },
        ] }
      }
      sawToolResults = (body.messages as any[]).filter((m) => m.role === 'tool')
      return { content: '调整方案' }
    })

    host.setPlanMode('s1', true)
    host.startRun('s1', '混合批次')
    await waitFor(() => host.pendingApprovalsList().length === 1, 10000)
    const pend = host.pendingApprovalsList()[0]
    expect(pend.items.map((i) => i.callId)).toEqual(['hit_a'])

    const dec = await http('/api/approval', 'POST', { approvalId: pend.approvalId, decision: 'reject', feedback: 'DO_NOT_TOUCH_TOKEN' })
    expect(dec.status).toBe(200)
    await waitFor(runFinished, 10000)

    expect(host.projection('s1').toolCalls.get('hit_a')?.outcome).toBe('error')
    expect(String(host.projection('s1').toolCalls.get('hit_a')?.error ?? '')).toContain('DO_NOT_TOUCH_TOKEN')
    // 关键：后续未命中项没有被整批 abort，而是正常执行成功
    expect(host.projection('s1').toolCalls.get('ok_b')?.outcome).toBe('ok')
    expect(tcResultText(host, 'ok_b')).toContain('AFTER_REJECT_OK')
    const hitMsg = sawToolResults.find((m) => m.tool_call_id === 'hit_a')
    expect(String(hitMsg?.content ?? '')).toContain('DO_NOT_TOUCH_TOKEN')
  }, 20000)

  test('full 权限 + model review 自动 approve 均不能绕过黑名单挂起，必须人工裁决', async () => {
    let reviewerCalls = 0
    const { host, ws, http, runFinished, setHandler } = await setup({
      permission: 'full', tools: ['Bash'],
      reviewer: async () => { reviewerCalls++; return JSON.stringify({ decision: 'approve' }) },
    })
    const secretFile = path.join(ws, 'secret.key')
    fs.writeFileSync(secretFile, 'PROTECTED_FULL')
    const s = host.config.settings
    host.config.saveSettings({
      ...s,
      approval: { ...s.approval, reviewMode: 'model', reviewerProviderId: 'mock' },
      planRegionBlacklist: [secretFile],
    })
    setHandler((body) => {
      if (!toolIdsIn(body).has('full_hit')) return { toolCalls: [{ id: 'full_hit', name: 'Bash', args: { command: `cat ${secretFile}` } }] }
      return { content: 'ok' }
    })

    host.setPlanMode('s1', true)
    host.startRun('s1', 'full 下保护路径')
    await waitFor(() => host.pendingApprovalsList().length === 1, 10000)
    expect(reviewerCalls).toBe(0)
    expect(host.projection('s1').toolCalls.get('full_hit')?.finishedSeq).toBeUndefined()

    const pend = host.pendingApprovalsList()[0]
    await http('/api/approval', 'POST', { approvalId: pend.approvalId, decision: 'approve' })
    await waitFor(runFinished, 10000)
    expect(host.projection('s1').toolCalls.get('full_hit')?.outcome).toBe('ok')
    expect(tcResultText(host, 'full_hit')).toContain('PROTECTED_FULL')
  }, 20000)

  test('计划模式下 sudo 字样不进入宿主机密码直跑通道；无 systemd 沙箱时 fail-closed 不裸跑非白名单', async () => {
    // 1) 含 sudo 字样的只读命令不弹密码弹窗、直接走沙箱（沙箱内 sudo 提权无效，但 echo 普通字符串不受影响）
    const { host, runFinished, setHandler } = await setup({ permission: 'full', tools: ['Bash'] })
    setHandler((body) => {
      if (!toolIdsIn(body).has('s_word')) return { toolCalls: [{ id: 's_word', name: 'Bash', args: { command: 'echo "sudo is only a word"' } }] }
      return { content: 'ok' }
    })
    host.setPlanMode('s1', true)
    host.startRun('s1', 'sudo 字样测试')
    await waitFor(runFinished, 10000)
    expect(host.projection('s1').toolCalls.get('s_word')?.outcome).toBe('ok')
    expect(host.projection('s1').events.filter((e) => e.t === 'approval.requested' && e.payload.kind === 'sudo').length).toBe(0)

    // 2) 强制关闭 systemd-run：非白名单命令 fail-closed 拒绝裸跑（退出非零/工具错误且不产生文件）
    process.env.AGANTO_SYSTEMD_RUN = 'off'
    resetSystemdRunCache()
    try {
      const s2 = await setup({ permission: 'full', tools: ['Bash'] })
      s2.setHandler((body) => {
        if (!toolIdsIn(body).has('ns_w')) return { toolCalls: [{ id: 'ns_w', name: 'Bash', args: { command: 'bun -e "console.log(12345)" > ns-out.txt' } }] }
        return { content: 'ok' }
      })
      s2.host.setPlanMode('s1', true)
      s2.host.startRun('s1', '无沙箱')
      await waitFor(s2.runFinished, 10000)
      expect(s2.host.projection('s1').toolCalls.get('ns_w')?.outcome).toBe('error')
      expect(fs.existsSync(path.join(s2.ws, 'ns-out.txt'))).toBe(false)
    } finally {
      delete process.env.AGANTO_SYSTEMD_RUN
      resetSystemdRunCache()
    }
  }, 20000)
})
