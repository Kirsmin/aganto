import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor, type ScriptStep } from './mock-provider.js'
import type { PermissionMode, ReviewMode, SensitiveRule } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

async function setup(
  handler: (body: any) => ScriptStep,
  opts: {
    permission?: PermissionMode
    tools?: string[]
    reviewer?: (pid: string, prompt: string) => Promise<string>
    sudoBinary?: string
    reviewMode?: ReviewMode
    rules?: SensitiveRule[]
    interactive?: boolean
  } = {},
) {
  const dir = mkTmpDir('aganto-appr-wait-')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws, { recursive: true })
  let currentHandler = handler
  const mock = mockProvider((body) => {
    if (body.stream === false) return { content: '自动标题' }
    return currentHandler(body)
  })
  cleanups.push(() => mock.stop())
  const host = new Host({
    dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5],
    interactive: opts.interactive,
    ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
    ...(opts.sudoBinary ? { sudoBinary: opts.sudoBinary } : {}),
  })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off',
    reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none',
    ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  host.config.saveProfiles([{
    id: 'default', name: 'd', systemPrompt: 's',
    tools: opts.tools ?? ['Write', 'Bash', 'Read'],
    providerId: 'mock', injectAgentsMd: false, params: {},
  }])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: opts.permission ?? 'managed', createdAt: Date.now() })
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
  })
  if (opts.reviewMode || opts.rules || opts.reviewer) {
    const s = host.config.settings
    host.config.saveSettings({
      ...s,
      approval: {
        ...s.approval,
        reviewMode: opts.reviewMode ?? s.approval.reviewMode,
        ...(opts.reviewer ? { reviewerProviderId: s.approval.reviewerProviderId || 'mock' } : {}),
      },
      sensitiveRules: opts.rules ?? s.sensitiveRules,
    })
  }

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
  const runFinishedCount = (n: number, sid = 's1') =>
    host.projection(sid).runs.filter((r) => r.finishedSeq !== undefined).length >= n
  return {
    host, ws, dir, base, cookie, http, mock, runFinishedCount,
    setHandler: (fn: (body: any) => ScriptStep) => { currentHandler = fn },
  }
}

const toolMsgs = (body: any) => (body.messages as any[]).filter((m) => m.role === 'tool')

