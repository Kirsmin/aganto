import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { mkTmpDir } from './test-utils.js'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor, type ScriptStep } from './mock-provider.js'
import { streamChat } from './llm.js'
import { compactionPrompt } from './compact.js'
import { parseSudoInsight, pickInsightProviders } from './sudo-insight.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0).reverse()) { try { c() } catch {} } })

interface SetupOpts {
  permission?: string
  tools?: string[]
  withReviewer?: boolean
  sudoInsight?: (provider: any, prompt: string, signal?: AbortSignal) => Promise<string>
  sudoVerifier?: (pw: string) => Promise<boolean>
  sudoBinary?: string
}

async function setup(opts: SetupOpts = {}) {
  const dir = mkTmpDir('aganto-cont-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
  let handler: (body: any, index: number) => ScriptStep = () => ({ content: '默认回答' })
  const mock = mockProvider((body, index) => {
    if (body.stream === false) return { content: '标题' }
    return handler(body, index)
  })
  cleanups.push(() => mock.stop())
  const host = new Host({
    dataDir: path.join(dir, 'data'),
    retryDelays: [10, 10],
    ...(opts.sudoInsight ? { sudoInsight: opts.sudoInsight } : {}),
    ...(opts.sudoVerifier ? { sudoVerifier: opts.sudoVerifier } : {}),
    ...(opts.sudoBinary ? { sudoBinary: opts.sudoBinary } : {}),
  })
  cleanups.push(() => { try { host.close() } catch {} })
  const baseProv: any = { baseURL: mock.url, apiKey: 'k', model: 'main-model', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' }
  const providers: any[] = [{ ...baseProv, id: 'main' }]
  if (opts.withReviewer) providers.push({ ...baseProv, id: 'rv-review', model: 'rv-model' })
  host.config.saveProviders(providers)
  if (opts.withReviewer) {
    const s = host.config.settings
    host.config.saveSettings({ ...s, approval: { ...s.approval, reviewerProviderId: 'rv-review' } })
  }
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: opts.tools ?? ['Bash', 'Write'], providerId: 'main', injectAgentsMd: false, params: {} }])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: (opts.permission ?? 'full') as any, createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })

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
  const allDone = (n: number) => host.projection('s1').runs.filter((r) => r.finishedSeq !== undefined).length >= n && !host.runtime('s1').activeRun
  return { host, dir, ws, mock, base, cookie, http, setHandler: (fn: (body: any, index: number) => ScriptStep) => { handler = fn }, allDone }
}

