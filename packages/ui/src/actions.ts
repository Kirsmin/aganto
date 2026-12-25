import { store, resetEvents, pushEvents, clearDelta, toast, currentProject, draftCache, type SessionSummary } from './store'
import { api } from './api'
import { connect, subscribe } from './ws'
import { permissionLabel, sessionTitle } from './utils'

const LS = {
  project: 'aganto.projectId',
  session: (pid: string) => `aganto.session.${pid}`,
  profile: 'aganto.profileId',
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
  const ids = [store.sessionId, ...store.agents.map((a: any) => a.id || a.childId)].filter(Boolean)
  subscribe(ids)
}

function clearSessionState() {
  resetEvents()
  store.session = null
  store.sessionId = ''
  store.agents = []
  store.queue = []
  store.run = null
  store.serverApproval = null
  store.serverTodos = []
  store.ctxTokens = 0
  store.llmRetry = null
  store.stopArmed = false
  clearDelta()
}

function applyProjectSelection(pid: string) {
  store.projectId = pid
  localStorage.setItem(LS.project, pid)
  const p = currentProject()
  if (p) store.permission = p.permission || 'auto'
  store.projectId && syncProjectSessions()
  refreshProjectUsage()
}

function pickRestorableSession(pid: string): string {
  const candidates = store.allSessions
    .filter(s => s.projectId === pid && !s.parentSession && !s.retiredAt && (s.eventCount ?? 0) > 0)
    .sort((a, b) => b.createdAt - a.createdAt)
  const savedS = localStorage.getItem(LS.session(pid))
  // '' 表示用户显式新建草稿：刷新/重连后仍保持草稿，不跳回上一会话
  if (savedS === '') return ''
  if (savedS && candidates.some(s => s.id === savedS)) return savedS
  return candidates[0]?.id || ''
}

export async function bootstrap() {
  if (location.search) {
    try { history.replaceState(null, '', location.pathname) } catch { /* ignore */ }
  }
  try {
    const b = await api.bootstrapState()
    store.projects = b.projects || []
    store.settings = b.settings || null
    store.providers = b.providers || []
    store.profiles = b.profiles || []
    store.plugins = b.plugins || []
    store.devices = b.devices || []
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
        refreshContextEstimate()
      }, 500)
    })
    window.addEventListener('aganto:ws-open', () => {
      if (store.ready) refreshAllSessions()
    })
    window.addEventListener('aganto:session-deleted', (ev: Event) => {
      const sid = (ev as CustomEvent).detail?.sessionId
      if (sid && store.sessionId === sid) {
        startNewSession(store.projectId)
        toast('当前会话已被删除，已切换到新会话草稿')
      }
    })
  }

  store.profileId = localStorage.getItem(LS.profile) || store.profiles[0]?.id || ''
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
    if (st.run?.runId || st.run?.status) {
      store.sessionRuns[id] = { runId: st.run.runId ?? null, status: st.run.status || 'idle' }
    }
    store.queue = st.queue || []
    if (st.permission) store.permission = st.permission
    store.agents = st.agents || []
    store.serverTodos = st.todos || []
    store.serverApproval = st.pendingApproval || null
    store.modal = ''
    refreshContextEstimate()
    if (st.session?.profileId) {
      store.profileId = st.session.profileId
      localStorage.setItem(LS.profile, st.session.profileId)
    }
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
      upsertSessionSummary({ ...r.session, eventCount: r.session.eventCount ?? 0 })
      return await openSession(r.session.id, true)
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
  if (!store.sessionId) return
  try {
    const r = await api.agents(store.sessionId, 'descendants')
    store.agents = r?.agents || []
  } catch { /* ignore */ }
}

export async function setPermission(mode: 'manual' | 'auto' | 'full') {
  if (!store.projectId) return
  try {
    await api.permission(store.projectId, mode)
    store.permission = mode
    const p = currentProject()
    if (p) p.permission = mode
  } catch (e: any) { toast('切换确认方式失败：' + e.message, true) }
}

export async function refreshContextEstimate() {
  if (!store.sessionId) { store.ctxTokens = 0; return }
  const sid = store.sessionId
  try {
    const r = await api.context(sid)
    if (store.sessionId === sid) store.ctxTokens = r?.estimateTokens || 0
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
  store.profileId = id
  localStorage.setItem(LS.profile, id)
}

export { sessionTitle }