describe('审批无超时与全局待审队列', () => {
  test('残留 timeoutSec 配置被忽略：>3.2s 仍挂起；点拒绝立即落唯一 decided 并把反馈给模型', async () => {
    let outsidePath = ''
    const env = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: outsidePath, content: 'x' } }] }
      return { content: '已按拒绝意见处理' }
    })
    outsidePath = path.join(env.dir, 'never-written.txt')
    const cur = env.host.config.settings
    env.host.store.kvSet('settings', { ...cur, approval: { ...cur.approval, timeoutSec: 1, onTimeout: 'execute' } })
    ;(env.host.config as any).cache?.delete('settings')

    env.host.startRun('s1', '写外部文件')
    await waitFor(() => env.host.projection('s1').pendingApprovals.length === 1, 5000)
    const apId = env.host.projection('s1').pendingApprovals[0].approvalId
    await new Promise((r) => setTimeout(r, 3300))
    expect(env.runFinishedCount(1)).toBe(false)
    expect(env.host.projection('s1').pendingApprovals.length).toBe(1)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.decided').length).toBe(0)
    expect(fs.existsSync(outsidePath)).toBe(false)

    const st = await env.http('/api/session/s1')
    expect(st.status).toBe(200)
    expect(st.body.approvalGrace).toBeUndefined()
    expect(st.body.pendingApprovals.length).toBe(1)

    const t0 = Date.now()
    const r = await env.http('/api/approval', 'POST', { approvalId: apId, decision: 'reject', feedback: 'FB_NO_3S 别写这个文件' })
    expect(r.status).toBe(200)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.decided').length).toBe(1)
    await waitFor(() => env.runFinishedCount(1), 3000)
    expect(Date.now() - t0).toBeLessThan(2500)
    expect(fs.existsSync(outsidePath)).toBe(false)
    expect(toolMsgs(env.mock.requests.filter((b: any) => b.stream !== false).pop()).map((m) => String(m.content)).join('\n')).toContain('FB_NO_3S')
  }, 15000)

  test('切换权限模式不自动替用户结算挂起审批', async () => {
    let outFile = ''
    const env = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: outFile, content: 'x' } }] }
      return { content: 'done' }
    }, { permission: 'managed' })
    outFile = path.join(env.dir, 'no-auto.txt')
    env.host.startRun('s1', '写')
    await waitFor(() => env.host.projection('s1').pendingApprovals.length === 1)
    const ap1 = env.host.projection('s1').pendingApprovals[0].approvalId
    await env.http('/api/permission', 'POST', { projectId: 'p1', mode: 'full' })
    await new Promise((r) => setTimeout(r, 150))
    expect(env.host.approvalGate.hasWaiter(ap1)).toBe(true)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.decided').length).toBe(0)
    expect(fs.existsSync(outFile)).toBe(false)
    await env.http('/api/approval', 'POST', { approvalId: ap1, decision: 'approve' })
    await waitFor(() => env.runFinishedCount(1))
    expect(fs.existsSync(outFile)).toBe(true)
  }, 10000)

  test('sessionRemember 对普通审批在同一 session 内有效，不串到其他会话', async () => {
    let outFile = ''
    let callsThisRun = 0
    let contentSeq = 0
    const env = await setup(() => {
      if (callsThisRun++ === 0) return { toolCalls: [{ id: 'w-' + contentSeq, name: 'Write', args: { file_path: outFile, content: 'v' + (++contentSeq) } }] }
      return { content: 'ok' }
    }, { permission: 'managed' })
    outFile = path.join(env.dir, 'remembered.txt')
    callsThisRun = 0; contentSeq = 0
    env.host.startRun('s1', '第一次写')
    await waitFor(() => env.host.projection('s1').pendingApprovals.length === 1)
    await env.http('/api/approval', 'POST', { approvalId: env.host.projection('s1').pendingApprovals[0].approvalId, decision: 'approve', sessionRemember: true })
    await waitFor(() => env.runFinishedCount(1))
    expect(fs.readFileSync(outFile, 'utf8')).toBe('v1')

    // 同会话第二次同路径写：记忆覆盖免弹窗且真实写入 v2
    callsThisRun = 0
    env.host.startRun('s1', '第二次写')
    await waitFor(() => env.runFinishedCount(2), 8000)
    expect(fs.readFileSync(outFile, 'utf8')).toBe('v2')
    // 第二次为 session 记忆自动批准（by memory），只有第一次由用户决策（by user）
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.decided' && (e.payload as any).by === 'user').length).toBe(1)
    expect(env.host.projection('s1').events.some((e) => e.t === 'approval.decided' && (e.payload as any).by === 'memory')).toBe(true)

    // 新会话不共享 sessionApprovalRules
    env.host.store.putSession({
      id: 's2', projectId: 'p1', cwd: env.ws, parentSession: null, origin: 'user',
      delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's2', branchId: 'main', createdAt: Date.now(),
    })
    callsThisRun = 0
    env.host.startRun('s2', '别的会话写')
    await waitFor(() => env.host.pendingApprovalsList().some((p) => p.sessionId === 's2'), 5000)
    const s2ap = env.host.pendingApprovalsList().find((p) => p.sessionId === 's2')!
    expect(s2ap.sessionId).toBe('s2')
  }, 15000)

  test('非当前会话审批进入全局待审 API，决策后全局队列清空且不串当前会话内嵌卡', async () => {
    const env = await setup(() => ({ content: 'idle' }))
    env.host.store.putSession({
      id: 'child-x', projectId: 'p1', cwd: env.ws, parentSession: 's1', origin: 'spawn',
      delegationDepth: 1, isSeeded: false, profileId: 'default', name: 'bg-worker', branchId: 'main', createdAt: Date.now(),
    })
    let childCalls = 0
    env.setHandler((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'cw1', name: 'Write', args: { file_path: path.join(env.dir, 'child-out.txt'), content: 'c' } }] }
      childCalls++
      return { content: 'child done' }
    })
    env.host.startRun('child-x', '子任务写外部')
    await waitFor(() => env.host.pendingApprovalsList().length === 1)
    const list = (await env.http('/api/approvals/pending')).body.items
    expect(list.length).toBe(1)
    expect(list[0].sessionId).toBe('child-x')
    expect(list[0].kind).toBe('tool')
    const mainState = await env.http('/api/session/s1')
    expect(mainState.body.pendingApproval).toBeNull()

    const r = await env.http('/api/approval', 'POST', { approvalId: list[0].approvalId, decision: 'reject' })
    expect(r.status).toBe(200)
    await waitFor(() => env.runFinishedCount(1, 'child-x'))
    expect(childCalls).toBe(1)
    // 子会话自身的待审已清空（子结算通知可能唤醒父会话产生父会话的新待审，单独按 sessionId 过滤）
    const left = (await env.http('/api/approvals/pending')).body.items.filter((x: any) => x.sessionId === 'child-x')
    expect(left.length).toBe(0)
    expect(fs.existsSync(path.join(env.dir, 'child-out.txt'))).toBe(false)
  }, 15000)
})

