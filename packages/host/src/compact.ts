// 摘要式上下文压缩：调用当前 provider（强制 thinking off、小预算）把旧消息折叠成摘要。
import type { ProviderProfile, Usage } from '@aganto/schema'
import {
  buildRequestBody, providerEndpoint, providerHeaders, parseUsage, parseResponsesUsage,
} from './llm.js'
import type { Host } from './host.js'

export const COMPACT_MAX_TOKENS = 2048
export const COMPACT_TIMEOUT_MS = 60_000

export function compactionPrompt(messages: any[], instructions?: string, opts: { maxChars?: number } = {}): string {
  const lines: string[] = [
    '你负责压缩较早的对话历史，供后续继续任务使用。',
    '要求：用紧凑要点保留：1) 用户目标与明确约束；2) 关键决定与已确认事实；3) 涉及的文件完整路径及各自修改要点；4) 关键命令、测试/验证结果；5) 遇到的错误与原因/解法；6) 未完成事项与下一步。不要编造，不要复述客套话，只输出摘要正文（中文或与原文一致）。',
    ...(instructions?.trim() ? [`用户特别要求保留的侧重点：${instructions.trim()}`] : []),
    '',
    '对话历史：',
  ]
  // 优先保留靠近当前任务的最近历史：从后往前装入预算，超出的远古消息整体省略并注明条数
  const maxChars = opts.maxChars ?? 120_000
  let budget = maxChars
  const chunks: string[] = []
  let omitted = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const role = String(m?.role ?? '?')
    let body = ''
    if (typeof m?.content === 'string') body = m.content
    else if (Array.isArray(m?.content)) body = m.content.map((p: any) => p?.type === 'text' ? (p.text ?? '') : '[图片]').join('\n')
    if (Array.isArray(m?.tool_calls) && m.tool_calls.length) {
      body += '\n[tool_calls] ' + m.tool_calls.map((tc: any) => `${tc.function?.name ?? tc.name ?? 'tool'}(${String(tc.function?.arguments ?? tc.arguments ?? '').slice(0, 500)})`).join('; ')
    }
    if (m?.tool_call_id) body = `(tool ${m.tool_call_id}) ${body}`
    const chunk = `\n[${role}] ${body}\n`
    if (chunks.length === 0 && chunk.length > budget) {
      chunks.unshift(chunk.slice(0, Math.max(0, budget - 32)) + '\n…[单条内容过长已截尾]\n')
      omitted = i
      break
    }
    if (budget - chunk.length <= 0) { omitted = i + 1; break }
    chunks.unshift(chunk)
    budget -= chunk.length
  }
  const bodyLines = omitted > 0 ? [`\n…[更早 ${omitted} 条历史消息已省略以控制摘要长度]\n`, ...chunks] : chunks
  return lines.join('') + bodyLines.join('')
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
  _host: Host, provider: ProviderProfile, messages: any[], opts: { signal?: AbortSignal; timeoutMs?: number; instructions?: string } = {},
): Promise<CompactSummaryResult> {
  const profile: ProviderProfile = { ...provider, thinking: 'off' }
  const body = buildRequestBody(profile, [{ role: 'user', content: compactionPrompt(messages, opts.instructions) }], undefined, { maxTokens: COMPACT_MAX_TOKENS }, false)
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
