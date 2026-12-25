// ToolExecutor：计划执行（execItems 贪心分批并行）+ 工具上下文构造。
// 从 host.ts 拆出；事件契约与行为完全不变。
import * as path from 'node:path'
import * as fs from 'node:fs'
import { newId, type NewEvent, type JournalEntry, type PlanItem } from '@aganto/schema'
import { sandboxAvailable, sandboxedBashArgv, type ToolContext, type FileOpMeta, type ToolResultValue } from '@aganto/tools'
import { scanIntent, resultEntries } from './fsjournal.js'
import { evaluatePlan, memoryCovers, memoryKeysOf, resolveRealPath } from './gate.js'
import { diffText, type Host, type ActiveRun, type Job } from './host.js'
import { readProcStat } from './jobs.js'

export const JOB_BUF_CAP = 200_000
export const JOB_MAX = 50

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

export class ToolExecutor {
  constructor(private host: Host) {}

  makeToolContext(sessionId: string, signal: AbortSignal, deadlineMs: number, metaSink: FileOpMeta[], opts: { sandbox?: boolean } = {}): ToolContext {
    const host = this.host
    const rt = host.runtime(sessionId)
    const workspaceRoot = host.workspaceRootsFor(sessionId)[0]
    return {
      sessionId, projectId: rt.header.projectId, cwd: rt.header.cwd,
      workspaceRoot,
      signal, deadlineMs, sandbox: opts.sandbox === true,
      services: {
        fs: {
          async writeFile(p, content) { const m = await host.fsService.writeFile(p, content); metaSink.push(m); return m },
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
        },
        jobs: {
          start: async (command, cwd, timeoutSec, useSandbox) => {
            // 容量保护：优先淘汰最旧的已完成 job（内存缓冲；DB 记录保留）
            if (host.jobs.size >= JOB_MAX) {
              const oldestDone = [...host.jobs.entries()].find(([, j]) => j.done)
              if (oldestDone) host.jobs.delete(oldestDone[0])
              else throw new Error(`后台任务数已达上限 ${JOB_MAX}，请先 job_kill 旧任务`)
            }
            const jobId = newId('job')
            const spawnArgv = useSandbox && sandboxAvailable()
              ? sandboxedBashArgv(command, cwd, workspaceRoot)
              : ['bash', '-c', command]
            const proc = Bun.spawn(spawnArgv, { cwd, stdout: 'pipe', stderr: 'pipe', detached: true } as any)
            const startedAt = Date.now()
            // 记录 pgid 与 /proc starttime：宿主重启后据此验证「仍是本人进程」才清理，避免 PID 复用误杀
            const stat = readProcStat(proc.pid)
            const pgid = stat?.pgid ?? proc.pid
            const startTicks = stat?.startTicks ?? null
            const job: Job = {
              jobId, projectId: rt.header.projectId, command, cwd, sessionId, buf: '', base: 0, done: false, exitCode: null,
              proc, timer: null, startedAt, pid: proc.pid, pgid, startTicks, status: 'running',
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
            // timeoutSec=0 → 无超时（后台任务默认不设上限）
            if (timeoutSec > 0) {
              job.timer = setTimeout(() => {
                job.status = 'timeout'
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
      },
    }
  }

  // ---------- 计划执行 + 权限门（逐项判定，按模型调用顺序推进） ----------
  private async computeItem(ht: any, callId: string, argv: any, sessionId: string, active: ActiveRun, deadlineMs: number): Promise<PlanItem> {
    const host = this.host
    const ctx = this.makeToolContext(sessionId, active.abort.signal, deadlineMs, [])
    const readonly = ht.def ? (ht.def.readonly || ht.def.readonlyFor?.(argv, ctx) === true) : ht.readonly
    const destructive = ht.def ? ht.def.destructiveFor?.(argv, ctx) === true : ht.mcp ? ht.mcp.destructive : ht.plugin!.destructive
    const resourceKeys = ht.def
      ? ht.def.resourceKeys(argv, ctx)
      : ht.mcp
        ? ['unknown'] // MCP 工具资源范围未知 → gate 强制人工确认
        : await host.supervisor.resourceKeysFor(ht.plugin!.id, ht.plugin!.tool, argv, ht.plugin!.resourceKeys)
    let intent: any = ht.def
      ? ht.def.intentFor(argv, ctx)
      : { kind: ht.mcp ? 'mcp' : 'plugin', resourceKeys, summary: `${ht.name}(${JSON.stringify(argv).slice(0, 120)})` }
    // web_fetch 始终视为 network intent（不依赖工具自报），资源键带上完整 URL
    if (ht.name === 'web_fetch') {
      const url = String(argv?.url ?? '')
      intent = { kind: 'network', resourceKeys: url ? [url] : [], summary: intent.summary }
    }
    const preview = this.previewFor(ht.name, argv, ctx)
    return { callId, tool: ht.name, argv, resourceKeys, readonly, destructive, intent, preview }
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
          rejected.push({ callId: tc.id, error: `参数校验失败：${JSON.stringify(parsed.error.issues)}。请按 schema 修正后重试。` })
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
    // 校验失败：直接 started+finished(error)，模型可读错误修正
    for (const r of rejected) {
      host.commit([
        { t: 'tool.started', ...base, payload: { callId: r.callId, tool: '(invalid)', toolVersion: '1', argv: {}, resourceKeys: [], readonly: false, destructive: false, intent: { kind: 'none', resourceKeys: [], summary: '参数校验失败' } } },
        { t: 'tool.finished', ...base, payload: { callId: r.callId, outcome: 'error', error: r.error } },
      ])
    }
    if (!items.length) return

    const planId = newId('plan')
    host.commit([{ t: 'plan.proposed', ...base, payload: { planId, items } }])

    const mode = host.sessionPermission(sessionId)
    const projectId = rt.header.projectId
    const roots = host.workspaceRootsFor(sessionId)
    const projectPath = roots[0]
    const workspaceRoots = roots.slice(1)
    const rules = host.config.settings.sensitiveRules
    const sandboxAvail = sandboxAvailable()
    const { blocked } = evaluatePlan({ items, mode, rules, projectPath, workspaceRoots, sandboxAvailable: sandboxAvail })
    const blockedIds = new Set(blocked.map((b) => b.callId))

    // 严格按模型给的调用顺序推进：连续免审段整体执行；遇阻塞段先审批（作为 barrier），
    // 批准后按原顺序继续；拒绝/中断则把当前位置之后的全部调用补成明确终态。
    let i = 0
    while (i < items.length) {
      if (active.soft || active.abort.signal.aborted) {
        this.synthesizeAborted(sessionId, runId, items.slice(i), active.soft ? '软中断：未执行' : '中断：未执行')
        return
      }
      if (!blockedIds.has(items[i].callId)) {
        let j = i
        while (j < items.length && !blockedIds.has(items[j].callId)) j++
        await this.execItems(sessionId, runId, items.slice(i, j), active, null, { sandbox: mode === 'auto' })
        i = j
        continue
      }
      // 连续阻塞段
      let j = i
      while (j < items.length && blockedIds.has(items[j].callId)) j++
      const originalSeg = items.slice(i, j)
      let pending = originalSeg
      let approvalId = newId('ap')
      let decidedEvent: NewEvent | null = null

      if (memoryCovers(host.store, projectId, originalSeg)) {
        for (const b of originalSeg) host.store.memoryConsume(projectId, b.tool, memoryKeysOf(b))
        const g = evaluatePlan({ items: originalSeg, mode, rules, projectPath, workspaceRoots, sandboxAvailable: sandboxAvail })
        host.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons: g.reasons, callIds: originalSeg.map((b) => b.callId) } }])
        decidedEvent = { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', by: 'memory' } }
      } else {
        let pendingReasons = evaluatePlan({ items: pending, mode, rules, projectPath, workspaceRoots, sandboxAvailable: sandboxAvail }).reasons
        let approved = false
        for (let round = 0; round < 4; round++) {
          host.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons: pendingReasons, callIds: pending.map((b) => b.callId) } }])
          active.status = 'waiting-approval'
          host.broadcast({ type: 'run', sessionId, runId, status: 'waiting-approval' })
          const decision = await host.waitApproval(sessionId, approvalId, pending, pendingReasons, active)
          active.status = 'running'
          host.broadcast({ type: 'run', sessionId, runId, status: 'running' })

          if (active.soft || active.abort.signal.aborted) {
            host.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: 'user' } }])
            this.synthesizeAborted(sessionId, runId, items.slice(i), active.soft ? '软中断：未执行' : '中断：未执行')
            return
          }
          if (decision.decision === 'reject') {
            host.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: decision.by } }])
            this.synthesizeAborted(sessionId, runId, items.slice(i), '用户拒绝了该操作。请调整方案或询问用户。')
            return
          }

          // 审核模型的 modifiedPlan：一律由 Host 用工具定义重算，不接受模型自报的 resourceKeys/intent
          if (decision.modifiedPlan && decision.by !== 'user') {
            const re = await this.recomputeModifiedPlan(sessionId, pending, decision.modifiedPlan, active, deadlineMs)
            if (!re.ok) {
              host.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: decision.by } }])
              approvalId = newId('ap')
              pendingReasons = [...pendingReasons, `审核模型修改计划无效（${re.error}），转人审`]
              continue
            }
            const g2 = evaluatePlan({ items: re.items, mode, rules, projectPath, workspaceRoots, sandboxAvailable: sandboxAvail })
            if (g2.blocked.length) {
              // 修改后的计划仍触发规则 → 让人类审修改后的计划
              host.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: decision.by } }])
              pending = re.items
              approvalId = newId('ap')
              pendingReasons = g2.reasons.map((r) => `审核修改后仍需确认：${r}`)
              continue
            }
            host.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', modifiedPlan: re.items, by: decision.by } }])
            decidedEvent = null
            pending = re.items
            approved = true
            break
          }

          decidedEvent = { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', modifiedPlan: decision.modifiedPlan, by: decision.by } }
          approved = true
          break
        }
        if (!approved) {
          // 4 轮仍未决：放弃并明确告知（不悬挂）
          this.synthesizeAborted(sessionId, runId, items.slice(i), '审批未完成，未执行')
          return
        }
      }

      // 审核模型删掉的调用必须补终态，否则上下文里对应 tool_call 永远没有结果
      const keptIds = new Set(pending.map((b) => b.callId))
      const dropped = originalSeg.filter((b) => !keptIds.has(b.callId))
      if (dropped.length) this.synthesizeAborted(sessionId, runId, dropped, '审核模型移除该调用，未执行')
      if (pending.length) {
        await this.execItems(sessionId, runId, pending, active, decidedEvent, { sandbox: false })
      } else if (decidedEvent) {
        host.commit([decidedEvent])
      }
      i = j
    }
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
        if (!parsed.success) return { ok: false, error: `参数校验失败：${JSON.stringify(parsed.error.issues)}` }
        argv = parsed.data
      }
      try {
        computed.push(await this.computeItem(ht, m.callId, argv, sessionId, active, deadlineMs))
      } catch (e: any) { return { ok: false, error: String(e?.message ?? e) } }
    }
    // 保持原调用顺序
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

  /** 并行安全：只读可并行；普通写资源键（真实路径）不相交可并行；Bash/插件写/unknown 独占；git 写操作独占仓库 */
  parallelSafe(a: PlanItem, b: PlanItem): boolean {
    if (a.readonly && b.readonly) return true
    const exclusive = (i: PlanItem) => i.tool === 'Bash' || !this.host.builtin.has(i.tool) || i.resourceKeys.some((k) => k === 'unknown' || k.startsWith('cmd:'))
    if (exclusive(a) || exclusive(b)) return false
    const gitWrite = (i: PlanItem) => i.tool === 'git' && !i.readonly
    if (gitWrite(a) || gitWrite(b)) return false
    const locks = (i: PlanItem) => i.resourceKeys.filter((k) => path.isAbsolute(k)).map((k) => resolveRealPath(k))
    const ka = new Set(locks(a))
    return locks(b).every((k) => !ka.has(k))
  }

  /** 分批执行：批内并行、批间顺序；首个 tool.started 与 approval.decided、journal intent 同事务 */
  async execItems(sessionId: string, runId: string, items: PlanItem[], active: ActiveRun, decidedEvent: NewEvent | null, opts: { sandbox?: boolean } = {}) {
    const host = this.host
    const rt = host.runtime(sessionId)
    const base = { projectId: rt.header.projectId, sessionId, runId }
    const tools = host.hostTools(sessionId)
    const deadlineMs = host.config.settings.tool.deadlineSec * 1000
    const cap = Math.max(1, host.config.settings.tool.parallel)

    const batches = batchItems(items, cap, (a, b) => this.parallelSafe(a, b))

    let first = true
    for (const batch of batches) {
      if (active.soft || active.abort.signal.aborted) {
        if (decidedEvent) { host.commit([decidedEvent]); decidedEvent = null }
        this.synthesizeAborted(sessionId, runId, batch, active.soft ? '软中断：未执行' : '中断：未执行')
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
        txJournal.push(...scanIntent(host.store, jBase, item.intent.kind, item.resourceKeys))
        const startedEv: NewEvent = {
          t: 'tool.started', ...base,
          payload: { callId: item.callId, tool: item.tool, toolVersion: ht.version, argv: item.argv, resourceKeys: item.resourceKeys, readonly: item.readonly, destructive: item.destructive, intent: item.intent },
        }
        if (first && decidedEvent) { txEvents.push(decidedEvent); decidedEvent = null }
        txEvents.push(startedEv)
        sinks.set(item.callId, [])
        first = false
      }
      host.commit(txEvents, txJournal)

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
        let resolveTimeout: (() => void) | null = null
        const timeoutPromise = new Promise<'timeout'>((resolve) => { resolveTimeout = () => resolve('timeout') })
        const timer = setTimeout(() => { timedOut = true; ac.abort(); resolveTimeout?.() }, deadlineMs)
        const ctx = this.makeToolContext(sessionId, ac.signal, deadlineMs, metas, { sandbox: opts.sandbox === true })
        const t0 = Date.now()
        let outcome: 'ok' | 'error' | 'aborted' | 'indeterminate' = 'ok'
        let result: ToolResultValue['content'] | undefined
        let error: string | undefined
        let hookDenied = false
        try {
          // PreToolUse hooks：可拒绝并返回原因（不执行工具，模型可见明确错误）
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
          execPromise.catch(() => { /* 超时后晚到的拒绝忽略，不得覆盖终态 */ })
          const raced = await Promise.race([
            execPromise.then((v) => ({ kind: 'value' as const, v })).catch((e) => ({ kind: 'error' as const, e })),
            timeoutPromise.then(() => ({ kind: 'timeout' as const })),
          ])
          if (raced.kind === 'timeout' || timedOut) {
            outcome = 'indeterminate'
            error = truncateError(`工具超时 ${deadlineMs}ms，已取消执行，结果未知`)
          } else if (raced.kind === 'error') {
            const err: any = raced.e
            if (active.abort.signal.aborted || ac.signal.aborted) { outcome = 'aborted'; error = '执行被中断' }
            else if (err?.indeterminate) { outcome = 'indeterminate'; error = truncateError(`结果未知：${err?.message ?? err}`) }
            else { outcome = 'error'; error = truncateError(String(err?.message ?? err)) }
          } else {
            const value = raced.v
            if (active.abort.signal.aborted) {
              outcome = 'aborted'; error = '执行被中断'
            } else if (value.isError) {
              outcome = 'error'; error = truncateError(typeof value.content === 'string' ? value.content : 'preview' in value.content ? value.content.preview : `[image ${value.content.mediaType}]`)
            } else {
              result = typeof value.content === 'string' && value.content.length > 30000
                ? { blobRef: host.store.blobPut(value.content), size: value.content.length, preview: value.content.slice(0, 2000), truncated: true }
                : value.content
            }
          }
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
        // PostToolUse hooks：工具实际执行后（含错误）运行，stdout 不阻断流程
        if (!hookDenied) {
          try {
            await host.runPostToolHooks(sessionId, {
              callId: item.callId, tool: item.tool, argv: item.argv, outcome,
              ...(typeof result === 'string' ? { result: result.slice(0, 2000) } : {}),
              ...(error ? { error: error.slice(0, 2000) } : {}),
            })
          } catch { /* hooks 失败不影响工具结果 */ }
        }
        host.commit([{
          t: 'tool.finished', ...base,
          payload: { callId: item.callId, outcome, result, error, durationMs: Date.now() - t0 },
        }], resultEntries(host.store, jBase, metas))
      }))
    }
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
          next = argv.replace_all ? old.split(a).join(b) : (() => { const i = old.indexOf(a); return i < 0 ? old : old.slice(0, i) + b + old.slice(i + a.length) })()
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