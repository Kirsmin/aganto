import { store, pushEvents, applyDelta, clearDelta, toast } from './store'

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

export function handleWsMessage(msg: any) {
  switch (msg?.type) {
    case 'hello':
      break
    case 'events': {
      const evs = msg.events || []
      pushEvents(evs)
      const mine = store.sessionId ? evs.filter((e: any) => e.sessionId === store.sessionId) : []
      if (mine.some((e: any) => e.t === 'llm.response' || e.t === 'llm.request')) clearDelta()
      if (mine.some((e: any) => e.t === 'llm.request')) store.llmRetry = null
      if (evs.some((e: any) => e.t === 'run.finished' || e.t === 'user.msg' || e.t === 'session.fork' || e.t === 'llm.response')) {
        window.dispatchEvent(new Event('aganto:sessions-changed'))
      }
      break
    }
    case 'llm-retry':
      if (!msg.sessionId || msg.sessionId !== store.sessionId) break
      clearDelta()
      store.llmRetry = { attempt: msg.attempt, maxAttempts: msg.maxAttempts, delayMs: msg.delayMs, error: msg.error, at: Date.now() }
      break
    case 'delta':
      if (!msg.sessionId || msg.sessionId !== store.sessionId) break
      if (msg.runId && store.run?.runId && msg.runId !== store.run.runId) {
        clearDelta()
        store.run = { runId: msg.runId, status: 'running' }
      }
      applyDelta({ kind: msg.kind, callId: msg.callId, text: msg.text || '' })
      break
    case 'run': {
      if (msg.sessionId) {
        store.sessionRuns[msg.sessionId] = { runId: msg.runId ?? null, status: msg.status }
      }
      if (!msg.sessionId || msg.sessionId !== store.sessionId) {
        if (msg.status === 'idle' || msg.status === 'paused') window.dispatchEvent(new Event('aganto:sessions-changed'))
        break
      }
      store.run = { runId: msg.runId ?? null, status: msg.status }
      if (msg.status === 'idle' || msg.status === 'paused') {
        clearDelta()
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
      }
      if (store.sessionId === sid && store.session) {
        if (typeof msg.name === 'string') store.session.name = msg.name
        if (msg.retiredAt !== undefined) store.session.retiredAt = msg.retiredAt
      }
      window.dispatchEvent(new Event('aganto:sessions-changed'))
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
