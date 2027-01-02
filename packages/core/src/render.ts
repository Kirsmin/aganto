import { createHash } from 'node:crypto'
import { isImageResult, type Event, type ToolResult, type ToolImageResult } from '@aganto/schema'
import { lintMessages, stripInternal, sanitizeToolCallId, SYNTHETIC_RESULT, TOOL_IMAGE_CARRIER_TEXT, type OpenAIMessage, type LintCapability, type ContentPart } from './linter.js'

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

export function toolResultText(
  result: ToolResult | undefined, outcome: string, error?: string, expandAvailable = true,
): string {
  if (outcome === 'error') return error ?? '工具执行失败'
  if (outcome === 'aborted') return `[已中断] ${error ?? '执行被中断'}`
  if (outcome === 'indeterminate') return `[结果未知] ${error ?? '进程中断或超时，请确认实际状态后重试。'}`
  if (result === undefined) return ''
  if (typeof result === 'string') return result
  if (isImageResult(result)) {
    return `[图片] ${result.path ?? ''}（${result.mediaType}，${result.size} 字节，ref=${result.blobRef}）`
  }
  const next = expandAvailable
    ? `续读：expand({ref:"${result.blobRef}", char_offset:0, char_limit:20000})`
    : '当前会话未启用 expand，请用 Read（offset/limit）或 Bash 分段读取源文件'
  return `${result.preview}\n…[已截断：仅显示前 ${result.preview.length} 字符预览，共 ${result.size} 字符；ref=${result.blobRef}；${next}]`
}

export interface Anchored extends OpenAIMessage { _seq: number }

function escapeXml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/** user.msg 附件 → 上下文内容：图片走多模态占位 URL，文档以内联文本/说明进入正文 */
export function userMessageContent(text: string, attachments?: Array<{
  blobRef: string; name: string; mediaType: string; size: number
  kind: 'image' | 'document'; text?: string
}>, contextRefs?: string[]): string | ContentPart[] {
  if (!attachments?.length && !contextRefs?.length) return text
  const texts: string[] = []
  const images: ContentPart[] = []
  if (text) texts.push(text)
  for (const a of attachments ?? []) {
    if (a.kind === 'image') {
      images.push({ type: 'image_url', image_url: { url: blobImageUrl(a.blobRef, a.mediaType) } })
    } else if (a.text) {
      texts.push(`[文档附件：${a.name}]\n${a.text}`)
    } else {
      texts.push(`[文档附件：${a.name}（${a.mediaType}，${a.size} bytes）无法解析为文本]`)
    }
  }
  if (contextRefs?.length) {
    texts.push([
      '<context-files>',
      '用户通过 @ 引用的文件/目录（按需用 Read 读取文件，目录用 ls 或 Glob 查看）：',
      ...contextRefs.map((p) => `- <path>${escapeXml(p)}</path>`),
      '</context-files>',
    ].join('\n'))
  }
  if (!images.length) return texts.join('\n\n')
  return [{ type: 'text', text: texts.join('\n\n') || '[图片附件]' }, ...images]
}

