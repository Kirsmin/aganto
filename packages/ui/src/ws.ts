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
  if (store.revokedMsg) return // 已撤销，不再重连
  clearTimeout(timer)
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
  store.wsState = 'connecting'
  try {
    ws = new WebSocket(wsUrl())
  } catch (e) {
    scheduleReconnect()
    return
  }

  ws.onopen = () => {
    retry = 1000
    store.wsState = 'open'
    sendSubscribe()
  }

  ws.onmessage = (m) => {
    let msg: any
    try { msg = JSON.parse(m.data) } catch { return }
    handle(msg)
  }

  ws.onerror = () => {
    // onclose 会随后触发；此处仅标记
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
  retry = Math.min(retry * 2, 3000) // 指数退避，上限 3s
}

export function disconnect() {
  stopped = true
  clearTimeout(timer)
  if (ws) { try { ws.close() } catch { /* ignore */ } ws = null }
  store.wsState = 'closed'
}

function handle(msg: any) {
  switch (msg.type) {
    case 'hello':
      // 连接确认；订阅已在 onopen 发送
      break
    case 'events':
      pushEvents(msg.events || [])
      break
    case 'delta':
      if (msg.sessionId && store.sessionId && msg.sessionId !== store.sessionId) break
      if (msg.runId && store.run?.runId && msg.runId !== store.run.runId) {
        // 新 run 开始，清理旧 delta
        clearDelta()
        store.run = { runId: msg.runId, status: 'running' }
      }
      applyDelta({ kind: msg.kind, callId: msg.callId, text: msg.text || '' })
      break
    case 'run':
      if (msg.sessionId && store.sessionId && msg.sessionId !== store.sessionId) break
      store.run = { runId: msg.runId, status: msg.status }
      if (msg.status === 'idle' || msg.status === 'paused') clearDelta()
      break
    case 'queue':
      if (msg.projectId && store.projectId && msg.projectId !== store.projectId) break
      store.queue = msg.items || []
      break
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

// 心跳保活
setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: 'ping' })) } catch { /* ignore */ }
  }
}, 25000)
