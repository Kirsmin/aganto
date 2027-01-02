import { store, pushEvents, applyDelta, clearDelta, toast, applyAgentUsageEvents } from './store'
import { tokenMeter } from './statusBar'

// 会改变上下文占用的事件（工具结果也计入：长工具阶段上下文持续增长，不能只等 llm.response）
const CTX_AFFECTING = new Set([
  'user.msg', 'llm.response', 'tool.finished', 'ctx.edit', 'ctx.compact',
  'run.finished', 'session.config', 'session.plan_mode',
])

let ws: WebSocket | null = null
let retry = 1000
let timer: any = null
let stopped = false
let wantSessionIds: string[] = []

function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/ws`
}

export function subscribe(sessionIds: string[]) {
  wantSessionIds = sessionIds.filter(Boolean)
  if (ws && ws.readyState === WebSocket.OPEN) sendSubscribe()
}

function sendSubscribe() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify({ type: 'subscribe', cursor: store.lastSeq, sessionIds: wantSessionIds }))
}

export function connect() {
  stopped = false
  if (store.revokedMsg) return
  clearTimeout(timer)
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
  store.wsState = 'connecting'
  try {
    ws = new WebSocket(wsUrl())
  } catch {
    scheduleReconnect()
    return
  }

  ws.onopen = () => {
    retry = 1000
    store.wsState = 'open'
    sendSubscribe()
    window.dispatchEvent(new Event('aganto:ws-open'))
  }

  ws.onmessage = (m) => {
    let msg: any
    try { msg = JSON.parse(m.data) } catch { return }
    handleWsMessage(msg)
  }

  ws.onerror = () => {
    if (store.wsState === 'connecting') store.wsState = 'closed'
  }

  ws.onclose = () => {
    ws = null
    if (stopped || store.revokedMsg) { store.wsState = store.revokedMsg ? 'revoked' : 'closed'; return }
    store.wsState = 'closed'
    scheduleReconnect()
  }
}

function scheduleReconnect() {
  if (stopped || store.revokedMsg) return
  clearTimeout(timer)
  timer = setTimeout(() => { connect() }, retry)
  retry = Math.min(retry * 2, 3000)
}

export function disconnect() {
  stopped = true
  clearTimeout(timer)
  if (ws) { try { ws.close() } catch { /* ignore */ } ws = null }
  store.wsState = 'closed'
}

/**
 * 持久化的 run.started / run.finished 也要更新运行状态：
 * 只有实时 `run` 广播的话，断线重连（错过广播）后 store.run 会永远停在 running。
 * sessionRuns 记录所有会话（不只是当前会话），侧栏状态才不会粘住。
 */
export function applyRunEvents(evs: any[]) {
  let changed = false
  for (const ev of evs || []) {
    if (ev?.t !== 'run.started' && ev?.t !== 'run.finished') continue
    const sid = ev.sessionId
    const isCur = !!sid && sid === store.sessionId
    const next = ev.t === 'run.started'
      ? { runId: ev.runId ?? null, status: 'running' as const }
      : { runId: ev.runId ?? null, status: 'idle' as const }
    if (sid) store.sessionRuns[sid] = next
    if (isCur) {
      if (ev.t === 'run.started' && store.run?.runId !== next.runId) tokenMeter.reset()
      store.run = next
      if (ev.t === 'run.finished') { clearDelta(); tokenMeter.reset(); store.llmRetry = null; store.planModeLocked = false }
    }
    changed = true
  }
  return changed
}

export function handleWsMessage(msg: any) {  switch (msg?.type) {
    case 'hello':
      break
    case 'events': {
      const evs = msg.events || []
      applyRunEvents(evs)
      pushEvents(evs)
      applyAgentUsageEvents(evs)
      // 事件驱动的上下文占用刷新：按会话去重后通知（actions 里做短节流）
      const ctxSids = new Set<string>()
      for (const e of evs) if (e?.sessionId && CTX_AFFECTING.has(e?.t)) ctxSids.add(e.sessionId)
      for (const sid of ctxSids) window.dispatchEvent(new CustomEvent('aganto:context-changed', { detail: { sessionId: sid } }))
      const mine = store.sessionId ? evs.filter((e: any) => e.sessionId === store.sessionId) : []
      if (mine.some((e: any) => e.t === 'llm.response' || e.t === 'llm.request')) clearDelta()
      if (mine.some((e: any) => e.t === 'llm.request')) store.llmRetry = null
      if (evs.some((e: any) => String(e?.t || '').startsWith('subagent/'))) {
        window.dispatchEvent(new Event('aganto:agents-changed'))
      }
      for (const e of evs) {
        if (e?.t !== 'session.config') continue
        const p = e.payload || {}
        const s = store.allSessions.find(x => x.id === e.sessionId)
        if (s) {
          if (typeof p.profileId === 'string') s.profileId = p.profileId
          if (typeof p.cwd === 'string') s.cwd = p.cwd
        }
        if (store.session && store.session.id === e.sessionId) {
          if (typeof p.profileId === 'string') store.session.profileId = p.profileId
          if (typeof p.cwd === 'string') store.session.cwd = p.cwd
        }
      }
      if (evs.some((e: any) => e.t === 'run.finished' || e.t === 'run.started' || e.t === 'user.msg' || e.t === 'session.fork' || e.t === 'llm.response')) {
        window.dispatchEvent(new Event('aganto:sessions-changed'))
      }
      break
    }
    case 'llm-retry':
      if (!msg.sessionId || msg.sessionId !== store.sessionId) break
      clearDelta()
      store.llmRetry = { attempt: msg.attempt, maxAttempts: msg.maxAttempts, delayMs: msg.delayMs, error: msg.error, at: Date.now() }
      break
    case 'pending-approvals':
      store.globalApprovals = Array.isArray(msg.items) ? msg.items : []
      break
    case 'approval-review':
      store.reviewMode = msg.mode === 'model' ? 'model' : 'rule'
      if (store.settings?.approval) store.settings.approval.reviewMode = store.reviewMode
      break
    case 'session-permission':
      if (msg.sessionId && msg.sessionId === store.sessionId) {
        if (msg.mode) store.permission = msg.mode
        store.permissionTemporary = !!msg.temporary
      }
      break
    case 'delta':
      if (!msg.sessionId || msg.sessionId !== store.sessionId) break
      if (msg.runId && store.run?.runId && msg.runId !== store.run.runId) {
        clearDelta()
        store.run = { runId: msg.runId, status: 'running' }
      }
      applyDelta({ kind: msg.kind, callId: msg.callId, text: msg.text || '', toolIndex: msg.toolIndex, toolName: msg.toolName })
      break
    case 'run': {
      if (msg.sessionId) {
        store.sessionRuns[msg.sessionId] = { runId: msg.runId ?? null, status: msg.status }
      }
      if (!msg.sessionId || msg.sessionId !== store.sessionId) {
        if (msg.status === 'idle') window.dispatchEvent(new Event('aganto:sessions-changed'))
        break
      }
      const prevRunId = store.run?.runId
      store.run = { runId: msg.runId ?? null, status: msg.status }
      if (msg.status === 'running' && prevRunId !== (msg.runId ?? null)) tokenMeter.reset()
      if (typeof msg.planModeLocked === 'boolean') store.planModeLocked = msg.planModeLocked
      else if (msg.status === 'idle') store.planModeLocked = false
      if (msg.permission) store.permission = msg.permission
      if (typeof msg.permissionTemporary === 'boolean') store.permissionTemporary = msg.permissionTemporary
      if (msg.status === 'idle') {
        clearDelta()
        tokenMeter.reset()
        store.llmRetry = null
        window.dispatchEvent(new Event('aganto:sessions-changed'))
      }
      break
    }
    case 'queue':
      if (msg.projectId && store.projectId && msg.projectId !== store.projectId) break
      store.queue = msg.items || []
      break
    case 'session': {
      const sid = msg.sessionId
      if (!sid) break
      if (msg.deleted) {
        store.allSessions = store.allSessions.filter(x => x.id !== sid)
        store.projectSessions = store.allSessions.filter(x => x.projectId === store.projectId)
        delete store.sessionRuns[sid]
        window.dispatchEvent(new CustomEvent('aganto:session-deleted', { detail: { sessionId: sid } }))
        break
      }
      const s = store.allSessions.find(x => x.id === sid)
      if (s) {
        if (typeof msg.name === 'string') s.name = msg.name
        if (msg.retiredAt !== undefined) s.retiredAt = msg.retiredAt
        if (typeof msg.profileId === 'string') s.profileId = msg.profileId
        if (typeof msg.cwd === 'string') s.cwd = msg.cwd
        if (typeof msg.modelProviderId === 'string') s.modelProviderId = msg.modelProviderId
        if (typeof msg.modelName === 'string') s.modelName = msg.modelName
      }
      if (store.sessionId === sid && store.session) {
        if (typeof msg.name === 'string') store.session.name = msg.name
        if (msg.retiredAt !== undefined) store.session.retiredAt = msg.retiredAt
        if (typeof msg.profileId === 'string') store.session.profileId = msg.profileId
        if (typeof msg.cwd === 'string') store.session.cwd = msg.cwd
        if (typeof msg.modelProviderId === 'string') store.session.modelProviderId = msg.modelProviderId
        if (typeof msg.modelName === 'string') store.session.modelName = msg.modelName
      }
      window.dispatchEvent(new Event('aganto:sessions-changed'))
      break
    }
    case 'permission': {
      if (msg.projectId) {
        const p = store.projects.find((x: any) => x.id === msg.projectId)
        if (p) p.permission = msg.mode
        if (store.projectId === msg.projectId) store.permission = msg.mode
      }
      break
    }
    case 'revoked':
      store.revokedMsg = store.revokedMsg || '设备授权已被撤销，请用启动时打印的链接重新打开。'
      store.wsState = 'revoked'
      stopped = true
      toast(store.revokedMsg, true)
      disconnect()
      break
    case 'pong':
      break
  }
}

const pingTimer = setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: 'ping' })) } catch { /* ignore */ }
  }
}, 25000)
;(pingTimer as any)?.unref?.()
