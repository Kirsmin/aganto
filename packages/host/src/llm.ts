import type { ProviderProfile, Usage } from '@aganto/schema'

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
export interface StreamHooks {
  onDelta?: (kind: 'text' | 'reasoning' | 'tool-args', text: string, callId?: string) => void
  onRetry?: (info: RetryInfo) => void
}

const RETRY_DELAYS = [2000, 5000, 15000, 30000, 60000]
const STREAM_IDLE_MS = 90_000 // 看门狗：90s 无任何字节视为挂死

/** OpenAI 推理模型（o 系列 / gpt-5）：接受 reasoning_effort，用 max_completion_tokens，拒绝 temperature */
export function isOpenAIReasoningModel(model: string): boolean {
  return /^(o[1-9]|gpt-5)/i.test(model)
}

/** thinking 档位 → reasoning_effort（max 映射 high） */
export function effortOf(thinking: ProviderProfile['thinking']): 'low' | 'medium' | 'high' {
  return thinking === 'max' ? 'high' : thinking === 'off' ? 'low' : thinking
}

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

/** capability 硬规则 + ignoredParams；按 apiStyle 分发 */
export function buildRequestBody(
  profile: ProviderProfile, messages: any[], tools: ChatTool[] | undefined,
  params: { temperature?: number; maxTokens?: number }, stream: boolean,
): any {
  if (profile.apiStyle === 'responses') return buildResponsesBody(profile, messages, tools, params, stream)
  const body: any = { model: profile.model, messages: sanitizeChatMessages(messages), stream }
  if (stream) body.stream_options = { include_usage: true }
  const thinking = profile.thinking !== 'off'
  const reasoningModel = isOpenAIReasoningModel(profile.model)
  if (!thinking && !reasoningModel && params.temperature !== undefined) body.temperature = params.temperature
  const maxTokens = params.maxTokens ?? profile.defaultMaxTokens
  if (maxTokens !== undefined) {
    if (reasoningModel) body.max_completion_tokens = maxTokens
    else body.max_tokens = maxTokens
  }
  if (thinking && reasoningModel) body.reasoning_effort = effortOf(profile.thinking)
  if (tools?.length && profile.supportsTools) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  // thinking 下采样参数静默失效（不发送）；ignoredParams 一律剔除
  for (const k of profile.ignoredParams) delete body[k]
  if (thinking || reasoningModel) {
    delete body.temperature; delete body.presence_penalty; delete body.frequency_penalty
  }
  return body
}

/** chat 消息序列 → Responses API input items */
export function chatToResponsesInput(messages: any[]): any[] {
  const input: any[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') })
      continue
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      // 回传原始 reasoning items（加密块），满足推理模型的 replay 约束
      const items: any[] = Array.isArray(m.responses_items) ? m.responses_items : []
      for (const it of items) if (it.type === 'reasoning') input.push(it)
      if (m.content) input.push({ type: 'message', role: 'assistant', content: m.content })
      for (const tc of m.tool_calls) {
        const original = items.find((it) => it.type === 'function_call' && it.call_id === tc.id)
        input.push(original ?? { type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments })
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
  params: { temperature?: number; maxTokens?: number }, stream: boolean,
): any {
  const body: any = {
    model: profile.model,
    input: chatToResponsesInput(messages),
    stream,
    store: false,
  }
  const thinking = profile.thinking !== 'off'
  if (thinking) {
    body.reasoning = { effort: effortOf(profile.thinking) }
    body.include = ['reasoning.encrypted_content']
  } else if (!isOpenAIReasoningModel(profile.model) && params.temperature !== undefined) {
    body.temperature = params.temperature
  }
  const maxTokens = params.maxTokens ?? profile.defaultMaxTokens
  if (maxTokens !== undefined) body.max_output_tokens = maxTokens
  if (tools?.length && profile.supportsTools) {
    body.tools = tools.map((t) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters, strict: false }))
    body.tool_choice = 'auto'
  }
  for (const k of profile.ignoredParams) delete body[k]
  return body
}

