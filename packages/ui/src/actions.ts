import { store, resetEvents, pushEvents, clearDelta, toast, currentProject, draftCache, planModeActive, type SessionSummary } from './store'
import { api } from './api'
import { connect, subscribe } from './ws'
import { permissionLabel, sessionTitle } from './utils'
import { pickRestorableSessionId } from './sessionRestore'
import { providerModels, THINKING_LEVELS, type ThinkingLevel, type PermissionMode, type ReviewMode } from '@aganto/schema'
import type { ModelSelection } from './modelOptions'

const LS = {
  project: 'aganto.projectId',
  session: (pid: string) => `aganto.session.${pid}`,
  profile: 'aganto.profileId',
  modelSelection: 'aganto.modelSelection',
  thinkingSelection: 'aganto.thinkingSelection',
  providerOverrides: 'aganto.providerOverrides', // 旧键：仅用于一次性迁移
}

export const INITIAL_TAIL = 400
export const OLDER_PAGE = 200

let openTicket = 0
let listenersBound = false

function syncProjectSessions() {
  store.projectSessions = store.allSessions.filter(s => s.projectId === store.projectId)
}

export function upsertSessionSummary(s: any) {
  if (!s?.id) return
  const idx = store.allSessions.findIndex(x => x.id === s.id)
  if (idx >= 0) {
    // s.eventCount 为 undefined 时保留已有计数
    const prev = store.allSessions[idx]
    store.allSessions[idx] = { ...prev, ...s, eventCount: s.eventCount ?? prev.eventCount }
  } else {
    store.allSessions.push({ ...s, eventCount: s.eventCount ?? 1 })
  }
  syncProjectSessions()
}

export async function refreshAllSessions(): Promise<void> {
  try {
    const r = await api.sessions()
    store.allSessions = r?.sessions || []
    syncProjectSessions()
  } catch { /* 静默失败，保留旧列表 */ }
}

export function resubscribe() {
  // 当前会话 + 已知子代理会话（含之后新增的：refreshAgents 后会再调一次）
  const ids = [
    store.sessionId,
    ...(store.agents || []).map((a: any) => a.id || a.childId),
    ...store.allSessions.filter(s => s.parentSession && s.parentSession === store.sessionId).map(s => s.id),
  ].filter(Boolean)
  subscribe(Array.from(new Set(ids)))
}

function clearSessionState() {
  resetEvents()
  store.session = null
  store.sessionId = ''
  store.agents = []
  store.queue = []
  store.run = null
  store.serverApproval = null
  store.planModeLocked = false
  store.permissionTemporary = false
  store.serverTodos = []
  store.serverTodosSeq = 0
  store.ctxTokens = 0
  store.ctxWindow = 0
  store.ctxBudgetTokens = 0
  store.agentUsage = {}
  store.agentUsageSeq = {}
  store.agentCtx = {}
  store.planModeBase = { enabled: false, seq: 0 }
  store.serverPendingPlan = null
  store.serverPendingQuestion = null
  store.llmRetry = null
  store.stopArmed = false
  clearDelta()
}

function applyProjectSelection(pid: string) {
  store.projectId = pid
  localStorage.setItem(LS.project, pid)
  const p = currentProject()
  if (p) store.permission = p.permission || 'managed'
  store.projectId && syncProjectSessions()
  refreshProjectUsage()
}

function pickRestorableSession(pid: string): string {
  // localStorage 里存的可能是子会话：存在且未归档就恢复到它
  return pickRestorableSessionId(store.allSessions as unknown as import('./sessionRestore').RestorableSession[], pid, localStorage.getItem(LS.session(pid)))
}

