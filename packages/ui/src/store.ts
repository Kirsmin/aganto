import { reactive, computed } from 'vue'
import { sessionTitle } from './utils'
import type {
  Event, Project, Settings, ProviderProfile, WorkProfile, DeviceInfo,
  QueueItem, PermissionMode, SessionHeader,
} from '@aganto/schema'

export type TabId = 'chat' | 'context' | 'settings'
export type RunStatus = 'running' | 'idle' | 'waiting-approval' | 'paused'
export type SessionSummary = SessionHeader & { eventCount?: number }

export interface ToolPair { callId: string; tool: string; started: any | null; finished: any | null }
export interface StepRow { kind: 'step'; key: string; req: any | null; resp: any | null; tools: ToolPair[]; runId: string | null }
export interface UserRow { kind: 'user'; key: string; ev: any }
export interface SysRow { kind: 'sys'; key: string; ev: any }
export type TimelineRow = StepRow | UserRow | SysRow

export interface UsageSum { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }

interface DeltaState { text: string; reasoning: string; toolArgs: Record<string, string>; active: boolean }

// 分块渲染：首屏只渲染尾部若干行，向上滚动逐块揭示（再往上才向服务端翻页）
export const INITIAL_RENDER_ROWS = 120
export const RENDER_CHUNK = 100

export const store = reactive({
  // bootstrap
  ready: false,
  authFailed: false,
  projects: [] as Project[],
  settings: null as Settings | null,
  providers: [] as ProviderProfile[],
  profiles: [] as WorkProfile[],
  plugins: [] as any[],
  devices: [] as DeviceInfo[],

  // selection
  projectId: '',
  sessionId: '',
  session: null as SessionSummary | null,
  profileId: '',
  projectSessions: [] as SessionSummary[],

  // live session data
  events: [] as any[],
  // 长会话懒加载：hasMore=服务端还有更早事件；renderLimit=分块渲染窗口（行数）
  hasMore: false,
  loadingOlder: false,
  renderLimit: INITIAL_RENDER_ROWS,
  run: null as { runId: string | null; status: RunStatus } | null,
  queue: [] as QueueItem[],
  permission: 'auto' as PermissionMode,
  agents: [] as any[],
  serverTodos: [] as any[],
  serverApproval: null as any,

  // usage
  projectUsage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, byModel: [] as any[] },
  ctxTokens: 0,

  // streaming deltas
  delta: { text: '', reasoning: '', toolArgs: {}, active: false } as DeltaState,
  // LLM 重试可视化（瞬态）
  llmRetry: null as null | { attempt: number; maxAttempts: number; delayMs: number; error: string; at: number },

  // ws
  wsState: 'idle' as 'idle' | 'connecting' | 'open' | 'closed' | 'revoked',
  lastSeq: 0,
  revokedMsg: '',

  // ui
  tab: 'chat' as TabId,
  unsaved: false, // 设置页有未保存改动（离开时用于守卫）
  toast: { show: false, text: '', err: false, seq: 0 },
})

// ---- 去重集合（非响应式，切换 session 时重置）----
let seenSeq = new Set<number>()

export function resetEvents() {
  seenSeq = new Set()
  store.events = []
  store.lastSeq = 0
  store.hasMore = false
  store.loadingOlder = false
  store.renderLimit = INITIAL_RENDER_ROWS
  clearDelta()
}

