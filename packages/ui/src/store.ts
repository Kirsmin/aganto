import { reactive, computed, ref, markRaw } from 'vue'
import { sessionTitle } from './utils'
import type { TimelineItem } from './turns'
import { buildTurnsCached, invalidateTurnsCache } from './turnsCache'
import { derivePendingApprovals, deriveReviewerFailures, type ApprovalView } from './approvals'
import { derivePlanState, derivePendingQuestion, type PendingPlanItem, type PendingQuestionItem } from './planState'
import { resolveAgentStatus } from './agentStatus'
import { deriveTodos } from './todoSummary'
import type { ToolPair } from './toolsMeta'
import { applyToolSlotDelta, type LiveToolSlot } from './toolStream'
import { tokenMeter } from './statusBar'
import type { ModelSelection } from './modelOptions'
import type {
  Project, Settings, ProviderProfile, WorkProfile, DeviceInfo,
  QueueItem, PermissionMode, ReviewMode, PendingApprovalWire, SessionHeader, ThinkingLevel,
} from '@aganto/schema'

export type ModalId = '' | 'settings' | 'context' | 'project' | 'archived'
export type RunStatus = 'running' | 'idle' | 'waiting-approval'
export type SessionSummary = SessionHeader & { eventCount?: number }

export type { ToolPair, TimelineItem }

export interface UsageSum { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }

interface DeltaState { text: string; reasoning: string; toolCalls: LiveToolSlot[]; active: boolean }

// 分块渲染：首屏只渲染尾部若干回合，向上滚动逐块揭示（再往上才向服务端翻页）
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
  mcp: [] as any[],
  devices: [] as DeviceInfo[],

  // selection
  projectId: '',
  sessionId: '',
  session: null as SessionSummary | null,
  profileId: '',
  allSessions: [] as SessionSummary[],
  projectSessions: [] as SessionSummary[],

  // live session data
  events: [] as any[],
  hasMore: false,
  loadingOlder: false,
  renderLimit: INITIAL_RENDER_ROWS,
  run: null as { runId: string | null; status: RunStatus } | null,
  queueHold: false,
  runtime: { bind: '', port: 0 },
  queue: [] as QueueItem[],
  permission: 'managed' as PermissionMode,
  permissionTemporary: false,
  reviewMode: 'rule' as ReviewMode,
  globalApprovals: [] as PendingApprovalWire[],
  planModeLocked: false,
  agents: [] as any[],
  serverTodos: [] as any[],
  serverTodosSeq: 0,
  serverApproval: null as any,
  sessionRuns: {} as Record<string, { runId: string | null; status: string }>,

  // usage
  projectUsage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, byModel: [] as any[] },
  ctxTokens: 0,
  ctxWindow: 0,
  ctxBudgetTokens: 0,
  usageBase: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 } as UsageSum,
  usageSeq: 0,
  // 子代理用量/上下文：sessionState 基线 + WS llm.response 增量；ctx 来自 context/estimate
  agentUsage: {} as Record<string, UsageSum>,
  agentUsageSeq: {} as Record<string, number>,
  agentCtx: {} as Record<string, { tokens: number; window: number }>,

  // 计划模式 / 结构化提问（服务端全量投影基准 + 其后增量事件）
  planModeBase: { enabled: false, seq: 0 } as { enabled: boolean; seq: number },
  serverPendingPlan: null as PendingPlanItem | null,
  serverPendingQuestion: null as PendingQuestionItem | null,
  draftPlanMode: false,
  modelSelectionBySession: {} as Record<string, ModelSelection>,
  thinkingBySession: {} as Record<string, ThinkingLevel>,
  settingsTab: '',

  // streaming deltas
  delta: { text: '', reasoning: '', toolCalls: [], active: false } as DeltaState,
  llmRetry: null as null | { attempt: number; maxAttempts: number; delayMs: number; error: string; at: number },

  // ws
  wsState: 'idle' as 'idle' | 'connecting' | 'open' | 'closed' | 'revoked',
  lastSeq: 0,
  revokedMsg: '',

  // ui（Settings / Context 以 modal 叠在会话上方；右侧详情用 infoOpen）
  modal: '' as ModalId,
  infoOpen: false,
  stopArmed: false,
  toast: { show: false, text: '', err: false, seq: 0, action: null as null | { label: string; onClick: () => void } },
})

// 按会话暂存未发送输入草稿（'' 键代表新建会话草稿态）
export const draftCache = new Map<string, string>()

