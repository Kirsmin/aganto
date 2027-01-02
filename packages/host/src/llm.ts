import { resolveProviderModel, classifyError, type ProviderProfile, type Usage } from '@aganto/schema'
import { legalizeToolCalls, sanitizeToolCallId, TOOL_CALL_ID_MAX_LEN } from '@aganto/core'

/** 规范化 message.tool_calls（安全唯一 id、字符串 arguments）并同步 responses_items 中的 function_call.call_id */
export function normalizeMessageToolCallIds(message: AssembledMessage, extraUsed?: Iterable<string>): void {
  const tcs = Array.isArray(message.tool_calls) ? message.tool_calls.filter((t) => t && typeof t === 'object') : []
  if (!tcs.length && !Array.isArray(message.responses_items)) return
  const used = new Set<string>(extraUsed ?? [])
  const byRaw = new Map<string, string[]>()
  const norm = tcs.map((tc: any, idx: number) => {
    const rawId = tc?.id === undefined || tc?.id === null ? '' : String(tc.id)
    const base = sanitizeToolCallId(rawId) || `call_${idx}`
    let id = base
    for (let n = 2; used.has(id); n++) {
      const suffix = `_${n}`
      id = base.slice(0, Math.max(1, TOOL_CALL_ID_MAX_LEN - suffix.length)) + suffix
    }
    used.add(id)
    const rawArgs = tc?.function?.arguments
    const args = typeof rawArgs === 'string' ? (rawArgs.trim() ? rawArgs : '{}')
      : rawArgs === undefined || rawArgs === null ? '{}' : JSON.stringify(rawArgs)
    const name = String(tc?.function?.name ?? '')
    const list = byRaw.get(rawId) ?? []
    list.push(id)
    byRaw.set(rawId, list)
    return { id, type: 'function' as const, function: { name, arguments: args } }
  })
  message.tool_calls = norm
  if (Array.isArray(message.responses_items)) {
    message.responses_items = message.responses_items.map((it: any) => {
      if (!it || it.type !== 'function_call') return it
      const cid = it.call_id ?? it.id
      const key = cid === undefined || cid === null ? '' : String(cid)
      const q = byRaw.get(key)
      const nextId = q?.shift()
      if (!nextId) return it
      return { ...it, type: 'function_call', call_id: nextId }
    })
  }
}

export interface ChatTool { type: 'function'; function: { name: string; description: string; parameters: any } }
export interface AssembledMessage {
  role: 'assistant'
  content: string
  reasoning_content?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  // Responses API：需要回传的原始 output items（reasoning 加密块 / function_call）
  responses_items?: any[]
}
export interface StreamResult {
  message: AssembledMessage
  usage: Usage
  stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted' | 'error'
  firstTokenMs?: number
  durationMs: number
}
export interface RetryInfo { attempt: number; maxAttempts: number; delayMs: number; error: string }
export interface StreamDeltaMeta { toolIndex?: number; toolName?: string }
export interface StreamHooks {
  onDelta?: (kind: 'text' | 'reasoning' | 'tool-args', text: string, callId?: string, meta?: StreamDeltaMeta) => void
  onRetry?: (info: RetryInfo) => void
}

const RETRY_DELAYS = [2000, 5000, 15000, 30000, 60000]
const STREAM_IDLE_MS = 90_000 // 看门狗：90s 无任何字节视为挂死

/** chat 消息白名单清洗（防止内部字段泄漏给 provider） */
function sanitizeChatMessages(messages: any[]): any[] {
  return messages.map((m) => {
    const out: any = { role: m.role, content: m.content ?? '' }
    if (m.reasoning_content !== undefined) out.reasoning_content = m.reasoning_content
    if (m.tool_calls?.length) out.tool_calls = m.tool_calls
    if (m.tool_call_id !== undefined) out.tool_call_id = m.tool_call_id
    if (m.name !== undefined && m.role === 'assistant') out.name = m.name
    return out
  })
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** OpenAPI 3.0 布尔 exclusiveMinimum/Maximum 转为数值边界（部分模型服务严格校验会拒绝布尔写法） */
function normalizeToolSchema(schema: any, seen = new WeakSet<object>()): any {
  if (Array.isArray(schema)) return schema.map((v) => normalizeToolSchema(v, seen))
  if (!schema || typeof schema !== 'object') return schema
  if (seen.has(schema)) return schema
  seen.add(schema)
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(schema)) out[k] = normalizeToolSchema(v, seen)
  if (out.exclusiveMinimum === true && typeof out.minimum === 'number') {
    out.exclusiveMinimum = out.minimum
    delete out.minimum
  } else if (out.exclusiveMinimum === true || out.exclusiveMinimum === false) {
    delete out.exclusiveMinimum
  }
  if (out.exclusiveMaximum === true && typeof out.maximum === 'number') {
    out.exclusiveMaximum = out.maximum
    delete out.maximum
  } else if (out.exclusiveMaximum === true || out.exclusiveMaximum === false) {
    delete out.exclusiveMaximum
  }
  return out
}

