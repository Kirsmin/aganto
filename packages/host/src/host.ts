// Host：门面 + 基础设施（事件提交/投影/权限/工具注册/队列/恢复）。
// 主循环、工具执行、审批门、子代理树分别拆至 runloop / toolexecutor / approvalgate / agenttree。
import * as path from 'node:path'
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { zodToJsonSchema } from 'zod-to-json-schema'
import {
  NewEvent, JournalEntry, SessionHeader, SessionWorktree, QueueItem, PlanItem,
  PermissionMode, WsServer, WorkProfile, DEFAULT_PROFILE, EventSchemas, newId, isUntitledSessionName, resolveProviderModel, type ProviderProfile,
  type Event, type UserAttachment, type QuestionItem, type ThinkingLevel, type PendingApprovalWire, type ApprovalInsight,
} from '@aganto/schema'
import { Store, type JobRecord } from '@aganto/store'
import { Folder, emptyProjection, seedEvents, renderContext, lastPrimaryUserIndex, type SessionProjection } from '@aganto/core'
import {
  createBuiltinTools, decodeTextBytes, verifySudoPassword, resolveSudoBinary, probeSystemdRun, stopSystemdUnit,
  type ToolDef, type ToolContext, type FileOpMeta,
} from '@aganto/tools'
import { Config } from './settings.js'
import { makeFsService, hashBytes } from './fsjournal.js'
import { buildRequestBody, providerEndpoint, providerHeaders, type ChatTool } from './llm.js'
import { PluginSupervisor } from './plugins.js'
import { RunLoop } from './runloop.js'
import { ToolExecutor } from './toolexecutor.js'
import { ApprovalGate } from './approvalgate.js'
import type { MemoryRule } from './gate.js'
import { AgentTree } from './agenttree.js'
import { TitleGenerator } from './title.js'
import { killOrphanJobProcess } from './jobs.js'
import { createWorktree, removeWorktree } from './worktree.js'
import { summarizeMessages } from './compact.js'
import { buildSudoInsightPrompt, parseSudoInsight, pickInsightProviders, requestSudoInsightText } from './sudo-insight.js'
import { hookMatches, parsePreHookDecision, runHook } from './hooks.js'
import { McpManager } from './mcp.js'
import type { CachedStamp } from './wssnapshot.js'

export interface ActiveRun {
  runId: string
  abort: AbortController
  soft: boolean
  stopIntent: 'none' | 'soft' | 'hard' | 'shutdown'
  status: 'running' | 'waiting-approval'
  planModeAtStart?: boolean // 本轮启动时是否处于计划模式（用于本轮锁定判断）
  tempPermission?: PermissionMode // 本轮有效的临时提权模式（run 结束/中止自动失效）
  providerId?: string
  model?: string
  provider?: ProviderProfile
  done: Promise<void>
  resolveDone: () => void
}

export interface Injection { text: string; source: 'user' | 'agent-message' | 'subagent-settled' | 'system-reminder'; causationId?: string; from?: string }

export interface Job {
  jobId?: string
  projectId?: string
  command: string
  cwd: string
  sessionId?: string
  buf: string // 保留的输出（上限截尾）
  base: number // 已丢弃的前缀字符数
  done: boolean
  exitCode: number | null
  proc: any
  timer: ReturnType<typeof setTimeout> | null
  startedAt?: number
  pid?: number
  pgid?: number
  startTicks?: string | null
  status?: string
  unit?: string // systemd-run transient unit（后台沙箱任务需要停止整个 cgroup）
  scope?: 'user' | 'system'
  systemctl?: string
}

export interface Runtime {
  header: SessionHeader
  activeRun: ActiveRun | null
  injections: Injection[]
  approvalWaiters: Map<string, (d: ApprovalDecisionInternal) => void>
  planWaiters: Map<string, (r: { decision: 'approve' | 'reject'; feedback?: string }) => void>
  questionWaiters: Map<string, (r: { outcome: 'answered' | 'dismissed'; answers?: Record<string, string> }) => void>
  wsSnapCache: Map<string, CachedStamp>
  agentsMdKnown: Map<string, string>
  agentsMdSeeded: boolean
  lastProvider?: ProviderProfile
  reads: Set<string>
  readHashes: Map<string, string>
  contextCache: Event[] | null
  folder: Folder | null
  projCache: SessionProjection | null
  pinnedTools: HostTool[] | null // run 期间钉住整个工具集（成员 + schema）
  pendingInsert: { text: string; providerIdOverride?: string; attachments?: UserAttachment[] } | null
  queueHold: boolean // 用户硬停后暂停队列自动推进（直到新发送/继续队列）
  lastEnv: string // 最近一次 run 的环境上下文（system prompt 尾部）
  lastAccess: number // LRU / 空闲淘汰计时
  todoSteps: number // 距上次 TodoWrite 更新或 Todo 状态提醒后经过的工具轮数
}

export interface ApprovalDecisionInternal {
  decision: 'approve' | 'reject'
  modifiedPlan?: PlanItem[]
  by: 'user' | 'reviewer' | 'memory' | 'timeout'
  feedback?: string
  sudoPassword?: string // 仅内存返回给执行器
  escalation?: { mode: PermissionMode; scope: 'temporary' | 'permanent' }
}

export interface HostTool {
  name: string
  description: string
  jsonSchema: any
  readonly: boolean
  version: string
  def?: ToolDef
  plugin?: { id: string; tool: string; resourceKeys: string[]; destructive: boolean }
  mcp?: { serverId: string; tool: string; destructive: boolean }
}

export interface HostOptions {
  dataDir: string
  retryDelays?: number[]
  reviewer?: (providerId: string, prompt: string) => Promise<string> // 测试注入
  runtimeLimit?: number // 内存 runtime 上限（LRU 淘汰）
  runtimeIdleMs?: number // 空闲 runtime 淘汰阈值
  interactive?: boolean // 缺省 true；无头 CLI 传 false，禁用需要用户界面点击的交互工具
  sudoBinary?: string // 可信 sudo 绝对路径覆盖（测试注入用）
  sudoVerifier?: (password: string) => Promise<boolean> // 测试注入密码校验器；默认调用真实 sudo -v
  sudoInsight?: (provider: ProviderProfile, prompt: string, signal?: AbortSignal) => Promise<string>
}

export class Host {
  store: Store
  config: Config
  dataDir: string
  interactive: boolean
  supervisor: PluginSupervisor
  mcp: McpManager
  runtimes = new Map<string, Runtime>()
  deletedSessions = new Set<string>()
  listeners = new Set<(msg: WsServer) => void>()
  settleWaiters = new Map<string, ((r: { runId: string; stopReason: string; finalText: string }) => void)[]>()
  jobs = new Map<string, Job>()
  pluginSessions = new Map<string, string>() // 插件最近调用所属会话（崩溃事件落正确会话）
  builtin = new Map<string, ToolDef>()
  closed = false
  shuttingDown = false
  retryDelays: number[]
  runtimeLimit: number
  runtimeIdleMs: number
  sudoBinary: string | null
  sudoVerifierFn: ((password: string) => Promise<boolean>) | null
  sessionApprovalRules = new Map<string, MemoryRule[]>()
  reviewerFn: (providerId: string, prompt: string) => Promise<string>
  sudoInsightRunner: (provider: ProviderProfile, prompt: string, signal?: AbortSignal) => Promise<string> = requestSudoInsightText
  private sudoInsightCache = new Map<string, ApprovalInsight>()
  private sudoInsightInFlight = new Set<string>()
  fsService: ReturnType<typeof makeFsService>
  runLoop: RunLoop
  toolExecutor: ToolExecutor
  approvalGate: ApprovalGate
  agentTree: AgentTree
  titleGen: TitleGenerator

