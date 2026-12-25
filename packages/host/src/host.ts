// Host：门面 + 基础设施（事件提交/投影/权限/工具注册/队列/恢复）。
// 主循环、工具执行、审批门、子代理树分别拆至 runloop / toolexecutor / approvalgate / agenttree。
import * as path from 'node:path'
import * as fs from 'node:fs'
import { zodToJsonSchema } from 'zod-to-json-schema'
import {
  NewEvent, JournalEntry, SessionHeader, QueueItem, PlanItem,
  PermissionMode, WsServer, WorkProfile, DEFAULT_PROFILE, newId, isUntitledSessionName, type Event, type UserAttachment,
} from '@aganto/schema'
import { Store } from '@aganto/store'
import { Folder, emptyProjection, type SessionProjection } from '@aganto/core'
import { createBuiltinTools, type ToolDef, type ToolContext, type FileOpMeta } from '@aganto/tools'
import { Config } from './settings.js'
import { makeFsService, hashBytes } from './fsjournal.js'
import { buildRequestBody, type ChatTool } from './llm.js'
import { PluginSupervisor } from './plugins.js'
import { RunLoop } from './runloop.js'
import { ToolExecutor } from './toolexecutor.js'
import { ApprovalGate } from './approvalgate.js'
import { AgentTree } from './agenttree.js'
import { TitleGenerator } from './title.js'

export interface ActiveRun {
  runId: string
  abort: AbortController
  soft: boolean
  status: 'running' | 'waiting-approval'
  providerId?: string
  done: Promise<void>
  resolveDone: () => void
}

export interface Injection { text: string; source: 'user' | 'agent-message' | 'subagent-settled'; causationId?: string; from?: string }

export interface Job {
  command: string
  cwd: string
  buf: string // 保留的输出（上限截尾）
  base: number // 已丢弃的前缀字符数
  done: boolean
  exitCode: number | null
  proc: any
  timer: ReturnType<typeof setTimeout> | null
}

export interface Runtime {
  header: SessionHeader
  activeRun: ActiveRun | null
  injections: Injection[]
  approvalWaiters: Map<string, (d: ApprovalDecisionInternal) => void>
  reads: Set<string>
  folder: Folder | null
  projCache: SessionProjection | null
  pinnedTools: HostTool[] | null // run 期间钉住整个工具集（成员 + schema）
  pendingInsert: { text: string; providerIdOverride?: string; attachments?: UserAttachment[] } | null
  lastEnv: string // 最近一次 run 的环境上下文（system prompt 尾部）
  fixedPermission: PermissionMode | null // 子 Session 创建时永久固定
}

export interface ApprovalDecisionInternal {
  decision: 'approve' | 'reject'
  modifiedPlan?: PlanItem[]
  by: 'user' | 'reviewer' | 'memory' | 'timeout'
}

export interface HostTool {
  name: string
  description: string
  jsonSchema: any
  readonly: boolean
  version: string
  def?: ToolDef
  plugin?: { id: string; tool: string; resourceKeys: string[]; destructive: boolean }
}

export interface HostOptions {
  dataDir: string
  retryDelays?: number[]
  reviewer?: (providerId: string, prompt: string) => Promise<string> // 测试注入
}

export class Host {
  store: Store
  config: Config
  supervisor: PluginSupervisor
  runtimes = new Map<string, Runtime>()
  deletedSessions = new Set<string>()
  listeners = new Set<(msg: WsServer) => void>()
  settleWaiters = new Map<string, ((r: { stopReason: string; finalText: string }) => void)[]>()
  jobs = new Map<string, Job>()
  builtin = new Map<string, ToolDef>()
  closed = false
  retryDelays: number[]
  reviewerFn: (providerId: string, prompt: string) => Promise<string>
  fsService: ReturnType<typeof makeFsService>
  runLoop: RunLoop
  toolExecutor: ToolExecutor
  approvalGate: ApprovalGate
  agentTree: AgentTree
  titleGen: TitleGenerator