function makeFakeSudo(dir: string, correctPassword: string): { bin: string; log: string } {
  const bin = path.join(dir, 'trusted-fake-sudo')
  const log = path.join(dir, 'sudo-argv.log')
  const expectFile = path.join(dir, 'expected-pw.txt')
  fs.writeFileSync(expectFile, correctPassword)
  const script = `#!/bin/bash
set +x
mode=run
use_ask=0
args=()
skip_next=0
for a in "$@"; do
  if [ "$skip_next" = "1" ]; then skip_next=0; continue; fi
  if [ "$a" = "-p" ]; then skip_next=1; continue; fi
  case "$a" in
    -S|-k) continue ;;
    -A) use_ask=1; continue ;;
    -v) mode=validate; continue ;;
    -u|-g|-C) skip_next=1; continue ;;
    -*) continue ;;
    *) args+=("$a") ;;
  esac
done
if [ "$use_ask" = "1" ]; then
  pw=$("$SUDO_ASKPASS" "sudo")
else
  IFS= read -r pw || exit 9
fi
expected=$(cat "${expectFile}")
if [ "$pw" != "$expected" ]; then exit 1; fi
unset pw
printf 'argv:%s\\n' "$*" >> "${log}"
if [ "$mode" = "validate" ]; then exit 0; fi
if [ "\${#args[@]}" -eq 0 ]; then exit 0; fi
exec "\${args[@]}"
`
  fs.writeFileSync(bin, script, { mode: 0o755 })
  fs.chmodSync(bin, 0o755)
  return { bin, log }
}

