import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { zodToJsonSchema } from 'zod-to-json-schema'
import {
  Event, NewEvent, JournalEntry, SessionHeader, Project, QueueItem, PlanItem,
  PermissionMode, WsServer, WorkProfile, ProviderProfile, DEFAULT_PROFILE, newId,
} from '@aganto/schema'
import { Store } from '@aganto/store'
import { Folder, seedEvents, renderContext, emptyProjection, type SessionProjection } from '@aganto/core'
import { createBuiltinTools, type ToolDef, type ToolContext, type FileOpMeta, type ToolResultValue } from '@aganto/tools'
import { Config } from './settings.js'
import { makeFsService, scanIntent, resultEntries, hashBytes } from './fsjournal.js'
import { buildRequestBody, inlineBlobImages, streamChat, type ChatTool } from './llm.js'
import { evaluatePlan, memoryCovers, rememberPlan, memoryKeysOf, modifiedPlanWithinBounds } from './gate.js'
import { PluginSupervisor } from './plugins.js'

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

interface Job {
  command: string
  cwd: string
  buf: string // 保留的输出（上限截尾）
  base: number // 已丢弃的前缀字符数
  done: boolean
  exitCode: number | null
  proc: any
  timer: ReturnType<typeof setTimeout> | null
}

const JOB_BUF_CAP = 200_000
const JOB_MAX = 50

export interface Runtime {
  header: SessionHeader
  activeRun: ActiveRun | null
  injections: Injection[]
  approvalWaiters: Map<string, (d: ApprovalDecisionInternal) => void>
  reads: Set<string>
  folder: Folder | null
  projCache: SessionProjection | null
  pinnedTools: HostTool[] | null // run 期间钉住整个工具集（成员 + schema）
  pendingInsert: { text: string; providerIdOverride?: string } | null
  lastEnv: string // 最近一次 run 的环境上下文（system prompt 尾部）
  fixedPermission: PermissionMode | null // 子 Session 创建时永久固定
}

export interface ApprovalDecisionInternal {
  decision: 'approve' | 'reject'
  modifiedPlan?: PlanItem[]
  by: 'user' | 'reviewer' | 'memory' | 'timeout'
}

