// 投影 Linter：孤儿 tool_call 补合成 result；role 序列校验；
// thinking+tools 补 reasoning_content:""；reasoning 与 tool_calls 同进同出。

// 多模态 content parts（图片 URL 可为 aganto-blob: 占位，发送前由 host 解析为 data URL）
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ContentPart[] | null
  reasoning_content?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  tool_call_id?: string
  name?: string
  responses_items?: any[] // Responses API 回传 items（reasoning 加密块等）；chat 发送前由白名单清洗剔除
  _seq?: number // 内部锚点，发送前剥离
}

export interface LintCapability {
  thinking: boolean
  reasoningPassback: 'always' | 'when-tools' | 'never'
  supportsTools: boolean
  vision?: boolean // 缺省 false：图片降级为文本占位
}

export const IMAGE_PLACEHOLDER = '[图片已省略：当前模型不支持视觉输入]'
export const TOOL_IMAGE_NOTE = '[工具返回了图片，见下一条消息]'

export const SYNTHETIC_RESULT = '[系统] 工具未返回结果（中断或崩溃），结果未知。'
export const TOOL_IMAGE_CARRIER_TEXT = '[工具返回的图片]'
export const TOOL_CALL_ID_MAX_LEN = 64

/** tool_call_id 标准化：仅保留 [a-zA-Z0-9_-]（冒号/空格/非 ASCII 等替换为 _），限制最大长度 */
export function sanitizeToolCallId(id: unknown, maxLength = TOOL_CALL_ID_MAX_LEN): string {
  const s = id === undefined || id === null ? '' : String(id)
  return s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, Math.max(1, maxLength))
}

function uniqueToolCallId(rawId: unknown, used: Set<string>): string {
  const base = sanitizeToolCallId(rawId) || 'tool_call'
  if (!used.has(base)) { used.add(base); return base }
  for (let n = 2; ; n++) {
    const suffix = `_${n}`
    const candidate = base.slice(0, Math.max(1, TOOL_CALL_ID_MAX_LEN - suffix.length)) + suffix
    if (!used.has(candidate)) { used.add(candidate); return candidate }
  }
}

function normalizeToolArguments(fn: any): string {
  const args = fn?.arguments
  if (typeof args === 'string') return args.trim() ? args : '{}'
  if (args === undefined || args === null) return '{}'
  try { return JSON.stringify(args) } catch { return '{}' }
}

function normalizeToolResultContent(content: OpenAIMessage['content']): string | ContentPart[] {
  if (typeof content === 'string' || Array.isArray(content)) return content
  if (content === undefined || content === null) return ''
  try { return JSON.stringify(content) } catch { return String(content) }
}

/**
 * 工具调用 wire 级合法化（幂等，不含 reasoning/vision 规则）：
 * 1) tool_call id 标准化（[a-zA-Z0-9_-]、≤64）且在整个消息列表内唯一；
 * 2) 每个含 tool_calls 的 assistant 紧跟恰好 len(tool_calls) 条 tool 消息，且 tool_call_id 与对应调用严格一致
 *    （优先匹配紧跟其后的连续 tool 块中同 rawId 的结果，再回退未认领的全局同 rawId 结果，最后补 synthetic result；孤儿 tool 丢弃）；
 * 3) tool_calls 统一为 { id, type:'function', function:{ name, arguments: string } }，空参数归一 '{}'；
 * 4) responses_items 中 function_call 与 tool_calls 1:1 对齐（call_id 同步为新 id，多余 function_call 剔除，避免 Responses 侧孤儿调用）。
 */
