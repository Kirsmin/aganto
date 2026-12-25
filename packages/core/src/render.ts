import { createHash } from 'node:crypto'
import { isImageResult, type Event, type ToolResult, type ToolImageResult } from '@aganto/schema'
import { lintMessages, stripInternal, type OpenAIMessage, type LintCapability, type ContentPart } from './linter.js'

// 图片占位 URL：事件/日志中只存 blob 引用，发送前由 host 解析为 data URL
export function blobImageUrl(ref: string, mediaType: string): string {
  return `aganto-blob:${ref}:${mediaType}`
}
export function parseBlobImageUrl(url: string): { ref: string; mediaType: string } | null {
  if (!url.startsWith('aganto-blob:')) return null
  const rest = url.slice('aganto-blob:'.length)
  const i = rest.indexOf(':')
  if (i < 0) return null
  return { ref: rest.slice(0, i), mediaType: rest.slice(i + 1) }
}

export interface RenderOptions {
  systemPrompt: string
  capability: LintCapability
  toolVersions: Record<string, string>
  modelParams: Record<string, any>
  budgetTokens?: number
}

export function toolResultText(result: ToolResult | undefined, outcome: string, error?: string): string {
  if (outcome === 'error') return error ?? '[error]'
  if (outcome === 'aborted') return '[aborted] 执行被中断，结果未知。'
  if (outcome === 'indeterminate') return '[indeterminate] 结果未知（进程崩溃或超时），请对账后重试。'
  if (result === undefined) return ''
  if (typeof result === 'string') return result
  if (isImageResult(result)) {
    return `[image] ${result.path ?? ''} (${result.mediaType}, ${result.size} bytes, ref=${result.blobRef})`
  }
  return `${result.preview}\n…[truncated: ${result.size} chars total, ref=${result.blobRef}，用 expand 工具展开]`
}

interface Anchored extends OpenAIMessage { _seq: number }

/** user.msg 附件 → 上下文内容：图片走多模态占位 URL，文档以内联文本/说明进入正文 */
export function userMessageContent(text: string, attachments?: Array<{
  blobRef: string; name: string; mediaType: string; size: number
  kind: 'image' | 'document'; text?: string
}>): string | ContentPart[] {
  if (!attachments?.length) return text
  const texts: string[] = []
  const images: ContentPart[] = []
  if (text) texts.push(text)
  for (const a of attachments) {
    if (a.kind === 'image') {
      images.push({ type: 'image_url', image_url: { url: blobImageUrl(a.blobRef, a.mediaType) } })
    } else if (a.text) {
      texts.push(`[文档附件：${a.name}]\n${a.text}`)
    } else {
      texts.push(`[文档附件：${a.name}（${a.mediaType}，${a.size} bytes）无法解析为文本]`)
    }
  }
  if (!images.length) return texts.join('\n\n')
  return [{ type: 'text', text: texts.join('\n\n') || '[图片附件]' }, ...images]
}

/** 从事件流构建基础消息（历史），锚点 = 来源事件 seq */
export function baseMessages(events: Event[]): Anchored[] {
  const out: Anchored[] = []
  for (const e of events) {
    if (e.t === 'user.msg') {
      const atts = e.payload.attachments
      out.push({
        role: 'user',
        content: atts?.length ? userMessageContent(e.payload.text, atts) : e.payload.text,
        _seq: e.seq,
      })
    } else if (e.t === 'llm.response') {
      const raw = e.payload.raw ?? {}
      out.push({
        role: 'assistant',
        content: raw.content ?? '',
        ...(raw.reasoning_content !== undefined ? { reasoning_content: raw.reasoning_content } : {}),
        ...(Array.isArray(raw.tool_calls) && raw.tool_calls.length ? { tool_calls: raw.tool_calls } : {}),
        ...(Array.isArray(raw.responses_items) && raw.responses_items.length ? { responses_items: raw.responses_items } : {}),
        _seq: e.seq,
      })
    } else if (e.t === 'tool.finished') {
      const text = toolResultText(e.payload.result, e.payload.outcome, e.payload.error)
      const img: ToolImageResult | null = e.payload.outcome === 'ok' && isImageResult(e.payload.result) ? e.payload.result : null
      const content: string | ContentPart[] = img
        ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: blobImageUrl(img.blobRef, img.mediaType) } }]
        : text
      out.push({ role: 'tool', tool_call_id: e.payload.callId, content, _seq: e.seq })
    }
  }
  return out
}