describe('无损续跑 continueSession 与队列保护', () => {
  test('中途 429 失败：errorInfo、队列暂停；continue 不重发原 user.msg、保留工具结果并推进队列', async () => {
    let allowOk = false
    const env = await setup({ permission: 'full', tools: ['Bash'] })
    env.setHandler((body) => {
      const hasTool = (body.messages as any[]).some((m) => m.role === 'tool')
      const lastUser = [...(body.messages as any[])].reverse().find((m) => m.role === 'user')
      if (lastUser && String(lastUser.content).includes('排队任务P')) return { content: '队列任务已完成' }
      if (!hasTool) return { toolCalls: [{ id: 'c_step', name: 'Bash', args: { command: 'echo persisted-output-1' } }] }
      if (!allowOk) return { httpError: 429 }
      return { content: '续跑完成' }
    })

    env.host.startRun('s1', '原始任务目标XYZ')
    env.host.store.queuePush({ id: 'q_p', projectId: 'p1', sessionId: 's1', text: '排队任务P', mode: 'queue', createdAt: Date.now() })
    await waitFor(() => env.allDone(1), 10000)

    const p1 = env.host.projection('s1')
    const lastRun1 = p1.runs[p1.runs.length - 1]
    expect(lastRun1.stopReason).toBe('error')
    const fin1 = p1.events.find((e) => e.t === 'run.finished' && e.runId === lastRun1.runId) as any
    expect(fin1.payload.errorInfo.kind).toBe('rate-limit')
    expect(fin1.payload.errorInfo.action).toBe('continue')
    expect(env.host.runtime('s1').queueHold).toBe(true)
    expect(env.host.store.queueList('p1').length).toBe(1)

    allowOk = true
    const reqBefore = env.mock.requests.length
    const cont = await env.http('/api/session/s1/continue', 'POST')
    expect(cont.status).toBe(200)
    expect(typeof cont.body.runId).toBe('string')

    await waitFor(() => env.host.store.queueList('p1').length === 0 && env.allDone(3), 10000)
    await new Promise((r) => setTimeout(r, 80))

    const streamReqs = env.mock.requests.slice(reqBefore).filter((b: any) => b.stream !== false)
    const resumeReq = streamReqs[0]
    const userMsgs = (resumeReq.messages as any[]).filter((m) => m.role === 'user' && String(m.content).includes('原始任务目标XYZ'))
    expect(userMsgs.length).toBe(1)
    expect((resumeReq.messages as any[]).some((m) => m.role === 'tool' && String(m.content).includes('persisted-output-1'))).toBe(true)

    const projEnd = env.host.projection('s1')
    expect(projEnd.events.filter((e) => e.t === 'user.msg' && (e.payload as any).source === 'user').length).toBe(2)
    expect(projEnd.runs[1].stopReason).toBe('stop')
    const run2Started = projEnd.events.find((e) => e.t === 'run.started' && e.runId === projEnd.runs[1].runId) as any
    expect(run2Started.payload.resume).toBe(true)
    expect(projEnd.runs[2].finalText).toBe('队列任务已完成')
  })

  test('末尾为半截 assistant 文本时：continue 注入 system-reminder，上下文连续且不伪造用户请求', async () => {
    const env = await setup()
    const base = { projectId: 'p1', sessionId: 's1', runId: 'r_prev' }
    env.host.commit([
      { t: 'user.msg', ...base, payload: { text: '用户原指令ABC', source: 'user' } },
      { t: 'llm.response', ...base, payload: { raw: { role: 'assistant', content: '已经写了一半的回答' }, usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'stop' } },
      { t: 'run.finished', ...base, payload: { stopReason: 'error', error: 'stream failed' } },
    ] as any)
    env.setHandler(() => ({ content: '补完后的完整回答' }))

    const r = env.host.continueSession('s1')
    expect(typeof r.runId).toBe('string')
    await waitFor(() => env.allDone(2), 10000)

    const proj = env.host.projection('s1')
    expect(proj.runs[1].stopReason).toBe('stop')
    expect(proj.runs[1].finalText).toBe('补完后的完整回答')
    expect(proj.events.filter((e) => e.t === 'user.msg' && (e.payload as any).source === 'user').length).toBe(1)
    expect(proj.events.some((e) => e.t === 'user.msg' && (e.payload as any).source === 'system-reminder')).toBe(true)

    const req = [...env.mock.requests].reverse().find((b: any) => b.stream !== false)
    const text = JSON.stringify(req.messages)
    expect(text).toContain('已经写了一半的回答')
    expect(text).toContain('用户原指令ABC')
  })

  test('运行中禁止手动 /api/compact；compactionPrompt 超预算优先保留最近消息', async () => {
    const env = await setup()
    env.setHandler(() => ({ content: '慢回答', delayMs: 200 }))
    env.host.startRun('s1', '触发慢请求')
    await waitFor(() => !!env.host.runtime('s1').activeRun, 3000)
    const r = await env.http('/api/compact/s1', 'POST', {})
    expect(r.status).toBe(400)
    await waitFor(() => env.allDone(1), 5000)

    const msgs = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `标记M${i}_` + 'x'.repeat(80) }))
    const prompt = compactionPrompt(msgs, undefined, { maxChars: 500 })
    expect(prompt).toContain('标记M19_')
    expect(prompt).not.toContain('标记M0_')
  })
})