describe('sudo 密码弹窗审核与安全执行', () => {
  test('只读模式 sudo：错密可重输、密码不入事件/blob/argv；密码验证后在宿主机执行不进只读沙箱；记忆不绕过下次 sudo', async () => {
    const PASSWORD = 'Sys-Pass-91x-绝不落盘'
    let env: Awaited<ReturnType<typeof setup>>
    env = await setup((body) => {
      const ids = new Set(toolMsgs(body).map((m: any) => m.tool_call_id))
      if (!ids.has('sud1')) return { toolCalls: [{ id: 'sud1', name: 'Bash', args: { command: `sudo touch "${path.join(env.dir, 'root-ok-1')}"` } }] }
      return { content: 'sudo 完成' }
    }, { permission: 'readonly', tools: ['Bash', 'Write'] })
    const fake = makeFakeSudo(env.dir, PASSWORD)
    env.host.sudoBinary = fake.bin
    const marker1 = path.join(env.dir, 'root-ok-1')
    env.host.startRun('s1', '执行 sudo')

    await waitFor(() => env.host.pendingApprovalsList().length === 1, 5000)
    const pa = env.host.pendingApprovalsList()[0]
    expect(pa.kind).toBe('sudo')
    expect(pa.items[0].argv.command).toContain('sudo touch')
    const st = await env.http('/api/session/s1')
    expect(st.body.pendingApproval).toBeNull()
    expect(st.body.pendingApprovals.length).toBe(0)

    await new Promise((r) => setTimeout(r, 400))
    expect(env.host.approvalGate.hasWaiter(pa.approvalId)).toBe(true)
    expect(fs.existsSync(marker1)).toBe(false)

    const wrong = await env.http('/api/approval', 'POST', { approvalId: pa.approvalId, decision: 'approve', password: 'wrong-pw-000' })
    expect(wrong.status).toBe(403)
    expect(env.host.approvalGate.hasWaiter(pa.approvalId)).toBe(true)
    expect(fs.existsSync(marker1)).toBe(false)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.decided').length).toBe(0)

    const ok = await env.http('/api/approval', 'POST', { approvalId: pa.approvalId, decision: 'approve', password: PASSWORD, remember: true, sessionRemember: true })
    expect(ok.status).toBe(200)
    await waitFor(() => env.runFinishedCount(1), 8000)
    expect(fs.existsSync(marker1)).toBe(true)
    expect(env.host.projection('s1').toolCalls.get('sud1')?.outcome).toBe('ok')

    const allRawPayloads = (env.host.store.db.query('SELECT payload FROM events').all() as Array<{ payload: string }>).map((r) => r.payload).join('\n')
    const allHydrated = JSON.stringify(env.host.projection('s1').events)
    expect(allRawPayloads).not.toContain(PASSWORD)
    expect(allRawPayloads).not.toContain('wrong-pw-000')
    expect(allHydrated).not.toContain(PASSWORD)
    const allBlobsDir = path.join(env.host.dataDir, 'blobs')
    const scanDir = (d: string) => {
      if (!fs.existsSync(d)) return
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name)
        if (ent.isDirectory()) scanDir(p)
        else expect(fs.readFileSync(p, 'utf8')).not.toContain(PASSWORD)
      }
    }
    scanDir(allBlobsDir)
    if (fs.existsSync(fake.log)) expect(fs.readFileSync(fake.log, 'utf8')).not.toContain(PASSWORD)

    // 第二次 sudo 仍弹密码待审（记忆被忽略），拒绝后不执行
    env.setHandler((body) => {
      const ids = new Set(toolMsgs(body).map((m: any) => m.tool_call_id))
      if (!ids.has('sud2')) return { toolCalls: [{ id: 'sud2', name: 'Bash', args: { command: `sudo touch "${path.join(env.dir, 'root-ok-2')}"` } }] }
      return { content: 'end2' }
    })
    env.host.startRun('s1', '第二次 sudo')
    await waitFor(() => env.host.pendingApprovalsList().some((x) => x.kind === 'sudo'), 5000)
    const pa2 = env.host.pendingApprovalsList().find((x) => x.kind === 'sudo')!
    const rej = await env.http('/api/approval', 'POST', { approvalId: pa2.approvalId, decision: 'reject' })
    expect(rej.status).toBe(200)
    await waitFor(() => env.runFinishedCount(2), 8000)
    expect(fs.existsSync(path.join(env.dir, 'root-ok-2'))).toBe(false)
  }, 30000)

  test('sudo 挂起时中止对话：立即清理 waiter 与全局待审，不执行 sudo', async () => {
    const fakeDir = mkTmpDir('aganto-sudo-abort-')
    const fake = makeFakeSudo(fakeDir, 'pw-never-used')
    let marker = ''
    const env = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'sa1', name: 'Bash', args: { command: `sudo touch "${marker}"` } }] }
      return { content: 'after abort' }
    }, { permission: 'full', tools: ['Bash'], sudoBinary: fake.bin })
    marker = path.join(env.dir, 'aborted-marker')
    env.host.startRun('s1', 'sudo')
    await waitFor(() => env.host.pendingApprovalsList().length === 1, 5000)
    env.host.interrupt('s1', 'hard')
    await waitFor(() => env.runFinishedCount(1), 5000)
    expect(env.host.pendingApprovalsList().length).toBe(0)
    expect(env.host.runtime('s1').approvalWaiters.size).toBe(0)
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.existsSync(fake.log)).toBe(false)
  }, 15000)

  test('非 sudo 命令含 sudo 字样不触发密码弹窗', async () => {
    const env = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'echo-sudo', name: 'Bash', args: { command: 'echo sudo' } }] }
      return { content: 'done' }
    }, { permission: 'full', tools: ['Bash'] })
    env.host.startRun('s1', '测试文本 sudo')
    await waitFor(() => env.runFinishedCount(1), 8000)
    expect(env.host.projection('s1').events.filter((e) => e.t === 'approval.requested').length).toBe(0)
    expect(String(env.host.projection('s1').toolCalls.get('echo-sudo')?.result ?? '')).toContain('sudo')
  }, 15000)
})

