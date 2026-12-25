import { z } from 'zod'
import type { PluginManifest } from '@aganto/schema'
import { newId } from '@aganto/schema'

// 插件契约：JSON-RPC 2.0 over stdio（NDJSON 帧）
// initialize → {tools: PluginToolMeta[]}；tools/call {name, argv} → {content, isError?}
// 插件不持有持久状态 ⇒ 热重载 = 崩溃恢复 = 杀进程重启

export const PluginToolMeta = z.object({
  name: z.string(),
  description: z.string().default(''),
  parameters: z.any().default({ type: 'object', properties: {} }),
  readonly: z.boolean().default(false),
  // 不可逆声明；缺省时非只读工具视为不可逆（auto 档人审，安全默认）
  destructive: z.boolean().optional(),
  resourceKeys: z.array(z.string()).default(['unknown']),
  version: z.string().default('1'),
})
export type PluginToolMeta = z.infer<typeof PluginToolMeta>

const CallResult = z.object({ content: z.string(), isError: z.boolean().optional() })

interface Child {
  manifest: PluginManifest
  proc: ReturnType<typeof Bun.spawn> | null
  pending: Map<string, { resolve: (v: any) => void; reject: (e: any) => void }>
  tools: PluginToolMeta[]
  status: 'stopped' | 'starting' | 'ready' | 'crashed'
  restarts: number
  idleTimer: Timer | null
  stderrTail: string
  starting: Promise<void> | null
  inflight: number
  logs: string[]
}

export const PLUGIN_CANCEL_GRACE_MS = 500

export class PluginSupervisor {
  private children = new Map<string, Child>()
  onCrash: (pluginId: string, error: string, restarts: number) => void = () => {}
  onLog: (pluginId: string, line: string) => void = () => {}

  constructor(
    private getManifests: () => PluginManifest[],
    private opts: { idleKillSec: number; maxHeapMB: number },
  ) {}

  list(): { id: string; command: string; args: string[]; env: Record<string, string>; cwd?: string; autoStart: boolean; status: string; restarts: number; tools: string[]; logs: string[] }[] {
    const out: { id: string; command: string; args: string[]; env: Record<string, string>; cwd?: string; autoStart: boolean; status: string; restarts: number; tools: string[]; logs: string[] }[] = []
    for (const m of this.getManifests()) {
      const c = this.children.get(m.id)
      // 同时返回 manifest 字段（设置页编辑用）与运行状态（supervisor 实时）
      out.push({
        id: m.id, command: m.command, args: m.args, env: m.env, ...(m.cwd ? { cwd: m.cwd } : {}), autoStart: m.autoStart,
        status: c?.status ?? 'stopped', restarts: c?.restarts ?? 0, tools: c?.tools.map((t) => t.name) ?? [],
        logs: c?.logs.slice(-20) ?? [],
      })
    }
    return out
  }

  /** 懒启动；返回工具清单（含前缀名 pluginId_toolName） */
  async ensureStarted(id: string): Promise<PluginToolMeta[]> {
    const m = this.getManifests().find((x) => x.id === id)
    if (!m) throw new Error(`未知插件 ${id}`)
    let c = this.children.get(id)
    if (!c) {
      c = { manifest: m, proc: null, pending: new Map(), tools: [], status: 'stopped', restarts: 0, idleTimer: null, stderrTail: '', starting: null, inflight: 0, logs: [] }
      this.children.set(id, c)
    } else {
      // 配置热更新：reload/后续调用必须使用最新 manifest（否则改了脚本仍在跑旧配置）
      c.manifest = m
    }
    if (c.status === 'ready' && c.proc) { this.touchIdle(c); return c.tools }
    if (c.starting) { await c.starting; return c.tools }
    c.starting = this.spawn(c)
    try { await c.starting } finally { c.starting = null }
    return c.tools
  }