function normalizeChatTools(tools: ChatTool[]): ChatTool[] {
  return tools.map((t) => ({ ...t, function: { ...t.function, parameters: normalizeToolSchema(t.function.parameters) } }))
}

/** 用户自定义请求体字段合并：extraBody → thinkingLevels[level]（缺省回退旧 thinkingOn/thinkingOff）→ ignoredParams 剔除 */
function applyUserBodyConfig(profile: ProviderProfile, body: any): any {
  if (isPlainObject(profile.extraBody)) Object.assign(body, profile.extraBody)
  const level = profile.thinking
  const legacy = level === 'off' ? profile.thinkingOff : profile.thinkingOn
  if (isPlainObject(legacy)) Object.assign(body, legacy)
  const levels = profile.thinkingLevels
  if (isPlainObject(levels) && Object.prototype.hasOwnProperty.call(levels, level) && isPlainObject(levels[level])) {
    Object.assign(body, levels[level])
  }
  for (const k of profile.ignoredParams ?? []) delete body[k]
  return body
}

/** 按用户配置构建请求体；思考档位字段映射由 thinkingLevels / thinkingOn / thinkingOff / extraBody 决定，不发送温度参数 */
export function buildRequestBody(
  profile: ProviderProfile, messages: any[], tools: ChatTool[] | undefined,
  params: { maxTokens?: number }, stream: boolean,
): any {
  if (profile.apiStyle === 'responses') return buildResponsesBody(profile, messages, tools, params, stream)
  const cleaned = sanitizeChatMessages(legalizeToolCalls(messages))
  // reasoning 内容回传由用户配置的 reasoningPassback 决定（never 时剔除，其余保留）
  if (profile.reasoningPassback === 'never') for (const m of cleaned) delete m.reasoning_content
  const body: any = { model: profile.model, messages: cleaned, stream }
  if (stream) body.stream_options = { include_usage: true }
  const maxTokens = params.maxTokens ?? profile.defaultMaxTokens
  if (maxTokens !== undefined) body[profile.maxTokensParam ?? 'max_tokens'] = maxTokens
  if (tools?.length && profile.supportsTools) {
    body.tools = normalizeChatTools(tools)
    body.tool_choice = 'auto'
  }
  return applyUserBodyConfig(profile, body)
}

/** chat 消息序列 → Responses API input items（保留原始 responses_items 的交错顺序） */
export function chatToResponsesInput(messages: any[]): any[] {
  const input: any[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') })
      continue
    }
    if (m.role === 'assistant' && Array.isArray(m.responses_items) && m.responses_items.length) {
      // Responses 要求 reasoning 与后续 item 保持原始顺序，不能重排/丢弃
      const seenCalls = new Set<string>()
      for (const it of m.responses_items) {
        if (!it) continue
        if (it.type === 'function_call') {
          const cid = it.call_id ?? it.id
          if (!cid || seenCalls.has(String(cid))) continue
          seenCalls.add(String(cid))
          input.push({ ...it, call_id: String(cid) })
          continue
        }
        input.push(it)
      }
      if (m.content && !m.responses_items.some((it: any) => it?.type === 'message')) {
        input.push({ role: 'assistant', content: m.content })
      }
      for (const tc of m.tool_calls ?? []) {
        if (seenCalls.has(tc.id)) continue
        input.push({ type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments })
      }
      continue
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      if (m.content) input.push({ type: 'message', role: 'assistant', content: m.content })
      for (const tc of m.tool_calls) {
        input.push({ type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments })
      }
      continue
    }
    if (m.role === 'assistant' && !m.content) continue
    if (Array.isArray(m.content)) {
      // 多模态 parts（linter 已把图片移到 user 消息）→ Responses input_text / input_image
      input.push({
        role: m.role,
        content: m.content.map((p: any) => p.type === 'image_url'
          ? { type: 'input_image', image_url: p.image_url.url, detail: 'auto' }
          : { type: 'input_text', text: p.text ?? '' }),
      })
      continue
    }
    input.push({ role: m.role, content: m.content ?? '' })
  }
  return input
}

/** 发送前把 aganto-blob: 占位 URL 解析为 data URL（日志/事件仍存占位，保持 blob 去重与瘦身） */
export function inlineBlobImages(body: any, getBytes: (ref: string) => Uint8Array): any {
  const walk = (v: any): any => {
    if (typeof v === 'string') {
      if (!v.startsWith('aganto-blob:')) return v
      const rest = v.slice('aganto-blob:'.length)
      const i = rest.indexOf(':')
      if (i < 0) return v
      const ref = rest.slice(0, i)
      const mediaType = rest.slice(i + 1)
      return `data:${mediaType};base64,${Buffer.from(getBytes(ref)).toString('base64')}`
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      const out: any = {}
      for (const k of Object.keys(v)) out[k] = walk(v[k])
      return out
    }
    return v
  }
  return walk(body)
}