describe('AI 提权 request_permission（临时本轮 / 永久 / 拒绝 / 弹窗调整目标模式）', () => {
  test('临时允许：本轮内生效可写工作区，run 结束后自动恢复原权限', async () => {
    const env = await setup((body) => {
      const ids = new Set(toolMsgs(body).map((m: any) => m.tool_call_id))
      if (!ids.has('rp1')) return { toolCalls: [{ id: 'rp1', name: 'request_permission', args: { mode: 'workspace', reason: '需要写工作区文件' } }] }
      if (!ids.has('w-temp')) return { toolCalls: [{ id: 'w-temp', name: 'Write', args: { file_path: 'temp-ok.txt', content: 'yes' } }] }
      return { content: 'temp done' }
    }, { permission: 'readonly', tools: ['Write'] })

    expect(env.host.hostTools('s1').map((t) => t.name)).toContain('request_permission')
    const seenPermMsgs: any[] = []
    env.host.listeners.add((m) => { if (m.type === 'session-permission' || m.type === 'run') seenPermMsgs.push(m) })
    env.host.startRun('s1', '申请工作区写权限')
    await waitFor(() => env.host.pendingApprovalsList().some((x) => x.kind === 'escalate'), 5000)
    const pa = env.host.pendingApprovalsList().find((x) => x.kind === 'escalate')!
    expect(pa.targetMode).toBe('workspace')
    expect(pa.sessionId).toBe('s1')

    await new Promise((r) => setTimeout(r, 300))
    expect(env.host.approvalGate.hasWaiter(pa.approvalId)).toBe(true)

    const r = await env.http('/api/approval', 'POST', { approvalId: pa.approvalId, decision: 'approve', scope: 'temporary' })
    expect(r.status).toBe(200)
    await waitFor(() => env.runFinishedCount(1), 10000)
    expect(fs.readFileSync(path.join(env.ws, 'temp-ok.txt'), 'utf8')).toBe('yes')
    expect(env.host.store.getProject('p1')?.permission).toBe('readonly')
    expect(env.host.sessionPermission('s1')).toBe('readonly')
    expect(seenPermMsgs.some((m) => m.mode === 'workspace')).toBe(true)

    env.setHandler((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'w-next', name: 'Write', args: { file_path: 'next-run.txt', content: 'no' } }] }
      return { content: 'next done' }
    })
    env.host.startRun('s1', '下一轮')
    await waitFor(() => env.runFinishedCount(2), 8000)
    expect(fs.existsSync(path.join(env.ws, 'next-run.txt'))).toBe(false)
  }, 30000)

  test('永久允许且用户可在弹窗改目标模式：持久写入项目；非法 targetMode 返回 400 且审批继续挂起', async () => {
    const env = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'rp1', name: 'request_permission', args: { mode: 'workspace', reason: '长期改代码' } }] }
      return { content: 'approved perm' }
    }, { permission: 'readonly', tools: ['Write'] })
    env.host.startRun('s1', '永久提权')
    await waitFor(() => env.host.pendingApprovalsList().some((x) => x.kind === 'escalate'), 5000)
    const apId = env.host.pendingApprovalsList()[0].approvalId

    const bad = await env.http('/api/approval', 'POST', { approvalId: apId, decision: 'approve', scope: 'permanent', targetMode: 'manual' })
    expect(bad.status).toBe(400)
    expect(env.host.approvalGate.hasWaiter(apId)).toBe(true)

    const ok = await env.http('/api/approval', 'POST', { approvalId: apId, decision: 'approve', scope: 'permanent', targetMode: 'managed' })
    expect(ok.status).toBe(200)
    await waitFor(() => env.runFinishedCount(1), 8000)
    expect(env.host.permission('p1')).toBe('managed')
    expect(env.host.store.getProject('p1')?.permission).toBe('managed')
    expect(env.host.projection('s1').events.some((e) => e.t === 'permission.change' && e.payload.to === 'managed')).toBe(true)
    expect(env.host.sessionPermission('s1')).toBe('managed')
  }, 20000)

  test('拒绝提权：模式不变，工具结果告知 approved:false；request_permission 不走普通审批二次弹窗', async () => {
    let sawResult = ''
    const env = await setup((body) => {
      const tms = toolMsgs(body)
      if (!tms.length) return { toolCalls: [{ id: 'rp1', name: 'request_permission', args: { mode: 'full' } }] }
      sawResult = String(tms[0].content)
      return { content: '好的，保持当前权限' }
    }, { permission: 'readonly', tools: ['request_permission'] })
    env.host.startRun('s1', '提权')
    await waitFor(() => env.host.pendingApprovalsList().length === 1, 5000)
    expect(env.host.pendingApprovalsList()[0].kind).toBe('escalate')
    await env.http('/api/approval', 'POST', { approvalId: env.host.pendingApprovalsList()[0].approvalId, decision: 'reject' })
    await waitFor(() => env.runFinishedCount(1), 8000)
    expect(JSON.parse(sawResult).approved).toBe(false)
    expect(env.host.sessionPermission('s1')).toBe('readonly')
  }, 20000)
})