export function legalizeToolCalls(input: OpenAIMessage[]): OpenAIMessage[] {
  const rawIdOf = (tc: any): string => tc?.id === undefined || tc?.id === null ? '' : String(tc.id)
  const msgToolIdOf = (m: OpenAIMessage): string => m.tool_call_id === undefined || m.tool_call_id === null ? '' : String(m.tool_call_id)

  const pool = new Map<string, number[]>()
  for (let i = 0; i < input.length; i++) {
    const m = input[i]
    if (m.role !== 'tool') continue
    const key = msgToolIdOf(m)
    const list = pool.get(key) ?? []
    list.push(i)
    pool.set(key, list)
  }

  const usedResultIdx = new Set<number>()
  const usedIds = new Set<string>()
  const take = (indices: number[] | undefined, rawId: string): OpenAIMessage | null => {
    if (!indices) return null
    for (const idx of indices) {
      if (usedResultIdx.has(idx)) continue
      const candidate = input[idx]
      if (!candidate || candidate.role !== 'tool' || msgToolIdOf(candidate) !== rawId) continue
      usedResultIdx.add(idx)
      return candidate
    }
    return null
  }

  const assistantResults = new Map<number, Array<{ id: string; result: OpenAIMessage | null; raw: any }>>()
  for (let i = 0; i < input.length; i++) {
    const m = input[i]
    if (m.role !== 'assistant') continue
    const tcs = Array.isArray(m.tool_calls) ? m.tool_calls.filter((tc) => tc && typeof tc === 'object') : []
    const entries: Array<{ id: string; result: OpenAIMessage | null; raw: any }> = []
    let end = i + 1
    while (end < input.length && input[end].role === 'tool') end++
    const localIndices: number[] = []
    for (let j = i + 1; j < end; j++) localIndices.push(j)

    for (const tc of tcs) {
      const rawId = rawIdOf(tc)
      const id = uniqueToolCallId(rawId, usedIds)
      const result = take(localIndices, rawId) ?? take(pool.get(rawId), rawId)
      entries.push({ id, result, raw: tc })
    }
    assistantResults.set(i, entries)
  }

  const out: OpenAIMessage[] = []
  for (let i = 0; i < input.length; i++) {
    const m = input[i]
    if (m.role === 'tool') continue // 由对应 assistant 认领或作为孤儿丢弃
    if (m.role !== 'assistant') {
      out.push({ ...m })
      continue
    }
    const entries = assistantResults.get(i) ?? []
    const a: OpenAIMessage = { ...m, content: m.content ?? '' }
    if (entries.length) {
      a.tool_calls = entries.map(({ id, raw }) => ({
        id,
        type: 'function' as const,
        function: {
          name: String(raw?.function?.name ?? (raw as any)?.name ?? ''),
          arguments: normalizeToolArguments(raw?.function ?? raw),
        },
      }))
    } else {
      delete a.tool_calls
    }

    if (Array.isArray(m.responses_items) && m.responses_items.length) {
      const respItems = m.responses_items
      const fcPos: number[] = []
      for (let j = 0; j < respItems.length; j++) if (respItems[j]?.type === 'function_call') fcPos.push(j)
      const matchedRespForEntry = new Map<number, number>()
      const usedResp = new Set<number>()
      for (let k = 0; k < entries.length; k++) {
        const rawId = rawIdOf(entries[k].raw)
        if (!rawId) continue
        const found = fcPos.find((j) => !usedResp.has(j) && String(respItems[j].call_id ?? respItems[j].id ?? '') === rawId)
        if (found !== undefined) { matchedRespForEntry.set(k, found); usedResp.add(found) }
      }
      for (let k = 0; k < entries.length; k++) {
        if (matchedRespForEntry.has(k)) continue
        const nextPos = fcPos.find((j) => !usedResp.has(j))
        if (nextPos !== undefined) { matchedRespForEntry.set(k, nextPos); usedResp.add(nextPos) }
      }
      const entryByRespIdx = new Map<number, number>()
      for (const [k, j] of matchedRespForEntry) entryByRespIdx.set(j, k)
      const nextItems: any[] = []
      for (let j = 0; j < respItems.length; j++) {
        const it = respItems[j]
        if (it?.type !== 'function_call') { nextItems.push(it); continue }
        const k = entryByRespIdx.get(j)
        if (k === undefined) continue
        const tc = a.tool_calls![k]
        nextItems.push({ ...it, type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments })
      }
      if (nextItems.length) a.responses_items = nextItems
      else delete a.responses_items
    }

    out.push(a)
    for (const { id, result } of entries) {
      if (result) out.push({ ...result, role: 'tool', tool_call_id: id, content: normalizeToolResultContent(result.content) })
      else out.push({ role: 'tool', tool_call_id: id, content: SYNTHETIC_RESULT, _seq: a._seq })
    }
  }
  return out
}

export function lintMessages(input: OpenAIMessage[], cap: LintCapability): OpenAIMessage[] {
  const out = legalizeToolCalls(input)
  // reasoning 规则
  const needReasoning = cap.thinking && cap.supportsTools && cap.reasoningPassback !== 'never'
  for (const m of out) {
    if (m.role !== 'assistant') continue
    if (needReasoning) {
      const hasTools = !!m.tool_calls?.length
      if (cap.reasoningPassback === 'when-tools' && !hasTools) {
        delete m.reasoning_content
      } else if (m.reasoning_content === undefined || m.reasoning_content === null) {
        m.reasoning_content = '' // 空也要有
      }
    } else {
      delete m.reasoning_content
    }
  }
  return applyVisionRules(out, cap.vision === true)
}

/** 图片降级/提取：无 vision → 文本占位；有 vision → 图片从 tool 消息抽出，紧跟 tool 块后以 user 消息发送
 *（Chat Completions 方言的 tool 消息不接受图片 content parts；Responses 的 function_call_output 同样只收文本） */
function applyVisionRules(msgs: OpenAIMessage[], vision: boolean): OpenAIMessage[] {
  if (!vision) {
    return msgs.map((m) => Array.isArray(m.content)
      ? { ...m, content: m.content.map((p) => p.type === 'text' ? p.text : IMAGE_PLACEHOLDER).join('\n') }
      : m)
  }
  const out: OpenAIMessage[] = []
  let pending: ContentPart[] = []
  let pendingSeq: number | undefined
  const flush = () => {
    if (!pending.length) return
    out.push({ role: 'user', content: [{ type: 'text', text: TOOL_IMAGE_CARRIER_TEXT }, ...pending], _seq: pendingSeq })
    pending = []
  }
  for (const m of msgs) {
    if (m.role === 'tool' && Array.isArray(m.content)) {
      const texts: string[] = []
      let hadImage = false
      for (const p of m.content) {
        if (p.type === 'text') texts.push(p.text)
        else { pending.push(p); pendingSeq = m._seq; hadImage = true }
      }
      if (hadImage) texts.push(TOOL_IMAGE_NOTE)
      out.push({ ...m, content: texts.join('\n') })
    } else {
      flush()
      out.push(m)
    }
  }
  flush()
  return out
}

export function stripInternal(msgs: OpenAIMessage[]): any[] {
  return msgs.map(({ _seq, ...rest }) => {
    const m: any = { ...rest }
    if (m.role === 'assistant' && !m.tool_calls) delete m.tool_calls
    if (m.role !== 'assistant') delete m.reasoning_content
    if (m.role === 'tool') delete m.name
    if (m.content === null) m.content = ''
    return m
  })
}