/** 从事件流构建基础消息（历史），锚点 = 来源事件 seq */
export function baseMessages(events: Event[], opts?: { expandAvailable?: boolean }): Anchored[] {
  const out: Anchored[] = []
  const expandAvailable = opts?.expandAvailable !== false
  for (const e of events) {
    if (e.t === 'user.msg') {
      const atts = e.payload.attachments
      const refs = e.payload.contextRefs
      const kind = e.payload.source
      const isReminder = kind === 'system-reminder'
      const src = kind && kind !== 'user' && !isReminder
        ? `[${kind}${e.payload.from ? ` from ${e.payload.from}` : ''}] `
        : ''
      const rawText = isReminder
        ? `<system-reminder>\n${e.payload.text}\n</system-reminder>`
        : (src ? src + e.payload.text : e.payload.text)
      out.push({
        role: 'user',
        content: atts?.length || refs?.length ? userMessageContent(rawText, atts, refs) : rawText,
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
      const text = toolResultText(e.payload.result, e.payload.outcome, e.payload.error, expandAvailable)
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
      // 顺序语义（不是数值比较）：anchorSeq 在当前渲染列表中的位置；插入/重排后依然正确
      const idx = cur.findIndex((m) => m._seq === anchorSeq)
      if (idx >= 0) {
        cur = (e.payload as any).inclusive === true ? cur.slice(0, idx + 1) : cur.slice(0, idx)
      } else {
        cur = cur.filter((m) => m._seq < anchorSeq)
      }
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

/**
 * 摘要式压缩：按事件序应用 ctx.compact。定义顺序 = 先应用用户 ctx.edit，再按范围折叠 ctx.compact；
 * 范围内消息替换为一条 `[上下文摘要 …]` 用户消息（锚点 _seq = compact 事件 seq），最新用户请求在范围外不受影响。
 */
export function applyCompactions(msgs: Anchored[], compacts: Extract<Event, { t: 'ctx.compact' }>[]): Anchored[] {
  let cur = msgs
  for (const e of compacts) {
    const { fromSeq, toSeq, summary } = e.payload
    const synthetic: Anchored = {
      role: 'user',
      content: `[上下文摘要 · 覆盖事件 #${fromSeq}-#${toSeq}]\n${summary}`,
      _seq: e.seq,
    }
    const next: Anchored[] = []
    let inserted = false
    for (const m of cur) {
      if (m._seq >= fromSeq && m._seq <= toSeq) {
        if (!inserted) { next.push(synthetic); inserted = true }
        continue
      }
      next.push(m)
    }
    if (inserted) cur = next
  }
  return cur
}

function estimateOne(m: OpenAIMessage): number {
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
  n += 4 // 消息开销
  content(m.content)
  text(m.reasoning_content)
  if (m.tool_calls) for (const tc of m.tool_calls) { text(tc.function.name); text(tc.function.arguments) }
  if (m.responses_items?.length) n += JSON.stringify(m.responses_items).length * 0.25
  return n
}

/** 粗估 token：ASCII /4，非 ASCII 每字 1。host 用 usage 实测校准系数。 */
export function estimateTokens(msgs: OpenAIMessage[]): number {
  let n = 0
  for (const m of msgs) n += estimateOne(m)
  return Math.ceil(n)
}

export interface RenderedContext {
  messages: any[]            // 可直接发送（已 strip 内部字段）
  anchored: OpenAIMessage[]  // 带 _seq，供上下文编辑器/报价
  ctxHash: string
  estimateTokens: number
}

function isToolImageCarrier(m: OpenAIMessage): boolean {
  if (m.role !== 'user' || !Array.isArray(m.content)) return false
  return m.content.some((p) => p.type === 'image_url') && m.content.some((p) => p.type === 'text' && p.text === TOOL_IMAGE_CARRIER_TEXT)
}

/** 是否真实用户任务指令（排除 system-reminder 注入、压缩摘要、预算省略说明、工具图片载体） */
export function isPrimaryUserMessage(m: { role?: string; content?: unknown }): boolean {
  if (m.role !== 'user') return false
  if (isToolImageCarrier(m as OpenAIMessage)) return false
  const c = m.content
  if (typeof c === 'string') {
    const s = c.trimStart()
    if (s.startsWith('<system-reminder>') || s.startsWith('[上下文摘要') || s.startsWith('[context-budget]')) return false
  }
  return true
}

/** 最后一条真实用户任务指令的下标（找不到返回 -1） */
export function lastPrimaryUserIndex(msgs: ReadonlyArray<{ role?: string; content?: unknown }>): number {
  for (let i = msgs.length - 1; i >= 1; i--) if (isPrimaryUserMessage(msgs[i])) return i
  return -1
}

/** 纯函数投影：每次 LLM 请求前重算。历史 ≠ 上下文。 */
export function renderContext(events: Event[], opts: RenderOptions): RenderedContext {
  const expandAvailable = Object.prototype.hasOwnProperty.call(opts.toolVersions, 'expand')
  const edits = events.filter((e): e is Extract<Event, { t: 'ctx.edit' }> => e.t === 'ctx.edit')
  const base = baseMessages(events, { expandAvailable })
  const originalToolIds = new Set(base.filter((m) => m.role === 'tool' && m.tool_call_id).map((m) => m.tool_call_id!))
  const editedByUser = applyCtxEdits(base, edits)
  // 顺序定义：先应用用户 ctx.edit，再应用 ctx.compact 摘要折叠
  const compactions = events.filter((e): e is Extract<Event, { t: 'ctx.compact' }> => e.t === 'ctx.compact')
  const edited = applyCompactions(editedByUser, compactions)
  const keptToolIds = new Set(edited.filter((m) => m.role === 'tool' && m.tool_call_id).map((m) => m.tool_call_id!))
  const omittedToolIds = new Set<string>()
  for (const id of originalToolIds) {
    if (!keptToolIds.has(id)) { omittedToolIds.add(id); omittedToolIds.add(sanitizeToolCallId(id)) }
  }
  let msgs: OpenAIMessage[] = [
    { role: 'system', content: opts.systemPrompt, _seq: 0 },
    ...edited,
  ]
  msgs = lintMessages(msgs, opts.capability)
  // 上下文预算：按完整工具调用组（assistant.tool_calls + 对应 tool 结果）原子裁剪，避免拆出孤儿调用或假 synthetic；
  // 保留 system、最新用户请求及其之后当前轮内容，插入显式 `[context-budget]` 说明（绝不静默丢消息）。
  if (opts.budgetTokens) {
    const groups: number[][] = []
    for (let i = 1; i < msgs.length;) {
      const start = i
      i++
      if (msgs[start].role === 'assistant' && msgs[start].tool_calls?.length) {
        while (i < msgs.length && (msgs[i].role === 'tool' || isToolImageCarrier(msgs[i]))) i++
      }
      groups.push(Array.from({ length: i - start }, (_, k) => start + k))
    }
    let lastUserGroup = -1
    for (let g = 0; g < groups.length; g++) {
      if (groups[g].some((idx) => isPrimaryUserMessage(msgs[idx]))) lastUserGroup = g
    }
    const boundary = lastUserGroup >= 0 ? lastUserGroup : groups.length
    const hasTool = (g: number[]) => g.some((idx) => msgs[idx].role === 'tool')
    const hasAsst = (g: number[]) => g.some((idx) => msgs[idx].role === 'assistant')
    const candidates: number[] = []
    for (const pred of [hasTool, (g: number[]) => !hasTool(g) && hasAsst(g), (g: number[]) => !hasTool(g) && !hasAsst(g)]) {
      for (let gi = 0; gi < boundary; gi++) if (pred(groups[gi])) candidates.push(gi)
    }
    const groupCosts = groups.map((g) => g.reduce((s, idx) => s + estimateOne(msgs[idx]), 0))
    let remaining = groups.reduce((s, _, gi) => s + groupCosts[gi], 0) + estimateOne(msgs[0])
    let dropSet: Set<number> | null = null
    let removed = 0
    for (const gi of candidates) {
      if (Math.ceil(remaining) <= opts.budgetTokens) break
      if (!dropSet) dropSet = new Set()
      for (const idx of groups[gi]) { dropSet.add(idx); removed++ }
      remaining -= groupCosts[gi]
    }
    if (dropSet && removed > 0) {
      msgs = msgs.filter((_, idx) => !dropSet.has(idx))
      msgs = lintMessages(msgs, opts.capability)
      msgs.splice(1, 0, { role: 'user', content: `[context-budget] 已自动省略 ${removed} 条较早消息以适配上下文窗口；当前用户请求与最近消息已保留。`, _seq: 0 })
    }
  }
  // 用户通过上下文编辑移除的工具结果：明确标记“用户已移除，勿重试”，不伪装成未知结果
  if (omittedToolIds.size) {
    for (const m of msgs) {
      if (m.role === 'tool' && m.tool_call_id && omittedToolIds.has(m.tool_call_id) && m.content === SYNTHETIC_RESULT) {
        m.content = '[context-edited] 用户已从上下文移除该工具结果，不要重复调用；如确需请先询问用户。'
      }
    }
  }
  const sendable = stripInternal(msgs)
  const ctxHash = createHash('sha256').update(JSON.stringify({
    m: sendable, tv: opts.toolVersions, mp: opts.modelParams,
  })).digest('hex').slice(0, 32)
  return { messages: sendable, anchored: msgs, ctxHash, estimateTokens: estimateTokens(msgs) }
}
