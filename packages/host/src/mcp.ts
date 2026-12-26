// MCP 客户端：stdio（NDJSON JSON-RPC）与 streamable HTTP（POST JSON / SSE 响应）。
// 工具映射为 HostTool `mcp_<serverId>_<tool>`；资源范围未知 → 走审批（见 gate）。
import type { McpServerConfig } from '@aganto/schema'

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: any
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string }
}

interface Pending { resolve: (v: any) => void; reject: (e: any) => void }
interface Client {
  id: string
  config: McpServerConfig
  proc: ReturnType<typeof Bun.spawn> | null
  status: 'stopped' | 'starting' | 'ready' | 'crashed'
  tools: McpToolInfo[]
  pending: Map<number, Pending>
  nextId: number
  sessionId: string | null
  starting: Promise<void> | null
  error?: string
  stderrTail: string
}

const PROTOCOL_VERSION = '2024-11-05'

function normalizeTools(raw: any): McpToolInfo[] {
  const list = Array.isArray(raw?.tools) ? raw.tools : []
  return list.filter((t: any) => t && typeof t.name === 'string').map((t: any) => ({
    name: t.name,
    description: typeof t.description === 'string' ? t.description : '',
    inputSchema: t.inputSchema ?? t.input_schema ?? { type: 'object', properties: {} },
    annotations: t.annotations ?? t.toolAnnotations ?? {},
  }))
}

/** 把服务级补充描述附加到工具描述前（stdio / http 共用 readyTools，二者都生效） */
function withServerDescription(serverId: string, tool: McpToolInfo, description?: string): McpToolInfo {
  const desc = description?.trim()
  if (!desc) return tool
  const base = tool.description || `MCP tool ${tool.name} on ${serverId}`
  return { ...tool, description: `[MCP 服务 ${serverId}] ${desc}\n\n${base}` }
}

export class McpManager {
  private clients = new Map<string, Client>()
  constructor(private getConfigs: () => McpServerConfig[]) {}

  list() {
    return this.getConfigs().map((cfg) => {
      const c = this.clients.get(cfg.id)
      return {
        id: cfg.id, transport: cfg.transport, enabled: cfg.enabled,
        status: c?.status ?? 'stopped', tools: c?.tools.map((t) => t.name) ?? [], error: c?.error,
      }
    })
  }

  /** 已发现工具（供 Host.buildToolList；不唤醒未启动的 server） */
  readyTools(): Array<{ serverId: string; tool: McpToolInfo }> {
    const descriptions = new Map(this.getConfigs().map((cfg) => [cfg.id, cfg.description?.trim() ?? '']))
    const out: Array<{ serverId: string; tool: McpToolInfo }> = []
    for (const [id, c] of this.clients) {
      if (c.status === 'ready' || c.tools.length) {
        for (const t of c.tools) out.push({ serverId: id, tool: withServerDescription(id, t, descriptions.get(id)) })
      }
    }
    return out
  }

  async ensureStarted(id: string): Promise<McpToolInfo[]> {
    const cfg = this.getConfigs().find((x) => x.id === id)
    if (!cfg) throw new Error(`未知 MCP 服务 ${id}`)
    if (cfg.enabled === false) throw new Error(`MCP 服务 ${id} 已禁用`)
    let c = this.clients.get(id)
    if (!c) {
      c = { id, config: cfg, proc: null, status: 'stopped', tools: [], pending: new Map(), nextId: 1, sessionId: null, starting: null, stderrTail: '' }
      this.clients.set(id, c)
    } else {
      c.config = cfg
    }
    if (c.status === 'ready') return c.tools
    if (c.starting) { await c.starting; return c.tools }
    c.starting = this.start(c)
    try { await c.starting } finally { c.starting = null }
    return c.tools
  }