export function buildResponsesBody(
  profile: ProviderProfile, messages: any[], tools: ChatTool[] | undefined,
  params: { maxTokens?: number }, stream: boolean,
): any {
  const body: any = {
    model: profile.model,
    input: chatToResponsesInput(legalizeToolCalls(messages)),
    stream,
    store: false,
  }
  const maxTokens = params.maxTokens ?? profile.defaultMaxTokens
  if (maxTokens !== undefined) body[profile.maxTokensParam ?? 'max_output_tokens'] = maxTokens
  if (tools?.length && profile.supportsTools) {
    body.tools = tools.map((t) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: normalizeToolSchema(t.function.parameters), strict: false }))
    body.tool_choice = 'auto'
  }
  return applyUserBodyConfig(profile, body)
}

/** 应用用户自定义模型档位（不内置档位预设）：覆盖 model / thinking / defaultMaxTokens */
export function applyProviderTier(profile: ProviderProfile, tierName?: string | null): ProviderProfile {
  if (!tierName) return profile
  const tier = profile.tiers?.find((t) => t.name === tierName)
  if (!tier) return profile
  return {
    ...profile,
    model: tier.model || profile.model,
    thinking: tier.thinking ?? profile.thinking,
    ...(tier.maxTokens != null ? { defaultMaxTokens: tier.maxTokens } : {}),
  }
}

/** usage 三计数：缓存命中统一按默认模式自动识别常见字段（不再区分 deepseek/openai 模式，旧 cacheUsageFields 配置仍兼容） */
export function parseUsage(_profile: ProviderProfile, u: any): Usage {
  if (!u) return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  const input = u.prompt_tokens ?? u.input_tokens ?? 0
  const output = u.completion_tokens ?? u.output_tokens ?? 0
  const oaHit = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens
  const pick = (...vals: unknown[]) => {
    for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v
    return undefined
  }
  const hit = pick(u.prompt_cache_hit_tokens, oaHit, u.cached_tokens, u.cache_read_input_tokens) ?? 0
  const miss = pick(u.prompt_cache_miss_tokens)
  return { inputTokens: input, outputTokens: output, cacheHitTokens: hit, cacheMissTokens: miss ?? Math.max(0, input - hit) }
}

export function parseResponsesUsage(u: any): Usage {
  if (!u) return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  const input = u.input_tokens ?? 0
  const output = u.output_tokens ?? 0
  const hit = u.input_tokens_details?.cached_tokens ?? 0
  return { inputTokens: input, outputTokens: output, cacheHitTokens: hit, cacheMissTokens: Math.max(0, input - hit) }
}

/** 可中止 sleep（abort 时立刻拒绝并清理定时器） */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = () => { cleanup(); reject(new DOMException('aborted', 'AbortError')) }
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 解析 Retry-After：秒数或 HTTP 日期 → 毫秒；无法解析返回 undefined */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed)
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined
  }
  const at = Date.parse(trimmed)
  if (!Number.isNaN(at)) return Math.max(0, at - now)
  return undefined
}

/**
 * SSE reader：按规范合并多行 data（空行分帧），忽略注释；空闲看门狗 abort 真实请求控制器并 cancel reader；
 * 外部 abort 同样会 cancel reader。返回是否看到 [DONE]。
 */
async function readSSE(res: Response, signal: AbortSignal, onData: (data: string) => void, abortRequest: () => void): Promise<{ sawDone: boolean }> {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let sawDone = false
  let idleTimedOut = false
  let dataLines: string[] = []
  const flushEvent = () => {
    if (!dataLines.length) return
    const data = dataLines.join('\n')
    dataLines = []
    if (data === '[DONE]') { sawDone = true; return }
    if (data) onData(data)
  }
  const arm = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleTimedOut = true
      abortRequest()
      try { reader.cancel().catch(() => {}) } catch { /* ignore */ }
    }, STREAM_IDLE_MS)
  }
  const onOuterAbort = () => { try { reader.cancel().catch(() => {}) } catch { /* ignore */ } }
  if (signal.aborted) onOuterAbort()
  else signal.addEventListener('abort', onOuterAbort, { once: true })
  arm()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      arm()
      buf += dec.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const rawLine = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (rawLine === '') { flushEvent(); continue }
        if (rawLine.startsWith(':')) continue
        if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''))
      }
    }
    if (buf.length) {
      const rawLine = buf.replace(/\r$/, '')
      if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''))
    }
    flushEvent()
    return { sawDone }
  } catch (err: any) {
    if (idleTimedOut) {
      const e: any = new Error(`SSE 空闲超过 ${STREAM_IDLE_MS / 1000}s，连接视为挂死`)
      e.status = undefined // 可重试
      throw e
    }
    throw err
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    signal.removeEventListener('abort', onOuterAbort)
    try { reader.cancel().catch(() => {}) } catch { /* ignore */ }
  }
}