export function pushEvents(list: any[]) {
  if (!Array.isArray(list) || !list.length) return
  let added = false
  let ordered = true
  let maxSeq = store.events.length ? (store.events[store.events.length - 1].seq ?? 0) : 0
  for (const ev of list) {
    const seq = ev?.seq
    if (typeof seq === 'number') {
      if (seenSeq.has(seq)) continue
      seenSeq.add(seq)
      if (seq > store.lastSeq) store.lastSeq = seq
    }
    // 只保留当前 session 的事件（WS 可能推送已 grant 的其它 session）
    if (ev.sessionId && store.sessionId && ev.sessionId !== store.sessionId) continue
    if ((seq ?? 0) < maxSeq) ordered = false
    maxSeq = Math.max(maxSeq, seq ?? 0)
    store.events.push(ev)
    added = true
  }
  // 常态为有序追加；仅乱序到达时才全量排序
  if (added && !ordered) store.events.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

export function clearDelta() {
  store.delta.text = ''
  store.delta.reasoning = ''
  store.delta.toolArgs = {}
  store.delta.active = false
}

export function applyDelta(d: { kind: string; callId?: string; text: string }) {
  store.delta.active = true
  if (d.kind === 'text') store.delta.text += d.text
  else if (d.kind === 'reasoning') store.delta.reasoning += d.text
  else if (d.kind === 'tool-args') {
    const k = d.callId || '_'
    store.delta.toolArgs = { ...store.delta.toolArgs, [k]: (store.delta.toolArgs[k] || '') + d.text }
  }
}

let toastTimer: any = null
export function toast(text: string, err = false) {
  store.toast.text = text
  store.toast.err = err
  store.toast.show = true
  store.toast.seq++
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { store.toast.show = false }, err ? 5000 : 2400)
}

// ---------- 派生：时间线 ----------
const SYS_TYPES = new Set([
  'run.started', 'run.finished', 'run.pause', 'run.resume', 'ctx.edit', 'permission.change',
  'plan.proposed', 'approval.requested', 'approval.decided', 'undo.started', 'undo.finished',
  'subagent/catalog', 'subagent/retired', 'subagent/descriptor', 'message.accepted',
  'plugin.crash', 'session.fork',
])

export function buildTimeline(evs: any[]): TimelineRow[] {
  const rows: TimelineRow[] = []
  let cur: StepRow | null = null
  const toolByCall = new Map<string, ToolPair>()
  const mkStep = (req: any, resp: any, runId: any): StepRow =>
    ({ kind: 'step', key: '', req, resp, tools: [], runId: runId ?? null })
  for (const ev of evs) {
    switch (ev.t) {
      case 'user.msg':
        rows.push({ kind: 'user', key: '', ev }); cur = null; break
      case 'llm.request':
        cur = mkStep(ev, null, ev.runId)
        rows.push(cur); break
      case 'llm.response':
        if (cur && !cur.resp) cur.resp = ev
        else { cur = mkStep(null, ev, ev.runId); rows.push(cur) }
        break
      case 'tool.started': {
        const tp: ToolPair = { callId: ev.payload.callId, tool: ev.payload.tool, started: ev, finished: null }
        toolByCall.set(tp.callId, tp)
        if (!cur) { cur = mkStep(null, null, ev.runId); rows.push(cur) }
        cur.tools.push(tp); break
      }
      case 'tool.finished': {
        const tp = toolByCall.get(ev.payload.callId)
        if (tp) tp.finished = ev
        break
      }
      default:
        if (SYS_TYPES.has(ev.t)) {
          // 同一 plan 会随每个审批请求重复发 plan.proposed —— 连续重复只保留一条
          const last = rows[rows.length - 1]
          const dupPlan = ev.t === 'plan.proposed' && last?.kind === 'sys'
            && last.ev.t === 'plan.proposed' && last.ev.payload?.planId === ev.payload?.planId
          if (!dupPlan) rows.push({ kind: 'sys', key: '', ev })
          if (ev.t === 'run.finished') cur = null
        }
    }
  }
  // 分配稳定 key
  rows.forEach((r, i) => {
    if (r.kind === 'step') {
      const s = r as StepRow
      s.key = 's' + (s.req?.seq ?? s.resp?.seq ?? s.tools[0]?.started?.seq ?? 'i' + i)
    } else {
      ;(r as any).key = 'e' + ((r as any).ev?.seq ?? i)
    }
  })
  return rows
}

export const timeline = computed<TimelineRow[]>(() => buildTimeline(store.events))

/** 尾部窗口：只渲染最近 limit 行（纯函数，便于测试） */
export function windowRows<T>(rows: T[], limit: number): T[] {
  return limit > 0 && rows.length > limit ? rows.slice(rows.length - limit) : rows
}