interface HostTool {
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
  listeners = new Set<(msg: WsServer) => void>()
  settleWaiters = new Map<string, ((r: { stopReason: string; finalText: string }) => void)[]>()
  jobs = new Map<string, Job>()
  builtin = new Map<string, ToolDef>()
  closed = false
  retryDelays: number[]
  reviewerFn: (providerId: string, prompt: string) => Promise<string>
  fsService: ReturnType<typeof makeFsService>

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
  }

  // ---------- 基础设施 ----------
  broadcast(msg: WsServer) { for (const l of this.listeners) { try { l(msg) } catch {} } }

  commit(events: NewEvent[], journal: JournalEntry[] = []): Event[] {
    if (this.closed) return []
    const { events: committed } = this.store.commit(events, journal)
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
    if (this.closed) return emptyProjection()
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
  private buildToolList(sessionId: string): HostTool[] {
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

  makeToolContext(sessionId: string, signal: AbortSignal, deadlineMs: number, metaSink: FileOpMeta[]): ToolContext {
    const rt = this.runtime(sessionId)
    const host = this
    return {
      sessionId, projectId: rt.header.projectId, cwd: rt.header.cwd,
      workspaceRoot: this.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd,
      signal, deadlineMs,
      services: {
        fs: {
          async writeFile(p, content) { const m = await host.fsService.writeFile(p, content); metaSink.push(m); return m },
          async deleteFile(p) { const m = await host.fsService.deleteFile(p); metaSink.push(m); return m },
          async moveFile(s, d) { const m = await host.fsService.moveFile(s, d); metaSink.push(m); return m },
        },
        blobPut: async (data) => this.store.blobPut(data),
        blobGet: async (ref) => this.store.blobGet(ref),
        markRead: (p) => rt.reads.add(path.resolve(rt.header.cwd, p)),
        hasRead: (p) => rt.reads.has(path.resolve(rt.header.cwd, p)),
        subagents: {
          create: (req) => this.subagentCreate(sessionId, req),
          awaitSettled: (childId, sig) => this.awaitSettled(childId, sig),
          send: (toNameOrId, text) => this.agentSend(sessionId, toNameOrId, text),
          list: (scope) => this.agentList(sessionId, scope),
        },
        jobs: {
          start: async (command, cwd, timeoutSec) => {
            // 容量保护：优先淘汰最旧的已完成 job
            if (this.jobs.size >= JOB_MAX) {
              const oldestDone = [...this.jobs.entries()].find(([, j]) => j.done)
              if (oldestDone) this.jobs.delete(oldestDone[0])
              else throw new Error(`后台任务数已达上限 ${JOB_MAX}，请先 job_kill 旧任务`)
            }
            const jobId = newId('job')
            const proc = Bun.spawn(['bash', '-c', command], { cwd, stdout: 'pipe', stderr: 'pipe', detached: true } as any)
            const job: Job = { command, cwd, buf: '', base: 0, done: false, exitCode: null, proc, timer: null }
            this.jobs.set(jobId, job)
            const append = (s: string) => {
              job.buf += s
              if (job.buf.length > JOB_BUF_CAP) {
                const drop = job.buf.length - JOB_BUF_CAP
                job.buf = job.buf.slice(drop)
                job.base += drop
              }
            }
            const collect = async (stream: ReadableStream<Uint8Array>) => {
              const reader = stream.getReader(); const dec = new TextDecoder()
              try { while (true) { const { done, value } = await reader.read(); if (done) break; append(dec.decode(value, { stream: true })) } } catch {}
            }
            Promise.all([collect(proc.stdout as any), collect(proc.stderr as any)]).then(async () => {
              job.done = true
              try { job.exitCode = await proc.exited } catch { job.exitCode = null }
              if (job.timer) { clearTimeout(job.timer); job.timer = null }
            })
            job.timer = setTimeout(() => { try { process.kill(-proc.pid, 'SIGKILL') } catch { try { proc.kill() } catch {} } }, Math.min(timeoutSec, 600) * 1000)
            await new Promise((r) => setTimeout(r, 200))
            return { jobId, preview: job.buf.slice(0, 2000) }
          },
          output: (jobId, offset = 0) => {
            const job = this.jobs.get(jobId)
            if (!job) throw new Error(`无此 job ${jobId}（可能已被淘汰或 host 重启）`)
            const start = Math.max(0, offset - job.base)
            const slice = job.buf.slice(start)
            return { output: slice, total: job.base + job.buf.length, done: job.done, exitCode: job.exitCode, command: job.command, nextOffset: job.base + job.buf.length }
          },
          kill: (jobId) => {
            const job = this.jobs.get(jobId)
            if (!job) throw new Error(`无此 job ${jobId}`)
            if (job.done) return { ok: true, alreadyDone: true }
            if (job.timer) { clearTimeout(job.timer); job.timer = null }
            try { process.kill(-job.proc.pid, 'SIGKILL') } catch { try { job.proc.kill() } catch {} }
            job.done = true
            job.exitCode = -9
            return { ok: true, alreadyDone: false }
          },
          list: () => [...this.jobs.entries()].map(([jobId, j]) => ({ jobId, command: j.command, done: j.done, exitCode: j.exitCode })),
        },
      },
    }
  }

  // ---------- 队列与运行入口 ----------
  enqueueOrStart(sessionId: string, text: string, mode: 'queue' | 'insert' | 'abort-insert', providerIdOverride?: string): { runId?: string; queued?: QueueItem } {
    const rt = this.runtime(sessionId)
    if (mode === 'abort-insert' && rt.activeRun) {
      // 打断后由 drainQueue 优先启动，避免与队列推进竞态
      rt.pendingInsert = { text, providerIdOverride }
      this.interrupt(sessionId, 'hard')
      if (!rt.activeRun) this.drainQueue(sessionId) // run 恰好已结束的兜底
      return {}
    }
    if (rt.activeRun) {
      const item: QueueItem = { id: newId('q'), projectId: rt.header.projectId, sessionId, text, mode: mode === 'insert' ? 'insert' : 'queue', createdAt: Date.now() }
      this.store.queuePush(item)
      this.broadcast({ type: 'queue', projectId: rt.header.projectId, items: this.store.queueList(rt.header.projectId) })
      return { queued: item }
    }
    const runId = this.startRun(sessionId, text, { providerIdOverride })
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
    return this.enqueueOrStart(item.sessionId, item.text, 'insert')
  }

  drainQueue(sessionId: string) {
    if (this.closed) return
    const rt = this.runtime(sessionId)
    if (rt.activeRun) return
    // abort-insert / 硬停后补发：最高优先
    if (rt.pendingInsert) {
      const p = rt.pendingInsert
      rt.pendingInsert = null
      this.startRun(sessionId, p.text, { providerIdOverride: p.providerIdOverride })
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
      this.startRun(sessionId, next.text)
    }
  }

  drainInjections(sessionId: string, runId: string) {
    const rt = this.runtime(sessionId)
    const events: NewEvent[] = []
    // 持久化队列中的 insert 项
    const inserts = this.store.queueList(rt.header.projectId).filter((q) => q.sessionId === sessionId && q.mode === 'insert')
    for (const q of inserts) {
      events.push({ t: 'user.msg', projectId: rt.header.projectId, sessionId, runId, payload: { text: q.text, source: 'user' } })
      this.store.queueRemove(q.id)
    }
    if (inserts.length) this.broadcastQueue(rt.header.projectId)
    // 内存注入（agent-message / subagent-settled，崩溃由 inbox/结算恢复）
    while (rt.injections.length) {
      const inj = rt.injections.shift()!
      events.push({
        t: 'user.msg', projectId: rt.header.projectId, sessionId, runId,
        causationId: inj.causationId,
        payload: { text: inj.text, source: inj.source, from: inj.from },
      })
    }
    if (events.length) this.commit(events)
  }

  // ---------- 环境上下文（run 开始时计算一次，保 cache 前缀稳定） ----------
  private buildEnvContext(rt: Runtime): string {
    const lines = [
      `工作目录: ${rt.header.cwd}`,
      `平台: ${process.platform} (${os.arch()})`,
      `日期: ${new Date().toISOString().slice(0, 10)}`,
    ]
    try {
      const branch = Bun.spawnSync(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rt.header.cwd }).stdout.toString().trim()
      if (branch) lines.push(`git 分支: ${branch}`)
    } catch { /* 非 git 仓库 */ }
    // 项目约定：AGENTS.md（工作目录 + 项目根，去重）
    const roots = [...new Set([rt.header.cwd, this.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd])]
    for (const dir of roots) {
      const p = path.join(dir, 'AGENTS.md')
      try {
        const text = fs.readFileSync(p, 'utf8').slice(0, 16_000)
        if (text.trim()) lines.push(`\n项目约定（${p}，必须遵守）：\n${text}`)
      } catch { /* 无 AGENTS.md */ }
    }
    return `\n\n[环境]\n${lines.join('\n')}`
  }

  systemPromptFor(sessionId: string, profile: WorkProfile): string {
    const rt = this.runtime(sessionId)
    let prompt = profile.systemPrompt + rt.lastEnv
    if (rt.fixedPermission) {
      prompt += `\n\n你的权限档位固定为 ${rt.fixedPermission}，创建时设定，不可从内部更改。`
    }
    return prompt
  }

  // ---------- 主循环 ----------
  startRun(sessionId: string, text: string, opts: { source?: Injection['source']; causationId?: string; from?: string; providerIdOverride?: string } = {}): string {
    const rt = this.runtime(sessionId)
    if (rt.activeRun) throw new Error('session busy')
    const runId = newId('run')
    const profile = this.profileFor(sessionId)
    const provider = this.config.provider(opts.providerIdOverride ?? profile.providerId)
    let resolveDone = () => {}
    const done = new Promise<void>((r) => { resolveDone = r })
    const active: ActiveRun = { runId, abort: new AbortController(), soft: false, status: 'running', providerId: provider?.id, done, resolveDone }
    rt.activeRun = active
    rt.pinnedTools = this.buildToolList(sessionId)
    rt.lastEnv = this.buildEnvContext(rt)

    const base = { projectId: rt.header.projectId, sessionId, runId }
    this.commit([
      { t: 'user.msg', ...base, causationId: opts.causationId, payload: { text, source: opts.source ?? 'user', from: opts.from } },
      { t: 'run.started', ...base, payload: { profileId: profile.id, model: provider?.model ?? '(未配置)', providerId: provider?.id ?? '' } },
    ])
    this.broadcast({ type: 'run', sessionId, runId, status: 'running' })

    const loop = async () => {
      let stopReason: any = 'stop'
      let finalText = ''
      let errorText: string | undefined
      try {
        if (!provider) throw new Error('未配置 provider：请在设置页添加并选择')
        // 不设步数上限；由用户中断 / soft 停止 / provider 错误终止
        while (true) {
          this.drainInjections(sessionId, runId)
          if (active.soft) { stopReason = 'interrupted'; break }
          const events = this.store.sessionEvents(sessionId)
          const thinking = provider.thinking !== 'off'
          const rendered = renderContext(events, {
            systemPrompt: this.systemPromptFor(sessionId, profile),
            capability: { thinking, reasoningPassback: provider.reasoningPassback, supportsTools: provider.supportsTools, vision: provider.vision },
            toolVersions: Object.fromEntries((rt.pinnedTools ?? []).map((t) => [t.name, t.version])),
            modelParams: { model: provider.model, ...profile.params, thinking: provider.thinking },
          })
          const tools = this.chatTools(sessionId)
          const body = buildRequestBody(provider, rendered.messages, tools.length ? tools : undefined, profile.params, true)
          // 发送体：图片占位 → data URL（日志仍存占位，保持逐消息去重）
          const sendBody = inlineBlobImages(body, (ref) => this.store.blobGetBytes(ref))
          // 存储瘦身：逐消息 CAS 去重（相同消息跨 step 共享 blob）
          const rawForLog = {
            ...body,
            ...(Array.isArray(body.messages) ? {
              messages: body.messages.map((m: any) => {
                const s = JSON.stringify(m)
                return s.length > 512 ? { $blob: this.store.blobPut(s) } : m
              }),
            } : {}),
          }
          this.commit([{ t: 'llm.request', ...base, payload: { ctxHash: rendered.ctxHash, model: provider.model, raw: rawForLog } }])
          const result = await streamChat(provider, sendBody, active.abort.signal, {
            onDelta: (kind, textDelta, callId) => this.broadcast({ type: 'delta', sessionId, runId, kind, text: textDelta, callId }),
            onRetry: (info) => this.broadcast({ type: 'llm-retry', sessionId, runId, ...info }),
          }, this.retryDelays)
          this.config.calibrate(provider.id, rendered.estimateTokens, result.usage.inputTokens)
          this.commit([{ t: 'llm.response', ...base, payload: { raw: result.message, usage: result.usage, stopReason: result.stopReason } }])
          if (active.soft) { stopReason = 'interrupted'; break }
          if (result.stopReason === 'error') {
            stopReason = 'error'
            errorText = 'provider 终止生成（content_filter 或流错误）'
            finalText = result.message.content
            break
          }
          if (result.message.tool_calls?.length) {
            await this.executeToolCalls(sessionId, runId, result.message.tool_calls, active)
            if (active.soft) { stopReason = 'interrupted'; break }
            continue
          }
          finalText = result.message.content
          stopReason = result.stopReason === 'length' ? 'length' : 'stop'
          if (stopReason === 'length') errorText = '输出达到 max_tokens 上限被截断，可在设置中调大'
          break
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || active.abort.signal.aborted) {
          stopReason = 'interrupted'
        } else {
          stopReason = 'error'
          errorText = String(err?.message ?? err)
        }
        // 补合成 result：所有 started 未 finished 的 tool
        if (!this.closed) this.synthesizeUnfinished(sessionId, runId, 'aborted')
      } finally {
        rt.activeRun = null
        rt.pinnedTools = null
        if (!this.closed) {
          this.commit([{ t: 'run.finished', ...base, payload: { stopReason, finalText, error: errorText } }])
          this.broadcast({ type: 'run', sessionId, runId: null, status: 'idle' })
          try { this.onRunSettled(sessionId, runId, stopReason, finalText || errorText || '') } catch {}
          // 队列推进
          setTimeout(() => { try { this.drainQueue(sessionId) } catch {} }, 0)
        }
        resolveDone()
      }
    }
    loop()
    return runId
  }

  synthesizeUnfinished(sessionId: string, runId: string, outcome: 'aborted' | 'indeterminate', detail?: string) {
    const proj = this.projection(sessionId)
    const events: NewEvent[] = []
    for (const [, tc] of proj.toolCalls) {
      if (tc.finishedSeq === undefined && proj.events.some((e) => e.runId === runId && e.t === 'tool.started' && (e.payload as any).callId === tc.callId)) {
        events.push({
          t: 'tool.finished', projectId: proj.events[0]?.projectId ?? '', sessionId, runId,
          payload: { callId: tc.callId, outcome, error: detail ?? (outcome === 'aborted' ? '执行被中断' : '结果未知') },
        })
      }
    }
    if (events.length) this.commit(events)
  }

  // ---------- 计划执行 + 权限门（逐项判定，最大化并行） ----------
  async executeToolCalls(sessionId: string, runId: string, toolCalls: any[], active: ActiveRun) {
    const rt = this.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const tools = this.hostTools(sessionId)
    const deadlineMs = this.config.settings.tool.deadlineSec * 1000
    const items: PlanItem[] = []
    const rejected: { callId: string; error: string }[] = []

    for (const tc of toolCalls) {
      const ht = tools.find((t) => t.name === tc.function?.name)
      if (!ht) { rejected.push({ callId: tc.id, error: `未知工具 ${tc.function?.name}，可用：${tools.map((t) => t.name).join(', ')}` }); continue }
      let argv: any
      try { argv = JSON.parse(tc.function.arguments || '{}') } catch {
        rejected.push({ callId: tc.id, error: '参数不是合法 JSON（若输出被截断，请减小单次输出或分批）' }); continue
      }
      if (ht.def) {
        const parsed = (ht.def.params as any).safeParse(argv)
        if (!parsed.success) {
          rejected.push({ callId: tc.id, error: `参数校验失败：${JSON.stringify(parsed.error.issues)}。请按 schema 修正后重试。` })
          continue
        }
        argv = parsed.data
      }
      const ctx = this.makeToolContext(sessionId, active.abort.signal, deadlineMs, [])
      try {
        const readonly = ht.def ? (ht.def.readonly || ht.def.readonlyFor?.(argv, ctx) === true) : ht.readonly
        const destructive = ht.def ? ht.def.destructiveFor?.(argv, ctx) === true : ht.plugin!.destructive
        const resourceKeys = ht.def
          ? ht.def.resourceKeys(argv, ctx)
          : await this.supervisor.resourceKeysFor(ht.plugin!.id, ht.plugin!.tool, argv, ht.plugin!.resourceKeys)
        const intent = ht.def ? ht.def.intentFor(argv, ctx) : { kind: 'plugin', resourceKeys, summary: `${ht.name}(${JSON.stringify(argv).slice(0, 120)})` }
        const preview = this.previewFor(ht.name, argv, ctx)
        items.push({ callId: tc.id, tool: ht.name, argv, resourceKeys, readonly, destructive, intent, preview })
      } catch (err: any) {
        rejected.push({ callId: tc.id, error: String(err?.message ?? err) })
      }
    }
    // 校验失败：直接 started+finished(error)，模型可读错误修正
    for (const r of rejected) {
      this.commit([
        { t: 'tool.started', ...base, payload: { callId: r.callId, tool: '(invalid)', toolVersion: '1', argv: {}, resourceKeys: [], readonly: false, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '参数校验失败' } } },
        { t: 'tool.finished', ...base, payload: { callId: r.callId, outcome: 'error', error: r.error } },
      ])
    }
    if (!items.length) return

    const planId = newId('plan')
    this.commit([{ t: 'plan.proposed', ...base, payload: { planId, items } }])

    // 权限门：仅阻塞命中项，其余立即执行
    const mode = this.sessionPermission(sessionId)
    const projectPath = this.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd
    const { blocked, reasons } = evaluatePlan({ items, mode, rules: this.config.settings.sensitiveRules, projectPath })
    const blockedIds = new Set(blocked.map((b) => b.callId))
    const free = items.filter((i) => !blockedIds.has(i.callId))

    if (free.length) await this.execItems(sessionId, runId, free, active, null)
    if (!blocked.length) return
    if (active.abort.signal.aborted || active.soft) {
      this.synthesizeAborted(sessionId, runId, blocked, '中断：未执行')
      return
    }

    // 审批（仅被阻塞子集）
    const approvalId = newId('ap')
    let execItems = blocked
    let decidedEvent: NewEvent | null = null
    if (memoryCovers(this.store, rt.header.projectId, blocked)) {
      for (const b of blocked) this.store.memoryConsume(rt.header.projectId, b.tool, memoryKeysOf(b))
      this.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: blocked.map((b) => b.callId) } }])
      decidedEvent = { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', by: 'memory' } }
    } else {
      this.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: blocked.map((b) => b.callId) } }])
      active.status = 'waiting-approval'
      this.broadcast({ type: 'run', sessionId, runId, status: 'waiting-approval' })
      const decision = await this.waitApproval(sessionId, approvalId, blocked, reasons, active)
      active.status = 'running'
      this.broadcast({ type: 'run', sessionId, runId, status: 'running' })
      if (decision.decision === 'reject') {
        this.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: decision.by } }])
        this.synthesizeAborted(sessionId, runId, blocked, '用户拒绝了该操作。请调整方案或询问用户。')
        return
      }
      if (decision.modifiedPlan) {
        if (decision.by === 'reviewer' && !modifiedPlanWithinBounds(blocked, decision.modifiedPlan)) {
          // 审核模型扩权 → 转人审（重新阻塞）
          const approvalId2 = newId('ap')
          this.commit([{ t: 'approval.requested', ...base, payload: { approvalId: approvalId2, planId, reasons: [...reasons, '审核模型扩大了资源键集合，转人审'], callIds: blocked.map((b) => b.callId) } }])
          const d2 = await this.waitApproval(sessionId, approvalId2, blocked, reasons, active)
          if (d2.decision === 'reject') {
            this.commit([{ t: 'approval.decided', ...base, payload: { approvalId: approvalId2, decision: 'reject', by: d2.by } }])
            this.synthesizeAborted(sessionId, runId, blocked, '用户拒绝')
            return
          }
          decidedEvent = { t: 'approval.decided', ...base, payload: { approvalId: approvalId2, decision: 'approve', by: d2.by } }
        } else {
          execItems = decision.modifiedPlan
        }
      }
      if (!decidedEvent) {
        decidedEvent = { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', modifiedPlan: decision.modifiedPlan, by: decision.by } }
      }
    }
    await this.execItems(sessionId, runId, execItems, active, decidedEvent)
  }

  synthesizeAborted(sessionId: string, runId: string, items: PlanItem[], error: string) {
    const rt = this.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    for (const item of items) {
      this.commit([
        { t: 'tool.started', ...base, payload: { callId: item.callId, tool: item.tool, toolVersion: '1', argv: item.argv, resourceKeys: item.resourceKeys, readonly: item.readonly, destructive: item.destructive, intent: { kind: 'none', resourceKeys: item.resourceKeys, summary: '未执行' } } },
        { t: 'tool.finished', ...base, payload: { callId: item.callId, outcome: 'aborted', error } },
      ])
    }
  }

  /** 并行安全：只读可并行；写操作资源键不相交可并行；Bash/插件写/unknown 独占 */
  private parallelSafe(a: PlanItem, b: PlanItem): boolean {
    if (a.readonly && b.readonly) return true
    const exclusive = (i: PlanItem) => i.tool === 'Bash' || !this.builtin.has(i.tool) || i.resourceKeys.some((k) => k === 'unknown' || k.startsWith('cmd:'))
    if (exclusive(a) || exclusive(b)) return false
    const ka = new Set(a.resourceKeys)
    return b.resourceKeys.every((k) => !ka.has(k))
  }

  /** 分批执行：批内并行、批间顺序；首个 tool.started 与 approval.decided、journal intent 同事务 */
  private async execItems(sessionId: string, runId: string, items: PlanItem[], active: ActiveRun, decidedEvent: NewEvent | null) {
    const rt = this.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const tools = this.hostTools(sessionId)
    const deadlineMs = this.config.settings.tool.deadlineSec * 1000
    const cap = Math.max(1, this.config.settings.tool.parallel)

    // 贪心分批
    const batches: PlanItem[][] = []
    for (const item of items) {
      const last = batches[batches.length - 1]
      if (last && last.length < cap && last.every((b) => this.parallelSafe(b, item))) last.push(item)
      else batches.push([item])
    }

    let first = true
    for (const batch of batches) {
      if (active.soft || active.abort.signal.aborted) {
        if (decidedEvent) { this.commit([decidedEvent]); decidedEvent = null }
        this.synthesizeAborted(sessionId, runId, batch, active.soft ? '软中断：未执行' : '中断')
        continue
      }
      // started + intent 同事务（批内一次 commit）
      const txEvents: NewEvent[] = []
      const txJournal: JournalEntry[] = []
      const sinks = new Map<string, FileOpMeta[]>()
      for (const item of batch) {
        const ht = tools.find((t) => t.name === item.tool)!
        const txId = newId('tx')
        const jBase = { callId: item.callId, txId, projectId: rt.header.projectId, sessionId }
        txJournal.push(...scanIntent(this.store, jBase, item.intent.kind, item.resourceKeys))
        const startedEv: NewEvent = {
          t: 'tool.started', ...base,
          payload: { callId: item.callId, tool: item.tool, toolVersion: ht.version, argv: item.argv, resourceKeys: item.resourceKeys, readonly: item.readonly, destructive: item.destructive, intent: item.intent },
        }
        if (first && decidedEvent) { txEvents.push(decidedEvent); decidedEvent = null }
        txEvents.push(startedEv)
        sinks.set(item.callId, [])
        first = false
      }
      this.commit(txEvents, txJournal)

      await Promise.all(batch.map(async (item) => {
        const ht = tools.find((t) => t.name === item.tool)!
        const metas = sinks.get(item.callId)!
        const txId = newId('tx')
        const jBase = { callId: item.callId, txId, projectId: rt.header.projectId, sessionId }
        // 每项独立 AbortController：超时时真正取消底层工作（杀进程组/插件）
        const ac = new AbortController()
        const onOuterAbort = () => ac.abort()
        if (active.abort.signal.aborted) ac.abort()
        else active.abort.signal.addEventListener('abort', onOuterAbort, { once: true })
        let timedOut = false
        const timer = setTimeout(() => { timedOut = true; ac.abort() }, deadlineMs)
        const ctx = this.makeToolContext(sessionId, ac.signal, deadlineMs, metas)
        const t0 = Date.now()
        let outcome: 'ok' | 'error' | 'aborted' | 'indeterminate' = 'ok'
        let result: ToolResultValue['content'] | undefined
        let error: string | undefined
        try {
          if (ac.signal.aborted && !timedOut) throw new DOMException('aborted', 'AbortError')
          let value: ToolResultValue
          if (ht.def) {
            value = await ht.def.execute(item.argv, ctx)
          } else {
            const r = await this.supervisor.call(ht.plugin!.id, ht.plugin!.tool, item.argv, ac.signal, deadlineMs)
            value = { content: r.content, isError: r.isError }
          }
          if (value.isError) { outcome = 'error'; error = truncateError(typeof value.content === 'string' ? value.content : 'preview' in value.content ? value.content.preview : `[image ${value.content.mediaType}]`) }
          else {
            result = typeof value.content === 'string' && value.content.length > 30000
              ? { blobRef: this.store.blobPut(value.content), size: value.content.length, preview: value.content.slice(0, 2000), truncated: true }
              : value.content
          }
        } catch (err: any) {
          if (timedOut) { outcome = 'indeterminate'; error = truncateError(`工具超时 ${deadlineMs}ms，已取消执行，结果未知`) }
          else if (err?.name === 'AbortError' || active.abort.signal.aborted) { outcome = 'aborted'; error = '执行被中断' }
          else if (err?.indeterminate) { outcome = 'indeterminate'; error = truncateError(`结果未知：${err?.message ?? err}`) }
          else { outcome = 'error'; error = truncateError(String(err?.message ?? err)) }
        } finally {
          clearTimeout(timer)
          active.abort.signal.removeEventListener('abort', onOuterAbort)
        }
        this.commit([{
          t: 'tool.finished', ...base,
          payload: { callId: item.callId, outcome, result, error, durationMs: Date.now() - t0 },
        }], resultEntries(this.store, jBase, metas))
      }))
    }
  }

  previewFor(tool: string, argv: any, ctx: ToolContext): string | undefined {
    try {
      const p = path.resolve(ctx.cwd, argv.file_path ?? '')
      if ((tool === 'Edit' || tool === 'MultiEdit') && fs.existsSync(p)) {
        if (tool === 'MultiEdit') {
          return (argv.edits ?? []).map((e: any, i: number) => `#${i + 1}\n-${String(e.old_string ?? '').slice(0, 200)}\n+${String(e.new_string ?? '').slice(0, 200)}`).join('\n')
        }
        return `--- ${p}\n+++ ${p}\n-${argv.old_string?.slice(0, 400)}\n+${argv.new_string?.slice(0, 400)}`
      }
      if (tool === 'Write') {
        const old = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
        return diffText(old, String(argv.content ?? ''), p)
      }
      if (tool === 'Delete') return `删除 ${p}`
      if (tool === 'Move') return `${argv.source} → ${argv.destination}`
    } catch {}
    return undefined
  }

  waitApproval(sessionId: string, approvalId: string, items: PlanItem[], reasons: string[], active: ActiveRun): Promise<ApprovalDecisionInternal> {
    const rt = this.runtime(sessionId)
    return new Promise((resolve) => {
      let settled = false
      const finish = (d: ApprovalDecisionInternal) => {
        if (settled) return
        settled = true
        rt.approvalWaiters.delete(approvalId)
        resolve(d)
      }
      rt.approvalWaiters.set(approvalId, finish)
      active.abort.signal.addEventListener('abort', () => finish({ decision: 'reject', by: 'user' }), { once: true })
      const s = this.config.settings.approval
      if (s.timeoutSec > 0 && s.onTimeout !== 'wait') {
        setTimeout(async () => {
          if (settled) return
          if (s.onTimeout === 'execute') {
            this.decideApproval(approvalId, 'approve', undefined, false, 'timeout')
          } else if (s.onTimeout === 'reviewer' && s.reviewerProviderId) {
            try {
              const prompt = `你是操作审核员。待审计划(JSON)：\n${JSON.stringify({ reasons, items }, null, 2)}\n只输出 JSON：{"decision":"approve"|"reject","modifiedPlan":可选，资源键集合不得扩大}`
              const text = await this.reviewerFn(s.reviewerProviderId, prompt)
              const m = text.match(/\{[\s\S]*\}/)
              const j = m ? JSON.parse(m[0]) : null
              if (j?.decision === 'approve' || j?.decision === 'reject') {
                this.decideApproval(approvalId, j.decision, j.modifiedPlan, false, 'reviewer')
              }
            } catch { /* 审核失败 → 继续等人审 */ }
          }
        }, s.timeoutSec * 1000)
      }
    })
  }

  /** API 入口：人/记忆/超时/审核 决策。先落盘再 resolve。 */
  decideApproval(approvalId: string, decision: 'approve' | 'reject', modifiedPlan?: PlanItem[], remember = false, by: ApprovalDecisionInternal['by'] = 'user'): { ok: boolean; error?: string } {
    // 找到拥有该待审的 session
    for (const [sessionId, rt] of this.runtimes) {
      const proj = this.projection(sessionId)
      const pa = proj.pendingApprovals.find((a) => a.approvalId === approvalId)
      if (!pa) continue
      if (modifiedPlan && by === 'reviewer' && !modifiedPlanWithinBounds(pa.items, modifiedPlan)) {
        // 扩权 → 不执行决策，保持待审转人审（由调用方处理）
        return { ok: false, error: 'modifiedPlan 扩大资源键集合' }
      }
      const waiter = rt.approvalWaiters.get(approvalId)
      if (!waiter) {
        // 恢复态：待审回待审，决策仅记录，绝不自动执行
        this.commit([{ t: 'approval.decided', projectId: rt.header.projectId, sessionId, payload: { approvalId, decision, modifiedPlan, by } }])
        return { ok: true }
      }
      // 有 waiter：decided 事件与 tool.started 同事务由 execItems 提交；此处先 resolve
      if (remember && decision === 'approve') {
        const s = this.config.settings.approvalMemory
        rememberPlan(this.store, rt.header.projectId, pa.items, s.ttlSec, s.maxUses)
      }
      waiter({ decision, modifiedPlan, by })
      return { ok: true }
    }
    return { ok: false, error: '无此待审' }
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

  // ---------- SubAgent ----------
  treeSessions(rootId: string): SessionHeader[] {
    // 找树根
    let root = this.store.getSession(rootId)!
    while (root.parentSession) root = this.store.getSession(root.parentSession)!
    const all = this.store.listSessions(root.projectId)
    const out: SessionHeader[] = []
    const walk = (id: string) => {
      const s = all.find((x) => x.id === id)
      if (!s) return
      out.push(s)
      for (const c of all.filter((x) => x.parentSession === id)) walk(c.id)
    }
    walk(root.id)
    return out
  }

  async subagentCreate(parentId: string, req: { description: string; prompt: string; name?: string; mode: 'fork' | 'spawn'; background: boolean }): Promise<{ childId: string; name: string }> {
    const parent = this.runtime(parentId)
    const settings = this.config.settings.subagent
    const tree = this.treeSessions(parentId)
    const rootId = tree[0]?.id ?? parentId
    // 容量 = 正在运行的子代理数（结算后释放，可继续对话/复用）
    const runningCount = tree.filter((s) => s.id !== rootId && this.runtimes.get(s.id)?.activeRun).length
    if (runningCount >= settings.maxActive) throw new Error(`并发子代理已达上限（${settings.maxActive} 个正在运行），请等待结算或改用后台模式`)
    const runtimeDepth = this.effectiveDepth(parentId)
    if (runtimeDepth + 1 > settings.maxDepth) throw new Error(`超过最大委派深度 ${settings.maxDepth}`)
    if (req.name === 'lead') throw new Error('lead 为根保留名')
    const siblings = tree.filter((s) => s.parentSession === parentId)
    let local = req.name
    if (!local) {
      let n = 1
      while (siblings.some((s) => s.name.endsWith(`/agent-${n}`) || s.name === `agent-${n}`)) n++
      local = `agent-${n}`
    }
    if (siblings.some((s) => s.name.split('/').pop() === local)) throw new Error(`同级重名 ${local}`)
    const fullName = `${parent.header.name}/${local}`
    const childId = newId('s')
    const mode = req.mode
    const header: SessionHeader = {
      id: childId, projectId: parent.header.projectId, cwd: parent.header.cwd,
      parentSession: parentId, origin: mode, delegationDepth: runtimeDepth + 1,
      isSeeded: mode === 'fork', profileId: parent.header.profileId, name: fullName,
      branchId: 'main', createdAt: Date.now(),
    }
    this.store.putSession(header)
    // 权限创建时永久固定
    const perm = this.sessionPermission(parentId)
    this.store.kvSet(`fixedPerm:${childId}`, perm)
    this.runtime(childId).fixedPermission = perm
    // fork 种子：父日志截到最后一个已完成 Run
    if (mode === 'fork') {
      const seed = seedEvents(this.store.sessionEvents(parentId))
      if (seed.length) {
        this.commit(seed.map((e) => ({
          t: e.t, projectId: header.projectId, sessionId: childId, runId: e.runId,
          payload: e.payload, causationId: `seed:${e.seq}`,
        } as NewEvent)))
      }
    }
    this.commit([
      { t: 'subagent/catalog', projectId: header.projectId, sessionId: parentId, payload: { childId, mode, name: fullName, label: req.description } },
      { t: 'subagent/descriptor', projectId: header.projectId, sessionId: parentId, payload: { childId, descriptor: { description: req.description, prompt: req.prompt } } },
    ])
    // 子会话继承父 run 的 provider 选择
    this.startRun(childId, req.prompt, { providerIdOverride: parent.activeRun?.providerId })
    return { childId, name: fullName }
  }

  effectiveDepth(sessionId: string): number {
    const header = this.store.getSession(sessionId)!
    let runtimeDepth = 0
    let cur: SessionHeader | null = header
    while (cur?.parentSession) { runtimeDepth++; cur = this.store.getSession(cur.parentSession) }
    return Math.max(header.delegationDepth, runtimeDepth)
  }

  awaitSettled(childId: string, signal: AbortSignal): Promise<{ stopReason: string; finalText: string }> {
    // 前台委派：结果经 tool result 返回，标记已消费 → 不再向父级注入重复结算通知
    this.store.kvSet(`settledConsumed:${childId}`, true)
    const proj = this.projection(childId)
    const lastRun = proj.runs[proj.runs.length - 1]
    if (lastRun?.finishedSeq !== undefined) {
      return Promise.resolve({ stopReason: lastRun.stopReason ?? 'stop', finalText: lastRun.finalText ?? lastRun.error ?? '' })
    }
    return new Promise((resolve, reject) => {
      const list = this.settleWaiters.get(childId) ?? []
      const fn = (r: { stopReason: string; finalText: string }) => { resolve(r) }
      list.push(fn)
      this.settleWaiters.set(childId, list)
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })
  }

  onRunSettled(sessionId: string, runId: string, stopReason: string, finalText: string) {
    // awaitSettled 唤醒
    const waiters = this.settleWaiters.get(sessionId)
    if (waiters?.length) {
      this.settleWaiters.delete(sessionId)
      for (const w of waiters) w({ stopReason, finalText })
    }
    // 子 Session 结算：通知父级（前台已 await 消费过的跳过，避免重复注入）
    const header = this.store.getSession(sessionId)!
    if (header.parentSession && !header.retiredAt && !this.store.kvGet(`settledConsumed:${sessionId}`, false)) {
      const parent = this.store.getSession(header.parentSession)
      if (parent && !parent.retiredAt) {
        const text = `agent ${header.name} 已结算 (${stopReason}):\n${finalText}`
        this.deliver(parent.id, text, 'subagent-settled', header.name)
      }
    }
  }

  /** 投递：空闲即启动；运行中注入 Step 边界 */
  deliver(sessionId: string, text: string, source: Injection['source'], from?: string, causationId?: string) {
    const rt = this.runtime(sessionId)
    if (rt.activeRun) {
      rt.injections.push({ text, source, from, causationId })
    } else {
      this.startRun(sessionId, text, { source, from, causationId })
    }
  }

  resolveAgent(fromSessionId: string, nameOrId: string): SessionHeader | null {
    const from = this.store.getSession(fromSessionId)!
    const tree = this.treeSessions(fromSessionId)
    // 相邻血缘：父或子
    const adjacent = tree.filter((s) => s.id === from.parentSession || s.parentSession === fromSessionId)
    const short = nameOrId.split('/').pop()!
    return adjacent.find((s) => s.id === nameOrId || s.name === nameOrId || s.name.split('/').pop() === short) ?? null
  }

  async agentSend(fromSessionId: string, toNameOrId: string, text: string): Promise<{ messageId: string }> {
    const target = this.resolveAgent(fromSessionId, toNameOrId)
    if (!target) throw new Error(`相邻血缘中无 ${toNameOrId}（只能父↔子）`)
    if (target.retiredAt) throw new Error(`${target.name} 已退役`)
    const from = this.store.getSession(fromSessionId)!
    const messageId = newId('msg')
    // inbox 即日志：先落盘再返回 messageId
    this.commit([{
      t: 'message.accepted', projectId: target.projectId, sessionId: target.id,
      payload: { messageId, from: from.name, to: target.id, text },
    }])
    this.deliver(target.id, text, 'agent-message', from.name, messageId)
    return { messageId }
  }

  agentList(sessionId: string, scope: 'children' | 'descendants'): { id: string; name: string; label: string; status: 'running' | 'idle' | 'retired'; mode: string }[] {
    const tree = this.treeSessions(sessionId)
    const rows = scope === 'children'
      ? tree.filter((s) => s.parentSession === sessionId)
      : tree.filter((s) => s.id !== sessionId && this.isDescendant(s, sessionId))
    return rows.filter((s) => !s.retiredAt).map((s) => {
      const rt = this.runtimes.get(s.id)
      const catalog = this.projection(sessionId).agents.get(s.id)
      return {
        id: s.id, name: s.name, label: catalog?.label ?? '',
        status: rt?.activeRun ? 'running' : 'idle', mode: s.origin ?? 'spawn',
      }
    })
  }

  isDescendant(s: SessionHeader, ancestorId: string): boolean {
    let cur: SessionHeader | null = s
    while (cur?.parentSession) {
      if (cur.parentSession === ancestorId) return true
      cur = this.store.getSession(cur.parentSession)
    }
    return false
  }

  retire(sessionId: string, reason: string) {
    const header = this.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    if (header.parentSession) {
      this.interrupt(sessionId, 'hard')
      this.commit([{ t: 'subagent/retired', projectId: header.projectId, sessionId: header.parentSession, payload: { childId: sessionId, reason } }])
    }
    header.retiredAt = Date.now()
    this.store.putSession(header)
    const rt = this.runtimes.get(sessionId)
    if (rt) rt.header = header
  }

  // ---------- 分叉 / 回放 ----------
  fork(sessionId: string, fromSeq: number): { newSessionId: string } {
    const src = this.store.getSession(sessionId)!
    const events = this.store.sessionEvents(sessionId).filter((e) => e.seq <= fromSeq)
    const newSessionId = newId('s')
    const branchId = newId('br')
    const header: SessionHeader = {
      ...src, id: newSessionId, parentSession: null, origin: 'fork', delegationDepth: 0,
      isSeeded: true, name: `${src.name.split('/').pop()}-fork-${branchId.slice(0, 4)}`, branchId, createdAt: Date.now(), retiredAt: null,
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

  replay(sessionId: string): { steps: { request: any; response: any; tools: { started: any; finished: any }[] }[] } {
    const events = this.store.sessionEvents(sessionId)
    const steps: { request: any; response: any; tools: { started: any; finished: any }[] }[] = []
    let cur: { request: any; response: any; tools: { started: any; finished: any }[] } | null = null
    const byCall = new Map<string, { started: any; finished: any }>()
    for (const e of events) {
      if (e.t === 'llm.request') { cur = { request: e.payload, response: null, tools: [] }; steps.push(cur) }
      else if (e.t === 'llm.response' && cur) cur.response = e.payload
      else if (e.t === 'tool.started') {
        const t = { started: e.payload, finished: null }
        byCall.set(e.payload.callId, t)
        cur?.tools.push(t)
      } else if (e.t === 'tool.finished') {
        const t = byCall.get(e.payload.callId)
        if (t) t.finished = e.payload
      }
    }
    return { steps }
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
function truncateError(s: string): string {
  if (s.length <= 10000) return s
  return s.slice(0, 5000) + `\n…[截断 ${s.length - 10000} 字符]…\n` + s.slice(-5000)
}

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