/** 链接外层 signal 与内部请求控制器 */
function linkedController(outer: AbortSignal): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (outer.aborted) controller.abort()
  else outer.addEventListener('abort', onAbort, { once: true })
  return { controller, cleanup: () => outer.removeEventListener('abort', onAbort) }
}

function errorFromStream(j: any, prefix: string): any {
  const src = j?.error ?? j?.response?.error ?? {}
  const code = String(src?.code ?? src?.type ?? '')
  const err: any = new Error(`${prefix}: ${src?.message ?? JSON.stringify(src).slice(0, 300)}`)
  err.code = code || undefined
  const permanent = /invalid_api_key|authentication|permission|insufficient_quota|content_filter|context_length_exceeded|model_not_found|invalid_request/i.test(code)
  err.permanent = permanent
  err.status = permanent ? 400 : 502
  return err
}

async function postSSE(profile: ProviderProfile, path: string, body: any, signal: AbortSignal): Promise<Response> {
  const url = providerEndpoint(profile, path)
  const res = await fetch(url, {
    method: 'POST',
    headers: providerHeaders(profile, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const err: any = new Error(`provider ${res.status}: ${text.slice(0, 500)}`)
    err.status = res.status
    const raMs = parseRetryAfterMs(res.headers.get('retry-after'))
    if (raMs !== undefined) err.retryAfterMs = raMs
    try {
      const j = JSON.parse(text)
      err.code = j?.error?.code ?? j?.error?.type ?? j?.code
      if (/invalid_api_key|authentication|permission|content_filter|context_length_exceeded|model_not_found|invalid_request/i.test(String(err.code ?? ''))) err.permanent = true
    } catch { /* 非 JSON 错误体 */ }
    throw err
  }
  return res
}

/** 构造 provider endpoint：支持 baseURL 直接给完整 endpoint（防重复拼路径）+ 自定义 query/headers */
export function providerEndpoint(profile: Pick<ProviderProfile, 'baseURL' | 'query'>, path: string): string {
  let base = profile.baseURL.replace(/\/+$/, '')
  const cleanPath = path.startsWith('/') ? path : `/${path}`
  if (!base.endsWith(cleanPath)) base += cleanPath
  try {
    const u = new URL(base)
    for (const [k, v] of Object.entries(profile.query ?? {})) u.searchParams.set(k, String(v))
    return u.toString()
  } catch { return base }
}

export function providerHeaders(profile: Pick<ProviderProfile, 'apiKey' | 'headers'>, extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra, ...(profile.headers ?? {}), authorization: `Bearer ${profile.apiKey}` }
}

/** Chat Completions SSE：partial tool_call 按 index 合并 */
async function streamOnceChat(
  profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks,
): Promise<StreamResult> {
  const t0 = Date.now()
  let firstTokenMs: number | undefined
  const { controller, cleanup } = linkedController(signal)
  try {
    const res = await postSSE(profile, '/chat/completions', body, controller.signal)
    const msg: AssembledMessage = { role: 'assistant', content: '' }
    type Slot = { id: string; type: 'function'; function: { name: string; arguments: string } }
    const slots: Slot[] = []
    const byIndex = new Map<number, number>()
    const emittedNames = new Map<number, string>()
    let lastSlot = -1
    const mergeFrag = (frag: any, fallbackIndex?: number) => {
      if (!frag || typeof frag !== 'object') return
      const fid = typeof frag.id === 'string' && frag.id ? frag.id : ''
      const rawIdx = frag.index ?? fallbackIndex
      const numIdx = typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? rawIdx
        : typeof rawIdx === 'string' && rawIdx.trim() !== '' && Number.isFinite(Number(rawIdx)) ? Number(rawIdx) : undefined
      let slotIdx = -1
      if (numIdx !== undefined) {
        const mapped = byIndex.get(numIdx)
        if (mapped !== undefined) {
          const existing = slots[mapped]
          // provider 复用同一 index 推送不同 id 的新调用（如恒 index=0）：另开槽位而不是覆盖旧 id
          if (fid && existing.id && fid !== existing.id) {
            slotIdx = slots.length
            slots.push({ id: fid, type: 'function', function: { name: '', arguments: '' } })
            byIndex.set(numIdx, slotIdx)
          } else slotIdx = mapped
        } else {
          slotIdx = slots.length
          slots.push({ id: fid, type: 'function', function: { name: '', arguments: '' } })
          byIndex.set(numIdx, slotIdx)
        }
      } else if (fid) {
        if (lastSlot >= 0 && (!slots[lastSlot].id || slots[lastSlot].id === fid)) slotIdx = lastSlot
        else {
          slotIdx = slots.length
          slots.push({ id: fid, type: 'function', function: { name: '', arguments: '' } })
        }
      } else {
        if (lastSlot >= 0) slotIdx = lastSlot
        else { slotIdx = slots.length; slots.push({ id: '', type: 'function', function: { name: '', arguments: '' } }) }
      }
      const tc = slots[slotIdx]
      lastSlot = slotIdx
      if (fid && !tc.id) tc.id = fid
      const fn = frag.function
      if (fn?.name) {
        const fnName = String(fn.name)
        if (!tc.function.name) tc.function.name = fnName
        else if (tc.function.name !== fnName) {
          // 兼容累积式全名（"E"→"Ed"→"Edit"）与前缀补发；纯后缀分片（"Ed"+"it"）走追加
          if (fnName.startsWith(tc.function.name)) tc.function.name = fnName
          else tc.function.name += fnName
        }
      }
      if (tc.function.name && tc.function.name !== emittedNames.get(slotIdx)) {
        emittedNames.set(slotIdx, tc.function.name)
        // 工具名一到立即下发（即便 arguments 尚未开始），供前端即时预测/展示工具类型
        hooks.onDelta?.('tool-args', '', tc.id || undefined, { toolIndex: slotIdx, toolName: tc.function.name })
      }
      if (fn?.arguments !== undefined && fn?.arguments !== null) {
        const argStr = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments)
        if (argStr) {
          tc.function.arguments += argStr
          hooks.onDelta?.('tool-args', argStr, tc.id || undefined, { toolIndex: slotIdx, ...(tc.function.name ? { toolName: tc.function.name } : {}) })
        }
      }
    }
    let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
    let finish = ''
    let parsedFrames = 0

    // 中转站可能忽略 stream 直接返回 application/json
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('application/json')) {
      const j: any = await res.json()
      usage = parseUsage(profile, j.usage)
      const m = j.choices?.[0]?.message
      if (m) {
        msg.content = m.content ?? ''
        if (m.reasoning_content !== undefined) msg.reasoning_content = m.reasoning_content
        if (Array.isArray(m.tool_calls)) m.tool_calls.forEach((tc: any, i: number) => mergeFrag(tc, i))
      }
      finish = j.choices?.[0]?.finish_reason ?? ''
      if (msg.content) hooks.onDelta?.('text', msg.content)
      const assembled = slots.filter((tc) => tc.id || tc.function.name || tc.function.arguments)
      if (assembled.length) msg.tool_calls = assembled
      normalizeMessageToolCallIds(msg)
      const stopReason = msg.tool_calls?.length ? 'tool_calls'
        : finish === 'length' ? 'length'
        : finish === 'content_filter' ? 'error' : 'stop'
      return { message: msg, usage, stopReason, firstTokenMs, durationMs: Date.now() - t0 }
    }

    const handle = (data: string) => {
      let j: any
      try { j = JSON.parse(data) } catch { return } // 坏帧跳过，但若整条流没有有效帧会在下面报错
      parsedFrames++
      if (j.error) throw errorFromStream(j, 'provider stream error')
      if (j.usage) usage = parseUsage(profile, j.usage)
      const ch = j.choices?.[0]
      if (!ch) return
      if (ch.finish_reason) finish = ch.finish_reason
      const d = ch.delta ?? {}
      if (d.reasoning_content) {
        firstTokenMs ??= Date.now() - t0
        msg.reasoning_content = (msg.reasoning_content ?? '') + d.reasoning_content
        hooks.onDelta?.('reasoning', d.reasoning_content)
      }
      if (d.content) {
        firstTokenMs ??= Date.now() - t0
        msg.content += d.content
        hooks.onDelta?.('text', d.content)
      }
      if (Array.isArray(d.tool_calls)) {
        for (const frag of d.tool_calls) mergeFrag(frag)
      }
      // 非流式兼容（包在 SSE data 里）
      if (ch.message) {
        msg.content = ch.message.content ?? ''
        if (ch.message.reasoning_content !== undefined) msg.reasoning_content = ch.message.reasoning_content
        if (Array.isArray(ch.message.tool_calls)) ch.message.tool_calls.forEach((tc: any, i: number) => mergeFrag(tc, i))
      }
    }
    const { sawDone } = await readSSE(res, controller.signal, handle, () => controller.abort())
    if (parsedFrames === 0 && !sawDone) throw new Error('provider 返回了空流（没有有效数据帧）')
    const assembled = slots.filter((tc) => tc.id || tc.function.name || tc.function.arguments)
    if (assembled.length) msg.tool_calls = assembled
    normalizeMessageToolCallIds(msg)
    if (!finish && !sawDone && !msg.tool_calls?.length) {
      // 连接被提前干净关闭：不能把半截文本当成正常完成
      const e: any = new Error('provider 流提前结束（缺少 finish_reason/[DONE]），输出可能不完整')
      e.status = undefined
      throw e
    }
    const stopReason = msg.tool_calls?.length ? 'tool_calls'
      : finish === 'length' ? 'length'
      : finish === 'content_filter' ? 'error' : 'stop'
    return { message: msg, usage, stopReason, firstTokenMs, durationMs: Date.now() - t0 }
  } finally {
    cleanup()
  }
}