export interface DraftAttachmentSeed { blobRef: string; name: string; mediaType: string; size: number; kind: 'image' | 'document' }
// 分支/重试时预填的附件（blob 已存在，无需重新上传）
export const draftAttachmentsCache = new Map<string, DraftAttachmentSeed[]>()

let seenSeq = new Set<number>()

export function resetEvents() {
  invalidateTurnsCache()
  seenSeq = new Set()
  store.events = []
  store.lastSeq = 0
  store.hasMore = false
  store.loadingOlder = false
  store.renderLimit = INITIAL_RENDER_ROWS
  store.usageBase = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  store.usageSeq = 0
  clearDelta()
}

export function pushEvents(list: any[]) {
  if (!Array.isArray(list) || !list.length) return
  // 草稿态（无 sessionId）不接收任何会话事件，避免旧会话事件灌入新会话草稿
  if (!store.sessionId) return
  const toAdd: any[] = []
  let ordered = true
  let maxSeq = store.events.length ? (store.events[store.events.length - 1].seq ?? 0) : 0
  let maxLastSeq = store.lastSeq
  for (const ev of list) {
    const seq = ev?.seq
    if (typeof seq === 'number') {
      if (seenSeq.has(seq)) continue
      seenSeq.add(seq)
      if (seq > maxLastSeq) maxLastSeq = seq
    }
    if (ev.sessionId && store.sessionId && ev.sessionId !== store.sessionId) continue
    if ((seq ?? 0) < maxSeq) ordered = false
    maxSeq = Math.max(maxSeq, seq ?? 0)
    // 事件历史不可变：markRaw 避免 Vue 深代理大 payload 与嵌套属性追踪开销
    toAdd.push(ev && typeof ev === 'object' ? markRaw(ev) : ev)
  }
  for (let i = 0; i < toAdd.length; i += 1000) store.events.push(...toAdd.slice(i, i + 1000))
  if (maxLastSeq > store.lastSeq) store.lastSeq = maxLastSeq
  if (toAdd.length && !ordered) store.events.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

export function clearDelta() {
  store.delta.text = ''
  store.delta.reasoning = ''
  store.delta.toolCalls = []
  store.delta.active = false
}

export function applyDelta(d: { kind: string; callId?: string; text: string; toolIndex?: number; toolName?: string }) {
  store.delta.active = true
  if (d.kind === 'text' || d.kind === 'reasoning') tokenMeter.record(d.text)
  if (d.kind === 'text') store.delta.text += d.text
  else if (d.kind === 'reasoning') store.delta.reasoning += d.text
  else if (d.kind === 'tool-args') {
    applyToolSlotDelta(store.delta.toolCalls, { text: d.text, callId: d.callId, toolIndex: d.toolIndex, toolName: d.toolName }, Date.now())
  }
}

let toastTimer: any = null
export function toast(text: string, err = false, action?: { label: string; onClick: () => void }) {
  store.toast.text = text
  store.toast.err = err
  store.toast.action = action ?? null
  store.toast.show = true
  store.toast.seq++
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { store.toast.show = false }, action ? 5200 : err ? 5000 : 2400)
}

export function runToastAction() {
  const act = store.toast.action
  store.toast.show = false
  store.toast.action = null
  clearTimeout(toastTimer)
  if (act) act.onClick()
}

// ---------- 派生：回合时间线 ----------
// waiting-approval 时回合并没有结束（工具调用还挂着），保持 live
const LIVE_RUN_STATUSES = new Set(['running', 'waiting-approval'])
export const runActive = computed<boolean>(() => LIVE_RUN_STATUSES.has(store.run?.status || ''))
export const turns = computed<TimelineItem[]>(() => buildTurnsCached(store.events, runActive.value))

export function windowRows<T>(rows: T[], limit: number): T[] {
  return limit > 0 && rows.length > limit ? rows.slice(rows.length - limit) : rows
}

export const visibleTimeline = computed<TimelineItem[]>(() => windowRows(turns.value, store.renderLimit))
export const hiddenRowCount = computed<number>(() => Math.max(0, turns.value.length - store.renderLimit))

export function revealMoreRows(): boolean {
  if (hiddenRowCount.value <= 0) return false
  store.renderLimit += RENDER_CHUNK
  return true
}

// ---------- 派生：todos（服务端快照 + 其后增量 tool.finished）----------
export const todos = computed<any[]>(() =>
  deriveTodos(store.events, { todos: store.serverTodos, seq: store.serverTodosSeq }),
)

