// ToolExecutor：计划执行（execItems 贪心分批并行）+ 工具上下文构造。
// 从 host.ts 拆出；事件契约与行为完全不变。
import * as path from 'node:path'
import * as fs from 'node:fs'
import { newId, type NewEvent, type JournalEntry, type PlanItem } from '@aganto/schema'
import type { ToolContext, FileOpMeta, ToolResultValue } from '@aganto/tools'
import { scanIntent, resultEntries } from './fsjournal.js'
import { evaluatePlan, memoryCovers, memoryKeysOf, modifiedPlanWithinBounds } from './gate.js'
import { diffText, type Host, type ActiveRun, type Job } from './host.js'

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

  makeToolContext(sessionId: string, signal: AbortSignal, deadlineMs: number, metaSink: FileOpMeta[]): ToolContext {
    const host = this.host
    const rt = host.runtime(sessionId)
    return {
      sessionId, projectId: rt.header.projectId, cwd: rt.header.cwd,
      workspaceRoot: host.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd,
      signal, deadlineMs,
      services: {
        fs: {
          async writeFile(p, content) { const m = await host.fsService.writeFile(p, content); metaSink.push(m); return m },
          async deleteFile(p) { const m = await host.fsService.deleteFile(p); metaSink.push(m); return m },
          async moveFile(s, d) { const m = await host.fsService.moveFile(s, d); metaSink.push(m); return m },
        },
        blobPut: async (data) => host.store.blobPut(data),
        blobGet: async (ref) => host.store.blobGet(ref),
        markRead: (p) => rt.reads.add(path.resolve(rt.header.cwd, p)),
        hasRead: (p) => rt.reads.has(path.resolve(rt.header.cwd, p)),
        subagents: {
          create: (req) => host.subagentCreate(sessionId, req),
          awaitSettled: (childId, sig) => host.awaitSettled(childId, sig),
          send: (toNameOrId, text) => host.agentSend(sessionId, toNameOrId, text),
          list: (scope) => host.agentList(sessionId, scope),
        },
        jobs: {
          start: async (command, cwd, timeoutSec) => {
            // 容量保护：优先淘汰最旧的已完成 job
            if (host.jobs.size >= JOB_MAX) {
              const oldestDone = [...host.jobs.entries()].find(([, j]) => j.done)
              if (oldestDone) host.jobs.delete(oldestDone[0])
              else throw new Error(`后台任务数已达上限 ${JOB_MAX}，请先 job_kill 旧任务`)
            }
            const jobId = newId('job')
            const proc = Bun.spawn(['bash', '-c', command], { cwd, stdout: 'pipe', stderr: 'pipe', detached: true } as any)
            const job: Job = { command, cwd, buf: '', base: 0, done: false, exitCode: null, proc, timer: null }
            host.jobs.set(jobId, job)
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
            const job = host.jobs.get(jobId)
            if (!job) throw new Error(`无此 job ${jobId}（可能已被淘汰或 host 重启）`)
            const start = Math.max(0, offset - job.base)
            const slice = job.buf.slice(start)
            return { output: slice, total: job.base + job.buf.length, done: job.done, exitCode: job.exitCode, command: job.command, nextOffset: job.base + job.buf.length }
          },
          kill: (jobId) => {
            const job = host.jobs.get(jobId)
            if (!job) throw new Error(`无此 job ${jobId}`)
            if (job.done) return { ok: true, alreadyDone: true }
            if (job.timer) { clearTimeout(job.timer); job.timer = null }
            try { process.kill(-job.proc.pid, 'SIGKILL') } catch { try { job.proc.kill() } catch {} }
            job.done = true
            job.exitCode = -9
            return { ok: true, alreadyDone: false }
          },
          list: () => [...host.jobs.entries()].map(([jobId, j]) => ({ jobId, command: j.command, done: j.done, exitCode: j.exitCode })),
        },
      },
    }
  }

  // ---------- 计划执行 + 权限门（逐项判定，最大化并行） ----------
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
      const ctx = this.makeToolContext(sessionId, active.abort.signal, deadlineMs, [])
      try {
        const readonly = ht.def ? (ht.def.readonly || ht.def.readonlyFor?.(argv, ctx) === true) : ht.readonly
        const destructive = ht.def ? ht.def.destructiveFor?.(argv, ctx) === true : ht.plugin!.destructive
        const resourceKeys = ht.def
          ? ht.def.resourceKeys(argv, ctx)
          : await host.supervisor.resourceKeysFor(ht.plugin!.id, ht.plugin!.tool, argv, ht.plugin!.resourceKeys)
        const intent = ht.def ? ht.def.intentFor(argv, ctx) : { kind: 'plugin', resourceKeys, summary: `${ht.name}(${JSON.stringify(argv).slice(0, 120)})` }
        const preview = this.previewFor(ht.name, argv, ctx)
        items.push({ callId: tc.id, tool: ht.name, argv, resourceKeys, readonly, destructive, intent, preview })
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

    // 权限门：仅阻塞命中项，其余立即执行
    const mode = host.sessionPermission(sessionId)
    const projectPath = host.store.getProject(rt.header.projectId)?.path ?? rt.header.cwd
    const { blocked, reasons } = evaluatePlan({ items, mode, rules: host.config.settings.sensitiveRules, projectPath })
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
    if (memoryCovers(host.store, rt.header.projectId, blocked)) {
      for (const b of blocked) host.store.memoryConsume(rt.header.projectId, b.tool, memoryKeysOf(b))
      host.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: blocked.map((b) => b.callId) } }])
      decidedEvent = { t: 'approval.decided', ...base, payload: { approvalId, decision: 'approve', by: 'memory' } }
    } else {
      host.commit([{ t: 'approval.requested', ...base, payload: { approvalId, planId, reasons, callIds: blocked.map((b) => b.callId) } }])
      active.status = 'waiting-approval'
      host.broadcast({ type: 'run', sessionId, runId, status: 'waiting-approval' })
      const decision = await host.waitApproval(sessionId, approvalId, blocked, reasons, active)
      active.status = 'running'
      host.broadcast({ type: 'run', sessionId, runId, status: 'running' })
      if (decision.decision === 'reject') {
        host.commit([{ t: 'approval.decided', ...base, payload: { approvalId, decision: 'reject', by: decision.by } }])
        this.synthesizeAborted(sessionId, runId, blocked, '用户拒绝了该操作。请调整方案或询问用户。')
        return
      }
      if (decision.modifiedPlan) {
        if (decision.by === 'reviewer' && !modifiedPlanWithinBounds(blocked, decision.modifiedPlan)) {
          // 审核模型扩权 → 转人审（重新阻塞）
          const approvalId2 = newId('ap')
          host.commit([{ t: 'approval.requested', ...base, payload: { approvalId: approvalId2, planId, reasons: [...reasons, '审核模型扩大了资源键集合，转人审'], callIds: blocked.map((b) => b.callId) } }])
          const d2 = await host.waitApproval(sessionId, approvalId2, blocked, reasons, active)
          if (d2.decision === 'reject') {
            host.commit([{ t: 'approval.decided', ...base, payload: { approvalId: approvalId2, decision: 'reject', by: d2.by } }])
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

  /** 并行安全：只读可并行；写操作资源键不相交可并行；Bash/插件写/unknown 独占 */
  parallelSafe(a: PlanItem, b: PlanItem): boolean {
    if (a.readonly && b.readonly) return true
    const exclusive = (i: PlanItem) => i.tool === 'Bash' || !this.host.builtin.has(i.tool) || i.resourceKeys.some((k) => k === 'unknown' || k.startsWith('cmd:'))
    if (exclusive(a) || exclusive(b)) return false
    const ka = new Set(a.resourceKeys)
    return b.resourceKeys.every((k) => !ka.has(k))
  }

  /** 分批执行：批内并行、批间顺序；首个 tool.started 与 approval.decided、journal intent 同事务 */
  async execItems(sessionId: string, runId: string, items: PlanItem[], active: ActiveRun, decidedEvent: NewEvent | null) {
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
            const r = await host.supervisor.call(ht.plugin!.id, ht.plugin!.tool, item.argv, ac.signal, deadlineMs)
            value = { content: r.content, isError: r.isError }
          }
          if (value.isError) { outcome = 'error'; error = truncateError(typeof value.content === 'string' ? value.content : 'preview' in value.content ? value.content.preview : `[image ${value.content.mediaType}]`) }
          else {
            result = typeof value.content === 'string' && value.content.length > 30000
              ? { blobRef: host.store.blobPut(value.content), size: value.content.length, preview: value.content.slice(0, 2000), truncated: true }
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
}

function truncateError(s: string): string {
  if (s.length <= 10000) return s
  return s.slice(0, 5000) + `\n…[截断 ${s.length - 10000} 字符]…\n` + s.slice(-5000)
}