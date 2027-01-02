import { toolDoingText } from './turns'

export function formatElapsedCompact(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const rest = sec % 60
  return `${m}m${rest}s`
}

export function estimateDeltaTokens(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) n += text.charCodeAt(i) < 128 ? 0.25 : 1
  return n
}

/** 滑动窗口输出速率计：按 ASCII≈0.25 token、非 ASCII≈1 token 估算，超过 freshMs 无新 token 视为非输出态 */
export class TokenRateMeter {
  private entries: Array<{ at: number; tokens: number }> = []
  constructor(private readonly windowMs = 2000) {}

  reset() { this.entries = [] }

  record(text: string, now = Date.now()) {
    if (!text) return
    const tokens = estimateDeltaTokens(text)
    if (tokens <= 0) return
    this.entries.push({ at: now, tokens })
    this.prune(now)
  }

  private prune(now: number) {
    const cutoff = now - this.windowMs
    while (this.entries.length && this.entries[0].at < cutoff) this.entries.shift()
  }

  snapshot(now = Date.now(), freshMs = 1800): { active: boolean; tps: number } {
    this.prune(now)
    if (!this.entries.length) return { active: false, tps: 0 }
    const last = this.entries[this.entries.length - 1].at
    if (now - last > freshMs) return { active: false, tps: 0 }
    const spanSec = Math.min(this.windowMs / 1000, Math.max(0.3, (last - this.entries[0].at) / 1000 + 0.2))
    const sum = this.entries.reduce((acc, e) => acc + e.tokens, 0)
    return { active: true, tps: Math.max(1, Math.round(sum / spanSec)) }
  }
}

export const tokenMeter = new TokenRateMeter()

export interface WorkStatusInput {
  status: string | undefined
  runId: string | null | undefined
  nowMs: number
  events: any[]
  retry?: { attempt: number; maxAttempts: number; delayMs: number; at: number } | null
  speed: { active: boolean; tps: number }
  hasTextDelta?: boolean
  hasReasoningDelta?: boolean
}

export interface WorkStatusView {
  visible: boolean
  kind: 'idle' | 'retry' | 'speed' | 'timer'
  label: string
  metric: string
  retryLeftSec: number
}

export function computeWorkStatus(input: WorkStatusInput): WorkStatusView {
  const running = input.status === 'running'
  const waiting = input.status === 'waiting-approval'
  if (!running && !waiting) return { visible: false, kind: 'idle', label: '', metric: '', retryLeftSec: 0 }

  if (input.retry) {
    const leftSec = Math.max(0, Math.ceil((input.retry.delayMs - (input.nowMs - input.retry.at)) / 1000))
    return { visible: true, kind: 'retry', label: '请求失败，稍后重试', metric: `${leftSec}s 后重试（${input.retry.attempt}/${input.retry.maxAttempts}）`, retryLeftSec: leftSec }
  }

  const finishedCalls = new Set<string>()
  const openTools: Array<{ callId: string; tool: string; argv: any; ts: number }> = []
  const decidedAppr = new Set<string>()
  let pendingApprovalTs = 0
  let lastReqTs = 0
  let lastToolEndTs = 0
  let runStartTs = 0
  let newestTs = input.nowMs

  const list = Array.isArray(input.events) ? input.events : []
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i]
    if (!e) continue
    if (i === list.length - 1 && e.ts) newestTs = e.ts
    if (e.t === 'run.started') {
      if (!runStartTs) runStartTs = e.ts || 0
      if (!input.runId || e.runId === input.runId) break
      continue
    }
    if (input.runId && e.runId && e.runId !== input.runId && e.t === 'run.finished') break
    if (e.t === 'tool.finished') {
      finishedCalls.add(String(e.payload?.callId ?? ''))
      if (!lastToolEndTs && e.ts) lastToolEndTs = e.ts
    } else if (e.t === 'tool.started') {
      const id = String(e.payload?.callId ?? '')
      if (id && !finishedCalls.has(id) && !openTools.some((t) => t.callId === id)) {
        openTools.push({ callId: id, tool: String(e.payload?.tool || ''), argv: e.payload?.argv, ts: e.ts || newestTs })
      }
    } else if (e.t === 'llm.request' && !lastReqTs) {
      lastReqTs = e.ts || 0
    } else if (e.t === 'approval.decided') {
      decidedAppr.add(String(e.payload?.approvalId ?? ''))
    } else if (e.t === 'approval.requested') {
      const id = String(e.payload?.approvalId ?? '')
      if (id && !decidedAppr.has(id) && !pendingApprovalTs) pendingApprovalTs = e.ts || newestTs
    }
  }

  if (waiting) {
    const anchor = pendingApprovalTs || lastReqTs || runStartTs || newestTs
    return { visible: true, kind: 'timer', label: '等待中', metric: formatElapsedCompact(input.nowMs - anchor), retryLeftSec: 0 }
  }

  if (input.speed.active) {
    return { visible: true, kind: 'speed', label: input.hasReasoningDelta ? '正在思考' : '正在生成', metric: `${Math.round(input.speed.tps)}t/s`, retryLeftSec: 0 }
  }
  if (input.hasReasoningDelta) {
    return { visible: true, kind: 'timer', label: '正在思考', metric: formatElapsedCompact(input.nowMs - (lastReqTs || runStartTs || newestTs)), retryLeftSec: 0 }
  }

  if (openTools.length) {
    const first = openTools[0]
    const anchor = Math.min(...openTools.map((t) => t.ts || first.ts))
    return { visible: true, kind: 'timer', label: toolDoingText(first.tool, first.argv), metric: formatElapsedCompact(input.nowMs - anchor), retryLeftSec: 0 }
  }

  const idleAnchor = Math.max(lastReqTs, lastToolEndTs) || runStartTs || newestTs
  return { visible: true, kind: 'timer', label: '正在工作', metric: formatElapsedCompact(input.nowMs - idleAnchor), retryLeftSec: 0 }
}