export const visibleTimeline = computed<TimelineRow[]>(() => windowRows(timeline.value, store.renderLimit))
export const hiddenRowCount = computed<number>(() => Math.max(0, timeline.value.length - store.renderLimit))

/** 向上揭示一块已加载但未渲染的行；返回是否还有隐藏行被揭示 */
export function revealMoreRows(): boolean {
  if (hiddenRowCount.value <= 0) return false
  store.renderLimit += RENDER_CHUNK
  return true
}

// ---------- 派生：todos（最后一个 TodoWrite）----------
export const todos = computed<any[]>(() => {
  for (let i = store.events.length - 1; i >= 0; i--) {
    const ev = store.events[i]
    if (ev.t === 'tool.started' && ev.payload?.tool === 'TodoWrite') {
      const t = ev.payload?.argv?.todos
      if (Array.isArray(t)) return t
    }
  }
  return store.serverTodos || []
})

// ---------- 派生：pendingApproval ----------
export const pendingApproval = computed<any>(() => {
  const decided = new Set<string>()
  const plans: Record<string, any[]> = {}
  let req: any = null
  let sawApproval = false
  for (const ev of store.events) {
    if (ev.t === 'plan.proposed') plans[ev.payload.planId] = ev.payload.items
    if (ev.t === 'approval.requested') { req = ev; sawApproval = true }
    if (ev.t === 'approval.decided') { decided.add(ev.payload.approvalId); sawApproval = true }
  }
  if (req && !decided.has(req.payload.approvalId)) {
    return {
      approvalId: req.payload.approvalId,
      planId: req.payload.planId,
      reasons: req.payload.reasons || [],
      items: plans[req.payload.planId] || [],
    }
  }
  if (sawApproval) return null
  return store.serverApproval
})

// ---------- 派生：会话用量（当前 session 事件求和）----------
export const sessionUsage = computed<UsageSum>(() => {
  const u: UsageSum = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  for (const ev of store.events) {
    if (ev.t === 'llm.response' && ev.payload?.usage) {
      const s = ev.payload.usage
      u.inputTokens += s.inputTokens || 0
      u.outputTokens += s.outputTokens || 0
      u.cacheHitTokens += s.cacheHitTokens || 0
      u.cacheMissTokens += s.cacheMissTokens || Math.max(0, (s.inputTokens || 0) - (s.cacheHitTokens || 0))
    }
  }
  return u
})

// ---------- 派生：会话树（当前会话 + children）----------
export interface TreeNode { id: string; name: string; label: string; status: string; mode: string; depth: number; retired: boolean }
export const sessionTree = computed<TreeNode[]>(() => {
  const nodes: TreeNode[] = []
  const rootName = sessionTitle(store.session?.name)
  const rootStatus = store.run?.status === 'running' ? 'running' : (store.session?.retiredAt ? 'retired' : 'idle')
  nodes.push({ id: store.sessionId, name: rootName, label: store.session?.profileId || '', status: rootStatus, mode: store.session?.origin || 'user', depth: 0, retired: !!store.session?.retiredAt })
  const seen = new Set<string>([store.sessionId])
  for (const a of store.agents || []) {
    const id = a.id || a.childId
    if (!id || seen.has(id)) continue
    seen.add(id)
    const depth = typeof a.depth === 'number' ? a.depth : (String(a.name || '').split('/').length)
    nodes.push({ id, name: a.name || id, label: a.label || '', status: a.status || 'idle', mode: a.mode || 'spawn', depth: Math.max(1, depth), retired: a.status === 'retired' })
  }
  return nodes
})

// ---------- 派生：命中率 ----------
export const hitRate = computed<number>(() => {
  const u = store.projectUsage
  const denom = u.inputTokens || 0
  return denom > 0 ? (u.cacheHitTokens / denom) : 0
})

export function findProject(id: string): Project | undefined {
  return store.projects.find(p => p.id === id)
}
export function currentProject(): Project | undefined {
  return findProject(store.projectId)
}
export function findProfile(id: string): WorkProfile | undefined {
  return store.profiles.find(p => p.id === id)
}
