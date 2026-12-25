import { store, resetEvents, pushEvents, clearDelta, toast, currentProject } from './store'
import { api } from './api'
import { connect, subscribe } from './ws'
import { permissionLabel, sessionTitle } from './utils'

const LS = {
  project: 'aganto.projectId',
  session: (pid: string) => `aganto.session.${pid}`,
  profile: 'aganto.profileId',
}

// ---------- 引导 ----------
export async function bootstrap() {
  // 抹掉 ?token= query（服务端已 302 设 cookie）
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

  // 选择 project
  const savedP = localStorage.getItem(LS.project)
  const pid = (savedP && store.projects.some(p => p.id === savedP)) ? savedP : (store.projects[0]?.id || '')
  store.profileId = localStorage.getItem(LS.profile) || store.profiles[0]?.id || ''
  if (pid) await selectProject(pid, true)

  // WS 连接
  connect()
  resubscribe()
  return true
}

export function resubscribe() {
  const ids = [store.sessionId, ...store.agents.map((a: any) => a.id || a.childId)].filter(Boolean)
  subscribe(ids)
}

// ---------- Project ----------
export async function selectProject(pid: string, initial = false) {
  store.projectId = pid
  localStorage.setItem(LS.project, pid)
  const p = currentProject()
  if (p) store.permission = p.permission || 'auto'
  refreshProjectUsage()

  // 尝试恢复上次 session；否则打开最近的根会话
  const savedS = localStorage.getItem(LS.session(pid))
  resetEvents()
  store.session = null
  store.sessionId = ''
  store.agents = []
  store.queue = []
  store.run = null
  store.serverApproval = null
  store.serverTodos = []
  store.projectSessions = []
  try {
    const r = await api.sessions(pid)
    // 过滤从未发送过消息的空会话
    store.projectSessions = (r?.sessions || []).filter((s: any) => (s.eventCount ?? 1) > 0)
  } catch { /* ignore */ }
  if (savedS && store.projectSessions.some(s => s.id === savedS)) {
    const ok = await openSession(savedS, true)
    if (ok) return
    localStorage.removeItem(LS.session(pid))
  }
  const roots = store.projectSessions.filter(s => !s.parentSession).sort((a, b) => b.createdAt - a.createdAt)
  if (roots.length) { await openSession(roots[0].id, true); return }
  // 无历史会话时进入「新会话」草稿态，首条消息发送时才真正创建
  resubscribe()
}

export async function createProject(path: string): Promise<boolean> {
  const p = path.trim()
  if (!p) { toast('请输入目录路径', true); return false }
  try {
    const r = await api.createProject(p)
    if (r?.project) {
      if (!store.projects.some(x => x.id === r.project.id)) store.projects.push(r.project)
      await selectProject(r.project.id)
      toast('已新建项目：' + r.project.name)
      return true
    }
  } catch (e: any) { toast('新建项目失败：' + e.message, true) }
  return false
}

// ---------- Session ----------
// 首屏只拉最近若干条事件；更早历史向上滚动时翻页（WS 断线补齐仍按 lastSeq 增量）
export const INITIAL_TAIL = 400
export const OLDER_PAGE = 200

export async function openSession(id: string, quiet = false): Promise<boolean> {
  if (!id) return false
  try {
    // 先 grant，再取 state，再订阅 WS
    try { await api.grant(id) } catch (e) { /* grant 失败仍尝试读取 */ }
    const st = await api.sessionState(id, 0, INITIAL_TAIL)
    resetEvents()
    store.sessionId = id
    store.session = st.session || null
    pushEvents(st.events || [])
    store.hasMore = !!st.hasMore
    store.run = st.run ? { runId: st.run.runId ?? null, status: (st.run.status as any) || 'idle' } : null
    store.queue = st.queue || []
    if (st.permission) store.permission = st.permission
    store.agents = st.agents || []
    store.serverTodos = st.todos || []
    store.serverApproval = st.pendingApproval || null
    refreshContextEstimate()
    if (st.session?.profileId) store.profileId = st.session.profileId
    if (st.session) {
      const existing = store.projectSessions.find(s => s.id === st.session!.id)
      if (existing) Object.assign(existing, st.session)
      else store.projectSessions.push(st.session)
    }
    localStorage.setItem(LS.session(store.projectId), id)
    resubscribe()
    if (!quiet) toast('已切换会话：' + sessionTitle(st.session?.name))
    return true
  } catch (e: any) {
    if (!quiet) toast('打开会话失败：' + e.message, true)
    return false
  }
}

/** 向上翻页：加载更早的事件页；返回是否加载到了新事件 */
export async function loadOlderEvents(): Promise<boolean> {
  const sid = store.sessionId
  if (!sid || !store.hasMore || store.loadingOlder) return false
  const oldest = store.events[0]?.seq
  if (typeof oldest !== 'number') return false
  store.loadingOlder = true
  try {
    const r = await api.sessionEventsBefore(sid, oldest, OLDER_PAGE)
    if (store.sessionId !== sid) return false // 翻页期间切换了会话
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

/** 进入新会话草稿态：不调用后端创建会话，待首条消息发送时再创建 */
export function startNewSession() {
  resetEvents()
  store.sessionId = ''
  store.session = null
  store.agents = []
  store.queue = []
  store.run = null
  store.serverApproval = null
  store.serverTodos = []
  clearDelta()
  if (store.projectId) localStorage.removeItem(LS.session(store.projectId))
  resubscribe()
}

export async function createSession(name?: string): Promise<boolean> {
  if (!store.projectId) { toast('请先选择或新建项目', true); return false }
  const profileId = store.profileId || store.profiles[0]?.id || ''
  try {
    const r = await api.createSession(store.projectId, profileId, name || undefined)
    if (r?.session) {
      if (!store.projectSessions.some(s => s.id === r.session.id)) store.projectSessions.push(r.session)
      const ok = await openSession(r.session.id, true)
      if (ok) toast('已新建会话')
      return ok
    }
  } catch (e: any) { toast('新建会话失败：' + e.message, true) }
  return false
}

export async function retireSession(id: string): Promise<boolean> {
  try {
    await api.retire(id)
    const ps = store.projectSessions.find(s => s.id === id)
    if (ps) ps.retiredAt = Date.now()
    toast('已归档会话')
    await refreshAgents()
    if (id === store.sessionId) await openSession(id, true)
    return true
  } catch (e: any) { toast('退役失败：' + e.message, true); return false }
}

export async function refreshAgents() {
  if (!store.sessionId) return
  try {
    const r = await api.agents(store.sessionId, 'descendants')
    store.agents = r?.agents || []
  } catch { /* ignore */ }
}

// ---------- 权限 ----------
export async function setPermission(mode: 'manual' | 'auto' | 'full') {
  if (!store.projectId) return
  try {
    await api.permission(store.projectId, mode)
    store.permission = mode
    const p = currentProject()
    if (p) p.permission = mode
    toast('已切换为「' + permissionLabel(mode) + '」')
  } catch (e: any) { toast('切换权限失败：' + e.message, true) }
}

// ---------- 上下文估算（常显在 composer 工具条） ----------
export async function refreshContextEstimate() {
  if (!store.sessionId) { store.ctxTokens = 0; return }
  const sid = store.sessionId
  try {
    const r = await api.context(sid)
    if (store.sessionId === sid) store.ctxTokens = r?.estimateTokens || 0
  } catch { /* 估算失败不影响主流程 */ }
}

// ---------- 用量 ----------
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
