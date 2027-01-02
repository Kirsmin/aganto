// ToolExecutor：硬执行策略（计划模式封锁等）→ 权限审批门 → 分批并行/独占执行 + 工具上下文构造。
import * as path from 'node:path'
import * as fs from 'node:fs'
import { newId, GIT_READONLY_OPS, type NewEvent, type JournalEntry, type PlanItem, type TodoItem, type PermissionMode } from '@aganto/schema'
import {
  containsSudoCommand, buildBashSpawnPlan, stopSystemdUnit,
  type ToolContext, type FileOpMeta, type ToolResultValue, type BashSandboxSpec,
} from '@aganto/tools'
import { scanIntent, resultEntries } from './fsjournal.js'
import { evaluatePlan, evaluateCapability, memoryCovers, memoryKeysOf, resolveRealPath, sessionRulesCover, modifiedPlanWithinBounds } from './gate.js'
import { HoldQueue } from './holdqueue.js'
import { matchPlanRegionBlacklist } from './plan-blacklist.js'
import { diffText, type Host, type ActiveRun, type Job } from './host.js'
import { readProcStat } from './jobs.js'
import { takeWorkspaceSnapshot, snapshotJournalEntries, type SnapStamp } from './wssnapshot.js'
import { isInsideDir, findChainAgentsMd, readAgentsMdFile, isAgentsMdName, formatAgentsMdBlock } from './agentsmd.js'

export const JOB_BUF_CAP = 200_000
export const JOB_MAX = 50

const PLAN_SAFE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'expand', 'skill', 'list_agents', 'agent_output', 'job_output', 'web_fetch', 'TodoWrite', 'present_plan', 'ask_user_question'])

type PolicyDecision = { kind: 'exec' } | { kind: 'deny'; reason: string }

/** 贪心分批（纯函数）：批内并行安全、批间顺序；cap 为批容量 */
export function batchItems<T>(items: T[], cap: number, safe: (a: T, b: T) => boolean): T[][] {
  const batches: T[][] = []
  for (const item of items) {
    const last = batches[batches.length - 1]
    if (last && last.length < cap && last.every((b) => safe(b, item))) last.push(item)
    else batches.push([item])
  }
  return batches
}

function cleanSudoJobEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (k === 'BASH_ENV' || k === 'ENV' || k === 'SHELLOPTS' || k === 'BASHOPTS' || k === 'BASH_XTRACEFD') continue
    out[k] = v
  }
  return out
}

export class ToolExecutor {
  constructor(private host: Host) {}

