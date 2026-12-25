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

export const SYNTHETIC_RESULT = '[synthetic] 工具未返回结果（中断或崩溃），结果未知。'

export function lintMessages(input: OpenAIMessage[], cap: LintCapability): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  // tool result 池：callId → 结果 FIFO 队列。provider 复用 call_0 等重复 id 时，
  // 每轮 assistant 调用按出现顺序各自取一条结果，绝不因全局 used 集合而漏补 synthetic result。
  const pool = new Map<string, OpenAIMessage[]>()
  for (const m of input) {
    if (m.role === 'tool' && m.tool_call_id) {
      const list = pool.get(m.tool_call_id) ?? []
      list.push(m)
      pool.set(m.tool_call_id, list)
    }
  }
  for (const m of input) {
    if (m.role === 'tool') continue // 由 assistant 消费，孤儿 result 丢弃
    if (m.role === 'assistant') {
      const a: OpenAIMessage = { ...m, content: m.content ?? '' }
      if (a.tool_calls?.length) {
        out.push(a)
        for (const tc of a.tool_calls) {
          const list = pool.get(tc.id)
          const r = list?.shift()
          if (r) {
            out.push({ ...r })
          } else {
            out.push({ role: 'tool', tool_call_id: tc.id, content: SYNTHETIC_RESULT, _seq: a._seq })
          }
        }
      } else {
        delete a.tool_calls
        out.push(a)
      }
    } else {
      out.push({ ...m })
    }
  }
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
    out.push({ role: 'user', content: [{ type: 'text', text: '[工具返回的图片]' }, ...pending], _seq: pendingSeq })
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