export async function bootstrap() {
  if (location.search) {
    try { history.replaceState(null, '', location.pathname) } catch { /* ignore */ }
  }
  try {
    const b = await api.bootstrapState()
    store.projects = b.projects || []
    store.settings = b.settings || null
    store.reviewMode = store.settings?.approval?.reviewMode === 'model' ? 'model' : 'rule'
    store.globalApprovals = Array.isArray(b.pendingApprovals) ? b.pendingApprovals : []
    store.providers = b.providers || []
    store.profiles = b.profiles || []
    store.plugins = b.plugins || []
    store.mcp = b.mcp || []
    store.devices = b.devices || []
    if (b.runtime) store.runtime = { bind: b.runtime.bind || '', port: b.runtime.port || 0 }
    store.authFailed = false
    store.ready = true
  } catch (e: any) {
    store.ready = false
    if (!store.authFailed) toast('引导失败：' + e.message, true)
    return false
  }

  if (!listenersBound) {
    listenersBound = true
    let timer: any = null
    window.addEventListener('aganto:sessions-changed', () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        refreshAllSessions()
        refreshProjectUsage()
        void refreshAgents()
      }, 500)
    })
    // 上下文占用：事件驱动 + 每会话 300ms 节流（工具结果/模型响应落地后立刻跟进，不再等 500ms 共享防抖）
    const ctxRefreshTimers = new Map<string, any>()
    window.addEventListener('aganto:context-changed', (ev: Event) => {
      const sid = (ev as CustomEvent).detail?.sessionId
      if (!sid || ctxRefreshTimers.has(sid)) return
      ctxRefreshTimers.set(sid, setTimeout(() => {
        ctxRefreshTimers.delete(sid)
        if (sid === store.sessionId) void refreshContextEstimate()
        else if ((store.agents || []).some((a: any) => (a.id || a.childId) === sid)) void refreshAgentContext(sid)
      }, 300))
    })
    // 子代理目录变化：刷新 agents 并把新增子会话加进 ws 订阅
    let agentTimer: any = null
    window.addEventListener('aganto:agents-changed', () => {
      clearTimeout(agentTimer)
      agentTimer = setTimeout(async () => {
        await refreshAgents()
        resubscribe()
      }, 250)
    })
    window.addEventListener('aganto:ws-open', () => {
      if (!store.ready) return
      // 重连后不能只靠广播：主动拉一次会话列表 / 子代理 / 当前运行状态
      // 子代理用量基线作废重取（断线期间的增量事件已丢失）
      store.agentUsage = {}
      store.agentUsageSeq = {}
      store.agentCtx = {}
      void refreshAllSessions()
      void refreshAgents().then(resubscribe)
      void refreshRunState()
      void refreshContextEstimate()
      void refreshPendingApprovals()
    })
    window.addEventListener('aganto:session-deleted', (ev: Event) => {
      const sid = (ev as CustomEvent).detail?.sessionId
      if (sid && store.sessionId === sid) {
        startNewSession(store.projectId)
        toast('当前会话已被删除，已切换到新会话草稿')
      }
    })
  }

  const savedProfile = localStorage.getItem(LS.profile)
  store.profileId = (savedProfile && store.profiles.some(p => p.id === savedProfile)) ? savedProfile : (store.profiles[0]?.id || '')
  try {
    const next: Record<string, ModelSelection> = {}
    const po = JSON.parse(localStorage.getItem(LS.providerOverrides) || '{}')
    if (po && typeof po === 'object' && !Array.isArray(po)) {
      for (const [k, pid] of Object.entries(po)) {
        if (typeof pid !== 'string' || !pid) continue
        const p = store.providers.find((x) => x.id === pid)
        const m = p ? providerModels(p)[0]?.model : ''
        if (p && m) next[k] = { providerId: pid, model: m }
      }
    }
    const saved = JSON.parse(localStorage.getItem(LS.modelSelection) || '{}')
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [k, v] of Object.entries(saved)) {
        const sel = v as ModelSelection | null
        if (sel && typeof sel.providerId === 'string' && typeof sel.model === 'string' && sel.providerId && sel.model) {
          next[k] = { providerId: sel.providerId, model: sel.model }
        }
      }
    }
    store.modelSelectionBySession = next
    localStorage.setItem(LS.modelSelection, JSON.stringify(next))
    localStorage.removeItem(LS.providerOverrides)
  } catch { /* ignore */ }
  try {
    const raw = JSON.parse(localStorage.getItem(LS.thinkingSelection) || '{}')
    const next: Record<string, ThinkingLevel> = {}
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (THINKING_LEVELS.includes(v as ThinkingLevel)) next[k] = v as ThinkingLevel
      }
    }
    store.thinkingBySession = next
  } catch { /* ignore */ }
  await refreshAllSessions()

  const savedP = localStorage.getItem(LS.project)
  const pid = (savedP && store.projects.some(p => p.id === savedP)) ? savedP : (store.projects[0]?.id || '')
  if (pid) {
    applyProjectSelection(pid)
    const target = pickRestorableSession(pid)
    if (target) await openSession(target, true)
    else startNewSession(pid)
  } else {
    store.projectId = ''
    clearSessionState()
  }

  connect()
  resubscribe()
  return true
}