  makeToolContext(
    sessionId: string, signal: AbortSignal, deadlineMs: number, metaSink: FileOpMeta[],
    opts: { callId?: string; planId?: string; bashSandbox?: BashSandboxSpec; sudoPassword?: string } = {},
  ): ToolContext {
    const host = this.host
    const rt = host.runtime(sessionId)
    const workspaceRoot = host.workspaceRootsFor(sessionId)[0]
    return {
      sessionId, callId: opts.callId, projectId: rt.header.projectId, cwd: rt.header.cwd,
      workspaceRoot,
      signal, deadlineMs,
      ...(opts.bashSandbox ? { bashSandbox: opts.bashSandbox } : {}),
      ...(opts.sudoPassword ? { sudoPassword: opts.sudoPassword } : {}),
      ...(host.sudoBinary ? { sudoBinary: host.sudoBinary } : {}),
      enabledTools: host.hostTools(sessionId).map((t) => t.name),
      services: {
        fs: {
          async writeFile(p, content, writeOpts) { const m = await host.fsService.writeFile(p, content, writeOpts); metaSink.push(m); return m },
          async deleteFile(p) { const m = await host.fsService.deleteFile(p); metaSink.push(m); return m },
          async moveFile(s, d) { const m = await host.fsService.moveFile(s, d); metaSink.push(m); return m },
        },
        blobPut: async (data) => host.store.blobPut(data),
        blobGet: async (ref) => host.store.blobGet(ref),
        markRead: (p, hash) => {
          const abs = path.resolve(rt.header.cwd, p)
          rt.reads.add(abs)
          if (hash) rt.readHashes.set(abs, hash)
          else rt.readHashes.delete(abs)
        },
        hasRead: (p, hash) => {
          const abs = path.resolve(rt.header.cwd, p)
          if (!rt.reads.has(abs)) return false
          if (!hash) return true
          const stored = rt.readHashes.get(abs)
          return !stored || stored === hash
        },
        subagents: {
          create: (req) => host.subagentCreate(sessionId, req),
          awaitSettled: (childId, sig) => host.awaitSettled(childId, sig),
          send: (toNameOrId, text) => host.agentSend(sessionId, toNameOrId, text),
          list: (scope) => host.agentList(sessionId, scope),
          inspect: (agentKey, limit) => host.agentInspect(sessionId, agentKey, limit),
          wait: (agentKey, timeoutMs, sig) => host.agentWait(sessionId, agentKey, timeoutMs, sig),
          interrupt: (agentKey, level, message) => host.agentInterrupt(sessionId, agentKey, level, message),
          retire: (agentKey, reason) => host.agentRetire(sessionId, agentKey, reason),
        },
        jobs: {
          start: async (command, cwd, timeoutSec, jobOpts) => {
            if (host.jobs.size >= JOB_MAX) {
              const oldestDone = [...host.jobs.entries()].find(([, j]) => j.done)
              if (oldestDone) host.jobs.delete(oldestDone[0])
              else throw new Error(`后台任务数已达上限 ${JOB_MAX}，请先 job_kill 旧任务`)
            }
            const plan = await buildBashSpawnPlan({
              command, cwd,
              ...(jobOpts?.sandbox ? { sandbox: jobOpts.sandbox } : {}),
              ...(jobOpts?.sudoPassword ? { sudoPassword: jobOpts.sudoPassword } : {}),
              ...(jobOpts?.sudoBinary || host.sudoBinary ? { sudoBinary: jobOpts?.sudoBinary || host.sudoBinary } : {}),
            })
            if (!plan.ok) throw new Error(plan.error)
            const jobId = newId('job')
            const proc = Bun.spawn(plan.argv, {
              cwd, stdin: plan.stdinData !== undefined ? 'pipe' : 'ignore', stdout: 'pipe', stderr: 'pipe', detached: true,
              ...(plan.stdinData !== undefined ? { env: cleanSudoJobEnv() } : {}),
            } as any)
            if (plan.stdinData !== undefined) {
              try { (proc.stdin as any).write(plan.stdinData); await (proc.stdin as any).end() } catch { /* ignore */ }
            }
            const startedAt = Date.now()
            const stat = readProcStat(proc.pid)
            const pgid = stat?.pgid ?? proc.pid
            const startTicks = stat?.startTicks ?? null
            const job: Job = {
              jobId, projectId: rt.header.projectId, command, cwd, sessionId, buf: '', base: 0, done: false, exitCode: null,
              proc, timer: null, startedAt, pid: proc.pid, pgid, startTicks, status: 'running',
              ...(plan.unit ? { unit: plan.unit } : {}),
              ...(plan.scope ? { scope: plan.scope } : {}),
              ...(plan.systemctl ? { systemctl: plan.systemctl } : {}),
            }
            host.jobs.set(jobId, job)
            try {
              host.store.jobPut({
                jobId, sessionId: sessionId ?? null, projectId: rt.header.projectId, command, cwd,
                pid: proc.pid ?? null, pgid, startTicks, startedAt, done: false, exitCode: null, status: 'running',
              })
            } catch { /* 持久化失败不影响运行 */ }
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
              const status = job.status === 'timeout' ? 'timeout' : (job.status === 'killed' ? 'killed' : 'exited')
              job.status = status
              if (job.timer) { clearTimeout(job.timer); job.timer = null }
              try { if (job.jobId) host.store.jobFinish(job.jobId, job.exitCode, status) } catch { /* host 已关闭 */ }
            })
            if (timeoutSec > 0) {
              job.timer = setTimeout(() => {
                job.status = 'timeout'
                if (job.unit && job.scope) stopSystemdUnit(job.unit, job.scope, job.systemctl)
                try { process.kill(-(pgid || proc.pid), 'SIGKILL') } catch { try { proc.kill() } catch {} }
              }, timeoutSec * 1000)
            }
            await new Promise((r) => setTimeout(r, 200))
            return { jobId, preview: job.buf.slice(0, 2000) }
          },
          output: (jobId, offset = 0) => {
            const job = host.jobs.get(jobId)
            if (!job) {
              const row = host.store.jobGet(jobId)
              if (!row) throw new Error(`无此 job ${jobId}（可能已被淘汰或 host 重启）`)
              return {
                output: `[输出不可用] 后台任务记录已持久化恢复（host 重启前的内存输出未落盘）：${row.command} · 状态 ${row.status}`,
                total: 0, done: row.done, exitCode: row.exitCode, command: row.command, nextOffset: 0, droppedChars: 0,
              }
            }
            const droppedChars = offset < job.base ? job.base - offset : 0
            const start = Math.max(0, offset - job.base)
            const slice = job.buf.slice(start)
            return { output: slice, total: job.base + job.buf.length, done: job.done, exitCode: job.exitCode, command: job.command, nextOffset: job.base + job.buf.length, droppedChars }
          },
          kill: (jobId) => {
            if (!host.jobs.has(jobId) && !host.store.jobGet(jobId)) throw new Error(`无此 job ${jobId}`)
            return host.killJob(jobId)
          },
          list: () => host.listJobs(sessionId).map((j) => ({ jobId: j.id, command: j.command, done: j.done, exitCode: j.exitCode })),
        },
        interaction: {
          presentPlan: (plan, sig) => host.presentPlanInteractive(sessionId, opts.callId ?? '', plan, sig),
          askQuestion: (questions, sig) => host.askQuestionInteractive(sessionId, opts.callId ?? '', questions, sig),
          requestPermission: (mode, reason, sig) => host.requestPermissionInteractive(sessionId, opts.callId ?? '', opts.planId ?? '', mode, reason, sig),
        },
        getTodos: () => host.projection(sessionId).todos,
      },
    }
  }

  private async computeItem(ht: any, callId: string, argv: any, sessionId: string, active: ActiveRun, deadlineMs: number): Promise<PlanItem> {
    const host = this.host
    const ctx = this.makeToolContext(sessionId, active.abort.signal, deadlineMs, [], { callId })
    const readonly = ht.def ? (ht.def.readonly || ht.def.readonlyFor?.(argv, ctx) === true) : ht.readonly
    const destructive = ht.def ? ht.def.destructiveFor?.(argv, ctx) === true : ht.mcp ? ht.mcp.destructive : ht.plugin!.destructive
    const resourceKeys = ht.def
      ? ht.def.resourceKeys(argv, ctx)
      : ht.mcp
        ? ['unknown']
        : await host.supervisor.resourceKeysFor(ht.plugin!.id, ht.plugin!.tool, argv, ht.plugin!.resourceKeys)
    let intent: any = ht.def
      ? ht.def.intentFor(argv, ctx)
      : { kind: ht.mcp ? 'mcp' : 'plugin', resourceKeys, summary: `${ht.name}(${JSON.stringify(argv).slice(0, 120)})` }
    if (ht.name === 'web_fetch') {
      const url = String(argv?.url ?? '')
      intent = { kind: 'network', resourceKeys: url ? [url] : [], summary: intent.summary }
    }
    const preview = this.previewFor(ht.name, argv, ctx)
    return {
      callId, tool: ht.name, argv, resourceKeys, readonly,
      destructive, intent, preview,
    }
  }

  /** 硬执行策略：不可通过普通审批/审批记忆/full 档位绕过；计划模式状态实时读取（可被人在拒绝窗口内单次显式批准放行） */
  policyFor(sessionId: string, item: PlanItem): PolicyDecision {
    const host = this.host
    const rt = host.runtime(sessionId)
    const planOn = host.planModeEffective(sessionId)

    if (item.tool === 'request_permission') {
      if (!host.interactive) return { kind: 'deny', reason: '非交互模式不支持提权弹窗' }
      return { kind: 'exec' }
    }
    if (item.tool === 'Bash' && !planOn && containsSudoCommand(String(item.argv?.command ?? ''))) {
      if (!host.interactive) return { kind: 'deny', reason: '非交互模式不支持 sudo 密码审核，命令未执行' }
    }

    if (item.tool === 'present_plan' && !planOn) {
      return { kind: 'deny', reason: 'present_plan 仅在计划模式开启时可用。若计划已批准，请直接执行已批准的计划，无需重复呈递。' }
    }
    if (item.tool === 'ask_user_question') {
      if (!host.interactive || rt.header.parentSession) {
        return { kind: 'deny', reason: '当前为子代理或非交互运行，无法向用户发起交互提问。请根据已有信息自行决策并继续。' }
      }
    }
    if (!planOn) return { kind: 'exec' }

    // 计划模式 Bash：不做静态白名单准入，全部放行进 readonly systemd 沙箱（网络不限），由内核强制只读。
    // 命令参数错误/未读即编辑由工具自身返回精确错误；仅用户配置的 planRegionBlacklist 命中项在主循环走挂起授权队列。
    if (item.tool === 'Bash') return { kind: 'exec' }
    if (PLAN_SAFE_TOOLS.has(item.tool)) return { kind: 'exec' }
    if (item.tool === 'git' && GIT_READONLY_OPS.has(String(item.argv?.op ?? ''))) return { kind: 'exec' }
    if (!host.builtin.has(item.tool) && item.readonly) return { kind: 'exec' }
    return {
      kind: 'deny',
      reason: `计划模式为只读模式：在用户通过 present_plan 按钮确认计划前，禁止调用直接改盘/产生宿主副作用的工具 ${item.tool}（本次调用未执行、未修改磁盘；处置类型：拒绝）。Bash 可在只读沙箱内自由运行只读与远端查询命令；如需修改文件或系统，请完成只读调研后调用 present_plan 呈递执行计划。`,
    }
  }

  private denyItems(sessionId: string, runId: string, group: Array<{ item: PlanItem; reason: string }>) {
    if (!group.length) return
    const host = this.host
    const rt = host.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const tools = host.hostTools(sessionId)
    const evs: NewEvent[] = []
    for (const { item, reason } of group) {
      const ht = tools.find((t) => t.name === item.tool)
      evs.push({
        t: 'tool.started', ...base,
        payload: {
          callId: item.callId, tool: item.tool, toolVersion: ht?.version ?? '1',
          argv: item.argv, resourceKeys: item.resourceKeys, readonly: item.readonly, destructive: item.destructive,
          intent: item.intent ?? { kind: 'none', resourceKeys: [], summary: '策略拦截，未执行' },
        },
      })
      evs.push({ t: 'tool.finished', ...base, payload: { callId: item.callId, outcome: 'error', error: reason, durationMs: 0 } })
    }
    host.commit(evs)
  }

  async executeToolCalls(sessionId: string, runId: string, toolCalls: any[], active: ActiveRun) {
    const host = this.host
    const rt = host.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const tools = host.hostTools(sessionId)
    const deadlineMs = host.config.settings.tool.deadlineSec * 1000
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
          rejected.push({ callId: tc.id, error: `参数校验失败：${formatZodIssues(parsed.error)}。请按工具参数说明修正后重试。` })
          continue
        }
        argv = parsed.data
      }
      try {
        items.push(await this.computeItem(ht, tc.id, argv, sessionId, active, deadlineMs))
      } catch (err: any) {
        rejected.push({ callId: tc.id, error: String(err?.message ?? err) })
      }
    }
    for (const r of rejected) {
      host.commit([
        { t: 'tool.started', ...base, payload: { callId: r.callId, tool: '(invalid)', toolVersion: '1', argv: {}, resourceKeys: [], readonly: false, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '参数校验失败' } } },
        { t: 'tool.finished', ...base, payload: { callId: r.callId, outcome: 'error', error: r.error } },
      ])
    }
    if (!items.length) return

    const planId = newId('plan')
    host.commit([{ t: 'plan.proposed', ...base, payload: { planId, items } }])

    const projectId = rt.header.projectId
    const roots = host.workspaceRootsFor(sessionId)
    const projectPath = roots[0]
    const workspaceRoots = roots.slice(1)
    const rules = host.config.settings.sensitiveRules

    // 严格按模型给定顺序推进：硬拒绝段直接返回错误（不弹 3 秒挽回审批）；sudo 项逐个走密码弹窗；
    // 其余项先过能力层，再过敏感规则门（规则模式人审 / 审核模式模型裁决，转人工后无限挂起）。
    const evalGate = (arr: PlanItem[], mode?: PermissionMode) =>
      evaluatePlan({ items: arr, mode: mode ?? host.sessionPermission(sessionId), rules, projectPath, workspaceRoots })
    const capabilityOf = (it: PlanItem) =>
      evaluateCapability({ item: it, mode: host.sessionPermission(sessionId), projectPath, workspaceRoots, cwd: rt.header.cwd })
    const classify = (it: PlanItem): { type: 'deny' | 'sudo' | 'normal' | 'hold'; reason: string } => {
      const pol = this.policyFor(sessionId, it)
      if (pol.kind === 'deny') return { type: 'deny', reason: pol.reason }
      // 计划模式 Bash 一律留在只读沙箱，不进入宿主机 sudo 密码直跑通道
      const planBash = it.tool === 'Bash' && host.planModeEffective(sessionId)
      if (!planBash && it.tool === 'Bash' && containsSudoCommand(String(it.argv?.command ?? ''))) return { type: 'sudo', reason: '' }
      const cap = capabilityOf(it)
      if (cap.kind === 'deny') return { type: 'deny', reason: cap.reason }
      if (planBash) {
        const blacklistRules = host.config.settings.planRegionBlacklist ?? []
        if (blacklistRules.length) {
          const command = String(it.argv?.command ?? '')
          const effCwd = it.argv?.cwd ? path.resolve(rt.header.cwd, String(it.argv.cwd)) : rt.header.cwd
          const pathKeys = it.resourceKeys.filter((k) => !k.startsWith('cmd:') && path.isAbsolute(k))
          const hits = matchPlanRegionBlacklist({ paths: pathKeys, command, cwd: effCwd }, blacklistRules)
          if (hits.length) {
            const detail = hits.map((h) => `规则「${h.rule}」(${h.kind === 'glob' ? 'glob' : '路径'}) 命中目标 ${h.target}`).join('；')
            return {
              type: 'hold',
              reason: `计划模式保护路径命中：${detail}；目标命令：${command.slice(0, 200)}；处置类型：挂起等待人工授权（批准后仍在只读沙箱执行）`,
            }
          }
        }
      }
      return { type: 'normal', reason: '' }
    }

    let i = 0
    while (i < items.length) {
      if (active.soft || active.abort.signal.aborted) {
        this.synthesizeAborted(sessionId, runId, items.slice(i), active.soft ? '软中断：未执行' : '中断：未执行')
        return
      }
      const cls = classify(items[i])

      if (cls.type === 'deny') {
        let j = i
        const entries: Array<{ item: PlanItem; reason: string }> = []
        while (j < items.length) {
          const c = classify(items[j])
          if (c.type !== 'deny') break
          entries.push({ item: items[j], reason: c.reason })
          j++
        }
        this.denyItems(sessionId, runId, entries)
        i = j
        continue
      }

      if (cls.type === 'sudo') {
        const state = await this.runOneSudo(sessionId, runId, planId, items[i], items.slice(i), active)
        if (state === 'stop') return
        i++
        continue
      }

      // hold：命中保护路径的条目进入通用挂起队列；拒绝只跳过该组，后续条目继续处理
      if (cls.type === 'hold') {
        let j = i
        const reasonMap = new Map<string, string>()
        while (j < items.length) {
          const c = classify(items[j])
          if (c.type !== 'hold') break
          reasonMap.set(items[j].callId, c.reason)
          j++
        }
        const q = new HoldQueue(host)
        for (const it of items.slice(i, j)) {
          q.enqueue({ item: it, reasons: [reasonMap.get(it.callId) || cls.reason], groupKey: 'plan-region-blacklist' })
        }
        const st = await q.run(sessionId, active, {
          planId,
          execute: async (approved) => {
            await this.execItems(sessionId, runId, approved, active, [], undefined, planId)
            return (active.soft || active.abort.signal.aborted) ? 'stop' : 'continue'
          },
          reject: (rejected) => {
            this.denyItems(sessionId, runId, rejected.map((r) => ({ item: r.item, reason: r.message })))
          },
        })
        if (st === 'stopped') return
        i = j
        continue
      }

      // normal：连续免审段合并执行
      if (!evalGate([items[i]]).blocked.length) {
        let j = i + 1
        while (j < items.length && classify(items[j]).type === 'normal' && !evalGate([items[j]]).blocked.length) j++
        await this.execItems(sessionId, runId, items.slice(i, j), active, [], undefined, planId)
        i = j
        continue
      }

      // 连续需审核段（一个 barrier）
      let j = i + 1
      while (j < items.length && classify(items[j]).type === 'normal' && evalGate([items[j]]).blocked.length) j++
      const segItems = items.slice(i, j)
      const reasons = evalGate(segItems).reasons

      const sessionCovered = sessionRulesCover(host.sessionApprovalRules.get(sessionId) ?? [], segItems)
      if (sessionCovered || memoryCovers(host.store, projectId, segItems)) {
        if (!sessionCovered) for (const b of segItems) host.store.memoryConsume(projectId, b.tool, memoryKeysOf(b))
        const approvalId = newId('ap')
        const pair: NewEvent[] = [
          { t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: segItems.map((b) => b.callId), kind: 'tool' } },
          { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', by: 'memory' } },
        ]
        await this.execItems(sessionId, runId, segItems, active, pair, undefined, planId)
        i = j
        continue
      }

      const approvalId = newId('ap')
      let modelNote: string | undefined
      if (host.config.settings.approval.reviewMode === 'model') {
        const mr = await this.reviewSegmentByModel(sessionId, runId, planId, approvalId, segItems, reasons, active)
        if (mr.kind === 'abort') {
          this.synthesizeAborted(sessionId, runId, items.slice(i), active.soft ? '软中断：未执行' : '中断：未执行')
          return
        }
        if (mr.kind === 'reject') {
          this.synthesizeAborted(sessionId, runId, items.slice(i), mr.message)
          return
        }
        if (mr.kind === 'approve') {
          await this.execItems(sessionId, runId, mr.items, active, mr.events, undefined, planId)
          i = j
          continue
        }
        modelNote = mr.note
      }

      // 人工确认：无任何超时，waitApproval 的 finish 负责落唯一 approval.decided
      const pendingReasons = [...new Set([...reasons, ...(modelNote ? [modelNote] : [])])]
      host.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons: pendingReasons, callIds: segItems.map((b) => b.callId), kind: 'tool' } }])
      active.status = 'waiting-approval'
      host.broadcastRun(sessionId, runId, 'waiting-approval')
      const decision = await host.waitApproval(sessionId, approvalId, segItems, pendingReasons, active, { kind: 'tool' })

      if (active.soft || active.abort.signal.aborted) {
        this.synthesizeAborted(sessionId, runId, items.slice(i), active.soft ? '软中断：未执行' : '中断：未执行')
        return
      }
      if (decision.decision === 'reject') {
        const msg = decision.feedback
          ? `用户拒绝了该操作，并给出反馈：${decision.feedback}\n请根据用户反馈调整方案或询问用户，不要原样重试被拒绝的调用。`
          : '用户拒绝了该操作。请调整方案或询问用户。'
        this.synthesizeAborted(sessionId, runId, items.slice(i), msg)
        return
      }
      await this.execItems(sessionId, runId, segItems, active, [], undefined, planId)
      i = j
    }
  }

  /** 单个 sudo 命令：专属密码弹窗无限挂起；验证通过后才把一次性密码放入内存 map 供该调用消费 */
  private async runOneSudo(sessionId: string, runId: string, planId: string, it: PlanItem, remaining: PlanItem[], active: ActiveRun): Promise<'continue' | 'stop'> {
    const host = this.host
    const rt = host.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const approvalId = newId('ap')
    const reasons = ['sudo 命令需要用户审核并验证系统密码']
    host.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: [it.callId], kind: 'sudo' } }])
    active.status = 'waiting-approval'
    host.broadcastRun(sessionId, runId, 'waiting-approval')
    const waitP = host.waitApproval(sessionId, approvalId, [it], reasons, active, { kind: 'sudo' })
    host.requestSudoInsight(sessionId, approvalId, { command: String(it.argv?.command ?? ''), active })
    const d = await waitP

    if (active.soft || active.abort.signal.aborted) {
      this.synthesizeAborted(sessionId, runId, remaining, active.soft ? '软中断：未执行' : '中断：未执行')
      return 'stop'
    }
    if (d.decision !== 'approve' || !d.sudoPassword) {
      const msg = d.feedback ? `用户未批准 sudo 执行：${d.feedback}` : '用户拒绝了 sudo 命令，未执行。'
      this.synthesizeAborted(sessionId, runId, remaining, msg)
      return 'stop'
    }
    const secrets = new Map<string, string>([[it.callId, d.sudoPassword]])
    try {
      await this.execItems(sessionId, runId, [it], active, [], secrets, planId)
    } finally {
      secrets.clear()
    }
    if (active.soft || active.abort.signal.aborted) {
      this.synthesizeAborted(sessionId, runId, remaining.slice(1), active.soft ? '软中断：未执行' : '中断：未执行')
      return 'stop'
    }
    return 'continue'
  }

  /** 审核模式：模型 approve / reject / escalate；escalate 或任何失败转人工（不在模型失败时自动拒绝审批） */
  private async reviewSegmentByModel(
    sessionId: string, runId: string, planId: string, approvalId: string, segItems: PlanItem[], reasons: string[], active: ActiveRun,
  ): Promise<
    | { kind: 'approve'; items: PlanItem[]; events: NewEvent[] }
    | { kind: 'reject'; message: string }
    | { kind: 'human'; note?: string }
    | { kind: 'abort' }
  > {
    const host = this.host
    const rt = host.runtime(sessionId)
    const providerId = host.config.settings.approval.reviewerProviderId || ''
    if (!providerId) return { kind: 'human' }

    const compactItems = segItems.map((it) => ({ tool: it.tool, argv: it.argv, resourceKeys: it.resourceKeys, readonly: it.readonly, destructive: it.destructive, preview: it.preview?.slice(0, 2000) }))
    const itemsJson = JSON.stringify(compactItems, null, 2).slice(0, 80_000)
    const prompt =
      `你是操作审核员。根据操作风险决定 approve（安全且符合当前模式）、reject（明显有害/不应执行）或 escalate（影响不明、需用户本人判断）。\n` +
      `只输出 JSON：{"decision":"approve"|"reject"|"escalate","feedback":"可选说明","modifiedPlan":可选（仅限不扩大原资源范围的同 callId argv 修订）}\n` +
      `当前模式：${host.sessionPermission(sessionId)}；工作目录：${rt.header.cwd}\n触发原因：\n${reasons.join('\n')}\n待审操作(JSON)：\n${itemsJson}`

    let onAbort: (() => void) | null = null
    const abortP = new Promise<'abort'>((resolve) => {
      if (active.abort.signal.aborted || active.soft) resolve('abort')
      else { onAbort = () => resolve('abort'); active.abort.signal.addEventListener('abort', onAbort, { once: true }) }
    })
    let result: { kind: 'ok'; text: string } | { kind: 'err'; error: string } | { kind: 'abort' }
    try {
      result = await Promise.race([
        host.reviewerFn(providerId, prompt)
          .then((text) => ({ kind: 'ok' as const, text }))
          .catch((e: any) => ({ kind: 'err' as const, error: String(e?.message ?? e).slice(0, 300) })),
        abortP.then(() => ({ kind: 'abort' as const })),
      ])
    } finally {
      if (onAbort) active.abort.signal.removeEventListener('abort', onAbort)
    }

    if (result.kind === 'abort' || active.soft || active.abort.signal.aborted) return { kind: 'abort' }

    const base = { projectId: rt.header.projectId, sessionId, runId }
    const emitFailed = (error: string) => {
      try { host.commit([{ t: 'approval.reviewer_failed', ...base, payload: { approvalId, error } }]) } catch { /* ignore */ }
    }

    if (result.kind === 'err') {
      emitFailed(`审核模型请求失败，转人工确认：${result.error}`)
      return { kind: 'human', note: `审核模型暂不可用（${result.error.slice(0, 120)}），请人工确认` }
    }

    let j: any = null
    try {
      const m = result.text.match(/\{[\s\S]*\}/)
      j = m ? JSON.parse(m[0]) : null
    } catch { j = null }

    if (j?.decision === 'reject') {
      const feedbackText = String(j.feedback || '').trim().slice(0, 1000)
      host.commit([
        { t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: segItems.map((b) => b.callId), kind: 'tool' } },
        { t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: 'reviewer', ...(feedbackText ? { feedback: feedbackText } : {}) } },
      ])
      return {
        kind: 'reject',
        message: feedbackText
          ? `审核模型拒绝了该操作，理由：${feedbackText}\n请调整方案或询问用户，不要原样重试。`
          : '审核模型拒绝了该操作。请调整方案或询问用户。',
      }
    }

    if (j?.decision === 'approve') {
      let runItems = segItems
      let modified = false
      if (Array.isArray(j.modifiedPlan) && j.modifiedPlan.length) {
        if (!modifiedPlanWithinBounds(segItems, j.modifiedPlan)) {
          emitFailed('审核模型修改计划扩大资源键集合，转人工确认')
          return { kind: 'human', note: '审核模型修改计划超出原范围，请人工确认' }
        }
        const deadlineMs = host.config.settings.tool.deadlineSec * 1000
        const re = await this.recomputeModifiedPlan(sessionId, segItems, j.modifiedPlan, active, deadlineMs)
        if (!re.ok || !modifiedPlanWithinBounds(segItems, re.items)) {
          emitFailed(`审核模型修改计划无效（${re.ok ? '资源键越界' : re.error}），转人工确认`)
          return { kind: 'human', note: '审核模型修改计划无效，请人工确认' }
        }
        // 能力层/计划策略/不引入 sudo 校验：审核模型不能借改参绕过沙箱与模式边界
        for (const it of re.items) {
          const roots = host.workspaceRootsFor(sessionId)
          const pol = this.policyFor(sessionId, it)
          const cap = evaluateCapability({
            item: it, mode: host.sessionPermission(sessionId), projectPath: roots[0], workspaceRoots: roots.slice(1), cwd: rt.header.cwd,
          })
          const hasSudo = it.tool === 'Bash' && containsSudoCommand(String(it.argv?.command ?? ''))
          if (pol.kind !== 'exec' || cap.kind !== 'exec' || hasSudo) {
            emitFailed('审核模型修改后的计划超出当前能力边界，转人工确认')
            return { kind: 'human', note: '审核模型修改后的计划超出当前能力边界，请人工确认（可批准原操作或改申请提权）' }
          }
        }
        runItems = re.items
        modified = true
      }
      const events: NewEvent[] = [
        { t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: segItems.map((b) => b.callId), kind: 'tool' } },
        { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', by: 'reviewer', ...(modified ? { modifiedPlan: runItems } : {}) } },
      ]
      return { kind: 'approve', items: runItems, events }
    }

    // escalate 或非标准 JSON：不执行、不拒绝，直接转人工确认
    return { kind: 'human', ...(j?.decision === 'escalate' && j.feedback ? { note: `审核模型建议人工确认：${String(j.feedback).slice(0, 200)}` } : {}) }
  }

  private async recomputeModifiedPlan(sessionId: string, original: PlanItem[], modified: PlanItem[], active: ActiveRun, deadlineMs: number): Promise<{ ok: true; items: PlanItem[] } | { ok: false; error: string }> {
    const host = this.host
    const tools = host.hostTools(sessionId)
    const byCall = new Map(original.map((o) => [o.callId, o]))
    const seen = new Set<string>()
    const computed: PlanItem[] = []
    for (const m of modified) {
      const orig = byCall.get(m.callId)
      if (!orig) return { ok: false, error: `未知 callId ${m.callId}` }
      if (seen.has(m.callId)) return { ok: false, error: `重复 callId ${m.callId}` }
      seen.add(m.callId)
      if (m.tool !== orig.tool) return { ok: false, error: `不允许更换工具 ${orig.tool} → ${m.tool}` }
      const ht = tools.find((t) => t.name === orig.tool)
      if (!ht) return { ok: false, error: `工具不存在 ${orig.tool}` }
      let argv = m.argv
      if (ht.def) {
        const parsed = (ht.def.params as any).safeParse(argv)
        if (!parsed.success) return { ok: false, error: `参数校验失败：${formatZodIssues(parsed.error)}` }
        argv = parsed.data
      }
      try {
        computed.push(await this.computeItem(ht, m.callId, argv, sessionId, active, deadlineMs))
      } catch (e: any) { return { ok: false, error: String(e?.message ?? e) } }
    }
    const ordered = original.map((o) => computed.find((c) => c.callId === o.callId)).filter((x): x is PlanItem => !!x)
    return { ok: true, items: ordered }
  }

  synthesizeAborted(sessionId: string, runId: string, items: PlanItem[], error: string) {
    const host = this.host
    const rt = host.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    for (const item of items) {
      host.commit([
        { t: 'tool.started', ...base, payload: { callId: item.callId, tool: item.tool, toolVersion: '1', argv: item.argv, resourceKeys: item.resourceKeys, readonly: item.readonly, destructive: item.destructive, intent: { kind: 'none', resourceKeys: item.resourceKeys, summary: '未执行' } } },
        { t: 'tool.finished', ...base, payload: { callId: item.callId, outcome: 'aborted', error } },
      ])
    }
  }

  /** 并行安全：只读可并行；普通写资源键（真实路径）不相交可并行；Bash/TodoWrite/交互提问/计划呈递/插件写/unknown 独占；git 写独占仓库 */
  parallelSafe(a: PlanItem, b: PlanItem): boolean {
    const exclTool = (i: PlanItem) => i.tool === 'Bash' || i.tool === 'TodoWrite' || i.tool === 'present_plan' || i.tool === 'ask_user_question' || i.tool === 'request_permission'
    if (exclTool(a) || exclTool(b)) return false
    if (a.readonly && b.readonly) return true
    const exclusive = (i: PlanItem) => !this.host.builtin.has(i.tool) || i.resourceKeys.some((k) => k === 'unknown' || k.startsWith('cmd:'))
    if (exclusive(a) || exclusive(b)) return false
    const gitWrite = (i: PlanItem) => i.tool === 'git' && !i.readonly
    if (gitWrite(a) || gitWrite(b)) return false
    const locks = (i: PlanItem) => i.resourceKeys.filter((k) => path.isAbsolute(k)).map((k) => resolveRealPath(k))
    const ka = new Set(locks(a))
    return locks(b).every((k) => !ka.has(k))
  }

  private bashSandboxFor(sessionId: string, item: PlanItem, isSudo: boolean): BashSandboxSpec | undefined {
    if (item.tool !== 'Bash' || isSudo) return undefined
    const roots = this.host.workspaceRootsFor(sessionId)
    if (this.host.planModeEffective(sessionId)) return { mode: 'readonly', roots }
    const mode = this.host.sessionPermission(sessionId)
    if (mode === 'readonly') return { mode: 'readonly', roots }
    if (mode === 'workspace') return { mode: 'workspace', roots }
    return undefined
  }

  /** 分批执行：批内并行、批间顺序；首个 tool.started 与授权审计事件、journal intent 同事务 */
  async execItems(
    sessionId: string, runId: string, items: PlanItem[], active: ActiveRun,
    extraCommitEvents: NewEvent[] = [], sudoPasswords?: Map<string, string>, planId?: string,
  ) {
    const host = this.host
    const rt = host.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const tools = host.hostTools(sessionId)
    const deadlineMs = host.config.settings.tool.deadlineSec * 1000
    const cap = Math.max(1, host.config.settings.tool.parallel)
    const wsRoot = host.workspaceRootsFor(sessionId)[0]

    // 纵深防御：没有已验证密码授权记录的 sudo 命令绝不进入执行
    const unauth: Array<{ item: PlanItem; reason: string }> = []
    const workItems: PlanItem[] = []
    const planModeActive = host.planModeEffective(sessionId)
    for (const it of items) {
      if (it.tool === 'Bash' && !planModeActive && containsSudoCommand(String(it.argv?.command ?? '')) && !sudoPasswords?.has(it.callId)) {
        unauth.push({ item: it, reason: 'sudo 命令未经用户密码弹窗授权，未执行' })
      } else workItems.push(it)
    }
    if (unauth.length) this.denyItems(sessionId, runId, unauth)
    if (!workItems.length) {
      if (extraCommitEvents.length) host.commit(extraCommitEvents)
      return
    }

    const batches = batchItems(workItems, cap, (a, b) => this.parallelSafe(a, b))

    for (const batch of batches) {
      if (active.soft || active.abort.signal.aborted) {
        extraCommitEvents = []
        this.synthesizeAborted(sessionId, runId, batch, active.soft ? '软中断：未执行' : '中断：未执行')
        continue
      }
      const txEvents: NewEvent[] = []
      if (extraCommitEvents.length) { txEvents.push(...extraCommitEvents); extraCommitEvents = [] }
      const txJournal: JournalEntry[] = []
      const sinks = new Map<string, FileOpMeta[]>()
      const txIds = new Map<string, string>()
      for (const item of batch) {
        const ht = tools.find((t) => t.name === item.tool)!
        const txId = newId('tx')
        txIds.set(item.callId, txId)
        const jBase = { callId: item.callId, txId, projectId: rt.header.projectId, sessionId }
        // 快照通道自行记录 pre/result，避免重复写 scanIntent（Bash/git intent kind 本就不会触发 scanIntent）
        if (item.tool !== 'Bash' && item.tool !== 'git') txJournal.push(...scanIntent(host.store, jBase, item.intent.kind, item.resourceKeys))
        const startedEv: NewEvent = {
          t: 'tool.started', ...base,
          payload: { callId: item.callId, tool: item.tool, toolVersion: ht.version, argv: item.argv, resourceKeys: item.resourceKeys, readonly: item.readonly, destructive: item.destructive, intent: item.intent },
        }
        txEvents.push(startedEv)
        sinks.set(item.callId, [])
      }
      host.commit(txEvents, txJournal)

      await Promise.all(batch.map(async (item) => {
        const ht = tools.find((t) => t.name === item.tool)!
        const metas = sinks.get(item.callId)!
        const txId = txIds.get(item.callId)!
        const jBase = { callId: item.callId, txId, projectId: rt.header.projectId, sessionId }
        const doSnapshot = !host.planModeEffective(sessionId)
          && ((item.tool === 'Bash' && !item.argv?.run_in_background) || (item.tool === 'git' && !item.readonly))
        let preSnap: Map<string, SnapStamp> | null = null
        if (doSnapshot) {
          try { preSnap = takeWorkspaceSnapshot(wsRoot, host.store, rt.wsSnapCache) } catch { preSnap = null }
        }

        const ac = new AbortController()
        const onOuterAbort = () => ac.abort()
        if (active.abort.signal.aborted) ac.abort()
        else active.abort.signal.addEventListener('abort', onOuterAbort, { once: true })
        let timedOut = false
        let resolveTimeout: (() => void) | null = null
        const timeoutPromise = new Promise<'timeout'>((resolve) => { resolveTimeout = () => resolve('timeout') })

        // 交互等待工具不设外层超时；Bash 外层兜底必须晚于自身 timeout（ms），防止提前杀成 indeterminate
        const isWaitTool = item.tool === 'present_plan' || item.tool === 'ask_user_question' || item.tool === 'request_permission'
        let outerDeadlineMs = deadlineMs
        let ctxDeadlineMs = deadlineMs
        if (isWaitTool) {
          outerDeadlineMs = 0
        } else if (item.tool === 'Bash') {
          const bTimeout = Math.max(1, Math.min(Number(item.argv?.timeout) || 120_000, 600_000))
          ctxDeadlineMs = bTimeout
          outerDeadlineMs = item.argv?.run_in_background ? deadlineMs : Math.max(deadlineMs, bTimeout + 15_000)
        }
        const timer = outerDeadlineMs > 0
          ? setTimeout(() => { timedOut = true; ac.abort(); resolveTimeout?.() }, outerDeadlineMs)
          : null
        // 计划模式纵深防御：绝不向命令注入宿主机 sudo 密码，始终走只读沙箱
        const inPlanNow = item.tool === 'Bash' && host.planModeEffective(sessionId)
        const sudoSecret = inPlanNow ? undefined : sudoPasswords?.get(item.callId)
        sudoPasswords?.delete(item.callId) // 立即从 map 移除，仅留在本次 ctx 闭包中，用完即清
        const bashSandbox = this.bashSandboxFor(sessionId, item, !!sudoSecret)
        const ctx = this.makeToolContext(sessionId, ac.signal, ctxDeadlineMs, metas, {
          callId: item.callId,
          ...(planId ? { planId } : {}),
          ...(bashSandbox ? { bashSandbox } : {}),
          ...(sudoSecret ? { sudoPassword: sudoSecret } : {}),
        })
        const t0 = Date.now()
        let outcome: 'ok' | 'error' | 'aborted' | 'indeterminate' = 'ok'
        let result: ToolResultValue['content'] | undefined
        let error: string | undefined
        let todosSnapshot: TodoItem[] | undefined
        let hookDenied = false
        try {
          const pre = await host.runPreToolHooks(sessionId, item)
          if (!pre.allow) {
            hookDenied = true
            outcome = 'aborted'
            error = truncateError(`preToolUse hook 拒绝：${pre.reason ?? '未提供原因'}`)
          }
          if (hookDenied) {
            // 不执行
          } else if (ac.signal.aborted && !timedOut) throw new DOMException('aborted', 'AbortError')
          else {
            // preToolUse hook 期间用户可能改了权限模式：执行前再核一次硬能力边界（sudo 密码已授权项按原命令执行）
            if (!sudoSecret) {
              const polNow = this.policyFor(sessionId, item)
              const rootsNow = host.workspaceRootsFor(sessionId)
              const capNow = evaluateCapability({
                item, mode: host.sessionPermission(sessionId), projectPath: rootsNow[0], workspaceRoots: rootsNow.slice(1), cwd: rt.header.cwd,
              })
              if (polNow.kind !== 'exec' || capNow.kind !== 'exec') {
                outcome = 'error'
                error = truncateError(`当前权限模式已变更，禁止执行该操作（${polNow.kind !== 'exec' ? polNow.reason : capNow.kind === 'deny' ? capNow.reason : ''}）`)
              } else {
                const sbNow = this.bashSandboxFor(sessionId, item, false)
                if (sbNow) ctx.bashSandbox = sbNow
                else delete ctx.bashSandbox
              }
            }
            if (outcome === 'error') {
              // 已被上述能力复查拦截
            } else {
            const execPromise: Promise<ToolResultValue> = (async () => {
              if (ht.def) return await ht.def.execute(item.argv, ctx)
              if (ht.mcp) {
                const r = await host.mcp.call(ht.mcp.serverId, ht.mcp.tool, item.argv, ac.signal, deadlineMs)
                return { content: r.content, isError: r.isError }
              }
              host.notePluginUse(ht.plugin!.id, sessionId)
              const r = await host.supervisor.call(ht.plugin!.id, ht.plugin!.tool, item.argv, ac.signal, deadlineMs)
              return { content: r.content, isError: r.isError }
            })()
            execPromise.catch(() => { /* 超时后晚到的拒绝忽略 */ })
            const raced = await Promise.race([
              execPromise.then((v) => ({ kind: 'value' as const, v })).catch((e) => ({ kind: 'error' as const, e })),
              timeoutPromise.then(() => ({ kind: 'timeout' as const })),
            ])
            if ((raced.kind === 'timeout' || timedOut) && outerDeadlineMs > 0) {
              outcome = 'indeterminate'
              error = truncateError(`工具超时 ${outerDeadlineMs}ms，已取消执行，结果未知`)
            } else if (raced.kind === 'error') {
              const err: any = raced.e
              if (active.abort.signal.aborted || ac.signal.aborted) { outcome = 'aborted'; error = '执行被中断' }
              else if (err?.indeterminate) { outcome = 'indeterminate'; error = truncateError(`结果未知：${err?.message ?? err}`) }
              else { outcome = 'error'; error = truncateError(String(err?.message ?? err)) }
            } else if (raced.kind === 'value') {
              const value = raced.v
              if (active.abort.signal.aborted) {
                outcome = 'aborted'; error = '执行被中断'
              } else if (value.isError) {
                outcome = 'error'; error = truncateError(typeof value.content === 'string' ? value.content : 'preview' in value.content ? value.content.preview : `[image ${value.content.mediaType}]`)
              } else {
                result = typeof value.content === 'string' && value.content.length > 30000
                  ? { blobRef: host.store.blobPut(value.content), size: value.content.length, preview: value.content.slice(0, 2000), truncated: true }
                  : value.content
                if (Array.isArray(value.todos)) todosSnapshot = value.todos
              }
            }
            }
          }
        } catch (err: any) {
          if (timedOut && outerDeadlineMs > 0) { outcome = 'indeterminate'; error = truncateError(`工具超时 ${outerDeadlineMs}ms，已取消执行，结果未知`) }
          else if (err?.name === 'AbortError' || active.abort.signal.aborted) { outcome = 'aborted'; error = '执行被中断' }
          else if (err?.indeterminate) { outcome = 'indeterminate'; error = truncateError(`结果未知：${err?.message ?? err}`) }
          else { outcome = 'error'; error = truncateError(String(err?.message ?? err)) }
        } finally {
          ctx.sudoPassword = undefined
          if (timer) clearTimeout(timer)
          active.abort.signal.removeEventListener('abort', onOuterAbort)
        }
        if (!hookDenied) {
          try {
            await host.runPostToolHooks(sessionId, {
              callId: item.callId, tool: item.tool, argv: item.argv, outcome,
              ...(typeof result === 'string' ? { result: result.slice(0, 2000) } : {}),
              ...(error ? { error: error.slice(0, 2000) } : {}),
            })
          } catch { /* hooks 失败不影响工具结果 */ }
        }

        let snapJournal: JournalEntry[] = []
        if (preSnap && !host.closed) {
          try {
            const postSnap = takeWorkspaceSnapshot(wsRoot, host.store, rt.wsSnapCache)
            snapJournal = snapshotJournalEntries(jBase, preSnap, postSnap)
          } catch { /* 快照失败不影响主工具结果 */ }
        }
        this.noteAgentsMdAfterTool(sessionId, item, outcome)
        if (item.tool === 'TodoWrite' && outcome === 'ok') rt.todoSteps = 0
        host.commit([{
          t: 'tool.finished', ...base,
          payload: { callId: item.callId, outcome, result, error, durationMs: Date.now() - t0, ...(todosSnapshot ? { todos: todosSnapshot } : {}) },
        }], [...snapJournal, ...resultEntries(host.store, jBase, metas)])
      }))
    }
  }

  /** 精简版 AGENTS.md 动态发现：Read/Edit/Write/Glob/Grep/Bash(cwd) 触及目录链上的新约定或外部修改经注入队列下轮送达 */
  private noteAgentsMdAfterTool(sessionId: string, item: PlanItem, outcome: string) {
    const host = this.host
    const profile = host.profileFor(sessionId)
    if (profile.injectAgentsMd === false) return
    if (item.tool !== 'Read' && item.tool !== 'Edit' && item.tool !== 'MultiEdit' && item.tool !== 'Write' && item.tool !== 'Glob' && item.tool !== 'Grep' && item.tool !== 'Bash') return
    try {
      const rt = host.runtime(sessionId)
      const projectRoot = host.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd
      const cwd = rt.header.cwd
      if (outcome !== 'ok') return

      if (item.tool === 'Read' && typeof item.argv?.file_path === 'string') {
        const abs = path.resolve(cwd, item.argv.file_path)
        if (isAgentsMdName(abs)) {
          const f = readAgentsMdFile(abs)
          if (f) {
            rt.agentsMdKnown.set(abs, f.hash)
            rt.agentsMdSeeded = true
          }
          return
        }
      }

      // 首次动态探测时先播种系统提示已注入的链路文件，避免把根 AGENTS.md 重复当新发现
      if (!rt.agentsMdSeeded) {
        rt.agentsMdSeeded = true
        for (const p of findChainAgentsMd(projectRoot, cwd, true)) {
          const f = readAgentsMdFile(p)
          if (f && !rt.agentsMdKnown.has(p)) rt.agentsMdKnown.set(p, f.hash)
        }
      }

      const dirs: string[] = []
      if (item.tool === 'Glob' || item.tool === 'Grep') {
        dirs.push(path.resolve(cwd, item.argv?.path ?? '.'))
      } else if (item.tool === 'Bash') {
        dirs.push(item.argv?.cwd ? path.resolve(cwd, item.argv.cwd) : cwd)
      } else if (typeof item.argv?.file_path === 'string') {
        dirs.push(path.dirname(path.resolve(cwd, item.argv.file_path)))
      }

      const touchedSelf = new Set<string>()
      if (item.tool === 'Edit' || item.tool === 'MultiEdit' || item.tool === 'Write') {
        if (typeof item.argv?.file_path === 'string') {
          const self = path.resolve(cwd, item.argv.file_path)
          if (isAgentsMdName(self)) touchedSelf.add(self)
        }
      }

      const found = new Map<string, ReturnType<typeof readAgentsMdFile>>()
      for (const d of [...new Set(dirs)]) {
        if (!isInsideDir(projectRoot, d)) continue
        for (const p of findChainAgentsMd(projectRoot, d, false)) {
          if (!found.has(p)) found.set(p, readAgentsMdFile(p))
        }
      }
      const newTexts: string[] = []
      for (const [p, f] of found) {
        if (!f) continue
        const prevHash = rt.agentsMdKnown.get(p)
        if (prevHash === f.hash) continue
        rt.agentsMdKnown.set(p, f.hash)
        if (touchedSelf.has(p)) continue // 本会话刚自己改写的 AGENTS.md 模型已知内容
        newTexts.push(formatAgentsMdBlock(f, prevHash !== undefined))
      }
      if (newTexts.length) {
        const text = '以下 AGENTS.md 适用于你刚刚访问的目录，但此前未包含在系统提示中（或为最新变更）；在继续修改前请遵守其中约定：\n\n' + newTexts.join('\n\n')
        rt.injections.push({ text, source: 'system-reminder' })
      }
    } catch { /* 约定探测失败不影响工具结果 */ }
  }

  previewFor(tool: string, argv: any, ctx: ToolContext): string | undefined {
    try {
      const p = path.resolve(ctx.cwd, argv.file_path ?? '')
      if ((tool === 'Edit' || tool === 'MultiEdit') && fs.existsSync(p)) {
        const old = fs.readFileSync(p, 'utf8')
        let next = old
        if (tool === 'MultiEdit') {
          for (const e of argv.edits ?? []) {
            const a = String(e.old_string ?? '')
            if (!a) continue
            next = e.replace_all ? next.split(a).join(String(e.new_string ?? '')) : (() => { const i = next.indexOf(a); return i < 0 ? next : next.slice(0, i) + String(e.new_string ?? '') + next.slice(i + a.length) })()
          }
        } else {
          const a = String(argv.old_string ?? '')
          const b = String(argv.new_string ?? '')
          next = argv.replace_all ? old.split(a).join(b) : (() => { const i = old.indexOf(a); return i < 0 ? next : next.slice(0, i) + b + next.slice(i + a.length) })()
        }
        return diffText(old, next, p)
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
}

function truncateError(s: string): string {
  if (s.length <= 10000) return s
  return s.slice(0, 5000) + `\n…[截断 ${s.length - 10000} 字符]…\n` + s.slice(-5000)
}

function zodTypeZh(t: string): string {
  const map: Record<string, string> = {
    string: '字符串', number: '数字', integer: '整数', boolean: '布尔值', array: '数组', object: '对象', null: 'null', undefined: '未定义',
  }
  return map[t] ?? t
}

/** 把 zod 校验问题转成简洁中文（避免把英文 zod message 直接抛给模型） */
export function formatZodIssues(error: { issues?: any[] } | any): string {
  const issues: any[] = Array.isArray(error?.issues) ? error.issues : []
  if (!issues.length) return '参数格式不符合要求'
  const parts = issues.slice(0, 5).map((i) => {
    const p = Array.isArray(i.path) && i.path.length ? i.path.map((k: any) => String(k)).join('.') : '参数'
    switch (i.code) {
      case 'invalid_type':
        return i.received === 'undefined' ? `${p} 为必填项` : `${p} 应为${zodTypeZh(String(i.expected))}（收到 ${zodTypeZh(String(i.received))}）`
      case 'invalid_enum_value':
        return `${p} 须为 ${(i.options ?? []).map((o: any) => String(o)).join(' / ')} 之一`
      case 'too_small':
        return i.type === 'string' ? `${p} 长度至少 ${i.minimum}` : i.type === 'array' ? `${p} 至少需要 ${i.minimum} 项` : `${p} 不能小于 ${i.minimum}`
      case 'too_big':
        return i.type === 'string' ? `${p} 长度至多 ${i.maximum}` : i.type === 'array' ? `${p} 至多 ${i.maximum} 项` : `${p} 不能大于 ${i.maximum}`
      case 'invalid_literal':
        return `${p} 须为 ${JSON.stringify(i.expected)}`
      case 'unrecognized_keys':
        return `${p} 含未知字段：${(i.keys ?? []).join('、')}`
      case 'custom':
        return typeof i.message === 'string' && /[\u4e00-\u9fa5]/.test(i.message) ? `${p}：${i.message}` : `${p} 取值不合法`
      default:
        return `${p} 格式不正确`
    }
  })
  return parts.join('；') + (issues.length > 5 ? ` 等 ${issues.length} 处问题` : '')
}