/** Responses API SSE */
async function streamOnceResponses(
  profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks,
): Promise<StreamResult> {
  const t0 = Date.now()
  let firstTokenMs: number | undefined
  const { controller, cleanup } = linkedController(signal)
  try {
  const res = await postSSE(profile, '/responses', body, controller.signal)
  const msg: AssembledMessage = { role: 'assistant', content: '' }
  const items: any[] = []
  type FnRec = { toolIndex: number; itemId: string; call_id: string; name: string; arguments: string; emittedName: string; inItems: boolean }
  const fnList: FnRec[] = []
  const fnLookup = new Map<string, FnRec>()
  const bindFnAliases = (rec: FnRec, j?: any, it?: any) => {
    const outIdx = j?.output_index ?? it?.output_index
    const iid = it?.id ?? j?.item_id ?? (rec.itemId || '')
    const cid = it?.call_id ?? rec.call_id
    if (outIdx !== undefined && outIdx !== null) fnLookup.set('out:' + String(outIdx), rec)
    if (iid) { rec.itemId = String(iid); fnLookup.set('id:' + String(iid), rec) }
    if (cid) { rec.call_id = String(cid); fnLookup.set('call:' + String(cid), rec) }
  }
  const findFnRec = (j: any, it?: any): FnRec => {
    const outIdx = j?.output_index ?? it?.output_index
    const iid = it?.id ?? j?.item_id
    const cid = it?.call_id
    let rec: FnRec | undefined
    if (iid !== undefined && iid !== null) rec = fnLookup.get('id:' + String(iid))
    if (!rec && cid) rec = fnLookup.get('call:' + String(cid))
    if (!rec && outIdx !== undefined && outIdx !== null) rec = fnLookup.get('out:' + String(outIdx))
    if (!rec) {
      // toolIndex 使用密集函数调用序号（不能用 output_index，因 reasoning 等非工具 item 也占 output_index）
      rec = { toolIndex: fnList.length, itemId: '', call_id: '', name: '', arguments: '', emittedName: '', inItems: false }
      fnList.push(rec)
    }
    bindFnAliases(rec, j, it)
    return rec
  }
  let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  let incomplete = false
  const ingestItem = (it: any, j?: any) => {
    if (!it || typeof it !== 'object') return
    if (it.type === 'function_call') {
      const rec = findFnRec(j, it)
      rec.call_id = String(it.call_id ?? (rec.call_id || it.id) ?? '')
      rec.name = String(it.name ?? rec.name ?? '')
      const rawArgs = it.arguments ?? rec.arguments ?? ''
      rec.arguments = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)
      bindFnAliases(rec, j, it)
      if (rec.name && rec.name !== rec.emittedName) {
        rec.emittedName = rec.name
        hooks.onDelta?.('tool-args', '', rec.call_id || undefined, { toolIndex: rec.toolIndex, toolName: rec.name })
      }
      if (!rec.inItems) {
        rec.inItems = true
        items.push({ ...it, type: 'function_call', id: it.id ?? rec.itemId ?? rec.call_id, call_id: rec.call_id, name: rec.name, arguments: rec.arguments })
      }
    } else if (it.type === 'reasoning') {
      items.push(it)
    } else if (it.type === 'message') {
      const text = (it.content ?? []).filter((c: any) => c.type === 'output_text').map((c: any) => c.text).join('')
      if (text && !msg.content) msg.content = text
    }
  }
  const handle = (data: string) => {
    let j: any
    try { j = JSON.parse(data) } catch { return }
    switch (j.type) {
      case 'response.output_text.delta':
        firstTokenMs ??= Date.now() - t0
        msg.content += j.delta ?? ''
        hooks.onDelta?.('text', j.delta ?? '')
        break
      case 'response.reasoning_summary_text.delta':
        firstTokenMs ??= Date.now() - t0
        msg.reasoning_content = (msg.reasoning_content ?? '') + (j.delta ?? '')
        hooks.onDelta?.('reasoning', j.delta ?? '')
        break
      case 'response.function_call_arguments.delta': {
        const rec = findFnRec(j)
        const d = j.delta ?? ''
        rec.arguments += d
        if (d) hooks.onDelta?.('tool-args', d, rec.call_id || undefined, { toolIndex: rec.toolIndex, ...(rec.name ? { toolName: rec.name } : {}) })
        break
      }
      case 'response.function_call_arguments.done': {
        const rec = findFnRec(j)
        const full = typeof j.arguments === 'string' ? j.arguments : ''
        if (full && full.startsWith(rec.arguments) && full.length > rec.arguments.length) {
          const missing = full.slice(rec.arguments.length)
          rec.arguments = full
          hooks.onDelta?.('tool-args', missing, rec.call_id || undefined, { toolIndex: rec.toolIndex, ...(rec.name ? { toolName: rec.name } : {}) })
        } else if (full) rec.arguments = full
        break
      }
      case 'response.output_item.added': {
        // 记录早期 call_id/name 并立即广播工具名（供工具预测在参数 JSON 输出前即可展示类型）
        const it = j.item
        if (it?.type === 'function_call') {
          const rec = findFnRec(j, it)
          if (!rec.call_id && it.call_id) rec.call_id = String(it.call_id)
          if (!rec.name && it.name) rec.name = String(it.name)
          if (!rec.arguments && typeof it.arguments === 'string' && it.arguments) rec.arguments = it.arguments
          bindFnAliases(rec, j, it)
          if (rec.name && rec.name !== rec.emittedName) {
            rec.emittedName = rec.name
            hooks.onDelta?.('tool-args', '', rec.call_id || undefined, { toolIndex: rec.toolIndex, toolName: rec.name })
          }
        }
        break
      }
      case 'response.output_item.done':
        ingestItem(j.item, j)
        break
      case 'response.completed':
      case 'response.incomplete':
        if (j.response?.usage) usage = parseResponsesUsage(j.response.usage)
        if (j.type === 'response.incomplete') incomplete = true
        break
      case 'response.failed':
      case 'error': {
        throw errorFromStream(j, 'responses stream error')
      }
      default: break
    }
  }
  const ct = (res.headers.get('content-type') ?? '').toLowerCase()
  if (ct.includes('application/json')) {
    const j: any = await res.json()
    if (j?.error) throw errorFromStream(j, 'responses error')
    if (j?.usage) usage = parseResponsesUsage(j.usage)
    if (j?.status === 'incomplete') incomplete = true
    for (const it of Array.isArray(j?.output) ? j.output : []) ingestItem(it)
  } else {
    await readSSE(res, controller.signal, handle, () => controller.abort())
  }
  // 补齐只有 delta、缺少 output_item.done 的 function_call，保证 items 与 tool_calls 严格 1:1 同序
  for (const f of fnList) {
    if (f.inItems || !f.call_id || !f.name) continue
    f.inItems = true
    items.push({ type: 'function_call', id: f.itemId || f.call_id, call_id: f.call_id, name: f.name, arguments: f.arguments })
  }
  const validItems = items.filter((it) => it?.type !== 'function_call' || (it.call_id && it.name))
  if (validItems.length) msg.responses_items = validItems
  const calls = validItems.filter((it) => it.type === 'function_call')
  if (calls.length) {
    msg.tool_calls = calls.map((f) => ({ id: String(f.call_id), type: 'function' as const, function: { name: String(f.name), arguments: f.arguments } }))
  }
  normalizeMessageToolCallIds(msg)
  // incomplete 优先于 tool_calls：截断的半截工具参数不应被当成正常调用
  const stopReason = incomplete ? 'length' : msg.tool_calls?.length ? 'tool_calls' : 'stop'
  return { message: msg, usage, stopReason, firstTokenMs, durationMs: Date.now() - t0 }
  } finally {
    cleanup()
  }
}