export async function selectProject(pid: string, initial = false) {
  openTicket++
  applyProjectSelection(pid)
  clearSessionState()
  if (!initial) await refreshAllSessions()
  const target = pickRestorableSession(pid)
  if (target) { await openSession(target, true); return }
  startNewSession(pid)
}

export async function createProject(path: string): Promise<boolean> {
  const p = path.trim()
  if (!p) { toast('请输入目录路径', true); return false }
  try {
    const r = await api.createProject(p)
    if (r?.project) {
      if (!store.projects.some(x => x.id === r.project.id)) store.projects.push(r.project)
      await selectProject(r.project.id)
      toast('已添加项目：' + r.project.name)
      return true
    }
  } catch (e: any) { toast('添加项目失败：' + e.message, true) }
  return false
}

export async function createProjects(paths: string[]): Promise<boolean> {
  const list = [...new Set(paths.map(p => String(p || '').trim()).filter(Boolean))]
  if (!list.length) { toast('请先选择目录', true); return false }
  if (list.length === 1) return createProject(list[0])
  const okIds: string[] = []
  let lastName = ''
  let failed = 0
  for (const p of list) {
    try {
      const r = await api.createProject(p)
      if (r?.project) {
        if (!store.projects.some(x => x.id === r.project.id)) store.projects.push(r.project)
        okIds.push(r.project.id)
      } else failed++
    } catch { failed++ }
  }
  if (okIds.length) {
    await selectProject(okIds[okIds.length - 1])
    toast(failed ? `已添加 ${okIds.length} 个项目（${failed} 个失败）` : `已添加 ${okIds.length} 个项目目录`, failed > 0)
    return failed === 0
  }
  toast('添加项目失败：所选目录均无法添加', true)
  return false
}