describe('5h 窗口配额快速失败 vs 普通限流退避', () => {
  test('无短 Retry-After 的 5h limit 立即失败只发 1 次请求并产出 quota-window errorInfo；普通 429 仍重试成功', async () => {
    const counts: Record<string, number> = { quota: 0, normal: 0 }
    const sseOk = (text: string) => new Response(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const srv = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body: any = await req.json().catch(() => ({}))
        if (body.stream === false) return Response.json({ choices: [{ index: 0, message: { content: 'ok' } }] })
        const m = String(body.model || '')
        if (m === 'm-quota') {
          counts.quota++
          return new Response(JSON.stringify({ error: { message: "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.", type: 'exceeded_current_quota_error' } }), { status: 429 })
        }
        counts.normal++
        if (counts.normal < 3) return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded: too many requests', type: 'rate_limit_error' } }), { status: 429 })
        return sseOk('recovered')
      },
    })
    cleanups.push(() => srv.stop(true))
    const url = `http://127.0.0.1:${srv.port}/v1`
    const prof: any = { id: 'p', baseURL: url, apiKey: 'k', apiStyle: 'chat', thinking: 'off' }

    await expect(streamChat({ ...prof, model: 'm-quota' }, { model: 'm-quota', messages: [] }, new AbortController().signal, {}, [20, 20, 20])).rejects.toThrow('5-hour')
    expect(counts.quota).toBe(1)

    const r = await streamChat({ ...prof, model: 'm-normal' }, { model: 'm-normal', messages: [] }, new AbortController().signal, {}, [10, 10, 10])
    expect(r.message.content).toBe('recovered')
    expect(counts.normal).toBe(3)

    const env = await setup()
    env.host.config.saveProviders([{ ...env.host.config.providers[0], baseURL: url, model: 'm-quota' }])
    env.host.startRun('s1', '触发 5h limit')
    await waitFor(() => env.allDone(1), 5000)
    const p = env.host.projection('s1')
    const fin = p.events.find((e) => e.t === 'run.finished' && e.runId === p.runs[0].runId) as any
    expect(fin.payload.errorInfo.kind).toBe('quota-window')
    expect(fin.payload.errorInfo.action).toBe('continue')
  })
})