/** usage 三计数：input / output / cacheHit / cacheMiss；缓存字段优先按配置读取，并自动兼容常见变体 */
export function parseUsage(profile: ProviderProfile, u: any): Usage {
  if (!u) return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  const input = u.prompt_tokens ?? u.input_tokens ?? 0
  const output = u.completion_tokens ?? u.output_tokens ?? 0
  const dsHit = u.prompt_cache_hit_tokens
  const oaHit = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens
  const moonshotHit = u.cached_tokens
  const anthropicHit = u.cache_read_input_tokens
  const pick = (...vals: unknown[]) => {
    for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v
    return undefined
  }
  let hit: number
  if (profile.cacheUsageFields === 'deepseek') hit = pick(dsHit, oaHit, moonshotHit, anthropicHit) ?? 0
  else if (profile.cacheUsageFields === 'openai') hit = pick(oaHit, moonshotHit, dsHit, anthropicHit) ?? 0
  else hit = pick(dsHit, oaHit, moonshotHit, anthropicHit) ?? 0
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

/** SSE 行 reader：data: 行回调；带空闲看门狗与外部 abort 联动 */
async function readSSE(res: Response, signal: AbortSignal, onData: (data: string) => void): Promise<void> {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const watchdog = new AbortController()
  const onOuterAbort = () => watchdog.abort()
  if (signal.aborted) watchdog.abort()
  else signal.addEventListener('abort', onOuterAbort, { once: true })
  const arm = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => watchdog.abort(new DOMException('stream idle timeout', 'TimeoutError')), STREAM_IDLE_MS)
  }
  arm()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      arm()
      buf += dec.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim()
          if (data && data !== '[DONE]') onData(data)
        }
      }
    }
    if (buf.trim().startsWith('data:')) {
      const data = buf.trim().slice(5).trim()
      if (data && data !== '[DONE]') onData(data)
    }
  } catch (err: any) {
    if (signal.aborted) throw err
    if (watchdog.signal.aborted && !signal.aborted) {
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

async function postSSE(profile: ProviderProfile, path: string, body: any, signal: AbortSignal): Promise<Response> {
  const url = profile.baseURL.replace(/\/$/, '') + path
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${profile.apiKey}` },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const err: any = new Error(`provider ${res.status}: ${text.slice(0, 500)}`)
    err.status = res.status
    const ra = Number(res.headers.get('retry-after'))
    if (Number.isFinite(ra) && ra > 0) err.retryAfter = ra
    throw err
  }
  return res
}

/** Chat Completions SSE：partial tool_call 按 index 合并 */
async function streamOnceChat(
  profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks,
): Promise<StreamResult> {
  const t0 = Date.now()
  let firstTokenMs: number | undefined
  const res = await postSSE(profile, '/chat/completions', body, signal)
  const msg: AssembledMessage = { role: 'assistant', content: '' }
  const tcFrag = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>()
  let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  let finish = ''
  const handle = (data: string) => {
    let j: any
    try { j = JSON.parse(data) } catch { return }
    if (j.error) {
      // 200 流中的错误帧：显式失败（可重试，交给上层退避）
      const err: any = new Error(`provider stream error: ${j.error.message ?? JSON.stringify(j.error).slice(0, 300)}`)
      err.status = 502
      throw err
    }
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
      for (const frag of d.tool_calls) {
        const idx = frag.index ?? 0
        let tc = tcFrag.get(idx)
        if (!tc) {
          tc = { id: frag.id ?? `call_${idx}`, type: 'function', function: { name: '', arguments: '' } }
          tcFrag.set(idx, tc)
        }
        if (frag.id) tc.id = frag.id
        if (frag.function?.name) tc.function.name += frag.function.name
        if (frag.function?.arguments) {
          tc.function.arguments += frag.function.arguments
          hooks.onDelta?.('tool-args', frag.function.arguments, tc.id)
        }
      }
    }
    // 非流式兼容（中转站可能忽略 stream）
    if (ch.message) {
      msg.content = ch.message.content ?? ''
      if (ch.message.reasoning_content !== undefined) msg.reasoning_content = ch.message.reasoning_content
      if (ch.message.tool_calls) for (const [i, tc] of ch.message.tool_calls.entries()) tcFrag.set(i, tc)
    }
  }
  await readSSE(res, signal, handle)
  if (tcFrag.size) msg.tool_calls = [...tcFrag.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc)
  const stopReason = msg.tool_calls?.length ? 'tool_calls'
    : finish === 'length' ? 'length'
    : finish === 'content_filter' ? 'error' : 'stop'
  return { message: msg, usage, stopReason, firstTokenMs, durationMs: Date.now() - t0 }
}

/** Responses API SSE */
async function streamOnceResponses(
  profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks,
): Promise<StreamResult> {
  const t0 = Date.now()
  let firstTokenMs: number | undefined
  const res = await postSSE(profile, '/responses', body, signal)
  const msg: AssembledMessage = { role: 'assistant', content: '' }
  const items: any[] = []
  const fnArgs = new Map<string, { call_id: string; name: string; arguments: string }>()
  let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  let incomplete = false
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
        const f = fnArgs.get(j.item_id) ?? { call_id: '', name: '', arguments: '' }
        f.arguments += j.delta ?? ''
        fnArgs.set(j.item_id, f)
        hooks.onDelta?.('tool-args', j.delta ?? '', f.call_id || undefined)
        break
      }
      case 'response.output_item.done': {
        const it = j.item
        if (!it) break
        if (it.type === 'function_call') {
          const f = fnArgs.get(it.id)
          const callId = it.call_id ?? it.id
          fnArgs.set(it.id, { call_id: callId, name: it.name ?? '', arguments: it.arguments ?? f?.arguments ?? '' })
          items.push({ ...it, call_id: callId, arguments: it.arguments ?? f?.arguments ?? '' })
        } else if (it.type === 'reasoning') {
          items.push(it)
        } else if (it.type === 'message') {
          const text = (it.content ?? []).filter((c: any) => c.type === 'output_text').map((c: any) => c.text).join('')
          if (text && !msg.content) msg.content = text
        }
        break
      }
      case 'response.completed':
      case 'response.incomplete':
        if (j.response?.usage) usage = parseResponsesUsage(j.response.usage)
        if (j.type === 'response.incomplete') incomplete = true
        break
      case 'response.failed':
      case 'error': {
        const err: any = new Error(`responses stream error: ${j.response?.error?.message ?? j.message ?? 'unknown'}`)
        err.status = 502
        throw err
      }
      default: break
    }
  }
  await readSSE(res, signal, handle)
  const calls = [...fnArgs.values()].filter((f) => f.call_id && f.name)
  if (calls.length) {
    msg.tool_calls = calls.map((f) => ({ id: f.call_id, type: 'function' as const, function: { name: f.name, arguments: f.arguments } }))
  }
  if (items.length) msg.responses_items = items
  const stopReason = msg.tool_calls?.length ? 'tool_calls' : incomplete ? 'length' : 'stop'
  return { message: msg, usage, stopReason, firstTokenMs, durationMs: Date.now() - t0 }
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
      const retryable = status === undefined || status === 429 || status >= 500
      if (!retryable || attempt === retryDelays.length) throw err
      // 尊重 Retry-After（秒或 HTTP 日期）
      let delay = retryDelays[attempt]
      const ra = err?.retryAfter
      if (typeof ra === 'number' && ra > 0) delay = Math.max(delay, Math.min(ra * 1000, 120_000))
      // jitter ±20%，避免惊群
      delay = Math.round(delay * (0.8 + Math.random() * 0.4))
      hooks.onRetry?.({ attempt: attempt + 1, maxAttempts: retryDelays.length, delayMs: delay, error: String(err?.message ?? err).slice(0, 300) })
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  throw lastErr
}

/** 能力探测：一次真实小请求 + 报告 */
export async function probeProvider(profile: ProviderProfile): Promise<{ ok: boolean; report: string }> {
  const t0 = Date.now()
  try {
    const body = buildRequestBody(profile, [{ role: 'user', content: '回复"ok"两个字母即可' }], undefined, { maxTokens: 16 }, false)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    const path = profile.apiStyle === 'responses' ? '/responses' : '/chat/completions'
    const res = await fetch(profile.baseURL.replace(/\/$/, '') + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${profile.apiKey}` },
      body: JSON.stringify(body), signal: ctrl.signal,
    })
    clearTimeout(timer)
    const j: any = await res.json()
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
    if (isOpenAIReasoningModel(profile.model)) lines.push(`推理模型：reasoning_effort=${effortOf(profile.thinking === 'off' ? 'low' : profile.thinking)}（thinking≠off 时发送）`)
    return { ok: true, report: lines.join('\n') }
  } catch (err: any) {
    return { ok: false, report: `✗ ${err?.message ?? err}` }
  }
}