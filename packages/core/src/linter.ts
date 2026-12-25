// 投影 Linter：孤儿 tool_call 补合成 result；role 序列校验；
// thinking+tools 补 reasoning_content:""；reasoning 与 tool_calls 同进同出。

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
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
}

export const SYNTHETIC_RESULT = '[synthetic] 工具未返回结果（中断或崩溃），结果未知。'

export function lintMessages(input: OpenAIMessage[], cap: LintCapability): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  // tool result 池：callId → 第一条 result（first wins，支持中插替换）
  const pool = new Map<string, OpenAIMessage>()
  for (const m of input) {
    if (m.role === 'tool' && m.tool_call_id && !pool.has(m.tool_call_id)) pool.set(m.tool_call_id, m)
  }
  const used = new Set<string>()
  for (const m of input) {
    if (m.role === 'tool') continue // 由 assistant 消费，孤儿 result 丢弃
    if (m.role === 'assistant') {
      const a: OpenAIMessage = { ...m, content: m.content ?? '' }
      if (a.tool_calls?.length) {
        out.push(a)
        for (const tc of a.tool_calls) {
          const r = pool.get(tc.id)
          if (r && !used.has(tc.id)) {
            out.push({ ...r })
            used.add(tc.id)
          } else if (!used.has(tc.id)) {
            out.push({ role: 'tool', tool_call_id: tc.id, content: SYNTHETIC_RESULT, _seq: a._seq })
            used.add(tc.id)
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