describe('审核模式与规则模式切换', () => {
  test('审核模式模型 reject 直接拒绝不执行；escalate 转人工并无限挂起；切换 reviewMode 持久化并广播', async () => {
    let outFile1 = ''
    const rj = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: `touch "${outFile1}"` } }] }
      return { content: 'got reviewer reject' }
    }, { permission: 'managed', tools: ['Bash'], reviewMode: 'model', reviewer: async () => JSON.stringify({ decision: 'reject', feedback: 'REJ_RISK_1' }) })
    outFile1 = path.join(rj.dir, 'reviewer-rej.txt')
    rj.host.startRun('s1', '跑')
    await waitFor(() => rj.runFinishedCount(1), 8000)
    expect(rj.host.projection('s1').toolCalls.get('b1')?.outcome).toBe('aborted')
    const rjDec = rj.host.projection('s1').events.find((e) => e.t === 'approval.decided')!
    expect((rjDec.payload as any).by).toBe('reviewer')
    expect(fs.existsSync(outFile1)).toBe(false)

    let reviewCalls = 0
    let outFile2 = ''
    const esc = await setup((body) => {
      if (!toolMsgs(body).length) return { toolCalls: [{ id: 'b1', name: 'Bash', args: { command: `touch "${outFile2}"` } }] }
      return { content: 'done human' }
    }, {
      permission: 'managed', tools: ['Bash'], reviewMode: 'model',
      reviewer: async () => { reviewCalls++; return JSON.stringify({ decision: 'escalate', feedback: '拿不准' }) },
    })
    outFile2 = path.join(esc.dir, 'human-ok.txt')
    const wsMsgs: any[] = []
    esc.host.listeners.add((m) => { wsMsgs.push(m) })
    esc.host.startRun('s1', '需人工')
    await waitFor(() => esc.host.projection('s1').pendingApprovals.length === 1, 5000)
    expect(reviewCalls).toBe(1)
    await new Promise((r) => setTimeout(r, 400))
    expect(esc.host.projection('s1').pendingApprovals.length).toBe(1)
    expect(fs.existsSync(outFile2)).toBe(false)

    const sw = await esc.http('/api/permission/review-mode', 'POST', { reviewMode: 'rule' })
    expect(sw.status).toBe(200)
    expect(esc.host.config.settings.approval.reviewMode).toBe('rule')
    expect(wsMsgs.some((m) => m.type === 'approval-review' && m.mode === 'rule')).toBe(true)

    await new Promise((r) => setTimeout(r, 150))
    expect(esc.host.projection('s1').pendingApprovals.length).toBe(1)
    await esc.http('/api/approval', 'POST', { approvalId: esc.host.projection('s1').pendingApprovals[0].approvalId, decision: 'approve' })
    await waitFor(() => esc.runFinishedCount(1), 8000)
    expect(fs.existsSync(outFile2)).toBe(true)
  }, 30000)
})