/** 结构性中插：remove/insert/truncate/reorder，按事件序应用 */
export function applyCtxEdits(msgs: Anchored[], edits: Extract<Event, { t: 'ctx.edit' }>[]): Anchored[] {
  let cur = [...msgs]
  for (const e of edits) {
    const { op, anchorSeq, position, message, order } = e.payload
    if (op === 'remove') {
      cur = cur.filter((m) => m._seq !== anchorSeq)
    } else if (op === 'insert' && message) {
      const idx = cur.findIndex((m) => m._seq === anchorSeq)
      const at = idx === -1 ? cur.length : position === 'before' ? idx : idx + 1
      cur.splice(at, 0, { ...message, _seq: e.seq })
    } else if (op === 'truncate') {
      cur = cur.filter((m) => m._seq < anchorSeq)
    } else if (op === 'reorder' && order?.length) {
      const bySeq = new Map(cur.map((m) => [m._seq, m]))
      const next: Anchored[] = []
      for (const s of order) {
        const m = bySeq.get(s)
        if (m) { next.push(m); bySeq.delete(s) }
      }
      for (const m of cur) if (bySeq.has(m._seq)) next.push(m)
      cur = next
    }
  }
  return cur
}

/** 粗估 token：ASCII /4，非 ASCII 每字 1。host 用 usage 实测校准系数。 */
export function estimateTokens(msgs: OpenAIMessage[]): number {
  let n = 0
  const text = (s: string | null | undefined) => {
    if (!s) return
    for (let i = 0; i < s.length; i++) n += s.charCodeAt(i) < 128 ? 0.25 : 1
  }
  const content = (c: OpenAIMessage['content']) => {
    if (Array.isArray(c)) {
      for (const p of c) {
        if (p.type === 'text') text(p.text)
        else n += 1000 // 图片粗估
      }
    } else text(c)
  }
  for (const m of msgs) {
    n += 4 // 消息开销
    content(m.content)
    text(m.reasoning_content)
    if (m.tool_calls) for (const tc of m.tool_calls) { text(tc.function.name); text(tc.function.arguments) }
  }
  return Math.ceil(n)
}

export interface RenderedContext {
  messages: any[]            // 可直接发送（已 strip 内部字段）
  anchored: OpenAIMessage[]  // 带 _seq，供上下文编辑器/报价
  ctxHash: string
  estimateTokens: number
}

/** 纯函数投影：每次 LLM 请求前重算。历史 ≠ 上下文。 */
export function renderContext(events: Event[], opts: RenderOptions): RenderedContext {
  const edits = events.filter((e): e is Extract<Event, { t: 'ctx.edit' }> => e.t === 'ctx.edit')
  let msgs: OpenAIMessage[] = [
    { role: 'system', content: opts.systemPrompt, _seq: 0 },
    ...applyCtxEdits(baseMessages(events), edits),
  ]
  msgs = lintMessages(msgs, opts.capability)
  // 预算：从最旧的非 system 消息丢弃（保 system 与尾部）
  if (opts.budgetTokens) {
    while (msgs.length > 2 && estimateTokens(msgs) > opts.budgetTokens) {
      msgs.splice(1, 1)
      msgs = lintMessages(msgs, opts.capability)
    }
  }
  const sendable = stripInternal(msgs)
  const ctxHash = createHash('sha256').update(JSON.stringify({
    m: sendable, tv: opts.toolVersions, mp: opts.modelParams,
  })).digest('hex').slice(0, 32)
  return { messages: sendable, anchored: msgs, ctxHash, estimateTokens: estimateTokens(msgs) }
}
