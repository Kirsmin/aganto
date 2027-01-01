import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor, type ScriptStep } from './mock-provider.js'
import { probeSystemdRun } from '@aganto/tools'
import type { PermissionMode } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

async function setup(opts: {
  permission?: PermissionMode
  tools?: string[]
  handler?: (body: any) => any | Promise<any>
} = {}) {
  const dir = mkTmpDir('aganto-cap-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
  let currentHandler = opts.handler ?? (() => ({ content: 'ok' }))
  const mock = mockProvider((body) => {
    if (body.stream === false) return { content: '自动标题' }
    return currentHandler(body)
  })
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off',
    reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none',
    ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  host.config.saveProfiles([{
    id: 'default', name: 'd', systemPrompt: 's',
    tools: opts.tools ?? ['Read', 'Write', 'Edit', 'Bash'],
    providerId: 'mock', injectAgentsMd: false, params: {},
  }])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: opts.permission ?? 'managed', createdAt: Date.now() })
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
  })
  const auth = new Auth(host.store)
  const token = auth.newBootstrapToken()
  const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
  cleanups.push(() => server.stop(true))
  const base = `http://127.0.0.1:${server.port}`
  const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  const http = async (p: string, method = 'GET', body?: any) => {
    const r = await fetch(`${base}${p}`, {
      method, headers: { cookie, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  return {
    host, ws, dir, http, mock,
    setHandler: (fn: (body: any) => ScriptStep | Promise<ScriptStep>) => { currentHandler = fn },
    finishedCount: (n: number) => host.projection('s1').runs.filter((r) => r.finishedSeq !== undefined).length >= n,
  }
}

const idsOf = (body: any) => new Set((body.messages as any[]).filter((m) => m.role === 'tool').map((m) => m.tool_call_id))

describe('四档权限能力层边界（硬边界不可被普通审批绕过）', () => {
  test('只读：Write 直接硬拦截、不弹审批也不写盘；systemd-run 下可运行非白名单只读脚本但写盘必被内核拒绝', async () => {
    const sd = await probeSystemdRun()
    let file = ''
    const env = await setup({
      permission: 'readonly', tools: ['Write', 'Bash'],
      handler: (body) => {
        const ids = idsOf(body)
        if (!ids.has('w-ro')) return { toolCalls: [{ id: 'w-ro', name: 'Write', args: { file_path: file, content: 'no' } }] }
        if (sd && !ids.has('sh-py')) {
          return { toolCalls: [{ id: 'sh-py', name: 'Bash', args: { command: `python3 -c "print('SUM', 6*7); open('${file}', 'w').write('bad')"` } }] }
        }
        if (sd && !ids.has('sh-read')) {
          // 含命令替换/变量展开（静态白名单分析器不判为只读），在 systemd-run 内安全执行且不改系统盘
          return { toolCalls: [{ id: 'sh-read', name: 'Bash', args: { command: 'x=$(uname -s); echo "SYS=$x"' } }] }
        }
        return { content: 'done ro' }
      },
    })
    file = path.join(env.ws, 'ro-blocked.txt')
    env.host.startRun('s1', '只读尝试')
    await waitFor(() => env.finishedCount(1), 15000)
    expect(fs.existsSync(file)).toBe(false)
    expect(env.host.projection('s1').toolCalls.get('w-ro')?.outcome).toBe('error')
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)
    if (sd) {
      expect(env.host.projection('s1').toolCalls.get('sh-py')?.outcome).toBe('error')
      expect(env.host.projection('s1').toolCalls.get('sh-read')?.outcome).toBe('ok')
      expect(String(env.host.projection('s1').toolCalls.get('sh-read')?.result ?? '')).toContain('SYS=')
      // SUM 打印了但写文件失败，工具整体非零退出
      expect(String(env.host.projection('s1').toolCalls.get('sh-py')?.error ?? '')).toContain('SUM 42')
    }
  }, 30000)

  test('工作区：工作区内文件直接写；区外文件硬拦；systemd-run 内 Python 动态拼接区外路径也被内核拦截', async () => {
    const sd = await probeSystemdRun()
    let outsideDir = ''
    const env = await setup({
      permission: 'workspace', tools: ['Write', 'Bash'],
      handler: (body) => {
        const ids = idsOf(body)
        if (!ids.has('w-in')) return { toolCalls: [{ id: 'w-in', name: 'Write', args: { file_path: 'inside.txt', content: 'ok-in' } }] }
        if (!ids.has('w-out')) return { toolCalls: [{ id: 'w-out', name: 'Write', args: { file_path: path.join(outsideDir, 'file-out.txt'), content: 'bad-out' } }] }
        if (sd && !ids.has('sh-in')) return { toolCalls: [{ id: 'sh-in', name: 'Bash', args: { command: `python3 -c "open('in-py.txt','w').write('py-in')"` } }] }
        if (sd && !ids.has('sh-out')) {
          // 路径在 Python 内部拼接，静态 token 提取不到完整绝对路径 → 必须靠内核挂载命名空间拦截
          return { toolCalls: [{ id: 'sh-out', name: 'Bash', args: { command: `python3 -c "import os; p=os.path.join('${outsideDir}', 'esc', '..', 'escape.txt'); open(p,'w').write('esc')"` } }] }
        }
        return { content: 'ws done' }
      },
    })
    outsideDir = path.join(env.dir, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    env.host.startRun('s1', '工作区边界')
    await waitFor(() => env.finishedCount(1), 20000)

    expect(fs.readFileSync(path.join(env.ws, 'inside.txt'), 'utf8')).toBe('ok-in')
    expect(env.host.projection('s1').toolCalls.get('w-in')?.outcome).toBe('ok')
    expect(env.host.projection('s1').toolCalls.get('w-out')?.outcome).toBe('error')
    expect(fs.existsSync(path.join(outsideDir, 'file-out.txt'))).toBe(false)
    // 区外文件写是能力层硬拒绝，不产生可批准绕过的普通审批
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)
    if (sd) {
      expect(fs.readFileSync(path.join(env.ws, 'in-py.txt'), 'utf8')).toBe('py-in')
      expect(env.host.projection('s1').toolCalls.get('sh-out')?.outcome).toBe('error')
      expect(fs.existsSync(path.join(outsideDir, 'escape.txt'))).toBe(false)
    }
  }, 30000)

  test('完全权限：非 sudo 不套沙箱、不检查敏感规则直接执行；托管权限：非敏感自动执行、敏感规则项走规则模式人审', async () => {
    let outsideDir = ''
    const full = await setup({
      permission: 'full', tools: ['Write'],
      handler: (body) => {
        if (!idsOf(body).has('wf')) return { toolCalls: [{ id: 'wf', name: 'Write', args: { file_path: path.join(outsideDir, 'full.txt'), content: 'full-ok' } }] }
        return { content: 'full done' }
      },
    })
    outsideDir = path.join(full.dir, 'out')
    fs.mkdirSync(outsideDir)
    full.host.startRun('s1', 'full 写外部')
    await waitFor(() => full.finishedCount(1), 8000)
    expect(fs.readFileSync(path.join(outsideDir, 'full.txt'), 'utf8')).toBe('full-ok')
    expect(full.host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)

    const man = await setup({
      permission: 'managed', tools: ['Write'],
      handler: (body) => {
        if (!idsOf(body).has('wm')) return { toolCalls: [{ id: 'wm', name: 'Write', args: { file_path: path.join(outsideDir, 'man.txt'), content: 'man' } }] }
        return { content: 'managed done' }
      },
    })
    man.host.startRun('s1', '托管写敏感越界')
    await waitFor(() => man.host.projection('s1').pendingApprovals.length === 1, 8000)
    expect(fs.existsSync(path.join(outsideDir, 'man.txt'))).toBe(false)
    man.host.decideApproval(man.host.projection('s1').pendingApprovals[0].approvalId, 'approve')
    await waitFor(() => man.finishedCount(1), 8000)
    expect(fs.existsSync(path.join(outsideDir, 'man.txt'))).toBe(true)
  }, 20000)

  test('只读模式子代理 worktree 隔离被拦（避免写 git/目录），shared 子代理可用', async () => {
    const env = await setup({
      permission: 'readonly', tools: ['subagent'],
      handler: (body) => {
        if (!idsOf(body).size) return { toolCalls: [{ id: 'sa', name: 'subagent', args: { description: 'd', prompt: 'p', mode: 'spawn', isolation: 'worktree' } }] }
        return { content: 'done' }
      },
    })
    env.host.startRun('s1', '只读派生 worktree')
    await waitFor(() => env.finishedCount(1), 8000)
    expect(env.host.projection('s1').toolCalls.get('sa')?.outcome).toBe('error')
    expect(env.host.store.listSessions('p1').filter((s) => s.parentSession === 's1').length).toBe(0)
  }, 15000)
})

describe('计划模式执行期锁定（仅批准 / 中止对话 / 本轮结束或新一轮解锁）', () => {
  test('计划开始的 run 锁定期不可关闭、pendingPlan 不被取消、present_plan 不收回；批准计划自动退出且同轮执行', async () => {
    let releaseResearch: (() => void) | null = null
    const researchGate = new Promise<void>((r) => { releaseResearch = r })
    let researchStartedResolve: (() => void) | null = null
    const researchStarted = new Promise<void>((r) => { researchStartedResolve = r })
    const postApproveTools: string[][] = []

    const env = await setup({
      permission: 'full', tools: ['Read', 'Write', 'Bash'],
      handler: async (body) => {
        const ids = idsOf(body)
        if (!ids.has('r1')) return { toolCalls: [{ id: 'r1', name: 'Read', args: { file_path: 'seed.txt' } }] }
        if (!ids.has('pp1')) {
          researchStartedResolve!()
          await researchGate
          return { toolCalls: [{ id: 'pp1', name: 'present_plan', args: { plan: '1. 写入 approved.txt' } }] }
        }
        postApproveTools.push((body.tools ?? []).map((t: any) => t.function?.name))
        if (!ids.has('w1')) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'approved.txt', content: 'OK' } }] }
        return { content: 'done' }
      },
    })
    fs.writeFileSync(path.join(env.ws, 'seed.txt'), 'seed')
    env.host.setPlanMode('s1', true)
    env.host.startRun('s1', '计划任务')

    await researchStarted
    await waitFor(() => env.host.planModeLocked('s1'), 3000)
    // 研究阶段锁定：内部 API 与 HTTP API 都不能关闭
    expect(() => env.host.setPlanMode('s1', false)).toThrow()
    const offRes = await env.http('/api/session/s1/plan-mode', 'POST', { enabled: false })
    expect(offRes.status).toBe(400)
    expect(env.host.planModeEffective('s1')).toBe(true)
    expect(env.host.chatTools('s1').map((t) => t.function.name)).toContain('present_plan')

    releaseResearch!()
    await waitFor(() => env.host.projection('s1').pendingPlan !== null, 5000)
    // 待批计划期间仍锁定，且尝试关闭不会取消 pendingPlan / 唤醒 waiter
    expect(env.host.planModeLocked('s1')).toBe(true)
    const offRes2 = await env.http('/api/session/s1/plan-mode', 'POST', { enabled: false })
    expect(offRes2.status).toBe(400)
    expect(env.host.projection('s1').pendingPlan).not.toBeNull()
    expect(env.host.projection('s1').events.filter((e) => e.t === 'plan.decided').length).toBe(0)
    expect(env.host.chatTools('s1').map((t) => t.function.name)).toContain('present_plan')

    // 计划批准 → 自动退出计划模式并同轮写入
    const planId = env.host.projection('s1').pendingPlan!.planId
    const ap = await env.http('/api/plan', 'POST', { planId, decision: 'approve' })
    expect(ap.status).toBe(200)
    expect(ap.body.planMode).toBe(false)
    await waitFor(() => env.finishedCount(1), 10000)
    expect(fs.readFileSync(path.join(env.ws, 'approved.txt'), 'utf8')).toBe('OK')
    expect(env.host.planModeLocked('s1')).toBe(false)
    expect(postApproveTools.length).toBeGreaterThan(0)
    for (const names of postApproveTools) expect(names).toContain('present_plan') // 工具不收回
  }, 20000)

  test('计划模式下策略硬拒绝不再弹 3 秒挽回审批卡，直接返回工具错误给模型', async () => {
    const env = await setup({
      permission: 'full', tools: ['Write'],
      handler: (body) => {
        const ids = idsOf(body)
        if (!ids.has('wbad')) return { toolCalls: [{ id: 'wbad', name: 'Write', args: { file_path: 'no.txt', content: 'x' } }] }
        if (!ids.has('pp')) return { toolCalls: [{ id: 'pp', name: 'present_plan', args: { plan: '先做只读计划' } }] }
        return { content: 'after approve' }
      },
    })
    env.host.setPlanMode('s1', true)
    env.host.startRun('s1', '尝试')
    await waitFor(() => env.host.projection('s1').pendingPlan !== null, 5000)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)
    expect(env.host.projection('s1').toolCalls.get('wbad')?.outcome).toBe('error')
    expect(fs.existsSync(path.join(env.ws, 'no.txt'))).toBe(false)
    env.host.interrupt('s1', 'hard')
    await waitFor(() => env.finishedCount(1), 5000)
  }, 15000)

  test('中止本段对话立即解除锁定（计划开关本身保持开启，用户随后可关闭）；本轮自然结束后也解锁', async () => {
    let releaseRun: (() => void) | null = null
    const runGate = new Promise<void>((r) => { releaseRun = r })
    let secondLlmStarted: (() => void) | null = null
    const secondLlm = new Promise<void>((r) => { secondLlmStarted = r })
    const env = await setup({
      permission: 'managed', tools: ['Read'],
      handler: async (body) => {
        const ids = idsOf(body)
        if (!ids.has('r1')) return { toolCalls: [{ id: 'r1', name: 'Read', args: { file_path: 'a.txt' } }] }
        secondLlmStarted!()
        await runGate
        return { content: 'late' }
      },
    })
    fs.writeFileSync(path.join(env.ws, 'a.txt'), 'a')
    env.host.setPlanMode('s1', true)
    env.host.startRun('s1', '计划任务')
    await secondLlm
    expect(env.host.planModeLocked('s1')).toBe(true)
    env.host.interrupt('s1', 'hard')
    // 中止信号发出即刻不再锁定（无需等模型响应收尾）
    expect(env.host.planModeLocked('s1')).toBe(false)
    releaseRun!()
    await waitFor(() => env.finishedCount(1), 5000)
    expect(env.host.planModeEffective('s1')).toBe(true) // 中止不自动改计划模式开关
    expect(env.host.setPlanMode('s1', false).planMode).toBe(false) // 用户现在可手动关闭

    // 重新开启计划模式，跑一轮无 present_plan 自然结束的对话：本轮结束后空闲期可手动关闭（新一轮边界）
    env.host.setPlanMode('s1', true)
    env.setHandler(() => ({ content: '直接答复，无需计划卡' }))
    env.host.startRun('s1', '新一轮')
    await waitFor(() => env.finishedCount(2), 5000)
    expect(env.host.planModeLocked('s1')).toBe(false)
    expect(env.host.planModeEffective('s1')).toBe(true)
    expect(env.host.setPlanMode('s1', false).planMode).toBe(false)
  }, 20000)

  test('非计划模式启动的 run 不锁手动开关', async () => {
    let releaseRun: (() => void) | null = null
    const gate = new Promise<void>((r) => { releaseRun = r })
    let started: (() => void) | null = null
    const llmStarted = new Promise<void>((r) => { started = r })
    const env = await setup({
      permission: 'managed', tools: ['Read'],
      handler: async () => { started!(); await gate; return { content: 'ok' } },
    })
    env.host.startRun('s1', '普通任务')
    await llmStarted
    expect(env.host.planModeLocked('s1')).toBe(false)
    env.host.setPlanMode('s1', true)
    // 本轮一开始不是计划模式，不套用“一开始即计划”锁定，允许再关掉
    expect(env.host.planModeLocked('s1')).toBe(false)
    expect(env.host.setPlanMode('s1', false).planMode).toBe(false)
    releaseRun!()
    await waitFor(() => env.finishedCount(1), 5000)
  }, 15000)
})