  private async start(c: Client) {
    c.status = 'starting'
    c.error = undefined
    c.sessionId = null
    c.tools = []
    try {
      if (c.config.transport === 'http') {
        if (!c.config.url) throw new Error('MCP http 服务缺少 url')
        const init = await this.httpRequest(c, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'aganto', version: '1' } }, 15000)
        if (!init) throw new Error('MCP initialize 无响应')
        await this.httpNotify(c, 'notifications/initialized', {})
        const tools: McpToolInfo[] = []
        let cursor: string | undefined
        for (let page = 0; page < 10; page++) {
          const res = await this.httpRequest(c, 'tools/list', cursor ? { cursor } : {}, 15000)
          tools.push(...normalizeTools(res))
          cursor = res?.nextCursor
          if (!cursor) break
        }
        c.tools = tools
        c.status = 'ready'
        return
      }
      // stdio
      if (!c.config.command) throw new Error('MCP stdio 服务缺少 command')
      const proc = Bun.spawn([c.config.command, ...(c.config.args ?? [])], {
        cwd: c.config.cwd ?? process.cwd(),
        env: { ...process.env as any, ...(c.config.env ?? {}) },
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      })
      c.proc = proc
      c.stderrTail = ''
      this.readLoop(c, proc)
      this.collectStderr(c, proc)
      proc.exited.then((code) => {
        if (c.proc !== proc) return
        c.status = 'crashed'
        c.error = `MCP 进程退出 ${code}: ${c.stderrTail.slice(-300)}`
        for (const [, p] of c.pending) p.reject(Object.assign(new Error(c.error), { indeterminate: true }))
        c.pending.clear()
        c.proc = null
      })
      try {
        const init = await this.stdioRequest(c, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'aganto', version: '1' } }, 15000)
        if (!init) throw new Error('MCP initialize 无响应')
        this.writeFrame(c, { jsonrpc: '2.0', method: 'notifications/initialized' })
        const tools: McpToolInfo[] = []
        let cursor: string | undefined
        for (let page = 0; page < 10; page++) {
          const res = await this.stdioRequest(c, 'tools/list', cursor ? { cursor } : {}, 15000)
          tools.push(...normalizeTools(res))
          cursor = res?.nextCursor
          if (!cursor) break
        }
        c.tools = tools
        c.status = 'ready'
      } catch (err) {
        try { proc.kill('SIGKILL') } catch { /* ignore */ }
        if (c.proc === proc) c.proc = null
        c.status = 'stopped'
        throw err
      }
    } catch (err: any) {
      c.status = 'crashed'
      c.error = String(err?.message ?? err)
      throw err
    }
  }

  private writeFrame(c: Client, payload: any) {
    try {
      const sink = c.proc?.stdin as { write: (s: string) => number; flush: () => void } | undefined
      if (!sink) return
      sink.write(JSON.stringify(payload) + '\n')
      sink.flush()
    } catch { /* 进程已退出 */ }
  }

  private async readLoop(c: Client, proc: ReturnType<typeof Bun.spawn>) {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    let buf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        if (buf.length > 8 * 1024 * 1024) { buf = ''; continue }
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          let msg: any
          try { msg = JSON.parse(line) } catch { continue }
          if (!msg || typeof msg !== 'object') continue
          if (msg.id != null && c.pending.has(Number(msg.id))) {
            const p = c.pending.get(Number(msg.id))!
            c.pending.delete(Number(msg.id))
            if (msg.error) p.reject(new Error(msg.error.message ?? 'MCP error'))
            else p.resolve(msg.result)
          } else if (msg.id != null && typeof msg.method === 'string') {
            // 服务端主动请求：ping 回复空结果；其余回复 method not found
            if (msg.method === 'ping') this.writeFrame(c, { jsonrpc: '2.0', id: msg.id, result: {} })
            else this.writeFrame(c, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } })
          }
        }
      }
    } catch { /* stream closed */ }
  }

  private async collectStderr(c: Client, proc: ReturnType<typeof Bun.spawn>) {
    try {
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader()
      const dec = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        c.stderrTail = (c.stderrTail + dec.decode(value, { stream: true })).slice(-2000)
      }
    } catch { /* ignore */ }
  }

  private stdioRequest(c: Client, method: string, params: any, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!c.proc) { reject(new Error('MCP 进程未运行')); return }
      const id = c.nextId++
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        if (timer) { clearTimeout(timer); timer = null }
        signal?.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = () => {
        finish(() => {
          c.pending.delete(id)
          try { this.writeFrame(c, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'aborted' } }) } catch { /* ignore */ }
          reject(new DOMException('aborted', 'AbortError'))
        })
      }
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        finish(() => {
          c.pending.delete(id)
          reject(Object.assign(new Error(`MCP ${method} 超时`), { indeterminate: method === 'tools/call' }))
        })
      }, timeoutMs)
      c.pending.set(id, {
        resolve: (v) => finish(() => resolve(v)),
        reject: (e) => finish(() => reject(e)),
      })
      this.writeFrame(c, { jsonrpc: '2.0', id, method, params })
    })
  }

  private async httpNotify(c: Client, method: string, params: any) {
    try {
      await fetch(c.config.url!, {
        method: 'POST',
        headers: this.httpHeaders(c),
        body: JSON.stringify({ jsonrpc: '2.0', method, params }),
      })
    } catch { /* notifications 忽略失败 */ }
  }

  private httpHeaders(c: Client): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(c.sessionId ? { 'mcp-session-id': c.sessionId } : {}),
      ...(c.config.headers ?? {}),
    }
  }

  private async httpRequest(c: Client, method: string, params: any, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (!c.config.url) throw new Error('MCP http 服务缺少 url')
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    const onAbort = () => ctrl.abort()
    if (signal) {
      if (signal.aborted) ctrl.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const id = c.nextId++
    try {
      const res = await fetch(c.config.url, {
        method: 'POST', headers: this.httpHeaders(c),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: ctrl.signal,
      })
      const sid = res.headers.get('mcp-session-id')
      if (sid) c.sessionId = sid
      if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
      const ct = (res.headers.get('content-type') ?? '').toLowerCase()
      let msg: any = null
      if (ct.includes('text/event-stream')) {
        const text = await res.text()
        for (const block of text.split(/\n\n+/)) {
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n')
          if (!data) continue
          try {
            const j = JSON.parse(data)
            if (j && (j.id === id || j.id === String(id) || j.result !== undefined || j.error)) { msg = j; if (j.id === id || j.id === String(id)) break }
          } catch { /* skip bad frame */ }
        }
      } else {
        msg = await res.json()
      }
      if (!msg) throw new Error(`MCP HTTP ${method} 无有效响应`)
      if (msg.error) throw new Error(msg.error.message ?? 'MCP error')
      return msg.result
    } catch (err: any) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
      if (ctrl.signal.aborted && err?.name === 'AbortError') throw Object.assign(new Error(`MCP ${method} 超时`), { indeterminate: method === 'tools/call' })
      if (method === 'tools/call' && !err?.indeterminate) err.indeterminate = true
      throw err
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async call(serverId: string, toolName: string, args: any, signal: AbortSignal, deadlineMs: number): Promise<{ content: string; isError?: boolean }> {
    const tools = await this.ensureStarted(serverId)
    if (!tools.some((t) => t.name === toolName)) throw new Error(`MCP 服务 ${serverId} 无工具 ${toolName}`)
    const c = this.clients.get(serverId)!
    const timeoutMs = Math.max(100, deadlineMs || (c.config.timeoutSec ?? 30) * 1000)
    let res: any
    if (c.config.transport === 'http') {
      res = await this.httpRequest(c, 'tools/call', { name: toolName, arguments: args ?? {} }, timeoutMs, signal)
    } else {
      try {
        res = await this.stdioRequest(c, 'tools/call', { name: toolName, arguments: args ?? {} }, timeoutMs, signal)
      } catch (err: any) {
        // 超时/进程崩溃后重启（下次调用 ensureStarted 自动重连）
        if (err?.indeterminate && c.proc) { try { c.proc.kill('SIGKILL') } catch { /* ignore */ } }
        throw err
      }
    }
    const parts = Array.isArray(res?.content) ? res.content : []
    const text = parts.map((p: any) => {
      if (p?.type === 'text') return String(p.text ?? '')
      if (p?.type === 'resource' && typeof p.resource?.text === 'string') return p.resource.text
      return JSON.stringify(p)
    }).join('\n')
    return { content: text || '(empty)', isError: res?.isError === true }
  }

  async warmAutoStart() {
    for (const cfg of this.getConfigs()) {
      if (cfg.enabled === false) continue
      await this.ensureStarted(cfg.id).catch(() => { /* 失败保留 crashed 状态，调用时重试 */ })
    }
  }

  kill(id: string) {
    const c = this.clients.get(id)
    if (!c) return
    const proc = c.proc
    c.proc = null
    c.status = 'stopped'
    for (const [, p] of c.pending) p.reject(Object.assign(new Error('MCP 连接已关闭'), { indeterminate: true }))
    c.pending.clear()
    try { proc?.kill('SIGKILL') } catch { /* ignore */ }
  }

  killAll() { for (const id of this.clients.keys()) this.kill(id) }
}