  constructor(opts: HostOptions) {
    this.dataDir = opts.dataDir
    this.interactive = opts.interactive !== false
    this.sudoBinary = opts.sudoBinary || resolveSudoBinary()
    this.sudoVerifierFn = opts.sudoVerifier ?? null
    if (opts.sudoInsight) this.sudoInsightRunner = opts.sudoInsight
    this.store = new Store(opts.dataDir)
    this.config = new Config(this.store)
    this.retryDelays = opts.retryDelays ?? [2000, 5000, 15000, 30000, 60000]
    this.runtimeLimit = Math.max(1, opts.runtimeLimit ?? 64)
    this.runtimeIdleMs = Math.max(1000, opts.runtimeIdleMs ?? 30 * 60_000)
    this.fsService = makeFsService(this.store)
    for (const t of createBuiltinTools()) this.builtin.set(t.name, t)
    const cfg = this.config
    this.mcp = new McpManager(() => cfg.settings.mcpServers)
    this.supervisor = new PluginSupervisor(() => cfg.plugins, {
      get idleKillSec() { return cfg.settings.plugin.idleKillSec },
      get maxHeapMB() { return cfg.settings.plugin.maxHeapMB },
    })
    this.supervisor.onCrash = (pluginId, error, restarts) => {
      // 崩溃事件落到最近调用该插件的会话（而不是「碰巧第一个活跃」的会话）
      const sid = this.pluginSessions.get(pluginId)
      const header = sid ? this.store.getSession(sid) : null
      if (!header) return
      this.commit([{ t: 'plugin.crash', projectId: header.projectId, sessionId: header.id, runId: null, payload: { pluginId, error, restarts } }])
    }
    this.reviewerFn = opts.reviewer ?? (async (providerId, prompt) => {
      const provider = this.config.resolveModelProvider(providerId)
      if (!provider) throw new Error('未配置审核模型')
      const body = buildRequestBody(provider, [{ role: 'user', content: prompt }], undefined, { maxTokens: 2000 }, false)
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 60_000) // 审核模型挂死不得卡住审批
      try {
        const path = provider.apiStyle === 'responses' ? '/responses' : '/chat/completions'
        const res = await fetch(providerEndpoint(provider, path), {
          method: 'POST', headers: providerHeaders(provider, { 'content-type': 'application/json' }),
          body: JSON.stringify(body), signal: ctrl.signal,
        })
        if (!res.ok) throw new Error(`审核模型 HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
        const j: any = await res.json()
        if (provider.apiStyle === 'responses') {
          const out = Array.isArray(j.output) ? j.output : []
          return out.flatMap((o: any) => Array.isArray(o.content) ? o.content.map((c: any) => c.text ?? '') : []).join('')
        }
        return j.choices?.[0]?.message?.content ?? ''
      } finally { clearTimeout(timer) }
    })
    this.runLoop = new RunLoop(this)
    this.toolExecutor = new ToolExecutor(this)
    this.approvalGate = new ApprovalGate(this)
    this.agentTree = new AgentTree(this)
    this.titleGen = new TitleGenerator(this)
    // 启动清理：上次宿主进程遗留的后台任务记录（只杀校验通过的本人进程）
    this.cleanupOrphanJobs()
    this.maintenance()
    // 迁移历史占位会话名（lead / session-N）：根会话置空 → UI 显示「无会话」，首条消息后自动生成标题
    for (const s of this.store.listSessions()) {
      if (!s.parentSession && s.name.trim() && isUntitledSessionName(s.name)) {
        s.name = ''
        this.store.putSession(s)
      }
    }
    // 预热 systemd-run 能力探测缓存（异步，不阻塞启动；探测本身只读自检）
    void probeSystemdRun()
  }

  notePluginUse(pluginId: string, sessionId: string) { this.pluginSessions.set(pluginId, sessionId) }

  // ---------- Hooks（外部命令 + JSON stdin） ----------
  async ensureSessionStartHook(sessionId: string, prompt = '') {
    const hooks = this.config.settings.hooks.sessionStart
    if (!hooks.length) return
    const key = `hookSessionStarted:${sessionId}`
    try { if (this.store.kvGet(key, false)) return; this.store.kvSet(key, true) } catch { return }
    const header = this.store.getSession(sessionId)
    if (!header) return
    const payload = { hook: 'sessionStart', sessionId, projectId: header.projectId, cwd: header.cwd, prompt }
    await Promise.allSettled(hooks.map((h) => runHook(h, payload, header.cwd)))
  }

  async runPreToolHooks(sessionId: string, item: PlanItem): Promise<{ allow: boolean; reason?: string }> {
    const hooks = this.config.settings.hooks.preToolUse.filter((h) => hookMatches(h.matcher, item.tool))
    if (!hooks.length) return { allow: true }
    const header = this.store.getSession(sessionId)
    const cwd = header?.cwd ?? process.cwd()
    for (const h of hooks) {
      const res = await runHook(h, {
        hook: 'preToolUse', sessionId, projectId: header?.projectId, cwd,
        callId: item.callId, tool: item.tool, argv: item.argv,
      }, cwd).catch(() => null)
      if (!res) continue
      const d = parsePreHookDecision(res)
      if (!d.allow) return d
    }
    return { allow: true }
  }

  async runPostToolHooks(sessionId: string, payload: { callId: string; tool: string; argv: any; outcome: string; result?: string; error?: string }) {
    const hooks = this.config.settings.hooks.postToolUse.filter((h) => hookMatches(h.matcher, payload.tool))
    if (!hooks.length) return
    const header = this.store.getSession(sessionId)
    const cwd = header?.cwd ?? process.cwd()
    await Promise.allSettled(hooks.map((h) => runHook(h, {
      hook: 'postToolUse', sessionId, projectId: header?.projectId, cwd, ...payload,
    }, cwd)))
  }

  async runStopHooks(sessionId: string, payload: { stopReason: string; finalText: string; error: string }) {
    const hooks = this.config.settings.hooks.stop
    if (!hooks.length) return
    const header = this.store.getSession(sessionId)
    const cwd = header?.cwd ?? process.cwd()
    await Promise.allSettled(hooks.map((h) => runHook(h, {
      hook: 'stop', sessionId, projectId: header?.projectId, cwd, ...payload,
    }, cwd)))
  }

  /** 启动/定期维护：journal 保留策略 + 孤儿 blob 回收（均在后台，不阻塞请求） */
  private maintenance() {
    try {
      const j = this.config.settings.journal
      this.store.pruneJournal(j.retainPerPath, j.ttlDays)
    } catch { /* 忽略维护失败 */ }
    const run = () => {
      if (this.closed) return
      try { this.store.gcBlobs() } catch { /* ignore */ }
    }
    const t1 = setTimeout(run, 60_000)
    ;(t1 as any)?.unref?.()
    const t2 = setInterval(() => {
      if (this.closed) { clearInterval(t2); return }
      try { const j = this.config.settings.journal; this.store.pruneJournal(j.retainPerPath, j.ttlDays) } catch {}
      run()
    }, 6 * 3600_000)
    ;(t2 as any)?.unref?.()
    const t3 = setInterval(() => {
      if (this.closed) { clearInterval(t3); return }
      try { this.evictIdleRuntimes() } catch {}
    }, 60_000)
    ;(t3 as any)?.unref?.()
  }

  // ---------- 后台任务（持久化 + 孤儿清理） ----------
  cleanupOrphanJobs() {
    let rows: JobRecord[] = []
    try { rows = this.store.jobRows().filter((r) => !r.done) } catch { return }
    for (const r of rows) {
      const res = killOrphanJobProcess(r)
      try { this.store.jobFinish(r.jobId, null, res === 'killed' ? 'orphaned' : 'lost') } catch {}
    }
  }

  listJobs(sessionId?: string) {
    return this.store.jobRows(sessionId).map((r) => {
      const live = this.jobs.get(r.jobId)
      return {
        id: r.jobId, jobId: r.jobId, command: r.command, cwd: r.cwd,
        sessionId: r.sessionId, projectId: r.projectId, startedAt: r.startedAt,
        done: live ? live.done : r.done,
        exitCode: live && live.done ? live.exitCode : r.exitCode,
        status: live ? (live.done ? (live.status ?? r.status) : 'running') : r.status,
      }
    })
  }

  jobDetails(jobId: string) {
    const row = this.store.jobGet(jobId)
    const live = this.jobs.get(jobId)
    if (!row && !live) return null
    const done = live ? live.done : !!row!.done
    const exitCode = live && live.done ? live.exitCode : (row?.exitCode ?? null)
    return {
      id: jobId, jobId, command: live?.command ?? row!.command, cwd: live?.cwd ?? row!.cwd,
      sessionId: live?.sessionId ?? row!.sessionId, projectId: live?.projectId ?? row!.projectId,
      startedAt: live?.startedAt ?? row!.startedAt,
      output: live ? live.buf.slice(-30000) : '',
      outputUnavailable: !live,
      done, exitCode,
      status: live ? (live.done ? (live.status ?? 'exited') : 'running') : (row?.status ?? (done ? 'exited' : 'lost')),
    }
  }

  killJob(jobId: string): { ok: boolean; alreadyDone: boolean; killed?: boolean } {
    const live = this.jobs.get(jobId)
    if (live) {
      if (live.done) return { ok: true, alreadyDone: true }
      if (live.timer) { clearTimeout(live.timer); live.timer = null }
      if (live.unit && live.scope) stopSystemdUnit(live.unit, live.scope, live.systemctl)
      const pid = live.proc?.pid
      try { process.kill(-(live.pgid ?? pid), 'SIGKILL') } catch { try { live.proc?.kill?.() } catch {} }
      live.done = true
      live.exitCode = -9
      live.status = 'killed'
      if (live.jobId) { try { this.store.jobFinish(live.jobId, -9, 'killed') } catch {} }
      return { ok: true, alreadyDone: false, killed: true }
    }
    const row = this.store.jobGet(jobId)
    if (!row) throw new Error(`无此 job ${jobId}`)
    if (row.done) return { ok: true, alreadyDone: true }
    const res = killOrphanJobProcess(row)
    const status = res === 'killed' ? 'killed' : 'lost'
    this.store.jobFinish(jobId, res === 'killed' ? -9 : null, status)
    return { ok: true, alreadyDone: false, killed: res === 'killed' }
  }

  // ---------- 基础设施 ----------
  broadcast(msg: WsServer) { for (const l of this.listeners) { try { l(msg) } catch {} } }

  /** 所有 runtime 中仍存活（waiter 未结算）的待审队列，供全局 sudo/提权/子代理弹窗跨会话展示 */
  pendingApprovalsList(): PendingApprovalWire[] {
    const out: PendingApprovalWire[] = []
    for (const [sid, rt] of [...this.runtimes]) {
      if (!rt.approvalWaiters.size) continue
      const proj = this.projection(sid)
      const name = rt.header.parentSession ? `子代理 ${rt.header.name.split('/').pop() || rt.header.name}` : (rt.header.name || '主会话')
      for (const pa of proj.pendingApprovals) {
        if (!rt.approvalWaiters.has(pa.approvalId)) continue
        out.push({
          approvalId: pa.approvalId, planId: pa.planId, sessionId: sid, projectId: rt.header.projectId,
          sessionLabel: name, kind: pa.kind ?? 'tool',
          ...(pa.targetMode ? { targetMode: pa.targetMode } : {}),
          reasons: pa.reasons, items: pa.items, seq: pa.seq,
          ...(pa.insight ? { insight: pa.insight } : {}),
        })
      }
    }
    return out.sort((a, b) => a.seq - b.seq)
  }

  broadcastPendingApprovals(): void {
    this.broadcast({ type: 'pending-approvals', items: this.pendingApprovalsList() })
  }

  async verifySudoPasswordForUser(password: string): Promise<boolean> {
    if (this.sudoVerifierFn) return this.sudoVerifierFn(password)
    return verifySudoPassword(password, { sudoBin: this.sudoBinary })
  }

  /** request_permission 工具执行入口：发 escalate 待审并无限期挂起（仅响应用户决策或中止信号） */
  requestPermissionInteractive(
    sessionId: string, callId: string, planId: string, mode: PermissionMode, reason: string, signal: AbortSignal,
  ): Promise<{ decision: 'approve' | 'reject'; mode?: PermissionMode; scope?: 'temporary' | 'permanent'; feedback?: string }> {
    if (!this.interactive) return Promise.resolve({ decision: 'reject', feedback: '非交互模式不支持提权弹窗' })
    const rt = this.runtime(sessionId)
    const active = rt.activeRun
    if (!active || active.abort.signal.aborted || signal.aborted) return Promise.resolve({ decision: 'reject', feedback: '运行已结束或中止' })
    const proj = this.projection(sessionId)
    let pid = planId
    let item = proj.plans.get(pid)?.find((it) => it.callId === callId)
    if (!item) {
      for (const [p, arr] of proj.plans) {
        const found = arr.find((it) => it.callId === callId)
        if (found) { pid = p; item = found; break }
      }
    }
    const it: PlanItem = item ?? {
      callId, tool: 'request_permission', argv: { mode, ...(reason ? { reason } : {}) }, resourceKeys: [],
      readonly: true, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: `申请权限 ${mode}` },
    }
    const approvalId = newId('ap')
    const reasons = [reason || `申请切换到 ${mode} 权限`]
    this.commit([{
      t: 'approval.requested', projectId: rt.header.projectId, sessionId, runId: active.runId,
      payload: { approvalId, planId: pid, reasons, callIds: [callId], kind: 'escalate', targetMode: mode },
    }])
    active.status = 'waiting-approval'
    this.broadcastRun(sessionId, active.runId, 'waiting-approval')
    return this.approvalGate.waitApproval(sessionId, approvalId, [it], reasons, active, { kind: 'escalate', targetMode: mode, signal })
      .then((d) => {
        if (d.decision === 'approve' && d.escalation) return { decision: 'approve' as const, mode: d.escalation.mode, scope: d.escalation.scope }
        return { decision: 'reject' as const, ...(d.feedback ? { feedback: d.feedback } : {}) }
      })
  }

  commit(events: NewEvent[], journal: JournalEntry[] = [], opts: { queueDelete?: string[]; queueInsert?: QueueItem[] } = {}): Event[] {
    if (this.closed) return []
    const alive = this.deletedSessions.size ? events.filter((e) => !this.deletedSessions.has(e.sessionId)) : events
    if (!alive.length) return []
    const schemas = EventSchemas as Record<string, { parse(v: unknown): any }>
    const validated = alive.map((ne) => ({ ...ne, payload: schemas[ne.t].parse(ne.payload) })) as NewEvent[]
    const { events: committed } = this.store.commit(validated, journal, opts)
    const bySession = new Map<string, Event[]>()
    for (const e of committed) {
      const list = bySession.get(e.sessionId) ?? []
      list.push(e)
      bySession.set(e.sessionId, list)
    }
    for (const [sid, evs] of bySession) {
      const rt = this.runtimes.get(sid)
      if (rt?.folder) {
        rt.projCache = rt.folder.push(evs) // 增量续算，避免全量重 fold
      }
    }
    this.broadcast({ type: 'events', events: committed })
    return committed
  }

  runtime(sessionId: string): Runtime {
    if (this.deletedSessions.has(sessionId)) throw new Error(`未知 session ${sessionId}`)
    let rt = this.runtimes.get(sessionId)
    if (!rt) {
      const header = this.store.getSession(sessionId)
      if (!header) throw new Error(`未知 session ${sessionId}`)
      rt = {
        header, activeRun: null, injections: [], approvalWaiters: new Map(),
        planWaiters: new Map(), questionWaiters: new Map(), wsSnapCache: new Map(),
        agentsMdKnown: new Map(), agentsMdSeeded: false,
        reads: new Set(), readHashes: new Map(), contextCache: null,
        folder: null, projCache: null, pinnedTools: null, pendingInsert: null, queueHold: false, lastEnv: '',
        lastAccess: Date.now(),
        todoSteps: 0,
      }
      this.runtimes.set(sessionId, rt)
      this.evictRuntimes(sessionId)
    } else {
      // LRU：命中后移到队尾
      rt.lastAccess = Date.now()
      this.runtimes.delete(sessionId)
      this.runtimes.set(sessionId, rt)
    }
    return rt
  }

  /** 不可淘汰的 runtime：有活跃 run / 待审 / 队列暂停 / 未消费注入 / 挂起插入 */
  private runtimePinned(rt: Runtime): boolean {
    return !!rt.activeRun || rt.approvalWaiters.size > 0 || rt.planWaiters.size > 0 || rt.questionWaiters.size > 0 || rt.queueHold || rt.injections.length > 0 || !!rt.pendingInsert || !!rt.pinnedTools
  }

  /** LRU 淘汰：超出上限时从最久未访问开始删，跳过不可淘汰会话；下次 runtime() 从 store 重建 */
  evictRuntimes(protectSid?: string) {
    if (this.runtimes.size <= this.runtimeLimit) return
    for (const [sid, rt] of [...this.runtimes.entries()]) {
      if (this.runtimes.size <= this.runtimeLimit) break
      if (sid === protectSid) continue // 刚创建、调用方尚未设置 activeRun/注入等状态
      if (this.runtimePinned(rt)) continue
      this.runtimes.delete(sid)
    }
  }

  /** 空闲淘汰（定期调用）：清理长时间未访问且可淘汰的 runtime */
  evictIdleRuntimes(now = Date.now()) {
    for (const [sid, rt] of [...this.runtimes.entries()]) {
      if (this.runtimePinned(rt)) continue
      if (now - rt.lastAccess >= this.runtimeIdleMs) this.runtimes.delete(sid)
    }
  }

  projection(sessionId: string): SessionProjection {
    if (this.closed || this.deletedSessions.has(sessionId)) return emptyProjection()
    const rt = this.runtime(sessionId)
    if (!rt.folder) {
      rt.folder = new Folder()
      rt.projCache = rt.folder.push(this.store.sessionEvents(sessionId))
    }
    for (const r of rt.projCache!.reads) rt.reads.add(path.resolve(rt.header.cwd, r))
    return rt.projCache!
  }

  permission(projectId: string): PermissionMode {
    return this.store.latestPermission(projectId)
      ?? this.store.getProject(projectId)?.permission
      ?? this.config.settings.permission.mode
  }

  rootSessionId(sessionId: string): string {
    let cur = sessionId
    const seen = new Set<string>()
    while (!seen.has(cur)) {
      seen.add(cur)
      const h = this.store.getSession(cur) ?? this.runtimes.get(cur)?.header
      if (!h?.parentSession) return cur
      cur = h.parentSession
    }
    return cur
  }

  private tempPermissionInChain(sessionId: string): PermissionMode | undefined {
    const seen = new Set<string>()
    let cur: string | null = sessionId
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const rt = this.runtimes.get(cur)
      const active = rt?.activeRun
      if (active?.tempPermission && !active.soft && !active.abort.signal.aborted) return active.tempPermission
      const h: SessionHeader | null | undefined = this.store.getSession(cur) ?? rt?.header
      if (!h?.parentSession) break
      cur = h.parentSession
    }
    return undefined
  }

  /** 会话当前实际生效权限：沿会话链取未中止活跃 run 的临时提权，否则项目基础权限（子会话跟随父链/项目） */
  sessionPermission(sessionId: string): PermissionMode {
    const temp = this.tempPermissionInChain(sessionId)
    if (temp) return temp
    const h = this.store.getSession(sessionId) ?? this.runtimes.get(sessionId)?.header
    const projectId = h?.projectId
    if (!projectId) return this.config.settings.permission.mode
    return this.permission(projectId)
  }

  sessionPermissionTemporary(sessionId: string): boolean {
    return this.tempPermissionInChain(sessionId) !== undefined
  }

  private broadcastSessionPermissions(projectId: string) {
    for (const [sid, rt] of [...this.runtimes]) {
      if (rt.header.projectId !== projectId) continue
      this.broadcast({
        type: 'session-permission', sessionId: sid, rootSessionId: this.rootSessionId(sid),
        mode: this.sessionPermission(sid), temporary: this.sessionPermissionTemporary(sid),
      })
    }
  }

  /** 项目基础权限切换（用户手动切或提权弹窗选择永久）：清除项目临时覆盖、持久化并广播 */
  setPermissionMode(projectId: string, mode: PermissionMode): void {
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('未知 project')
    PermissionMode.parse(mode)
    const from = this.permission(projectId)
    project.permission = mode
    this.store.putProject(project)
    for (const rt of this.runtimes.values()) {
      if (rt.header.projectId === projectId && rt.activeRun) rt.activeRun.tempPermission = undefined
    }
    const all = this.store.listSessions(projectId)
    const roots = all.filter((s) => !s.parentSession)
    if (roots.length) {
      this.commit(roots.map((lead) => ({ t: 'permission.change' as const, projectId, sessionId: lead.id, payload: { from, to: mode, by: 'user' as const } })))
    }
    this.broadcast({ type: 'permission', projectId, mode })
    this.broadcastSessionPermissions(projectId)
  }

  /** request_permission 获批后的落地：temporary 仅绑定当前活跃 run；permanent 写项目权限 */
  applyApprovedEscalation(sessionId: string, mode: PermissionMode, scope: 'temporary' | 'permanent'): void {
    const header = this.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    if (scope === 'permanent') {
      this.setPermissionMode(header.projectId, mode)
      return
    }
    const rootId = this.rootSessionId(sessionId)
    const rootRt = this.runtimes.get(rootId)
    const ownRt = this.runtimes.get(sessionId) ?? this.runtime(sessionId)
    const targetActive = (rootRt?.activeRun && !rootRt.activeRun.soft && !rootRt.activeRun.abort.signal.aborted)
      ? rootRt.activeRun
      : ownRt.activeRun
    if (!targetActive || targetActive.soft || targetActive.abort.signal.aborted) throw new Error('本轮对话已结束，无法应用本轮临时提权')
    targetActive.tempPermission = mode
    this.broadcastSessionPermissions(header.projectId)
  }

  profileFor(sessionId: string): WorkProfile {
    const rt = this.runtime(sessionId)
    return this.config.profile(rt.header.profileId) ?? DEFAULT_PROFILE
  }

  /** 解析会话当前应使用的模型（Provider + 模型条目覆盖）：显式参数 > 会话已记录模型 > 最近 run 模型 > 首个 Provider 默认模型 */
  resolveSessionProvider(sessionId: string, opts: { providerIdOverride?: string; modelOverride?: string; thinkingOverride?: ThinkingLevel } = {}): ProviderProfile | null {
    const rt = this.runtime(sessionId)
    const header = this.store.getSession(sessionId) ?? rt.header
    const explicitPid = String(opts.providerIdOverride ?? '').trim()
    if (explicitPid && !this.config.provider(explicitPid)) throw new Error(`未知模型服务 ${explicitPid}`)
    const pid = explicitPid || header.modelProviderId || rt.lastProvider?.id || ''
    const base = (pid ? this.config.provider(pid) : null) ?? this.config.providers[0] ?? null
    if (!base) return null
    const explicitModel = String(opts.modelOverride ?? '').trim()
    const modelName = explicitModel
      || (header.modelProviderId === base.id ? header.modelName : undefined)
      || (rt.lastProvider?.id === base.id ? rt.lastProvider.model : undefined)
      || undefined
    const resolved = resolveProviderModel(base, modelName)
    return opts.thinkingOverride ? { ...resolved, thinking: opts.thinkingOverride } : resolved
  }

  /** 记录会话最近一次解析出的模型（写会话头并广播元信息，供跨轮/重开/子代理继承保持一致） */
  recordSessionModel(sessionId: string, providerId: string, modelName: string) {
    const h = this.store.getSession(sessionId)
    if (!h) return
    if (h.modelProviderId === providerId && h.modelName === modelName) return
    h.modelProviderId = providerId
    h.modelName = modelName
    this.store.putSession(h)
    const rt = this.runtimes.get(sessionId)
    if (rt) rt.header = h
    this.broadcast({ type: 'session', sessionId, modelProviderId: providerId, modelName })
  }

  setSessionModelSelection(sessionId: string, providerId: string, modelName?: string): SessionHeader {
    const base = this.config.provider(providerId)
    if (!base) throw new Error(`未知模型服务 ${providerId}`)
    const resolved = resolveProviderModel(base, modelName)
    this.recordSessionModel(sessionId, resolved.id, resolved.model)
    const rt = this.runtime(sessionId)
    rt.lastProvider = resolved
    rt.header = this.store.getSession(sessionId) ?? rt.header
    return rt.header
  }

  // ---------- 计划模式与结构化提问（事件溯源 + 内存 waiter） ----------
  planModeEffective(sessionId: string): boolean {
    if (!this.interactive) return false
    const header = this.store.getSession(sessionId)
    if (!header || header.parentSession) return false
    return this.projection(sessionId).planMode
  }

  /** 本轮开始时处于计划模式的执行，在批准计划 / 中止对话 / 本轮结束前禁止用户手动取消 */
  planModeLocked(sessionId: string): boolean {
    if (!this.interactive) return false
    const header = this.store.getSession(sessionId)
    if (!header || header.parentSession) return false
    const active = this.runtimes.get(sessionId)?.activeRun
    if (!active || !active.planModeAtStart) return false
    if (active.soft || active.abort.signal.aborted) return false
    return this.planModeEffective(sessionId)
  }

  broadcastRun(sessionId: string, runId: string | null, status: 'running' | 'idle' | 'waiting-approval'): void {
    this.broadcast({
      type: 'run', sessionId, runId, status,
      planModeLocked: this.planModeLocked(sessionId),
      permission: this.sessionPermission(sessionId),
      permissionTemporary: this.sessionPermissionTemporary(sessionId),
    })
  }

  private planHostTool(): HostTool {
    const def = this.builtin.get('present_plan')!
    return {
      name: def.name, description: def.description,
      jsonSchema: zodToJsonSchema(def.params as any, { target: 'openApi3' }),
      readonly: def.readonly, version: def.version, def,
    }
  }

  private permissionHostTool(): HostTool {
    const def = this.builtin.get('request_permission')!
    return {
      name: def.name, description: def.description,
      jsonSchema: zodToJsonSchema(def.params as any, { target: 'openApi3' }),
      readonly: def.readonly, version: def.version, def,
    }
  }

  private questionHostTool(): HostTool {
    const def = this.builtin.get('ask_user_question')!
    return {
      name: def.name, description: def.description,
      jsonSchema: zodToJsonSchema(def.params as any, { target: 'openApi3' }),
      readonly: def.readonly, version: def.version, def,
    }
  }

  setPlanMode(sessionId: string, enabled: boolean, reason: 'user' | 'approved' | 'slash' = 'user'): { ok: true; planMode: boolean } {
    const header = this.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    if (!enabled && reason !== 'approved' && this.planModeLocked(sessionId)) {
      throw new Error('计划模式已在本轮执行中锁定：请批准计划、中止当前对话或等待本轮结束后再关闭')
    }
    if (enabled) {
      if (!this.interactive) throw new Error('非交互模式不支持计划模式')
      if (header.parentSession) throw new Error('子会话不支持计划模式')
      if (header.retiredAt) throw new Error('会话已归档，请先恢复会话')
    }
    const rt = this.runtime(sessionId)
    const proj = this.projection(sessionId)
    const events: NewEvent[] = []
    let cancelPlanId: string | null = null
    if (!enabled && proj.pendingPlan && rt.planWaiters.has(proj.pendingPlan.planId)) {
      cancelPlanId = proj.pendingPlan.planId
      events.push({
        t: 'plan.decided', projectId: header.projectId, sessionId, runId: rt.activeRun?.runId ?? null,
        payload: { planId: cancelPlanId, decision: 'reject', feedback: '用户手动关闭了计划模式', by: 'user' },
      })
    }
    if (proj.planMode !== enabled || events.length) {
      events.push({ t: 'session.plan_mode', projectId: header.projectId, sessionId, runId: null, payload: { enabled, reason } })
      this.commit(events)
    }
    if (cancelPlanId) {
      const w = rt.planWaiters.get(cancelPlanId)
      rt.planWaiters.delete(cancelPlanId)
      try { w?.({ decision: 'reject', feedback: '用户手动关闭了计划模式' }) } catch { /* ignore */ }
      if (rt.activeRun && rt.planWaiters.size === 0 && rt.approvalWaiters.size === 0) {
        rt.activeRun.status = 'running'
        this.broadcastRun(sessionId, rt.activeRun.runId, 'running')
      }
    }
    this.broadcastRun(sessionId, rt.activeRun?.runId ?? null, rt.activeRun?.status ?? 'idle')
    return { ok: true, planMode: enabled }
  }

  presentPlanInteractive(sessionId: string, callId: string, plan: string, signal: AbortSignal): Promise<{ decision: 'approve' | 'reject'; feedback?: string }> {
    if (!this.planModeEffective(sessionId)) throw new Error('计划模式未开启，present_plan 不可用；请直接输出文本计划或先确认工作模式')
    const rt = this.runtime(sessionId)
    const active = rt.activeRun
    const planId = newId('pp')
    this.commit([{ t: 'plan.presented', projectId: rt.header.projectId, sessionId, runId: active?.runId ?? null, payload: { planId, callId, plan } }])
    if (active) {
      active.status = 'waiting-approval'
      this.broadcastRun(sessionId, active.runId, 'waiting-approval')
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (r: { decision: 'approve' | 'reject'; feedback?: string }) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        rt.planWaiters.delete(planId)
        if (active && !active.abort.signal.aborted && rt.planWaiters.size === 0 && rt.approvalWaiters.size === 0) {
          active.status = 'running'
          this.broadcastRun(sessionId, active.runId, 'running')
        }
        resolve(r)
      }
      const onAbort = () => finish({ decision: 'reject', feedback: '运行被中断，本次计划呈递未获批准' })
      rt.planWaiters.set(planId, finish)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
  }

  decidePlan(planId: string, decision: 'approve' | 'reject', feedback?: string): { ok: boolean; error?: string; planMode?: boolean } {
    for (const [sessionId, rt] of [...this.runtimes]) {
      const proj = this.projection(sessionId)
      if (proj.pendingPlan?.planId !== planId) continue
      const waiter = rt.planWaiters.get(planId)
      const fb = feedback?.trim() || undefined
      if (!waiter) {
        this.commit([{
          t: 'plan.decided', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null,
          payload: { planId, decision: 'reject', feedback: '计划呈递已失效', by: 'user' },
        }])
        return { ok: false, error: '该计划呈递已失效，未执行' }
      }
      const evs: NewEvent[] = [{
        t: 'plan.decided', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null,
        payload: { planId, decision, ...(fb ? { feedback: fb } : {}), by: 'user' },
      }]
      if (decision === 'approve') {
        evs.push({
          t: 'session.plan_mode', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null,
          payload: { enabled: false, reason: 'approved' },
        })
      }
      // 先落盘并更新增量投影，再唤醒工具执行，保证同轮下一次工具调用立即看到新 planMode
      this.commit(evs)
      rt.planWaiters.delete(planId)
      this.broadcastRun(sessionId, rt.activeRun?.runId ?? null, rt.activeRun?.status ?? 'running')
      waiter({ decision, ...(fb ? { feedback: fb } : {}) })
      return { ok: true, planMode: this.planModeEffective(sessionId) }
    }
    return { ok: false, error: '无此待审计划' }
  }

  askQuestionInteractive(sessionId: string, callId: string, questions: QuestionItem[], signal: AbortSignal): Promise<{ outcome: 'answered' | 'dismissed'; answers?: Record<string, string> }> {
    if (!this.interactive) throw new Error('非交互模式不支持 ask_user_question，请自行决策并继续')
    const rt = this.runtime(sessionId)
    if (rt.header.parentSession) throw new Error('子会话不支持 ask_user_question，请自行决策并在最终文本中汇报')
    const questionId = newId('qst')
    this.commit([{ t: 'question.presented', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null, payload: { questionId, callId, questions } }])
    if (rt.activeRun) {
      rt.activeRun.status = 'waiting-approval'
      this.broadcastRun(sessionId, rt.activeRun.runId, 'waiting-approval')
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (r: { outcome: 'answered' | 'dismissed'; answers?: Record<string, string> }) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        rt.questionWaiters.delete(questionId)
        if (rt.activeRun && !rt.activeRun.abort.signal.aborted && rt.planWaiters.size === 0 && rt.questionWaiters.size === 0 && rt.approvalWaiters.size === 0) {
          rt.activeRun.status = 'running'
          this.broadcastRun(sessionId, rt.activeRun.runId, 'running')
        }
        resolve(r)
      }
      const onAbort = () => finish({ outcome: 'dismissed', answers: {} })
      rt.questionWaiters.set(questionId, finish)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
  }

  decideQuestion(questionId: string, outcome: 'answered' | 'dismissed', answers?: Record<string, string>): { ok: boolean; error?: string } {
    for (const [sessionId, rt] of [...this.runtimes]) {
      const proj = this.projection(sessionId)
      if (proj.pendingQuestion?.questionId !== questionId) continue
      const waiter = rt.questionWaiters.get(questionId)
      if (!waiter) return { ok: false, error: '该提问已失效' }
      this.commit([{
        t: 'question.decided', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null,
        payload: { questionId, outcome, ...(answers ? { answers } : {}), by: 'user' },
      }])
      rt.questionWaiters.delete(questionId)
      waiter({ outcome, ...(answers ? { answers } : {}) })
      return { ok: true }
    }
    return { ok: false, error: '无此待答问题' }
  }

  private cancelPendingInteractions(rt: Runtime) {
    const planEntries = [...rt.planWaiters.entries()]
    rt.planWaiters.clear()
    for (const [, w] of planEntries) { try { w({ decision: 'reject', feedback: '运行已中断或会话已关闭' }) } catch { /* ignore */ } }
    const qEntries = [...rt.questionWaiters.entries()]
    rt.questionWaiters.clear()
    for (const [, w] of qEntries) { try { w({ outcome: 'dismissed', answers: {} }) } catch { /* ignore */ } }
  }

  /**
   * 会话工作区边界：worktree 隔离会话只允许自己的 worktree 路径（主工作区视为外部，
   * 防止子代理/分叉绕过隔离直接改主仓库）；普通会话 = 项目根（缺省 cwd）。
   */
  workspaceRootsFor(sessionId: string): string[] {
    const header = this.store.getSession(sessionId) ?? this.runtime(sessionId).header
    if (header.worktree?.path) return [path.resolve(header.worktree.path)]
    return [this.store.getProject(header.projectId)?.path ?? header.cwd]
  }

  // ---------- 工具注册 ----------
  buildToolList(sessionId: string): HostTool[] {
    const profile = this.profileFor(sessionId)
    const rt = this.runtime(sessionId)
    const out: HostTool[] = []
    for (const name of profile.tools) {
      if (name === 'present_plan' || name === 'request_permission') continue // 由 Host 按模式动态注入
      if (name === 'ask_user_question' && (!this.interactive || rt.header.parentSession)) continue
      const def = this.builtin.get(name)
      if (!def) continue
      out.push({
        name, description: def.description,
        jsonSchema: zodToJsonSchema(def.params as any, { target: 'openApi3' }),
        readonly: def.readonly, version: def.version, def,
      })
    }
    const used = new Set(out.map((t) => t.name))
    for (const { pluginId, meta } of this.supervisor.readyTools()) {
      const baseName = `${pluginId}_${meta.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
      // 插件工具同样受工作模式 tools 白名单约束（支持 '*' 全放行）
      const allowed = profile.tools.includes('*') || profile.tools.includes(baseName)
      if (!allowed) continue
      let name = baseName
      for (let n = 2; used.has(name); n++) name = `${baseName.slice(0, 60)}_${n}`
      used.add(name)
      const schemaHash = createHash('sha256').update(JSON.stringify(meta.parameters ?? {})).digest('hex').slice(0, 8)
      out.push({
        name, description: meta.description, jsonSchema: meta.parameters,
        readonly: meta.readonly, version: `${meta.version ?? '1'}:${schemaHash}`,
        plugin: { id: pluginId, tool: meta.name, resourceKeys: meta.resourceKeys, destructive: this.supervisor.defaultDestructive(meta) },
      })
    }
    // MCP 工具：mcp_<serverId>_<tool>，同样受工作模式 tools 白名单约束（支持 '*'）
    for (const { serverId, tool } of this.mcp.readyTools()) {
      const baseName = `mcp_${serverId}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
      if (!(profile.tools.includes('*') || profile.tools.includes(baseName))) continue
      let name = baseName
      for (let n = 2; used.has(name); n++) name = `${baseName.slice(0, 60)}_${n}`
      used.add(name)
      const ann = tool.annotations ?? {}
      const readonly = ann.readOnlyHint === true
      const destructive = ann.destructiveHint === true || !readonly
      const schemaHash = createHash('sha256').update(JSON.stringify(tool.inputSchema ?? {})).digest('hex').slice(0, 8)
      out.push({
        name, description: tool.description || `MCP tool ${tool.name} on ${serverId}`,
        jsonSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        readonly, version: `1:${schemaHash}`,
        mcp: { serverId, tool: tool.name, destructive },
      })
    }
    if (this.planModeEffective(sessionId) && !out.some((t) => t.name === 'present_plan')) out.push(this.planHostTool())
    if (this.planModeEffective(sessionId) && this.interactive && !rt.header.parentSession && !out.some((t) => t.name === 'ask_user_question')) out.push(this.questionHostTool())
    if (this.interactive && !out.some((t) => t.name === 'request_permission')) out.push(this.permissionHostTool())
    return out
  }

  hostTools(sessionId: string): HostTool[] {
    const rt = this.runtime(sessionId)
    // run 期间钉住工具集：一旦本轮含 present_plan，整轮不撤回（用户无法中途关掉计划模式；获批后由 policyFor 给明确提示）
    const base = (rt.activeRun && rt.pinnedTools) ? rt.pinnedTools : this.buildToolList(sessionId)
    let out = base
    if (this.planModeEffective(sessionId) && !base.some((t) => t.name === 'present_plan')) out = [...out, this.planHostTool()]
    if (this.planModeEffective(sessionId) && this.interactive && !rt.header.parentSession && !out.some((t) => t.name === 'ask_user_question')) out = [...out, this.questionHostTool()]
    if (this.interactive && !out.some((t) => t.name === 'request_permission')) out = [...out, this.permissionHostTool()]
    return out
  }

  chatTools(sessionId: string): ChatTool[] {
    return this.hostTools(sessionId).map((t) => ({
      type: 'function', function: { name: t.name, description: t.description, parameters: t.jsonSchema },
    }))
  }

  // ---------- 模块委托（公开 API 保持不变） ----------
  makeToolContext(sessionId: string, signal: AbortSignal, deadlineMs: number, metaSink: FileOpMeta[], opts: Parameters<ToolExecutor['makeToolContext']>[4] = {}): ToolContext {
    return this.toolExecutor.makeToolContext(sessionId, signal, deadlineMs, metaSink, opts)
  }
  executeToolCalls(sessionId: string, runId: string, toolCalls: any[], active: ActiveRun) {
    return this.toolExecutor.executeToolCalls(sessionId, runId, toolCalls, active)
  }
  synthesizeAborted(sessionId: string, runId: string, items: PlanItem[], error: string) {
    this.toolExecutor.synthesizeAborted(sessionId, runId, items, error)
  }
  previewFor(tool: string, argv: any, ctx: ToolContext): string | undefined {
    return this.toolExecutor.previewFor(tool, argv, ctx)
  }
  waitApproval(sessionId: string, approvalId: string, items: PlanItem[], reasons: string[], active: ActiveRun, opts?: Parameters<ApprovalGate['waitApproval']>[5]): Promise<ApprovalDecisionInternal> {
    return this.approvalGate.waitApproval(sessionId, approvalId, items, reasons, active, opts)
  }
  decideApproval(approvalId: string, decision: 'approve' | 'reject', modifiedPlan?: PlanItem[], remember = false, by: ApprovalDecisionInternal['by'] = 'user', feedback?: string, opts?: Parameters<ApprovalGate['decideApproval']>[6]): { ok: boolean; error?: string } {
    return this.approvalGate.decideApproval(approvalId, decision, modifiedPlan, remember, by, feedback, opts)
  }
  startRun(sessionId: string, text: string, opts: { source?: Injection['source']; causationId?: string; from?: string; providerIdOverride?: string; modelOverride?: string; thinkingOverride?: ThinkingLevel; attachments?: UserAttachment[]; contextRefs?: string[]; queueDeleteIds?: string[]; resume?: boolean } = {}): string {
    return this.runLoop.startRun(sessionId, text, opts)
  }

  /** 无损续跑：不追加新用户消息，直接基于已有上下文继续主循环（避免重发原任务提示导致重做或触发历史折叠） */
  continueSession(sessionId: string): { ok: true; runId: string } {
    const s = this.store.getSession(sessionId)
    if (!s) throw new Error('未知 session')
    if (s.retiredAt) throw new Error('会话已归档，请先恢复会话')
    const rt = this.runtime(sessionId)
    if (rt.activeRun) throw new Error('会话正在运行，请稍候')
    const hasMsg = this.store.sessionEvents(sessionId).some((e) => e.t === 'user.msg' || e.t === 'llm.response' || e.t === 'tool.finished')
    if (!hasMsg) throw new Error('当前会话还没有可继续的对话上下文')
    rt.queueHold = false
    const runId = this.startRun(sessionId, '', { resume: true })
    return { ok: true, runId }
  }

  /** sudo 命令意图/风险异步解读：优先审核模型，未配置则当前会话模型；失败自动回退当前模型。不阻塞弹窗与密码输入。 */
  requestSudoInsight(sessionId: string, approvalId: string, opts: { command?: string; active?: ActiveRun | null; force?: boolean } = {}): void {
    if (this.sudoInsightInFlight.has(approvalId)) return
    const item = this.projection(sessionId).pendingApprovals.find((a) => a.approvalId === approvalId)
    const command = String(opts.command ?? (item?.items?.[0] as any)?.argv?.command ?? '').trim()
    if (!command) return
    const rt = this.runtime(sessionId)
    const projectId = rt.header.projectId
    let runId: string | null = opts.active?.runId ?? null
    const allEv = this.store.sessionEvents(sessionId)
    if (!runId) {
      for (let i = allEv.length - 1; i >= 0; i--) {
        const e = allEv[i]
        if (e.t === 'approval.requested' && (e.payload as any).approvalId === approvalId) { runId = e.runId; break }
      }
    }
    const emitInsight = (insight: ApprovalInsight) => {
      if (this.closed) return
      if (!this.projection(sessionId).pendingApprovals.some((a) => a.approvalId === approvalId)) return
      this.commit([{ t: 'approval.explained', projectId, sessionId, runId, payload: { approvalId, insight } }])
      this.broadcastPendingApprovals()
    }

    let reviewerProv: ProviderProfile | null = null
    const reviewerPid = this.config.settings.approval.reviewerProviderId || ''
    if (reviewerPid) { try { reviewerProv = this.config.resolveModelProvider(reviewerPid) } catch { reviewerProv = null } }
    const sessionProv = opts.active?.provider ?? this.resolveSessionProvider(sessionId)
    const candidates = pickInsightProviders(reviewerProv, sessionProv)
    if (!candidates.length) {
      emitInsight({ intent: '', riskLevel: 'low', error: '未配置可用模型' })
      return
    }
    const cacheKey = `${candidates.map((c) => `${c.provider.id}:${c.provider.model}`).join('|')}::${rt.header.cwd}::${command}`
    if (!opts.force && this.sudoInsightCache.has(cacheKey)) {
      emitInsight({ ...this.sudoInsightCache.get(cacheKey)! })
      return
    }
    this.sudoInsightInFlight.add(approvalId)
    let userGoal = ''
    for (let i = allEv.length - 1; i >= 0; i--) {
      const e = allEv[i]
      if (e.t === 'user.msg' && (e.payload as any).source === 'user' && String((e.payload as any).text || '').trim()) { userGoal = String((e.payload as any).text); break }
    }
    const prompt = buildSudoInsightPrompt({ command, cwd: rt.header.cwd, permission: this.sessionPermission(sessionId), userGoal })
    void (async () => {
      let lastErr = ''
      try {
        for (const c of candidates) {
          if (this.closed || opts.active?.abort.signal.aborted) return
          try {
            const rawText = await this.sudoInsightRunner(c.provider, prompt, opts.active?.abort.signal)
            const parsed = parseSudoInsight(rawText)
            const insight: ApprovalInsight = {
              intent: parsed.intent,
              riskLevel: parsed.riskLevel,
              ...(parsed.risk ? { risk: parsed.risk } : {}),
              model: c.provider.model,
              via: c.via,
            }
            if (this.sudoInsightCache.size >= 200) this.sudoInsightCache.delete(this.sudoInsightCache.keys().next().value!)
            this.sudoInsightCache.set(cacheKey, insight)
            emitInsight(insight)
            return
          } catch (e: any) {
            if (opts.active?.abort.signal.aborted || (e?.name === 'AbortError' && opts.active?.abort.signal.aborted)) return
            lastErr = String(e?.message ?? e).slice(0, 160)
          }
        }
        if (this.closed || opts.active?.abort.signal.aborted) return
        emitInsight({ intent: '', riskLevel: 'low', error: lastErr || '分析请求失败' })
      } finally {
        this.sudoInsightInFlight.delete(approvalId)
      }
    })()
  }

  /** 更新会话标题/名称并广播（自动生成标题使用；保留用户手动改名的空间） */
  renameSession(sessionId: string, name: string): boolean {
    if (this.closed) return false
    const header = this.store.getSession(sessionId)
    if (!header) return false
    const next = String(name ?? '').trim()
    if (header.name === next) return false
    header.name = next
    this.store.putSession(header)
    const rt = this.runtimes.get(sessionId)
    if (rt) rt.header = header
    this.broadcast({ type: 'session', sessionId, name: next })
    return true
  }
  drainInjections(sessionId: string, runId: string) { this.runLoop.drainInjections(sessionId, runId) }
  systemPromptFor(sessionId: string, profile: WorkProfile): string { return this.runLoop.systemPromptFor(sessionId, profile) }
  synthesizeUnfinished(sessionId: string, runId: string, outcome: 'aborted' | 'indeterminate', detail?: string) {
    this.runLoop.synthesizeUnfinished(sessionId, runId, outcome, detail)
  }
  treeSessions(rootId: string): SessionHeader[] { return this.agentTree.treeSessions(rootId) }
  subagentCreate(parentId: string, req: {
    description: string; prompt: string; name?: string; mode: 'fork' | 'spawn'; background: boolean
    profileId?: string; providerId?: string; model?: string; cwd?: string; isolation?: 'shared' | 'worktree'
  }): Promise<{ childId: string; name: string; isolation: 'shared' | 'worktree'; cwd: string; worktree?: SessionWorktree }> {
    return this.agentTree.subagentCreate(parentId, req)
  }
  effectiveDepth(sessionId: string): number { return this.agentTree.effectiveDepth(sessionId) }
  awaitSettled(childId: string, signal: AbortSignal): Promise<{ stopReason: string; finalText: string }> {
    return this.agentTree.awaitSettled(childId, signal)
  }
  onRunSettled(sessionId: string, runId: string, stopReason: string, finalText: string) {
    this.agentTree.onRunSettled(sessionId, runId, stopReason, finalText)
  }
  resolveAgent(fromSessionId: string, nameOrId: string): SessionHeader | null { return this.agentTree.resolveAgent(fromSessionId, nameOrId) }
  agentSend(fromSessionId: string, toNameOrId: string, text: string): Promise<{ messageId: string }> {
    return this.agentTree.agentSend(fromSessionId, toNameOrId, text)
  }
  agentList(sessionId: string, scope: 'children' | 'descendants') { return this.agentTree.agentList(sessionId, scope) }
  agentInspect(fromSessionId: string, agentKey: string, limit?: number) { return this.agentTree.agentInspect(fromSessionId, agentKey, limit) }
  agentWait(fromSessionId: string, agentKey: string, timeoutMs: number, signal: AbortSignal) { return this.agentTree.agentWait(fromSessionId, agentKey, timeoutMs, signal) }
  agentInterrupt(fromSessionId: string, agentKey: string, level: 'soft' | 'hard', message?: string) { return this.agentTree.agentInterrupt(fromSessionId, agentKey, level, message) }
  agentRetire(fromSessionId: string, agentKey: string, reason?: string) { return this.agentTree.agentRetire(fromSessionId, agentKey, reason) }
  isDescendant(s: SessionHeader, ancestorId: string): boolean { return this.agentTree.isDescendant(s, ancestorId) }
  retire(sessionId: string, reason: string) { this.agentTree.retire(sessionId, reason) }

  /** 更新会话工作模式（仅空闲非归档会话；下一次 run 生效） */
  updateSessionProfile(sessionId: string, profileId: string): SessionHeader {
    const profile = this.config.profile(profileId)
    if (!profile) throw new Error(`未知工作模式 ${profileId}`)
    const rt = this.runtime(sessionId)
    if (rt.activeRun) throw new Error('运行中无法切换工作模式')
    const header = this.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    if (header.retiredAt) throw new Error('会话已归档，请先恢复会话')
    header.profileId = profileId
    this.store.putSession(header)
    rt.header = header
    rt.pinnedTools = null
    rt.lastEnv = ''
    this.commit([{ t: 'session.config', projectId: header.projectId, sessionId, runId: null, payload: { profileId } }])
    this.broadcast({ type: 'session', sessionId, name: header.name, profileId })
    return header
  }

  /** 更新会话工作目录（monorepo 子包等场景；运行中禁止修改） */
  updateSessionCwd(sessionId: string, cwd: string): SessionHeader {
    const rt = this.runtime(sessionId)
    if (rt.activeRun) throw new Error('运行中无法修改工作目录')
    const project = this.store.getProject(rt.header.projectId)
    const abs = path.resolve(project?.path ?? rt.header.cwd, String(cwd ?? ''))
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`目录不存在: ${abs}`)
    const header = this.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    if (header.retiredAt) throw new Error('会话已归档，请先恢复会话')
    header.cwd = abs
    this.store.putSession(header)
    rt.header = header
    rt.lastEnv = ''
    this.commit([{ t: 'session.config', projectId: header.projectId, sessionId, runId: null, payload: { cwd: abs } }])
    this.broadcast({ type: 'session', sessionId, name: header.name, cwd: abs })
    return header
  }

  /** 删除项目：级联删除其全部会话/事件/队列/任务/用量/审批记忆（磁盘文件不受影响） */
  deleteProject(projectId: string): { ok: true; deletedSessions: string[] } {
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('未知 project')
    const deleted = new Set<string>()
    for (const s of this.store.listSessions(projectId)) {
      if (!s.parentSession) {
        try { for (const id of this.deleteSession(s.id)) deleted.add(id) } catch { /* ignore */ }
      }
    }
    for (const s of this.store.listSessions(projectId)) {
      try { for (const id of this.deleteSession(s.id)) deleted.add(id) } catch { /* ignore */ }
    }
    for (const q of this.store.queueList(projectId)) { try { this.store.queueRemove(q.id) } catch {} }
    this.store.deleteProject(projectId)
    return { ok: true, deletedSessions: [...deleted] }
  }

  /** 恢复已归档会话：清除 retiredAt，广播元信息并允许继续对话 */
  restoreSession(sessionId: string): SessionHeader {
    const header = this.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    header.retiredAt = null
    this.store.putSession(header)
    const rt = this.runtimes.get(sessionId)
    if (rt) rt.header = header
    this.broadcast({ type: 'session', sessionId, name: header.name, retiredAt: null })
    return header
  }

  /** 永久删除会话及其所有子孙会话、事件、journal、队列与授权 */
  deleteSession(sessionId: string): string[] {
    const root = this.store.getSession(sessionId)
    if (!root) throw new Error('未知 session')
    const all = this.store.listSessions(root.projectId)
    const ids: string[] = []
    const walk = (id: string) => {
      if (ids.includes(id)) return
      ids.push(id)
      for (const s of all) if (s.parentSession === id) walk(s.id)
    }
    walk(sessionId)

    // 先打墓碑，阻止运行中回调再写入孤儿事件
    for (const id of ids) this.deletedSessions.add(id)
    for (const id of ids) {
      const rt = this.runtimes.get(id)
      if (rt?.activeRun) {
        try { rt.activeRun.abort.abort() } catch {}
        this.cancelPendingInteractions(rt)
        rt.activeRun = null
      }
      const waiters = this.settleWaiters.get(id)
      if (waiters?.length) {
        this.settleWaiters.delete(id)
        for (const w of waiters) { try { w({ runId: '', stopReason: 'aborted', finalText: '会话已删除' }) } catch {} }
      }
      for (const finish of [...(rt?.approvalWaiters.values() ?? [])]) { try { finish({ decision: 'reject', by: 'user' }) } catch {} }
      this.runtimes.delete(id)
      this.sessionApprovalRules.delete(id)
    }
    this.broadcastPendingApprovals()
    // 永久删除：移除关联 worktree 目录（git worktree remove --force），**保留分支** aganto/<id> 供用户查看/合并
    const worktrees = ids.map((id) => this.store.getSession(id)?.worktree).filter((w): w is SessionWorktree => !!w)
    this.store.deleteSessions(ids)
    for (const wt of worktrees) { try { removeWorktree(wt) } catch { /* 清理失败不阻塞删除 */ } }
    try { this.store.gcBlobs() } catch { /* 尽力回收该会话独占 blob（24h 保护在途上传） */ }
    for (const id of ids) this.broadcast({ type: 'session', sessionId: id, deleted: true })
    this.broadcastQueue(root.projectId)
    return ids
  }

  // ---------- 队列与运行入口 ----------
  enqueueOrStart(sessionId: string, text: string, mode: 'queue' | 'insert' | 'abort-insert', providerIdOverride?: string, attachmentsIn?: UserAttachment[], contextRefs?: string[], modelOverride?: string, thinkingOverride?: ThinkingLevel): { runId?: string; queued?: QueueItem } {
    const rt = this.runtime(sessionId)
    if (rt.header.retiredAt || this.store.getSession(sessionId)?.retiredAt) throw new Error('会话已归档，请先恢复会话')
    const attachments = this.runLoop.prepareAttachments(attachmentsIn)
    const cleanRefs = contextRefs?.length ? contextRefs.slice(0, 20) : undefined
    if (providerIdOverride || modelOverride || thinkingOverride) {
      const resolved = this.resolveSessionProvider(sessionId, { providerIdOverride, modelOverride, thinkingOverride })
      if (resolved && (providerIdOverride || modelOverride)) {
        this.recordSessionModel(sessionId, resolved.id, resolved.model)
        rt.header = this.store.getSession(sessionId) ?? rt.header
      }
    }
    const modelFields = {
      ...(providerIdOverride ? { providerIdOverride } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      ...(thinkingOverride ? { thinkingOverride } : {}),
    }
    if (mode === 'abort-insert' && rt.activeRun) {
      const item: QueueItem = {
        id: newId('q'), projectId: rt.header.projectId, sessionId, text, mode: 'abort-insert', createdAt: Date.now(),
        ...(attachments?.length ? { attachments } : {}),
        ...modelFields,
        ...(cleanRefs ? { contextRefs: cleanRefs } : {}),
      }
      this.store.queuePush(item)
      this.broadcastQueue(rt.header.projectId)
      this.interrupt(sessionId, 'hard', { tree: false })
      rt.queueHold = false
      return { queued: item }
    }
    if (rt.activeRun) {
      const item: QueueItem = {
        id: newId('q'), projectId: rt.header.projectId, sessionId, text, mode: mode === 'insert' ? 'insert' : 'queue', createdAt: Date.now(),
        ...(attachments?.length ? { attachments } : {}),
        ...modelFields,
        ...(cleanRefs ? { contextRefs: cleanRefs } : {}),
      }
      this.store.queuePush(item)
      this.broadcast({ type: 'queue', projectId: rt.header.projectId, items: this.store.queueList(rt.header.projectId) })
      return { queued: item }
    }
    rt.queueHold = false
    const runId = this.startRun(sessionId, text, { providerIdOverride, modelOverride, thinkingOverride, attachments, contextRefs: cleanRefs })
    return { runId }
  }

  broadcastQueue(projectId: string) {
    this.broadcast({ type: 'queue', projectId, items: this.store.queueList(projectId) })
  }

  /** 将队列中的消息立即发送：空闲则直接启动（同一事务出队）；运行中则转为当前步骤结束后插入 */
  sendQueueNow(id: string): { runId?: string; queued?: QueueItem } {
    const item = this.store.queueGet(id)
    if (!item) throw new Error('无此队列项')
    const rt = this.runtime(item.sessionId)
    if (rt.activeRun) {
      this.store.queueSetMode(id, 'insert', item.providerIdOverride)
      this.broadcastQueue(item.projectId)
      return { queued: { ...item, mode: 'insert' } }
    }
    rt.queueHold = false
    const runId = this.startRun(item.sessionId, item.text, {
      providerIdOverride: item.providerIdOverride,
      modelOverride: item.modelOverride,
      thinkingOverride: item.thinkingOverride,
      attachments: item.attachments,
      contextRefs: item.contextRefs,
      queueDeleteIds: [id],
    })
    this.broadcastQueue(item.projectId)
    return { runId }
  }

  /** 队列暂停（硬停）后由用户显式恢复 */
  resumeQueue(sessionId: string): { ok: boolean } {
    const rt = this.runtime(sessionId)
    rt.queueHold = false
    this.drainQueue(sessionId)
    return { ok: true }
  }

  drainQueue(sessionId: string) {
    if (this.closed || this.deletedSessions.has(sessionId)) return
    const rt = this.runtime(sessionId)
    if (rt.activeRun || rt.header.retiredAt || rt.queueHold) return
    const all = this.store.queueList(rt.header.projectId).filter((q) => q.sessionId === sessionId)
    // 优先级：abort-insert > 未消费注入（结算/消息）> 用户 queue/insert 队列
    const abortInsert = all.find((q) => q.mode === 'abort-insert')
    if (abortInsert) {
      try {
        this.startRun(sessionId, abortInsert.text, {
          providerIdOverride: abortInsert.providerIdOverride,
          modelOverride: abortInsert.modelOverride,
          thinkingOverride: abortInsert.thinkingOverride,
          attachments: abortInsert.attachments,
          contextRefs: abortInsert.contextRefs,
          queueDeleteIds: [abortInsert.id],
        })
        this.broadcastQueue(rt.header.projectId)
      } catch (e) { console.error('drainQueue abort-insert failed', e) }
      return
    }
    if (rt.injections.length) {
      const inj = rt.injections[0]
      try {
        this.startRun(sessionId, inj.text, { source: inj.source, causationId: inj.causationId, from: inj.from })
        rt.injections.shift()
      } catch (e) { console.error('drainQueue injection failed', e) }
      return
    }
    const items = all.filter((q) => q.mode === 'queue' || q.mode === 'insert')
    if (items.length) {
      const next = items[0]
      try {
        this.startRun(sessionId, next.text, {
          providerIdOverride: next.providerIdOverride,
          modelOverride: next.modelOverride,
          thinkingOverride: next.thinkingOverride,
          attachments: next.attachments,
          contextRefs: next.contextRefs,
          queueDeleteIds: [next.id],
        })
        this.broadcastQueue(rt.header.projectId)
      } catch (e) { console.error('drainQueue failed', e) }
    }
  }

  // ---------- 中断 ----------
  /** 中断会话；默认沿会话树传播到所有后代（后台子代理随父级停止） */
  interrupt(sessionId: string, level: 'soft' | 'hard', opts: { tree?: boolean } = {}): { ok: boolean } {
    const targets = opts.tree === false ? [sessionId] : this.descendantSessionIds(sessionId)
    for (const sid of targets) {
      const rt = this.runtimes.get(sid)
      const active = rt?.activeRun
      if (!rt || !active) {
        if (rt && level === 'hard') rt.queueHold = true
        continue
      }
      if (level === 'soft') {
        active.stopIntent = 'soft'
        active.soft = true
        // 待审与交互提问立即结束（按拒绝处理，由 toolexecutor 标记未执行）
        for (const finish of [...rt.approvalWaiters.values()]) finish({ decision: 'reject', by: 'user' })
        this.cancelPendingInteractions(rt)
      } else {
        active.stopIntent = 'hard'
        rt.queueHold = true
        active.abort.abort()
        for (const finish of [...rt.approvalWaiters.values()]) finish({ decision: 'reject', by: 'user' })
        this.cancelPendingInteractions(rt)
      }
      active.status = 'running'
      this.broadcastRun(sid, active.runId, 'running')
    }
    this.broadcastPendingApprovals()
    return { ok: true }
  }

  private descendantSessionIds(sessionId: string): string[] {
    const header = this.store.getSession(sessionId)
    if (!header) return [sessionId]
    const all = this.store.listSessions(header.projectId)
    const out: string[] = [sessionId]
    const walk = (id: string) => {
      for (const s of all) if (s.parentSession === id && !out.includes(s.id)) { out.push(s.id); walk(s.id) }
    }
    walk(sessionId)
    return out
  }

  /** 投递：空闲即启动；运行中或队列暂停时进入注入队列（不自动拉起新 run） */
  deliver(sessionId: string, text: string, source: Injection['source'], from?: string, causationId?: string) {
    const rt = this.runtime(sessionId)
    if (rt.header.retiredAt) throw new Error('会话已归档，请先恢复会话')
    if (rt.activeRun || rt.queueHold) {
      rt.injections.push({ text, source, from, causationId })
    } else {
      this.startRun(sessionId, text, { source, from, causationId })
    }
  }

  // ---------- 分叉 ----------
  fork(sessionId: string, fromSeq: number, opts: { isolation?: 'shared' | 'worktree' } = {}): { newSessionId: string; isolation: 'shared' | 'worktree'; worktreePath?: string; branch?: string } {
    const src = this.store.getSession(sessionId)!
    const all = this.store.sessionEvents(sessionId).filter((e) => e.seq <= fromSeq)
    // 只复制到最后一个完整 run 的边界：绝不把半截审批/未完成 tool 复制到新分支
    const events = seedEvents(all)
    const newSessionId = newId('s')
    const branchId = newId('br')
    // 可选 worktree 隔离：git 仓库请求 worktree 时建独立目录+分支；不可用则降级 shared（调用方据返回值提示）
    let isolation: 'shared' | 'worktree' = 'shared'
    let worktree: SessionWorktree | undefined
    let cwd = src.cwd
    if (opts.isolation === 'worktree') {
      const wt = createWorktree(this.dataDir, newSessionId, src.worktree?.repoRoot ?? src.cwd)
      if (wt.ok) { isolation = 'worktree'; worktree = wt.worktree; cwd = worktree.path }
    }
    const baseName = isUntitledSessionName(src.name) ? '会话' : (src.name.split('/').pop() || '会话').split('-fork-')[0]
    const shortBr = branchId.replace(/^br_/, '').slice(0, 4)
    const { worktree: _oldWorktree, ...srcRest } = src
    const header: SessionHeader = {
      ...srcRest, id: newSessionId, parentSession: null, origin: 'fork', delegationDepth: 0,
      isSeeded: true, name: `${baseName}-fork-${shortBr}`, branchId, createdAt: Date.now(), retiredAt: null,
      cwd, isolation, ...(worktree ? { worktree } : {}),
    }
    this.store.putSession(header)
    const copies: NewEvent[] = events.map((e) => {
      let payload: any = e.payload
      // 复制来的 llm.response 不计入分支用量；message.accepted 的 to 改写到新会话
      if (e.t === 'llm.response') payload = { ...payload, usage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 } }
      if (e.t === 'message.accepted') payload = { ...payload, to: newSessionId }
      return { t: e.t, projectId: src.projectId, sessionId: newSessionId, runId: e.runId, branchId, payload, causationId: `fork:${e.seq}` } as NewEvent
    })
    copies.push({
      t: 'session.fork', projectId: src.projectId, sessionId: newSessionId, branchId,
      payload: {
        fromSeq, newBranchId: branchId, fromSessionId: sessionId, isolation,
        ...(worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch } : {}),
      },
    })
    this.commit(copies)
    return { newSessionId, isolation, ...(worktree ? { worktreePath: worktree.path, branch: worktree.branch } : {}) }
  }

  /** 摘要式上下文压缩：把最后一条用户消息之前的旧历史折叠为 ctx.compact 事件（自动/手动共用） */
  async compactSession(sessionId: string, opts: {
    trigger?: 'auto' | 'manual'; runId?: string | null; messages?: any[]; provider?: any; signal?: AbortSignal; instructions?: string
  } = {}): Promise<{ ok: true; seq: number; summary: string; fromSeq: number; toSeq: number; model: string; usage: any }> {
    const rt = this.runtime(sessionId)
    const profile = this.profileFor(sessionId)
    const provider = opts.provider ?? rt.activeRun?.provider ?? rt.lastProvider ?? this.resolveSessionProvider(sessionId)
    if (!provider) throw new Error('未配置 provider：无法生成上下文摘要')
    let msgs = opts.messages
    if (!msgs) {
      const events = this.store.sessionEvents(sessionId)
      const rendered = renderContext(events, {
        systemPrompt: this.systemPromptFor(sessionId, profile),
        capability: {
          thinking: provider.thinking !== 'off', reasoningPassback: provider.reasoningPassback,
          supportsTools: provider.supportsTools, vision: provider.vision,
        },
        toolVersions: Object.fromEntries((rt.pinnedTools ?? this.buildToolList(sessionId)).map((t) => [t.name, t.version])),
        modelParams: { model: provider.model, ...profile.params, thinking: provider.thinking },
      })
      msgs = rendered.anchored as any[]
    }
    // 保留最新真实用户请求（及其之后的工具/助手消息），压缩之前的历史
    const lastUserIdx = lastPrimaryUserIndex(msgs)
    let old = lastUserIdx > 1 ? msgs.slice(1, lastUserIdx) : msgs.slice(1, Math.max(1, msgs.length - 1))
    old = old.filter((m: any) => typeof m?._seq === 'number' && m._seq > 0)
    if (!old.length) throw new Error('没有可压缩的早期历史')
    if (old.length === 1 && String(old[0].content ?? '').startsWith('[上下文摘要')) throw new Error('没有可压缩的早期历史（已只剩摘要）')
    const res = await summarizeMessages(this, provider, old, { signal: opts.signal, instructions: opts.instructions })
    const fromSeq = Math.min(...old.map((m: any) => m._seq))
    const toSeq = Math.max(...old.map((m: any) => m._seq))
    const committed = this.commit([{
      t: 'ctx.compact', projectId: rt.header.projectId, sessionId, runId: opts.runId ?? null,
      payload: { summary: res.summary, fromSeq, toSeq, model: provider.model, usage: res.usage, trigger: opts.trigger ?? 'manual' },
    }])
    const ev = committed[0]
    return { ok: true, seq: ev?.seq ?? 0, summary: res.summary, fromSeq, toSeq, model: provider.model, usage: res.usage }
  }

  diff(sessionId: string, callId: string): { path: string; diff: string; pre: string; post: string } | null {
    const entries = this.store.journalForCall(callId).filter((j) => j.sessionId === sessionId)
    const intents = entries.filter((j) => j.kind === 'intent')
    const results = entries.filter((j) => j.kind === 'result')
    // 无 result 表示写入未实际产生 meta（如工具执行失败）→ 不伪造整文件删除 diff
    if (!intents.length || !results.length) return null
    const decodeBlob = (ref: string | null | undefined): string => {
      if (!ref || !this.store.blobExists(ref)) return ''
      const bytes = this.store.blobGetBytes(ref)
      const dec = decodeTextBytes(bytes)
      return dec.ok ? dec.fmt.viewText : Buffer.from(bytes).toString('utf8')
    }
    const readPre = (e: any): string => decodeBlob(e?.preBlobRef)
    const readPost = (e: any, p: string): string => {
      if (e?.postBlobRef && this.store.blobExists(e.postBlobRef)) return decodeBlob(e.postBlobRef)
      if (e?.postHash) {
        try {
          const bytes = fs.readFileSync(p)
          if (hashBytes(bytes) === e.postHash) {
            const dec = decodeTextBytes(bytes)
            return dec.ok ? dec.fmt.viewText : bytes.toString('utf8')
          }
        } catch {}
      }
      return ''
    }
    // 多路径（Move / Bash 多文件变更）→ 合并带路径分隔头的 diff；单路径保持原行为
    const paths = [...new Set([...intents.map((i) => i.path), ...results.map((r) => r.path)])]
    if (paths.length > 1) {
      const blocks: string[] = []
      let pre = '', post = ''
      for (const p of paths) {
        const intent = intents.find((i) => i.path === p)
        const result = results.find((r) => r.path === p)
        const a = readPre(intent)
        const b = result ? readPost(result, p) : ''
        if (!pre && a) pre = a
        if (b) post = b
        blocks.push(`diff --git a/${p} b/${p}\n` + diffText(a, b, p))
      }
      return { path: paths.join(' → '), diff: blocks.join('\n'), pre, post }
    }
    const intent = intents[0]
    const result = results[0]
    if (!intent) return null
    const pre = readPre(intent)
    const post = result ? readPost(result, intent.path) : ''
    return { path: intent.path, diff: diffText(pre, post, intent.path), pre, post }
  }

  // ---------- 回合级文件撤销（Checkpoints：基于 journal pre/post blob；文件工具及有 journal 记录的 Bash/git） ----------
  undoRun(sessionId: string, opts: { runId?: string } = {}): {
    ok: boolean; restored: number; skipped: string[]; error?: string; conflicts?: string[]
  } {
    const rt = this.runtime(sessionId)
    if (rt.activeRun) return { ok: false, restored: 0, skipped: [], error: '运行中无法撤销本回合' }
    const proj = this.projection(sessionId)
    const run = opts.runId ? proj.runs.find((r) => r.runId === opts.runId) : proj.runs[proj.runs.length - 1]
    if (!run) return { ok: false, restored: 0, skipped: [], error: '没有可撤销的回合' }
    // 该回合的工具调用（按执行顺序）
    const callIds: string[] = []
    for (const e of proj.events) {
      if (e.t === 'tool.started' && e.runId === run.runId && !callIds.includes(e.payload.callId)) callIds.push(e.payload.callId)
    }
    const undoable = new Set(['Write', 'Edit', 'MultiEdit', 'Delete', 'Move'])
    const calls = callIds.map((id) => proj.toolCalls.get(id)).filter((tc): tc is NonNullable<typeof tc> => {
      if (!tc) return false
      if (undoable.has(tc.tool)) return tc.outcome === 'ok'
      if (tc.tool === 'Bash' || tc.tool === 'git') {
        return this.store.journalForCall(tc.callId).some((j) => j.sessionId === sessionId)
      }
      return false
    })
    if (!calls.length) return { ok: false, restored: 0, skipped: [], error: '该回合没有可撤销的文件修改' }

    interface Action { path: string; exists: boolean; restore: Uint8Array | null; mode?: number } // restore=null → 删除
    const actions: Action[] = []
    const conflicts: string[] = []
    const seen = new Set<string>()
    // 逆序处理调用（后一次写入先回滚），每个路径只处理第一次（最新状态）
    for (const tc of [...calls].reverse()) {
      const entries = this.store.journalForCall(tc.callId).filter((j) => j.sessionId === sessionId)
      const intents = entries.filter((j) => j.kind === 'intent')
      const results = entries.filter((j) => j.kind === 'result')
      const paths = [...new Set([...intents.map((i) => i.path), ...results.map((r) => r.path)])]
      for (const p of paths) {
        if (seen.has(p)) continue
        seen.add(p)
        const intent = intents.find((i) => i.path === p)
        const result = results.find((r) => r.path === p)
        let curExists = false
        let curHash: string | null = null
        try {
          if (fs.existsSync(p) && fs.statSync(p).isFile()) { curHash = hashBytes(fs.readFileSync(p)); curExists = true }
        } catch { curExists = false }
        // 校验当前文件仍是该回合写入后的状态：result.postHash（null=应已删除）；无 result 的 Move 源路径应不存在
        const expectedHash = result ? (result.postHash ?? null) : null
        if (expectedHash === null) {
          if (curExists) { conflicts.push(`${p}（应不存在，但当前存在）`); continue }
        } else if (!curExists || curHash !== expectedHash) {
          conflicts.push(`${p}（当前内容与该回合写入后的 hash 不一致）`)
          continue
        }
        // 还原到 intent 前像：有 preBlobRef → 按原始字节写回；existed=false 或 deleted → 删除
        const pre = intent?.preBlobRef ? this.store.blobGetBytes(intent.preBlobRef) : null
        const expectedPreExists = intent ? (intent.existed === true || !!intent.preBlobRef) : false
        const restore = expectedPreExists ? (pre ?? new Uint8Array()) : null
        actions.push({ path: p, exists: curExists, restore, mode: intent?.mode })
      }
    }
    if (conflicts.length) return { ok: false, restored: 0, skipped: [], error: '冲突：文件已变化，拒绝撤销', conflicts }
    // 两阶段：全部校验通过后统一应用
    let restored = 0
    for (const a of actions) {
      try {
        if (a.restore === null) {
          if (fs.existsSync(a.path)) fs.unlinkSync(a.path)
        } else {
          fs.mkdirSync(path.dirname(a.path), { recursive: true })
          const tmp = `${a.path}.aganto-undo-${process.pid}-${Date.now()}`
          fs.writeFileSync(tmp, a.restore)
          if (a.mode !== undefined) { try { fs.chmodSync(tmp, a.mode & 0o7777) } catch {} }
          fs.renameSync(tmp, a.path)
        }
        restored++
      } catch (e: any) {
        return { ok: false, restored, skipped: actions.filter((x) => x.path !== a.path).map((x) => x.path), error: `还原失败 ${a.path}: ${e?.message ?? e}` }
      }
    }
    return { ok: true, restored, skipped: [] }
  }

  // ---------- 崩溃恢复 ----------
  recoverOnStartup() {
    const autoResume = this.config.settings.recovery.autoResume
    // 性能：不再对所有会话做全量 fold。先用 SQL 定位：
    //  - 最后生命周期事件是 run.started 的会话（未完成 run → 对账+收尾）
    //  - 存在未决审批的会话（重启后待审失效 → 明确终止）
    const unfinished = new Set(this.store.unfinishedRunSessions())
    const pendingApprovalSessions = new Set(this.store.pendingApprovalSessions())
    const needProjection = new Set<string>([...unfinished, ...pendingApprovalSessions])
    for (const sid of needProjection) {
      const header = this.store.getSession(sid)
      if (!header) continue
      const rt = this.runtime(sid)
      const proj = this.projection(sid)
      const lastRun = proj.runs[proj.runs.length - 1]
      if (unfinished.has(sid) && lastRun && lastRun.finishedSeq === undefined && !rt.activeRun) {
        // 未完成 run：indeterminate 对账 + run.finished，绝不自动执行
        for (const [, tc] of proj.toolCalls) {
          if (tc.finishedSeq !== undefined) continue
          const entries = this.store.journalForCall(tc.callId)
          const results = entries.filter((j) => j.kind === 'result')
          const intents = entries.filter((j) => j.kind === 'intent')
          let detail = 'host 重启，结果未知'
          const reconcile = (p: string, preHash: string | null | undefined, postHash: string | null | undefined) => {
            try {
              const cur = hashBytes(fs.readFileSync(p))
              if (postHash && cur === postHash) return `对账：已应用（${p} hash=postHash）`
              if (preHash && cur === preHash) return `对账：未应用（${p} hash=preHash）`
              if (postHash || preHash) return `对账：外部干预（${p} hash 既非 pre 也非 post）`
            } catch { return `对账：目标文件不存在（${p}）` }
            return null
          }
          if (results.length) {
            detail = reconcile(results[0].path, results[0].preHash, results[0].postHash) ?? detail
          } else if (intents.length) {
            // 无 result：从 intent 前像 + argv 推断预期后像
            const it = intents[0]
            let expectedPost: string | null = null
            if (tc.tool === 'Write' && typeof tc.argv?.content === 'string') expectedPost = hashBytes(tc.argv.content)
            else if ((tc.tool === 'Edit' || tc.tool === 'MultiEdit') && it.preBlobRef) {
              try {
                const pre = this.store.blobGet(it.preBlobRef)
                if (tc.tool === 'MultiEdit') {
                  let cur = pre
                  for (const e of tc.argv?.edits ?? []) {
                    cur = e.replace_all ? cur.split(e.old_string).join(e.new_string) : cur.replace(e.old_string, e.new_string)
                  }
                  expectedPost = hashBytes(cur)
                } else {
                  const next = tc.argv.replace_all
                    ? pre.split(tc.argv.old_string).join(tc.argv.new_string)
                    : pre.replace(tc.argv.old_string, tc.argv.new_string)
                  expectedPost = hashBytes(next)
                }
              } catch {}
            } else if (tc.tool === 'Delete') {
              detail = fs.existsSync(it.path) ? '对账：未应用（文件仍存在）' : '对账：已应用（文件已删除）'
            }
            detail = reconcile(it.path, it.preHash, expectedPost) ?? detail
          }
          this.commit([{ t: 'tool.finished', projectId: header.projectId, sessionId: header.id, runId: lastRun.runId, payload: { callId: tc.callId, outcome: 'indeterminate', error: detail } }])
        }
        this.commit([{ t: 'run.finished', projectId: header.projectId, sessionId: header.id, runId: lastRun.runId, payload: { stopReason: 'error', error: 'host 重启，运行中断' } }])
      }
      if (pendingApprovalSessions.has(sid)) {
        // 重启后内存 waiter 已不存在：待审一律终止并落明确终态（不再留幽灵待审）
        for (const pa of [...proj.pendingApprovals]) {
          const pendingItems = pa.items.filter((it) => proj.toolCalls.get(it.callId)?.finishedSeq === undefined)
          if (pendingItems.length) {
            this.toolExecutor.synthesizeAborted(header.id, lastRun?.runId ?? '', pendingItems, '待审在宿主重启后失效，未执行；请重新发起操作')
          }
          this.commit([{ t: 'approval.decided', projectId: header.projectId, sessionId: header.id, payload: { approvalId: pa.approvalId, decision: 'reject', by: 'user' } }])
        }
      }
    }
    // inbox / 结算通知重建：SQL 查询相关事件（不 fold 历史），默认只装入注入队列
    const queueOrInject = (sid: string, text: string, source: Injection['source'], from?: string, causationId?: string) => {
      if (autoResume) this.deliver(sid, text, source, from, causationId)
      else this.runtime(sid).injections.push({ text, source, from, causationId })
    }
    for (const m of this.store.inboxPendingMessages()) {
      const header = this.store.getSession(m.sessionId)
      if (!header || header.retiredAt) continue
      queueOrInject(header.id, m.text, 'agent-message', m.from, m.messageId)
    }
    for (const header of this.store.listSessions()) {
      if (!header.parentSession || header.retiredAt) continue
      const last = this.store.sessionLastLifecycle(header.id)
      if (!last || last.t !== 'run.finished') continue
      const runId = last.runId ?? ''
      if (this.store.kvGet(`settledConsumed:${header.id}:${runId}`, false)) continue
      const parent = this.store.getSession(header.parentSession)
      if (!parent || parent.retiredAt) continue
      if (this.store.hasSubagentSettledNotice(parent.id, header.name)) continue
      const finalText = last.payload.finalText ?? last.payload.error ?? ''
      queueOrInject(parent.id, `agent ${header.name} 已结算 (${last.payload.stopReason}):\n${finalText}`, 'subagent-settled', header.name)
    }
    // 队列推进：仅在 autoResume 时自动续跑
    if (autoResume) {
      for (const header of this.store.listSessions()) {
        if (!header.retiredAt) setTimeout(() => { try { this.drainQueue(header.id) } catch {} }, 0)
      }
    }
  }


  saveSettingsSafe(s: any) {
    const prevMode = this.config.settings.approval.reviewMode
    this.config.saveSettings(s)
    const nextMode = this.config.settings.approval.reviewMode
    if (prevMode !== nextMode) this.broadcast({ type: 'approval-review', mode: nextMode })
  }

  /** 优雅停机：停止接收新 run → abort 活跃 run → 宽限期等待收尾事件 → 关 DB */
  async shutdown(graceMs = 5000): Promise<void> {
    if (this.closed || this.shuttingDown) return
    this.shuttingDown = true
    const waits: Promise<void>[] = []
    for (const rt of this.runtimes.values()) {
      const active = rt.activeRun
      if (!active) continue
      active.stopIntent = 'shutdown'
      rt.queueHold = true
      try { active.abort.abort() } catch {}
      for (const finish of [...rt.approvalWaiters.values()]) finish({ decision: 'reject', by: 'user' })
      this.cancelPendingInteractions(rt)
      waits.push(active.done)
    }
    if (waits.length) {
      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        Promise.allSettled(waits),
        new Promise<void>((r) => { timer = setTimeout(r, graceMs) }),
      ])
      if (timer) clearTimeout(timer)
    }
    this.close()
  }

  close() {
    this.closed = true
    this.sessionApprovalRules.clear()
    for (const rt of this.runtimes.values()) {
      rt.activeRun?.abort.abort()
      for (const finish of [...rt.approvalWaiters.values()]) finish({ decision: 'reject', by: 'user' })
      this.cancelPendingInteractions(rt)
    }
    for (const [, job] of this.jobs) {
      if (job.timer) clearTimeout(job.timer)
      if (job.unit && job.scope) stopSystemdUnit(job.unit, job.scope, job.systemctl)
      if (!job.done) {
        try { process.kill(-(job.pgid ?? job.proc.pid), 'SIGKILL') } catch { try { job.proc.kill() } catch {} }
        job.done = true
        job.status = 'shutdown'
        if (job.jobId) { try { this.store.jobFinish(job.jobId, -9, 'shutdown') } catch {} }
      }
    }
    this.supervisor.killAll()
    try { this.mcp.killAll() } catch { /* ignore */ }
    this.store.close()
  }
}

// ---------- helpers ----------
/** 简易 unified diff：公共前后缀裁剪 */
export function diffText(a: string, b: string, label: string): string {
  if (a.includes('\u0000') || b.includes('\u0000')) return `Binary files differ: ${label}`
  const al = a.split('\n'), bl = b.split('\n')
  let start = 0
  while (start < al.length && start < bl.length && al[start] === bl[start]) start++
  let endA = al.length, endB = bl.length
  while (endA > start && endB > start && al[endA - 1] === bl[endB - 1]) { endA--; endB-- }
  const ctxBefore = Math.min(2, start)
  const ctxAfterA = Math.min(2, al.length - endA)
  const ctxAfterB = Math.min(2, bl.length - endB)
  const rem = Math.min(endA - start, 60)
  const add = Math.min(endB - start, 60)
  const aStart = start - ctxBefore + 1
  const bStart = start - ctxBefore + 1
  const aCount = ctxBefore + rem + ctxAfterA
  const bCount = ctxBefore + add + ctxAfterB
  const out = [`--- ${label}`, `+++ ${label}`, `@@ -${aStart},${aCount} +${bStart},${bCount} @@`]
  for (let i = start - ctxBefore; i < start; i++) out.push(' ' + al[i])
  for (let i = start; i < start + rem; i++) out.push('-' + al[i])
  for (let i = start; i < start + add; i++) out.push('+' + bl[i])
  if (endA - start <= 60 && endB - start <= 60) {
    for (let i = endA; i < endA + ctxAfterA; i++) out.push(' ' + al[i])
  }
  if (endA - start > 60 || endB - start > 60) out.push('…(diff 截断)')
  return out.join('\n')
}