export async function openSession(id: string, quiet = false): Promise<boolean> {
  if (!id) return false
  const ticket = ++openTicket
  try {
    try { await api.grant(id) } catch { /* grant 失败仍尝试读取 */ }
    const st = await api.sessionState(id, 0, INITIAL_TAIL)
    if (ticket !== openTicket) return false

    if (st.session?.projectId && st.session.projectId !== store.projectId) {
      applyProjectSelection(st.session.projectId)
    }
    resetEvents()
    store.sessionId = id
    store.session = st.session || null
    store.usageBase = st.usage
      ? { inputTokens: st.usage.inputTokens || 0, outputTokens: st.usage.outputTokens || 0, cacheHitTokens: st.usage.cacheHitTokens || 0, cacheMissTokens: st.usage.cacheMissTokens || 0 }
      : { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
    store.usageSeq = typeof st.usageSeq === 'number' ? st.usageSeq : 0
    pushEvents(st.events || [])
    store.hasMore = !!st.hasMore
    store.run = st.run ? { runId: st.run.runId ?? null, status: (st.run.status as any) || 'idle' } : null
    store.queueHold = !!st.queueHold
    if (st.run?.runId || st.run?.status) {
      store.sessionRuns[id] = { runId: st.run.runId ?? null, status: st.run.status || 'idle' }
    }
    store.queue = st.queue || []
    if (st.permission) store.permission = st.permission
    store.permissionTemporary = !!st.permissionTemporary
    store.planModeLocked = !!st.planModeLocked
    store.agents = st.agents || []
    store.serverTodos = st.todos || []
    store.serverApproval = st.pendingApproval || null
    const maxEvSeq = st.events?.length ? st.events[st.events.length - 1].seq : 0
    const baseSeq = typeof st.usageSeq === 'number' && st.usageSeq >= maxEvSeq ? st.usageSeq : maxEvSeq
    store.planModeBase = { enabled: !!st.planMode, seq: baseSeq }
    store.serverTodosSeq = baseSeq
    store.serverPendingPlan = st.pendingPlan ?? null
    store.serverPendingQuestion = st.pendingQuestion ?? null
    store.modal = ''
    refreshContextEstimate()
    void refreshAgents() // sessionState 只给 children，这里补齐整棵子树（并扩展订阅）
    // 注意：打开已有会话不修改「新会话默认工作模式」store.profileId
    if (st.session) {
      upsertSessionSummary(st.session)
    }
    localStorage.setItem(LS.session(store.projectId), id)
    resubscribe()
    return true
  } catch (e: any) {
    if (!quiet) toast('打开会话失败：' + e.message, true)
    return false
  }
}

export async function loadOlderEvents(): Promise<boolean> {
  const sid = store.sessionId
  if (!sid || !store.hasMore || store.loadingOlder) return false
  const oldest = store.events[0]?.seq
  if (typeof oldest !== 'number') return false
  store.loadingOlder = true
  try {
    const r = await api.sessionEventsBefore(sid, oldest, OLDER_PAGE)
    if (store.sessionId !== sid) return false
    pushEvents(r?.events || [])
    store.hasMore = !!r?.hasMore
    return (r?.events || []).length > 0
  } catch (e: any) {
    toast('加载更早消息失败：' + e.message, true)
    return false
  } finally {
    if (store.sessionId === sid) store.loadingOlder = false
  }
}

export function startNewSession(projectId?: string) {
  openTicket++
  draftCache.delete('')
  if (projectId && projectId !== store.projectId) applyProjectSelection(projectId)
  clearSessionState()
  if (store.projectId) localStorage.setItem(LS.session(store.projectId), '')
  store.modal = ''
  resubscribe()
}

export async function createSession(name?: string): Promise<boolean> {
  if (!store.projectId) { toast('请先选择或新建项目', true); return false }
  const profileId = store.profileId || store.profiles[0]?.id || ''
  try {
    const r = await api.createSession(store.projectId, profileId, name || undefined)
    if (r?.session) {
      if (store.draftPlanMode) {
        await api.setPlanMode(r.session.id, true)
      }
      const ok = await openSession(r.session.id, true)
      if (ok && store.draftPlanMode) store.draftPlanMode = false
      return ok
    }
  } catch (e: any) { toast('新建会话失败：' + e.message, true) }
  return false
}

export async function retireSession(id: string): Promise<boolean> {
  if (!id) return false
  try {
    try { await api.grant(id) } catch { /* ignore */ }
    await api.retire(id)
    const now = Date.now()
    const s = store.allSessions.find(x => x.id === id)
    if (s) s.retiredAt = now
    if (store.session?.id === id) store.session.retiredAt = now
    await refreshAllSessions()
    if (id === store.sessionId) {
      // 归档当前会话后切到草稿态，避免向已归档会话继续发送
      startNewSession(store.projectId)
    }
    toast('已归档会话', false, { label: '撤销', onClick: () => { void restoreSession(id) } })
    return true
  } catch (e: any) { toast('归档失败：' + e.message, true); return false }
}

export async function restoreSession(id: string): Promise<boolean> {
  if (!id) return false
  try {
    try { await api.grant(id) } catch { /* ignore */ }
    await api.restore(id)
    const s = store.allSessions.find(x => x.id === id)
    if (s) s.retiredAt = null
    if (store.session?.id === id) store.session.retiredAt = null
    await refreshAllSessions()
    toast('已恢复会话', false, id !== store.sessionId ? { label: '打开', onClick: () => { void openSession(id) } } : undefined)
    return true
  } catch (e: any) { toast('恢复失败：' + e.message, true); return false }
}

export async function deleteSession(id: string): Promise<boolean> {
  if (!id) return false
  try {
    try { await api.grant(id) } catch { /* ignore */ }
    await api.deleteSession(id)
    store.allSessions = store.allSessions.filter(x => x.id !== id)
    syncProjectSessions()
    if (id === store.sessionId) startNewSession(store.projectId)
    await refreshAllSessions()
    toast('会话已删除')
    return true
  } catch (e: any) { toast('删除失败：' + e.message, true); return false }
}

export async function renameSession(id: string, name: string): Promise<boolean> {
  const n = name.trim()
  if (!n || !id) return false
  try {
    try { await api.grant(id) } catch { /* ignore */ }
    await api.renameSession(id, n)
    if (store.session?.id === id) store.session.name = n
    const s = store.allSessions.find(x => x.id === id)
    if (s) s.name = n
    return true
  } catch (e: any) { toast('重命名失败：' + e.message, true); return false }
}

export async function refreshAgents() {
  if (!store.sessionId) { store.agents = []; return }
  const sid = store.sessionId
  try {
    const r = await api.agents(sid, 'descendants')
    if (store.sessionId !== sid) return
    store.agents = r?.agents || []
    // 新出现的子会话立刻进入订阅，否则它的运行状态永远看不到
    if (store.agents.length) resubscribe()
    // 新子代理拉一次用量/上下文基线，之后靠 WS 增量与事件驱动刷新
    for (const a of store.agents) {
      const id = a?.id || a?.childId
      if (id && store.agentUsageSeq[id] === undefined) void refreshAgentBaseline(id)
    }
  } catch { /* ignore */ }
}

/** 子代理用量基线（sessionState 全量 usage + 水位）与上下文占用初值 */
async function refreshAgentBaseline(id: string) {
  try { await api.grant(id) } catch { /* ignore */ }
  try {
    const st = await api.sessionState(id, 0, 1)
    if (store.agentUsageSeq[id] === undefined && (store.agents || []).some((a: any) => (a.id || a.childId) === id)) {
      store.agentUsage[id] = {
        inputTokens: st?.usage?.inputTokens || 0,
        outputTokens: st?.usage?.outputTokens || 0,
        cacheHitTokens: st?.usage?.cacheHitTokens || 0,
        cacheMissTokens: st?.usage?.cacheMissTokens || 0,
      }
      store.agentUsageSeq[id] = typeof st?.usageSeq === 'number' ? st.usageSeq : 0
    }
  } catch { /* ignore */ }
  void refreshAgentContext(id)
}

/** 子代理上下文占用（与主会话同一 estimate 接口） */
export async function refreshAgentContext(id: string) {
  try {
    const r = await api.contextEstimate(id)
    if ((store.agents || []).some((a: any) => (a.id || a.childId) === id)) {
      store.agentCtx[id] = { tokens: r?.estimateTokens || 0, window: r?.contextWindow || 0 }
    }
  } catch { /* ignore */ }
}

/**
 * 轻量刷新运行状态（重连后 store.run 可能永久停在 running）。
 * 复用已有的 sessionState 接口，只取尾部 1 条事件，不重建时间线。
 */
export async function refreshRunState() {
  const sid = store.sessionId
  if (!sid) return
  try {
    const st = await api.sessionState(sid, 0, 1)
    if (store.sessionId !== sid) return
    const status = st?.run?.status
    if (status) {
      store.run = { runId: st.run.runId ?? null, status }
      store.sessionRuns[sid] = { runId: st.run.runId ?? null, status }
      if (status === 'idle') clearDelta()
    } else {
      store.run = null
      delete store.sessionRuns[sid]
    }
    if (Array.isArray(st?.queue)) store.queue = st.queue
    if (typeof st?.queueHold === 'boolean') store.queueHold = st.queueHold
    if (st && 'pendingApproval' in st) store.serverApproval = st.pendingApproval || null
    if (st && typeof st.planModeLocked === 'boolean') store.planModeLocked = st.planModeLocked
    if (st?.permission) store.permission = st.permission
    if (st && 'permissionTemporary' in st) store.permissionTemporary = !!st.permissionTemporary
    if (Array.isArray(st?.agents) && st.agents.length) store.agents = st.agents
  } catch { /* 刷新失败不影响主流程 */ }
}

export async function setPermission(mode: PermissionMode) {
  if (!store.projectId) return
  try {
    await api.permission(store.projectId, mode)
    store.permission = mode
    store.permissionTemporary = false
    const p = currentProject()
    if (p) p.permission = mode
  } catch (e: any) { toast('切换权限失败：' + e.message, true) }
}

export async function setReviewMode(mode: ReviewMode) {
  const prev = store.reviewMode
  store.reviewMode = mode
  try { await api.setReviewMode(mode) }
  catch (e: any) { store.reviewMode = prev; toast('切换审核方式失败：' + e.message, true) }
}

export async function refreshPendingApprovals() {
  try {
    const r = await api.pendingApprovals()
    if (Array.isArray(r?.items)) store.globalApprovals = r.items
  } catch { /* 网络异常时保留 WS 推送列表 */ }
}

export async function refreshContextEstimate() {
  if (!store.sessionId) { store.ctxTokens = 0; store.ctxWindow = 0; store.ctxBudgetTokens = 0; return }
  const sid = store.sessionId
  try {
    const r = await api.contextEstimate(sid)
    if (store.sessionId === sid) {
      store.ctxTokens = r?.estimateTokens || 0
      store.ctxWindow = r?.contextWindow || 0
      store.ctxBudgetTokens = r.budgetTokens || 0
    }
  } catch { /* 估算失败不影响主流程 */ }
}

export async function refreshProjectUsage() {
  if (!store.projectId) return
  try {
    const u = await api.usage(store.projectId)
    store.projectUsage = {
      inputTokens: u?.inputTokens || 0,
      outputTokens: u?.outputTokens || 0,
      cacheHitTokens: u?.cacheHitTokens || 0,
      cacheMissTokens: u?.cacheMissTokens || 0,
      byModel: u?.byModel || [],
    }
  } catch { /* ignore */ }
}

export function setProfile(id: string) {
  if (!store.profiles.some(p => p.id === id)) return
  store.profileId = id
  localStorage.setItem(LS.profile, id)
}

export async function setSessionProfile(id: string): Promise<boolean> {
  if (!store.sessionId) { setProfile(id); return true }
  try {
    await api.setSessionProfile(store.sessionId, id)
    if (store.session) store.session.profileId = id
    const s = store.allSessions.find(x => x.id === store.sessionId)
    if (s) s.profileId = id
    return true
  } catch (e: any) { toast('切换工作模式失败：' + e.message, true); return false }
}

export function setModelSelection(sel: ModelSelection, key = store.sessionId || '') {
  store.modelSelectionBySession = { ...store.modelSelectionBySession, [key]: { providerId: sel.providerId, model: sel.model } }
  try { localStorage.setItem(LS.modelSelection, JSON.stringify(store.modelSelectionBySession)) } catch { /* ignore */ }
  if (!key) return
  const s = store.allSessions.find((x) => x.id === key)
  if (s) { s.modelProviderId = sel.providerId; s.modelName = sel.model }
  if (store.session && store.sessionId === key) {
    store.session.modelProviderId = sel.providerId
    store.session.modelName = sel.model
  }
  void api.setSessionModel(key, sel.providerId, sel.model)
    .then(() => { if (key === store.sessionId) void refreshContextEstimate() })
    .catch(() => { /* 发送时仍会显式携带模型参数 */ })
}

export function explicitModelSelection(sessionId = store.sessionId): ModelSelection | null {
  return store.modelSelectionBySession[sessionId || ''] ?? null
}

export function setThinkingLevel(level: ThinkingLevel, key = store.sessionId || '') {
  if (!THINKING_LEVELS.includes(level)) return
  store.thinkingBySession = { ...store.thinkingBySession, [key]: level }
  try { localStorage.setItem(LS.thinkingSelection, JSON.stringify(store.thinkingBySession)) } catch { /* ignore */ }
}

export async function syncPlanStateFromServer(id: string) {
  try {
    const st = await api.sessionState(id, 0, 1)
    if (store.sessionId !== id) return
    const maxEv = st.events?.length ? st.events[st.events.length - 1].seq : 0
    const seq = typeof st.usageSeq === 'number' && st.usageSeq >= maxEv ? st.usageSeq : maxEv
    store.planModeBase = { enabled: !!st.planMode, seq }
    if (typeof st.planModeLocked === 'boolean') store.planModeLocked = st.planModeLocked
    if (st.permission) { store.permission = st.permission; store.permissionTemporary = !!st.permissionTemporary }
    store.serverPendingPlan = st.pendingPlan ?? null
    store.serverPendingQuestion = st.pendingQuestion ?? null
    store.serverTodos = st.todos || []
    store.serverTodosSeq = seq
  } catch { /* 忽略同步失败，WS 事件仍会补齐 */ }
}

export async function togglePlanMode(force?: boolean): Promise<boolean> {
  const cur = store.sessionId ? planModeActive.value : store.draftPlanMode
  const next = force !== undefined ? force : !cur
  if (!store.sessionId) { store.draftPlanMode = next; return true }
  if (!next && store.planModeLocked) return false
  try {
    await api.setPlanMode(store.sessionId, next)
    await syncPlanStateFromServer(store.sessionId)
    return true
  } catch (e: any) { toast('切换计划模式失败：' + e.message, true); return false }
}

export function openSettings(tab = ''): void {
  store.settingsTab = tab
  store.modal = 'settings'
}

export async function forkLatestSession(sessionId = store.sessionId, isolation?: 'shared' | 'worktree'): Promise<boolean> {
  if (!sessionId) return false
  try {
    const tail = await api.sessionState(sessionId, 0, 1)
    const evs = tail?.events || []
    const lastSeq = evs.length ? evs[evs.length - 1].seq : 0
    const r = await api.fork(sessionId, lastSeq, isolation)
    if (r?.newSessionId) {
      toast(isolation === 'worktree' && r.isolation !== 'worktree' ? '已分叉：当前仓库无法创建 worktree，只复制对话，不隔离文件' : '已创建分支会话', isolation === 'worktree' && r.isolation !== 'worktree')
      await openSession(r.newSessionId)
      return true
    }
  } catch (e: any) { toast('创建分支失败：' + e.message, true) }
  return false
}

export async function undoLatestRun(sessionId = store.sessionId): Promise<boolean> {
  if (!sessionId) return false
  try {
    const r = await api.undoRun(sessionId)
    if (r?.ok) { toast(`已撤销该回合的文件修改（${r.restored} 个文件）`); refreshContextEstimate(); return true }
    toast(r?.error || '撤销失败', true)
  } catch (e: any) { toast('撤销失败：' + e.message, true) }
  return false
}

export function setSessionCwdLocal(sessionId: string, cwd: string) {
  if (store.session && store.session.id === sessionId) store.session.cwd = cwd
  const s = store.allSessions.find(x => x.id === sessionId)
  if (s) s.cwd = cwd
}

export { sessionTitle }