  private async spawn(c: Child) {
    c.status = 'starting'
    const m = c.manifest
    const env: Record<string, string> = {
      ...process.env as any, ...m.env,
      // maxHeapMB 通过 NODE_OPTIONS 传给 Node 系插件进程；Bun 运行时会忽略该选项（仅 Node 生效）
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=${this.opts.maxHeapMB}`.trim(),
    }
    const proc = Bun.spawn([m.command, ...m.args], {
      cwd: m.cwd ?? process.cwd(), env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    })
    c.proc = proc
    c.stderrTail = ''
    c.logs = []
    this.readLoop(c, proc)
    this.collectStderr(c, proc)
    proc.exited.then((code) => {
      if (c.proc !== proc) return // 已被 reload 替换
      c.status = 'crashed'
      c.restarts++
      const err = `exit ${code}: ${c.stderrTail.slice(-500)}`
      for (const [, p] of c.pending) p.reject(Object.assign(new Error(err), { indeterminate: true }))
      c.pending.clear()
      this.onCrash(m.id, err, c.restarts)
      c.proc = null
    })
    try {
      const init = await this.rpc(c, 'initialize', { protocol: 'aganto-plugin/1' }, 15000)
      c.tools = PluginToolMeta.array().parse(init?.tools ?? [])
      c.status = 'ready'
      this.touchIdle(c)
    } catch (err) {
      // 初始化失败：复位状态并杀掉已 spawn 进程，避免下次调用泄漏旧进程
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
      if (c.proc === proc) c.proc = null
      c.status = 'stopped'
      throw err
    }
  }

  private async readLoop(c: Child, proc: ReturnType<typeof Bun.spawn>) {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    let buf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        if (buf.length > 8 * 1024 * 1024) { buf = ''; continue } // 防御无换行超大帧
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          let msg: any = null
          try { msg = JSON.parse(line) } catch { msg = null }
          if (!msg || typeof msg !== 'object') {
            // 非 JSON stdout 行：不再完全静默（环形日志 + onLog 回调）
            this.noteLog(c, line)
            continue
          }
          if (msg.id != null && c.pending.has(msg.id)) {
            const p = c.pending.get(msg.id)!
            c.pending.delete(msg.id)
            if (msg.error) p.reject(new Error(msg.error.message ?? 'plugin error'))
            else p.resolve(msg.result)
            continue
          }
          // JSON-RPC 通知（无 id）：日志 / 进度
          if (typeof msg.method === 'string' && /log|progress/i.test(msg.method)) {
            const params = msg.params ?? {}
            const text = typeof params === 'string' ? params : (params.message ?? params.text ?? JSON.stringify(params))
            this.noteLog(c, String(text))
          }
        }
      }
    } catch { /* 流关闭 */ }
  }

  private async collectStderr(c: Child, proc: ReturnType<typeof Bun.spawn>) {
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        c.stderrTail = (c.stderrTail + dec.decode(value, { stream: true })).slice(-2000)
      }
    } catch {}
  }

  private noteLog(c: Child, line: string) {
    const text = String(line ?? '').trim()
    if (!text) return
    c.logs.push(text.slice(0, 500))
    if (c.logs.length > 50) c.logs.shift()
    try { this.onLog(c.manifest.id, text) } catch { /* ignore */ }
  }

  private writeFrame(c: Child, payload: any) {
    try {
      const sink = c.proc?.stdin as { write: (s: string) => number; flush: () => void } | undefined
      if (!sink) return
      sink.write(JSON.stringify(payload) + '\n')
      sink.flush()
    } catch { /* 进程已退出 */ }
  }

  private rpc(c: Child, method: string, params: any, timeoutMs: number): Promise<any> {
    const id = newId('rpc')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(id)
        // tools/call 超时：杀并重启插件进程，防止旧调用仍在进程内执行与新调用重叠
        if (method === 'tools/call') { try { this.kill(c.manifest.id) } catch { /* ignore */ } }
        reject(Object.assign(new Error(`plugin ${method} 超时`), { indeterminate: method === 'tools/call' }))
      }, timeoutMs)
      c.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      this.writeFrame(c, { jsonrpc: '2.0', id, method, params })
    })
  }

  private touchIdle(c: Child) {
    if (c.idleTimer) { clearTimeout(c.idleTimer); c.idleTimer = null }
    if (c.inflight > 0) return // 有在途调用时不算空闲
    c.idleTimer = setTimeout(() => this.kill(c.manifest.id), this.opts.idleKillSec * 1000)
  }

  async call(pluginId: string, toolName: string, argv: any, signal: AbortSignal, deadlineMs: number): Promise<{ content: string; isError?: boolean }> {
    const tools = await this.ensureStarted(pluginId)
    const meta = tools.find((t) => t.name === toolName)
    if (!meta) throw new Error(`插件 ${pluginId} 无工具 ${toolName}`)
    const c = this.children.get(pluginId)!
    c.inflight++
    if (c.idleTimer) { clearTimeout(c.idleTimer); c.idleTimer = null }
    const id = newId('rpc')
    let timer: ReturnType<typeof setTimeout> | null = null
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let rejectPending: (e: any) => void = () => {}
    const clearTimers = () => {
      if (timer) { clearTimeout(timer); timer = null }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null }
    }
    const p = new Promise<any>((resolve, reject) => {
      rejectPending = reject
      // 超时：先发 tools/cancel 协议宽限，插件不响应/不支持才杀进程（避免影响共享会话）
      timer = setTimeout(() => {
        this.writeFrame(c, { jsonrpc: '2.0', method: 'tools/cancel', params: { id, name: toolName } })
        graceTimer = setTimeout(() => {
          if (!c.pending.has(id)) return
          c.pending.delete(id)
          try { this.kill(pluginId) } catch { /* ignore */ }
          reject(Object.assign(new Error('plugin tools/call 超时'), { indeterminate: true }))
        }, PLUGIN_CANCEL_GRACE_MS)
      }, deadlineMs)
      c.pending.set(id, {
        resolve: (v) => { clearTimers(); resolve(v) },
        reject: (e) => { clearTimers(); reject(e) },
      })
      this.writeFrame(c, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, argv } })
    })
    const onAbort = () => {
      if (!c.pending.has(id)) return
      // 外部中断：先优雅取消，宽限期内未返回再杀进程
      this.writeFrame(c, { jsonrpc: '2.0', method: 'tools/cancel', params: { id, name: toolName } })
      graceTimer = setTimeout(() => {
        if (!c.pending.has(id)) return
        c.pending.delete(id)
        try { this.kill(pluginId) } catch { /* ignore */ }
        rejectPending(Object.assign(new Error('插件调用被中断'), { indeterminate: true }))
      }, PLUGIN_CANCEL_GRACE_MS)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return CallResult.parse(await p)
    } finally {
      c.inflight = Math.max(0, c.inflight - 1)
      signal.removeEventListener('abort', onAbort)
      clearTimers()
      if (c.status === 'ready') this.touchIdle(c)
    }
  }

  /** 热重载 = 杀进程；下次调用懒重启 */
  kill(id: string) {
    const c = this.children.get(id)
    if (!c) return
    if (c.idleTimer) { clearTimeout(c.idleTimer); c.idleTimer = null }
    const proc = c.proc
    c.proc = null
    c.status = 'stopped'
    for (const [, p] of c.pending) p.reject(Object.assign(new Error('插件重载/被杀'), { indeterminate: true }))
    c.pending.clear()
    try { proc?.kill('SIGKILL') } catch {}
  }

  async reload(id: string): Promise<PluginToolMeta[]> {
    this.kill(id)
    return this.ensureStarted(id)
  }

  killAll() { for (const id of this.children.keys()) this.kill(id) }

  /** 全部已就绪插件的工具（不唤醒冷插件；autoStart 的由 host 启动时预热） */
  /** 已知工具目录：含已初始化但当前 stopped/crashed 的插件工具（调用时懒启动），保证模型可发现 */
  readyTools(): { pluginId: string; meta: PluginToolMeta }[] {
    const out: { pluginId: string; meta: PluginToolMeta }[] = []
    for (const [id, c] of this.children) {
      for (const meta of c.tools) out.push({ pluginId: id, meta })
    }
    return out
  }

  /** 启动时初始化所有已配置插件以发现工具（autoStart 保留为兼容字段）；调用时仍可懒重启 */
  async warmAutoStart(): Promise<void> {
    for (const m of this.getManifests()) {
      await this.ensureStarted(m.id).catch(() => {})
    }
  }

  defaultDestructive(meta: PluginToolMeta): boolean {
    if (meta.readonly) return false
    return meta.destructive ?? true
  }

  /** 按调用参数解析资源键（可选 RPC tools/resourceKeys，2s 超时降级静态声明） */
  async resourceKeysFor(pluginId: string, toolName: string, argv: any, fallback: string[]): Promise<string[]> {
    const c = this.children.get(pluginId)
    if (!c || c.status !== 'ready' || !c.proc) return fallback
    try {
      const r = await this.rpc(c, 'tools/resourceKeys', { name: toolName, argv }, 2000)
      const keys = z.array(z.string()).safeParse(r?.resourceKeys ?? r)
      if (keys.success && keys.data.length) return keys.data
    } catch { /* 插件未实现或超时 → 静态声明 */ }
    return fallback
  }
}