async function streamOnce(profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks): Promise<StreamResult> {
  return profile.apiStyle === 'responses' ? streamOnceResponses(profile, body, signal, hooks) : streamOnceChat(profile, body, signal, hooks)
}

export async function streamChat(
  profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks = {},
  retryDelays: number[] = RETRY_DELAYS,
): Promise<StreamResult> {
  let lastErr: any
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    try {
      return await streamOnce(profile, body, signal, hooks)
    } catch (err: any) {
      lastErr = err
      if (signal.aborted || err?.name === 'AbortError') throw err
      const status = err?.status
      const info = classifyError({ status, code: err?.code, message: String(err?.message ?? err), retryAfterMs: err?.retryAfterMs })
      let retryable = !err?.permanent && (status === undefined || status === 408 || status === 409 || status === 425 || status === 429 || (typeof status === 'number' && status >= 500))
      const raMs = typeof err?.retryAfterMs === 'number'
        ? err.retryAfterMs
        : typeof err?.retryAfter === 'number' && err.retryAfter > 0 ? err.retryAfter * 1000 : undefined
      if (info.kind === 'quota-window' || info.kind === 'quota-billing') retryable = raMs !== undefined && raMs > 0 && raMs <= 60_000
      if (!retryable || attempt === retryDelays.length) throw err
      // 尊重 Retry-After（秒或 HTTP 日期）
      let delay = retryDelays[attempt]
      if (raMs !== undefined && raMs > 0) delay = Math.max(delay, Math.min(raMs, 120_000))
      // jitter ±20%，避免惊群
      delay = Math.round(delay * (0.8 + Math.random() * 0.4))
      hooks.onRetry?.({ attempt: attempt + 1, maxAttempts: retryDelays.length, delayMs: delay, error: String(err?.message ?? err).slice(0, 300) })
      await sleepAbortable(delay, signal)
    }
  }
  throw lastErr
}