// ---------- 派生：待审队列（多个待审时按事件顺序排队，决策完自动显示下一个）----------
export const pendingApprovals = computed<ApprovalView[]>(() =>
  derivePendingApprovals(store.events, store.serverApproval).filter((a) => (a.kind ?? 'tool') === 'tool'),
)
export const pendingApproval = computed<ApprovalView | null>(() => pendingApprovals.value[0] || null)
export const approvalQueueTotal = computed<number>(() => pendingApprovals.value.length)
// approvalId → 审核失败原因（后端 approval.reviewer_failed）
export const approvalReviewFailures = computed<Map<string, string>>(() => deriveReviewerFailures(store.events))

export const planDerived = computed(() => derivePlanState(store.events, {
  planMode: store.planModeBase.enabled, pendingPlan: store.serverPendingPlan, baseSeq: store.planModeBase.seq,
}))
export const planModeActive = computed<boolean>(() => planDerived.value.planMode)
export const pendingPlan = computed<PendingPlanItem | null>(() => planDerived.value.pendingPlan)
export const pendingQuestion = computed<PendingQuestionItem | null>(() => derivePendingQuestion(store.events, {
  pendingQuestion: store.serverPendingQuestion, baseSeq: store.planModeBase.seq,
}))

// ---------- 派生：会话用量（服务端全量基线 + 水位之后增量，避免 tail 分页漏算早期用量） ----------
export const sessionUsage = computed<UsageSum>(() => {
  const u: UsageSum = { ...store.usageBase }
  // store.events 按 seq 升序：从尾部倒序累加，遇到水位即停，避免每步全量扫历史
  for (let i = store.events.length - 1; i >= 0; i--) {
    const ev = store.events[i]
    if ((ev?.seq ?? 0) <= store.usageSeq) break
    if (ev?.t === 'llm.response' && ev.payload?.usage) {
      const s = ev.payload.usage
      u.inputTokens += s.inputTokens || 0
      u.outputTokens += s.outputTokens || 0
      u.cacheHitTokens += s.cacheHitTokens || 0
      u.cacheMissTokens += s.cacheMissTokens ?? Math.max(0, (s.inputTokens || 0) - (s.cacheHitTokens || 0))
    }
  }
  return u
})

// 流式增量经 LiveDelta 节流绘制后递增，供外层滚动吸底合帧跟随（不直接订阅每个 token）
export const livePaintTick = ref(0)

/** 子代理会话的 WS llm.response 增量累加（基线水位之后的事件才计入；当前会话走 sessionUsage） */
export function applyAgentUsageEvents(evs: any[]) {
  for (const ev of evs || []) {
    if (ev?.t !== 'llm.response') continue
    const sid = ev.sessionId
    const u = ev.payload?.usage
    if (!sid || !u || sid === store.sessionId) continue
    const base = store.agentUsage[sid]
    const baseSeq = store.agentUsageSeq[sid]
    if (!base || baseSeq === undefined || (ev.seq ?? 0) <= baseSeq) continue
    base.inputTokens += u.inputTokens || 0
    base.outputTokens += u.outputTokens || 0
    base.cacheHitTokens += u.cacheHitTokens || 0
    base.cacheMissTokens += u.cacheMissTokens ?? Math.max(0, (u.inputTokens || 0) - (u.cacheHitTokens || 0))
    store.agentUsageSeq[sid] = ev.seq
  }
}

// ---------- 派生：会话树（当前会话 + children）----------
export interface TreeNode { id: string; name: string; label: string; status: string; mode: string; depth: number; retired: boolean }
export const sessionTree = computed<TreeNode[]>(() => {
  const nodes: TreeNode[] = []
  const rootName = sessionTitle(store.session?.name)
  const rootRun = store.run?.status
  const rootStatus = rootRun === 'running' ? 'running' : rootRun === 'waiting-approval' ? 'waiting-approval' : (store.session?.retiredAt ? 'retired' : 'idle')
  nodes.push({ id: store.sessionId, name: rootName, label: store.session?.profileId || '', status: rootStatus, mode: store.session?.origin || 'user', depth: 0, retired: !!store.session?.retiredAt })
  const seen = new Set<string>([store.sessionId])
  for (const a of store.agents || []) {
    const id = a.id || a.childId
    if (!id || seen.has(id)) continue
    seen.add(id)
    const depth = typeof a.depth === 'number' ? a.depth : (String(a.name || '').split('/').length)
    const retired = a.status === 'retired' || !!a.retired
    nodes.push({
      id, name: a.name || id, label: a.label || '',
      status: resolveAgentStatus(store.sessionRuns[id]?.status, a.status, { retired: !!retired }),
      mode: a.mode || 'spawn', depth: Math.max(1, depth), retired: !!retired,
    })
  }
  return nodes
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
