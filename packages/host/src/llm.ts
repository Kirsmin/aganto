import type { ProviderProfile, Usage } from '@aganto/schema'

export interface ChatTool { type: 'function'; function: { name: string; description: string; parameters: any } }
export interface AssembledMessage {
  role: 'assistant'
  content: string
  reasoning_content?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
}
export interface StreamResult {
  message: AssembledMessage
  usage: Usage
  stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted' | 'error'
  firstTokenMs?: number
  durationMs: number
}
export interface StreamHooks {
  onDelta?: (kind: 'text' | 'reasoning' | 'tool-args', text: string, callId?: string) => void
}

const RETRY_DELAYS = [5000, 10000, 30000, 60000, 300000]

/** capability 三条硬规则 + ignoredParams */
export function buildRequestBody(
  profile: ProviderProfile, messages: any[], tools: ChatTool[] | undefined,
  params: { temperature?: number; maxTokens?: number }, stream: boolean,
): any {
  const body: any = { model: profile.model, messages, stream }
  if (stream) body.stream_options = { include_usage: true }
  const thinking = profile.thinking !== 'off'
  if (!thinking && params.temperature !== undefined) body.temperature = params.temperature
  if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens
  if (tools?.length && profile.supportsTools) {
    body.tools = tools
    // thinking 下 tool_choice 禁 required/指定 tool；受限模型同样只用 auto
    if (!thinking && !profile.toolChoiceRestricted) body.tool_choice = 'auto'
    else body.tool_choice = 'auto'
  }
  // thinking 下采样参数静默失效（不发送）；ignoredParams 一律剔除
  for (const k of profile.ignoredParams) delete body[k]
  if (thinking) {
    delete body.temperature; delete body.presence_penalty; delete body.frequency_penalty
  }
  return body
}

export function parseUsage(profile: ProviderProfile, u: any): Usage {
  if (!u) return { inputTokens: 0, outputTokens: 0 }
  const input = u.prompt_tokens ?? 0
  const output = u.completion_tokens ?? 0
  let hit: number | undefined
  if (profile.cacheUsageFields === 'deepseek') hit = u.prompt_cache_hit_tokens
  else if (profile.cacheUsageFields === 'openai') hit = u.prompt_tokens_details?.cached_tokens
  const usage: Usage = { inputTokens: input, outputTokens: output }
  if (hit !== undefined) { usage.cacheHitTokens = hit; usage.cacheMissTokens = Math.max(0, input - hit) }
  if (profile.price) {
    const p = profile.price
    const miss = usage.cacheMissTokens ?? input
    usage.cost = (miss * p.input + (usage.cacheHitTokens ?? 0) * p.cacheHit + output * p.output) / 1_000_000
  }
  return usage
}

/** 手写 SSE 解析：data: 行 → JSON，[DONE] 结束；partial tool_call 按 index 合并 */
async function streamOnce(
  profile: ProviderProfile, body: any, signal: AbortSignal, hooks: StreamHooks,
): Promise<StreamResult> {
  const t0 = Date.now()
  let firstTokenMs: number | undefined
  const url = profile.baseURL.replace(/\/$/, '') + '/chat/completions'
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
    throw err
  }
  const msg: AssembledMessage = { role: 'assistant', content: '' }
  const tcFrag = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>()
  let usage: Usage = { inputTokens: 0, outputTokens: 0 }
  let finish = ''
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const handle = (line: string) => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (data === '[DONE]') return
    let j: any
    try { j = JSON.parse(data) } catch { return }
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
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      handle(line)
    }
  }
  if (buf.trim()) handle(buf.trim())
  if (tcFrag.size) msg.tool_calls = [...tcFrag.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc)
  const stopReason = msg.tool_calls?.length ? 'tool_calls'
    : finish === 'length' ? 'length' : 'stop'
  return { message: msg, usage, stopReason, firstTokenMs, durationMs: Date.now() - t0 }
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
      await new Promise((r) => setTimeout(r, retryDelays[attempt]))
    }
  }
  throw lastErr
}

/** 能力探测：一次真实小请求 + 报告 */
export async function probeProvider(profile: ProviderProfile): Promise<{ ok: boolean; report: string }> {
  const t0 = Date.now()
  try {
    const body = buildRequestBody(profile, [{ role: 'user', content: '回复"ok"两个字母即可' }], undefined, { maxTokens: 8 }, false)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    const res = await fetch(profile.baseURL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${profile.apiKey}` },
      body: JSON.stringify(body), signal: ctrl.signal,
    })
    clearTimeout(timer)
    const j: any = await res.json()
    if (!res.ok) return { ok: false, report: `HTTP ${res.status}: ${JSON.stringify(j).slice(0, 300)}` }
    const m = j.choices?.[0]?.message
    const lines = [
      `✓ 连通 ${Date.now() - t0}ms`,
      `模型: ${j.model ?? profile.model}`,
      `回复: ${JSON.stringify(m?.content ?? '').slice(0, 100)}`,
      `reasoning_content: ${m?.reasoning_content !== undefined ? '支持' : '无'}`,
      `usage: ${JSON.stringify(j.usage ?? {})}`,
    ]
    return { ok: true, report: lines.join('\n') }
  } catch (err: any) {
    return { ok: false, report: `✗ ${err?.message ?? err}` }
  }
}
