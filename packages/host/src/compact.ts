// 摘要式上下文压缩：调用当前 provider（强制 thinking off、小预算）把旧消息折叠成摘要。
import type { ProviderProfile, Usage } from '@aganto/schema'
import {
  buildRequestBody, providerEndpoint, providerHeaders, parseUsage, parseResponsesUsage,
} from './llm.js'
import type { Host } from './host.js'

export const COMPACT_MAX_TOKENS = 1024
export const COMPACT_TIMEOUT_MS = 60_000

export function compactionPrompt(messages: any[]): string {
  const lines: string[] = [
    '你负责压缩较早的对话历史，供后续继续任务使用。',
    '要求：保留用户目标与约束、关键事实与决定、涉及的文件路径/命令/修改、未完成事项；不要编造；只输出摘要正文（中文或与原文一致）。',
    '',
    '对话历史：',
  ]
  let budget = 120_000
  for (const m of messages) {
    const role = String(m?.role ?? '?')
    let body = ''
    if (typeof m?.content === 'string') body = m.content
    else if (Array.isArray(m?.content)) body = m.content.map((p: any) => p?.type === 'text' ? (p.text ?? '') : '[图片]').join('\n')
    if (Array.isArray(m?.tool_calls) && m.tool_calls.length) {
      body += '\n[tool_calls] ' + m.tool_calls.map((tc: any) => `${tc.function?.name ?? tc.name ?? 'tool'}(${String(tc.function?.arguments ?? tc.arguments ?? '').slice(0, 500)})`).join('; ')
    }
    if (m?.tool_call_id) body = `(tool ${m.tool_call_id}) ${body}`
    const chunk = `\n[${role}] ${body}\n`
    if (budget - chunk.length <= 0) { lines.push(`\n…[更早内容已截断 ${chunk.length} 字符]`); break }
    lines.push(chunk)
    budget -= chunk.length
  }
  return lines.join('')
}

export interface CompactSummaryResult { summary: string; usage: Usage }

function responseText(provider: ProviderProfile, j: any): string {
  if (provider.apiStyle === 'responses') {
    const out = Array.isArray(j?.output) ? j.output : []
    for (const it of out) {
      if (it?.type !== 'message') continue
      const c = it.content
      if (typeof c === 'string') return c
      if (Array.isArray(c)) return c.map((p: any) => typeof p === 'string' ? p : (p?.type === 'output_text' || p?.type === 'text' ? (p.text ?? '') : '')).join('')
    }
    return typeof j?.output_text === 'string' ? j.output_text : ''
  }
  const c = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.text ?? ''
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p: any) => typeof p === 'string' ? p : (p?.text ?? '')).join('')
  return ''
}

/** 对旧消息请求摘要：强制 thinking off + 小预算，走统一 providerEndpoint/providerHeaders */
export async function summarizeMessages(
  _host: Host, provider: ProviderProfile, messages: any[], opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CompactSummaryResult> {
  const profile: ProviderProfile = { ...provider, thinking: 'off' }
  const body = buildRequestBody(profile, [{ role: 'user', content: compactionPrompt(messages) }], undefined, { maxTokens: COMPACT_MAX_TOKENS }, false)
  const url = providerEndpoint(provider, provider.apiStyle === 'responses' ? '/responses' : '/chat/completions')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? COMPACT_TIMEOUT_MS)
  const outer = opts.signal
  const onOuter = () => ctrl.abort()
  if (outer) {
    if (outer.aborted) ctrl.abort()
    else outer.addEventListener('abort', onOuter, { once: true })
  }
  try {
    const res = await fetch(url, {
      method: 'POST', headers: providerHeaders(provider, { 'content-type': 'application/json' }),
      body: JSON.stringify(body), signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`摘要模型 HTTP ${res.status}: ${text.slice(0, 300)}`)
    }
    const j: any = await res.json()
    const summary = responseText(provider, j).trim()
    if (!summary) throw new Error('摘要模型返回空内容')
    const usage = provider.apiStyle === 'responses' ? parseResponsesUsage(j.usage) : parseUsage(provider, j.usage)
    return { summary, usage }
  } catch (err: any) {
    if (outer?.aborted) throw new DOMException('aborted', 'AbortError')
    if (ctrl.signal.aborted && err?.name === 'AbortError') throw new Error(`摘要请求超时（${(opts.timeoutMs ?? COMPACT_TIMEOUT_MS) / 1000}s）`)
    throw err
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onOuter)
  }
}