  constructor(opts: HostOptions) {
    this.store = new Store(opts.dataDir)
    this.config = new Config(this.store)
    this.retryDelays = opts.retryDelays ?? [2000, 5000, 15000, 30000, 60000]
    this.fsService = makeFsService(this.store)
    for (const t of createBuiltinTools()) this.builtin.set(t.name, t)
    const cfg = this.config
    this.supervisor = new PluginSupervisor(() => cfg.plugins, {
      get idleKillSec() { return cfg.settings.plugin.idleKillSec },
      get maxHeapMB() { return cfg.settings.plugin.maxHeapMB },
    })
    this.supervisor.onCrash = (pluginId, error, restarts) => {
      // 崩溃事件落到当前活跃 session（无则不落事件，仅状态）
      const active = [...this.runtimes.values()].find((r) => r.activeRun)
      if (active) {
        this.commit([{ t: 'plugin.crash', projectId: active.header.projectId, sessionId: active.header.id, runId: active.activeRun?.runId ?? null, payload: { pluginId, error, restarts } }])
      }
    }
    this.reviewerFn = opts.reviewer ?? (async (providerId, prompt) => {
      const provider = this.config.provider(providerId)
      if (!provider) throw new Error('未配置审核模型')
      const body = buildRequestBody(provider, [{ role: 'user', content: prompt }], undefined, { maxTokens: 2000 }, false)
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 60_000) // 审核模型挂死不得卡住审批
      try {
        const res = await fetch(provider.baseURL.replace(/\/$/, '') + '/chat/completions', {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` },
          body: JSON.stringify(body), signal: ctrl.signal,
        })
        const j: any = await res.json()
        return j.choices?.[0]?.message?.content ?? ''
      } finally { clearTimeout(timer) }
    })
    this.runLoop = new RunLoop(this)
    this.toolExecutor = new ToolExecutor(this)
    this.approvalGate = new ApprovalGate(this)
    this.agentTree = new AgentTree(this)
    this.titleGen = new TitleGenerator(this)
    // 迁移历史占位会话名（lead / session-N）：根会话置空 → UI 显示「无会话」，首条消息后自动生成标题
    for (const s of this.store.listSessions()) {
      if (!s.parentSession && s.name.trim() && isUntitledSessionName(s.name)) {
        s.name = ''
        this.store.putSession(s)
      }
    }
  }

  // ---------- 基础设施 ----------
  broadcast(msg: WsServer) { for (const l of this.listeners) { try { l(msg) } catch {} } }

  commit(events: NewEvent[], journal: JournalEntry[] = []): Event[] {
    if (this.closed) return []
    const alive = this.deletedSessions.size ? events.filter((e) => !this.deletedSessions.has(e.sessionId)) : events
    if (!alive.length) return []
    const { events: committed } = this.store.commit(alive, journal)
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
        header, activeRun: null, injections: [], approvalWaiters: new Map(), reads: new Set(),
        folder: null, projCache: null, pinnedTools: null, pendingInsert: null, lastEnv: '',
        fixedPermission: header.parentSession ? this.store.kvGet(`fixedPerm:${sessionId}`, null) : null,
      }
      this.runtimes.set(sessionId, rt)
    }
    return rt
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

  sessionPermission(sessionId: string): PermissionMode {
    const rt = this.runtime(sessionId)
    if (rt.fixedPermission) return rt.fixedPermission
    return this.permission(rt.header.projectId)
  }

  profileFor(sessionId: string): WorkProfile {
    const rt = this.runtime(sessionId)
    return this.config.profile(rt.header.profileId) ?? DEFAULT_PROFILE
  }

  // ---------- 工具注册 ----------
  buildToolList(sessionId: string): HostTool[] {
    const profile = this.profileFor(sessionId)
    const out: HostTool[] = []
    for (const name of profile.tools) {
      const def = this.builtin.get(name)
      if (!def) continue
      out.push({
        name, description: def.description,
        jsonSchema: zodToJsonSchema(def.params as any, { target: 'openApi3' }),
        readonly: def.readonly, version: def.version, def,
      })
    }
    for (const { pluginId, meta } of this.supervisor.readyTools()) {
      const name = `${pluginId}_${meta.name}`.replace(/[^a-zA-Z0-9_-]/g, '_')
      out.push({
        name, description: meta.description, jsonSchema: meta.parameters,
        readonly: meta.readonly, version: '1',
        plugin: { id: pluginId, tool: meta.name, resourceKeys: meta.resourceKeys, destructive: this.supervisor.defaultDestructive(meta) },
      })
    }
    return out
  }

  hostTools(sessionId: string): HostTool[] {
    const rt = this.runtime(sessionId)
    // run 期间钉住工具集（插件被 idle-kill 不再导致工具漂移；调用时懒重启）
    if (rt.activeRun && rt.pinnedTools) return rt.pinnedTools
    return this.buildToolList(sessionId)
  }

  chatTools(sessionId: string): ChatTool[] {
    return this.hostTools(sessionId).map((t) => ({
      type: 'function', function: { name: t.name, description: t.description, parameters: t.jsonSchema },
    }))
  }

  // ---------- 模块委托（公开 API 保持不变） ----------
  makeToolContext(sessionId: string, signal: AbortSignal, deadlineMs: number, metaSink: FileOpMeta[]): ToolContext {
    return this.toolExecutor.makeToolContext(sessionId, signal, deadlineMs, metaSink)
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
  waitApproval(sessionId: string, approvalId: string, items: PlanItem[], reasons: string[], active: ActiveRun): Promise<ApprovalDecisionInternal> {
    return this.approvalGate.waitApproval(sessionId, approvalId, items, reasons, active)
  }
  decideApproval(approvalId: string, decision: 'approve' | 'reject', modifiedPlan?: PlanItem[], remember = false, by: ApprovalDecisionInternal['by'] = 'user'): { ok: boolean; error?: string } {
    return this.approvalGate.decideApproval(approvalId, decision, modifiedPlan, remember, by)
  }
  startRun(sessionId: string, text: string, opts: { source?: Injection['source']; causationId?: string; from?: string; providerIdOverride?: string; attachments?: UserAttachment[] } = {}): string {
    return this.runLoop.startRun(sessionId, text, opts)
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
  subagentCreate(parentId: string, req: { description: string; prompt: string; name?: string; mode: 'fork' | 'spawn'; background: boolean }): Promise<{ childId: string; name: string }> {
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
  isDescendant(s: SessionHeader, ancestorId: string): boolean { return this.agentTree.isDescendant(s, ancestorId) }
  retire(sessionId: string, reason: string) { this.agentTree.retire(sessionId, reason) }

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
        rt.activeRun = null
      }
      const waiters = this.settleWaiters.get(id)
      if (waiters?.length) {
        this.settleWaiters.delete(id)
        for (const w of waiters) { try { w({ stopReason: 'aborted', finalText: '会话已删除' }) } catch {} }
      }
      this.runtimes.delete(id)
    }
    this.store.deleteSessions(ids)
    for (const id of ids) this.broadcast({ type: 'session', sessionId: id, deleted: true })
    this.broadcastQueue(root.projectId)
    return ids
  }

  // ---------- 队列与运行入口 ----------
  enqueueOrStart(sessionId: string, text: string, mode: 'queue' | 'insert' | 'abort-insert', providerIdOverride?: string, attachmentsIn?: UserAttachment[]): { runId?: string; queued?: QueueItem } {
    const rt = this.runtime(sessionId)
    if (rt.header.retiredAt || this.store.getSession(sessionId)?.retiredAt) throw new Error('会话已归档，请先恢复会话')
    const attachments = this.runLoop.prepareAttachments(attachmentsIn)
    if (mode === 'abort-insert' && rt.activeRun) {
      // 打断后由 drainQueue 优先启动，避免与队列推进竞态
      rt.pendingInsert = { text, providerIdOverride, attachments }
      this.interrupt(sessionId, 'hard')
      if (!rt.activeRun) this.drainQueue(sessionId) // run 恰好已结束的兜底
      return {}
    }
    if (rt.activeRun) {
      const item: QueueItem = {
        id: newId('q'), projectId: rt.header.projectId, sessionId, text, mode: mode === 'insert' ? 'insert' : 'queue', createdAt: Date.now(),
        ...(attachments?.length ? { attachments } : {}),
      }
      this.store.queuePush(item)
      this.broadcast({ type: 'queue', projectId: rt.header.projectId, items: this.store.queueList(rt.header.projectId) })
      return { queued: item }
    }
    const runId = this.startRun(sessionId, text, { providerIdOverride, attachments })
    return { runId }
  }

  broadcastQueue(projectId: string) {
    this.broadcast({ type: 'queue', projectId, items: this.store.queueList(projectId) })
  }

  /** 将队列中的消息立即发送：空闲则直接启动；运行中则在当前步骤结束后立即插入 */
  sendQueueNow(id: string): { runId?: string; queued?: QueueItem } {
    const item = this.store.queueGet(id)
    if (!item) throw new Error('无此队列项')
    this.store.queueRemove(id)
    this.broadcastQueue(item.projectId)
    return this.enqueueOrStart(item.sessionId, item.text, 'insert', undefined, item.attachments)
  }
  // 说明：队列与 pendingInsert 中的附件已在入队时校验/补齐文本；startRun 再校验一次兜底

  drainQueue(sessionId: string) {
    if (this.closed || this.deletedSessions.has(sessionId)) return
    const rt = this.runtime(sessionId)
    if (rt.activeRun || rt.header.retiredAt) return
    // abort-insert / 硬停后补发：最高优先
    if (rt.pendingInsert) {
      const p = rt.pendingInsert
      rt.pendingInsert = null
      this.startRun(sessionId, p.text, { providerIdOverride: p.providerIdOverride, attachments: p.attachments })
      return
    }
    // 先投递未消费的注入（结算/消息）
    if (rt.injections.length) {
      const inj = rt.injections.shift()!
      this.startRun(sessionId, inj.text, { source: inj.source, causationId: inj.causationId, from: inj.from })
      return
    }
    const items = this.store.queueList(rt.header.projectId).filter((q) => q.sessionId === sessionId && (q.mode === 'queue' || q.mode === 'insert'))
    if (items.length) {
      const next = items[0]
      this.store.queueRemove(next.id)
      this.broadcastQueue(rt.header.projectId)
      this.startRun(sessionId, next.text, { attachments: next.attachments })
    }
  }

  // ---------- 中断 ----------
  interrupt(sessionId: string, level: 'soft' | 'hard'): { ok: boolean } {
    const rt = this.runtime(sessionId)
    const active = rt.activeRun
    if (!active) return { ok: true }
    if (level === 'soft') { active.soft = true; return { ok: true } }
    active.abort.abort()
    return { ok: true }
  }

  /** 投递：空闲即启动；运行中注入 Step 边界 */
  deliver(sessionId: string, text: string, source: Injection['source'], from?: string, causationId?: string) {
    const rt = this.runtime(sessionId)
    if (rt.header.retiredAt) throw new Error('会话已归档，请先恢复会话')
    if (rt.activeRun) {
      rt.injections.push({ text, source, from, causationId })
    } else {
      this.startRun(sessionId, text, { source, from, causationId })
    }
  }

  // ---------- 分叉 ----------
  fork(sessionId: string, fromSeq: number): { newSessionId: string } {
    const src = this.store.getSession(sessionId)!
    const events = this.store.sessionEvents(sessionId).filter((e) => e.seq <= fromSeq)
    const newSessionId = newId('s')
    const branchId = newId('br')
    const baseName = isUntitledSessionName(src.name) ? '会话' : (src.name.split('/').pop() || '会话').split('-fork-')[0]
    const shortBr = branchId.replace(/^br_/, '').slice(0, 4)
    const header: SessionHeader = {
      ...src, id: newSessionId, parentSession: null, origin: 'fork', delegationDepth: 0,
      isSeeded: true, name: `${baseName}-fork-${shortBr}`, branchId, createdAt: Date.now(), retiredAt: null,
    }
    this.store.putSession(header)
    const copies: NewEvent[] = events.map((e) => ({
      t: e.t, projectId: src.projectId, sessionId: newSessionId, runId: e.runId, branchId,
      payload: e.payload, causationId: `fork:${e.seq}`,
    } as NewEvent))
    copies.push({
      t: 'session.fork', projectId: src.projectId, sessionId: newSessionId, branchId,
      payload: { fromSeq, newBranchId: branchId, fromSessionId: sessionId },
    })
    this.commit(copies)
    return { newSessionId }
  }

  diff(sessionId: string, callId: string): { path: string; diff: string; pre: string; post: string } | null {
    const entries = this.store.journalForCall(callId).filter((j) => j.sessionId === sessionId)
    const intent = entries.find((j) => j.kind === 'intent')
    const result = entries.find((j) => j.kind === 'result')
    if (!intent) return null
    const pre = intent.preBlobRef ? this.store.blobGet(intent.preBlobRef) : ''
    let post = ''
    if (result?.postBlobRef && this.store.blobExists(result.postBlobRef)) post = this.store.blobGet(result.postBlobRef)
    else if (result?.postHash) {
      try { const cur = fs.readFileSync(intent.path, 'utf8'); if (hashBytes(cur) === result.postHash) post = cur } catch {}
    }
    return { path: intent.path, diff: diffText(pre, post, intent.path), pre, post }
  }

  // ---------- 崩溃恢复 ----------
  recoverOnStartup() {
    const autoResume = this.config.settings.recovery.autoResume
    for (const header of this.store.listSessions()) {
      const rt = this.runtime(header.id)
      const proj = this.projection(header.id)
      // 未完成 run：indeterminate 对账 + run.finished，绝不自动执行
      const lastRun = proj.runs[proj.runs.length - 1]
      if (lastRun && lastRun.finishedSeq === undefined && !rt.activeRun) {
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
        this.commit([{ t: 'run.finished', projectId: header.projectId, sessionId: header.id, runId: lastRun.runId, payload: { stopReason: 'error', error: 'host 重启，运行中断（待审保持待审）' } }])
      }
    }
    // inbox / 结算通知重建：默认只装入注入队列，不自动发起 run（recovery.autoResume 可恢复旧行为）
    for (const header of this.store.listSessions()) {
      if (header.retiredAt) continue
      const proj = this.projection(header.id)
      const queueOrInject = (sid: string, text: string, source: Injection['source'], from?: string, causationId?: string) => {
        if (autoResume) this.deliver(sid, text, source, from, causationId)
        else this.runtime(sid).injections.push({ text, source, from, causationId })
      }
      for (const m of proj.inboxPending) {
        queueOrInject(header.id, m.text, 'agent-message', m.from, m.messageId)
      }
      // 子已结算但父未收到通知（前台已消费的跳过）
      if (header.parentSession && !this.store.kvGet(`settledConsumed:${header.id}`, false)) {
        const lastRun = proj.runs[proj.runs.length - 1]
        const parent = this.store.getSession(header.parentSession)
        if (lastRun?.finishedSeq !== undefined && parent && !parent.retiredAt) {
          const parentProj = this.projection(parent.id)
          const notified = parentProj.events.some((e) => e.t === 'user.msg' && e.payload.source === 'subagent-settled' && e.payload.from === header.name)
          if (!notified) {
            queueOrInject(parent.id, `agent ${header.name} 已结算 (${lastRun.stopReason}):\n${lastRun.finalText ?? lastRun.error ?? ''}`, 'subagent-settled', header.name)
          }
        }
      }
    }
    // 队列推进：仅在 autoResume 时自动续跑
    if (autoResume) {
      for (const header of this.store.listSessions()) {
        if (!header.retiredAt) setTimeout(() => { try { this.drainQueue(header.id) } catch {} }, 0)
      }
    }
  }

  saveSettingsSafe(s: any) { this.config.saveSettings(s) }

  close() {
    this.closed = true
    for (const rt of this.runtimes.values()) rt.activeRun?.abort.abort()
    for (const [, job] of this.jobs) {
      if (job.timer) clearTimeout(job.timer)
      if (!job.done) { try { process.kill(-job.proc.pid, 'SIGKILL') } catch { try { job.proc.kill() } catch {} } }
    }
    this.supervisor.killAll()
    this.store.close()
  }
}

// ---------- helpers ----------
/** 简易 unified diff：公共前后缀裁剪 */
export function diffText(a: string, b: string, label: string): string {
  const al = a.split('\n'), bl = b.split('\n')
  let start = 0
  while (start < al.length && start < bl.length && al[start] === bl[start]) start++
  let endA = al.length, endB = bl.length
  while (endA > start && endB > start && al[endA - 1] === bl[endB - 1]) { endA--; endB-- }
  const out = [`--- ${label}`, `+++ ${label}`, `@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`]
  for (let i = Math.max(0, start - 2); i < start; i++) out.push(' ' + al[i])
  for (let i = start; i < Math.min(endA, start + 60); i++) out.push('-' + al[i])
  for (let i = start; i < Math.min(endB, start + 60); i++) out.push('+' + bl[i])
  for (let i = endA; i < Math.min(al.length, endA + 2); i++) out.push(' ' + al[i])
  if (endA - start > 60 || endB - start > 60) out.push('…(diff 截断)')
  return out.join('\n')
}