describe('sudo 意图解读与非阻塞授权', () => {
  function makeFakeSudo(dir: string) {
    const bin = path.join(dir, 'fake-sudo.sh')
    const script = `#!/usr/bin/env bash
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -A|-S|-n|-k) shift ;;
    -p) shift 2 ;;
    -v) exit 0 ;;
    --) shift; break ;;
    -*) shift ;;
    *) args+=("$1"); shift ;;
  esac
done
if [ "\${#args[@]}" -eq 0 ]; then exit 0; fi
exec "\${args[@]}"
`
    fs.writeFileSync(bin, script, { mode: 0o755 })
    fs.chmodSync(bin, 0o755)
    return bin
  }

  test('优先审核模型、失败回退会话模型；insight 进入待审投影；相同命令走缓存；medium/high 解析正确', async () => {
    const calls: string[] = []
    const env = await setup({
      withReviewer: true,
      sudoBinary: makeFakeSudo(mkTmpDir('sudo-bin-a-')),
      sudoVerifier: async (pw) => pw === 'pw-ok',
      sudoInsight: async (p: any) => {
        calls.push(p.id)
        if (p.id === 'rv-review') throw new Error('HTTP 429: 5-hour limit')
        return JSON.stringify({ intent: '把编译好的二进制安装到系统路径并重启服务', riskLevel: 'high', risk: '会覆盖 /usr/local/bin 下文件，若二进制异常会导致服务无法启动' })
      },
    })
    env.setHandler((body) => {
      const hasTool = (body.messages as any[]).some((m) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'sud_c1', name: 'Bash', args: { command: 'set -e\nls -la\nsudo touch /tmp/aganto-test-marker-1' } }] }
      return { content: '已执行完 sudo' }
    })
    env.host.startRun('s1', '请执行部署')
    await waitFor(() => env.host.pendingApprovalsList().length === 1, 5000)
    await waitFor(() => env.host.projection('s1').events.some((e) => e.t === 'approval.explained'), 5000)

    const pa = env.host.pendingApprovalsList()[0]
    expect(pa.kind).toBe('sudo')
    expect(pa.insight?.via).toBe('session')
    expect(pa.insight?.riskLevel).toBe('high')
    expect(pa.insight?.risk?.length).toBeGreaterThan(0)
    expect(pa.insight?.model).toBe('main-model')
    expect(calls).toEqual(['rv-review', 'main'])

    const ok = await env.http('/api/approval', 'POST', { approvalId: pa.approvalId, decision: 'approve', password: 'pw-ok' })
    expect(ok.status).toBe(200)
    await waitFor(() => env.allDone(1), 8000)
    expect(env.host.projection('s1').events.some((e) => e.t === 'approval.decided' && (e.payload as any).decision === 'approve')).toBe(true)
    expect(calls.length).toBe(2)

    // 第二轮相同命令走缓存，不再重复调用模型
    env.setHandler((body) => {
      const tCount = (body.messages as any[]).filter((m) => m.role === 'tool').length
      if (tCount >= 2) return { content: '第二轮结束' }
      return { toolCalls: [{ id: 'sud_c2', name: 'Bash', args: { command: 'set -e\nls -la\nsudo touch /tmp/aganto-test-marker-1' } }] }
    })
    env.host.startRun('s1', '再跑一次相同命令')
    await waitFor(() => env.host.pendingApprovalsList().length === 1, 5000)
    expect(env.host.pendingApprovalsList()[0].insight?.intent).toBe(pa.insight?.intent)
    expect(calls.length).toBe(2)
    const secondId = env.host.pendingApprovalsList()[0].approvalId
    await env.http('/api/approval', 'POST', { approvalId: secondId, decision: 'reject' })
    await waitFor(() => env.allDone(2), 8000)
  })

  test('解读未完成时审批照常提交生效；手动重试接口在结束后拒绝调用', async () => {
    let release!: (v: string) => void
    const gate = new Promise<string>((r) => { release = r })
    let calls = 0
    const env = await setup({
      sudoInsight: async () => { calls++; return gate },
    })
    env.setHandler((body) => {
      const hasTool = (body.messages as any[]).some((m) => m.role === 'tool')
      if (hasTool) return { content: '已处理拒绝' }
      return { toolCalls: [{ id: 'sud_hold', name: 'Bash', args: { command: 'sudo id' } }] }
    })
    env.host.startRun('s1', 'sudo id')
    await waitFor(() => env.host.pendingApprovalsList().length === 1 && calls === 1, 5000)
    const pa = env.host.pendingApprovalsList()[0]
    expect(pa.insight).toBeUndefined()

    const rej = await env.http('/api/approval', 'POST', { approvalId: pa.approvalId, decision: 'reject' })
    expect(rej.status).toBe(200)
    await waitFor(() => env.allDone(1), 5000)
    expect(env.host.pendingApprovalsList().length).toBe(0)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.explained').length).toBe(0)

    const retryAfter = await env.http(`/api/session/s1/sudo-insight`, 'POST', { approvalId: pa.approvalId })
    expect(retryAfter.status).toBe(400)
    release(JSON.stringify({ intent: 'x', riskLevel: 'low' }))
  })

  test('未指定审核模型时直接用当前会话模型；解析器与候选顺序边界', async () => {
    const seen: string[] = []
    const env = await setup({
      sudoInsight: async (p: any) => { seen.push(p.id); return JSON.stringify({ intent: '只读查看系统信息', riskLevel: 'low', risk: '无' }) },
    })
    env.setHandler((body) => {
      const hasTool = (body.messages as any[]).some((m) => m.role === 'tool')
      if (hasTool) return { content: '查看完成' }
      return { toolCalls: [{ id: 'sud_r', name: 'Bash', args: { command: 'sudo uname -a' } }] }
    })
    env.host.startRun('s1', '查看内核')
    await waitFor(() => env.host.pendingApprovalsList()[0]?.insight?.intent === '只读查看系统信息', 5000)
    expect(seen).toEqual(['main'])
    expect(env.host.pendingApprovalsList()[0].insight?.via).toBe('session')
    expect(env.host.pendingApprovalsList()[0].insight?.riskLevel).toBe('low')
    expect(env.host.pendingApprovalsList()[0].insight?.risk).toBeUndefined()
    const id = env.host.pendingApprovalsList()[0].approvalId
    await env.http('/api/approval', 'POST', { approvalId: id, decision: 'reject' })
    await waitFor(() => env.allDone(1), 5000)

    const parsedM = parseSudoInsight('```json\n{"intent":"改配置","riskLevel":"medium","risk":"重启失败"}\n```')
    expect(parsedM.riskLevel).toBe('medium')
    expect(parsedM.risk).toBe('重启失败')
    expect(() => parseSudoInsight('不是 json')).toThrow()
    const p1: any = { id: 'a', model: 'm1' }
    const p2: any = { id: 'b', model: 'm2' }
    expect(pickInsightProviders(p1, p1).length).toBe(1)
    expect(pickInsightProviders(p1, p2).map((x) => x.via)).toEqual(['reviewer', 'session'])
    expect(pickInsightProviders(null, p2).map((x) => x.via)).toEqual(['session'])
  })
})