/** 拉取 Provider 可用模型列表（GET {baseURL}/models，自动去掉末尾 chat/completions 或 responses 路径） */
export function modelsEndpoint(profile: Pick<ProviderProfile, 'baseURL' | 'query'>): string {
  let base = String(profile.baseURL ?? '').replace(/\/+$/, '')
  for (const suffix of ['/chat/completions', '/responses']) {
    if (base.endsWith(suffix)) { base = base.slice(0, -suffix.length); break }
  }
  if (!base.endsWith('/models')) base += '/models'
  try {
    const u = new URL(base)
    for (const [k, v] of Object.entries(profile.query ?? {})) u.searchParams.set(k, String(v))
    return u.toString()
  } catch { return base }
}

export async function fetchProviderModels(
  profile: Pick<ProviderProfile, 'baseURL' | 'apiKey' | 'headers' | 'query'>,
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  if (!String(profile.baseURL ?? '').trim()) return { ok: false, models: [], error: '请先填写接口地址' }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 20_000)
  try {
    const res = await fetch(modelsEndpoint(profile), { method: 'GET', headers: providerHeaders(profile), signal: ctrl.signal })
    const text = await res.text().catch(() => '')
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}: ${text.slice(0, 300)}` }
    let j: any
    try { j = JSON.parse(text) } catch { return { ok: false, models: [], error: `响应不是有效 JSON：${text.slice(0, 200)}` } }
    const rawList: any[] = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
    const out: string[] = []
    const seen = new Set<string>()
    for (const it of rawList) {
      const name = String(typeof it === 'string' ? it : (it?.id ?? it?.name ?? '')).trim()
      if (name && !seen.has(name)) { seen.add(name); out.push(name) }
    }
    return { ok: true, models: out }
  } catch (e: any) {
    const msg = e?.name === 'AbortError' ? '获取模型列表超时（20s）' : String(e?.message ?? e)
    return { ok: false, models: [], error: msg }
  } finally { clearTimeout(timer) }
}

/** 能力探测：一次真实小请求 + 报告 */
export async function probeProvider(profile: ProviderProfile): Promise<{ ok: boolean; report: string }> {
  const t0 = Date.now()
  const resolved = resolveProviderModel(profile)
  profile = resolved
  try {
    const body = buildRequestBody(profile, [{ role: 'user', content: '回复"ok"两个字母即可' }], undefined, { maxTokens: 16 }, false)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    try {
    const path = profile.apiStyle === 'responses' ? '/responses' : '/chat/completions'
    const res = await fetch(providerEndpoint(profile, path), {
      method: 'POST',
      headers: providerHeaders(profile, { 'content-type': 'application/json' }),
      body: JSON.stringify(body), signal: ctrl.signal,
    })
    let j: any
    try { j = await res.json() } catch (e: any) { return { ok: false, report: `响应读取失败: ${e?.message ?? e}` } }
    if (!res.ok) return { ok: false, report: `HTTP ${res.status}: ${JSON.stringify(j).slice(0, 300)}` }
    const lines: string[] = [`✓ 连通 ${Date.now() - t0}ms`, `模型: ${j.model ?? profile.model}`, `API: ${profile.apiStyle}`]
    if (profile.apiStyle === 'responses') {
      const text = (j.output ?? []).flatMap((o: any) => o.content ?? []).map((c: any) => c.text ?? '').join('')
      lines.push(`回复: ${JSON.stringify(text).slice(0, 100)}`)
      lines.push(`usage: ${JSON.stringify(j.usage ?? {})}`)
    } else {
      const m = j.choices?.[0]?.message
      lines.push(`回复: ${JSON.stringify(m?.content ?? '').slice(0, 100)}`)
      lines.push(`reasoning_content: ${m?.reasoning_content !== undefined ? '支持' : '无'}`)
      lines.push(`usage: ${JSON.stringify(j.usage ?? {})}`)
    }
    if (profile.thinking !== 'off' || profile.thinkingOn || profile.thinkingOff || profile.extraBody) {
      lines.push(`thinking 配置：${profile.thinking}（请求体附加字段由用户配置 thinkingOn/thinkingOff/extraBody 决定）`)
    }
    return { ok: true, report: lines.join('\n') }
    } finally { clearTimeout(timer) }
  } catch (err: any) {
    return { ok: false, report: `✗ ${err?.message ?? err}` }
  }
}