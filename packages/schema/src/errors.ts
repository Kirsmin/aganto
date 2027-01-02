import { z } from 'zod'

export const ErrorKindSchema = z.enum([
  'quota-window',
  'rate-limit',
  'network',
  'timeout',
  'server',
  'auth',
  'quota-billing',
  'context-overflow',
  'invalid-request',
  'content-filter',
  'cancelled',
  'unknown',
])
export type ErrorKind = z.infer<typeof ErrorKindSchema>

export const ErrorActionSchema = z.enum(['continue', 'retry', 'compact', 'settings', 'none'])
export type ErrorAction = z.infer<typeof ErrorActionSchema>

export const ErrorInfoSchema = z.object({
  kind: ErrorKindSchema,
  recoverable: z.boolean(),
  action: ErrorActionSchema,
  status: z.number().optional(),
  retryAfterMs: z.number().optional(),
  detail: z.string(),
  raw: z.string(),
})
export type ErrorInfo = z.infer<typeof ErrorInfoSchema>

export const SudoRiskLevelSchema = z.enum(['low', 'medium', 'high'])
export type SudoRiskLevel = z.infer<typeof SudoRiskLevelSchema>

export const ApprovalInsightSchema = z.object({
  intent: z.string(),
  riskLevel: SudoRiskLevelSchema,
  risk: z.string().optional(),
  model: z.string().optional(),
  via: z.enum(['reviewer', 'session']).optional(),
  error: z.string().optional(),
})
export type ApprovalInsight = z.infer<typeof ApprovalInsightSchema>

export interface ErrorInput {
  message?: string
  status?: number
  code?: string
  retryAfterMs?: number
}

function num(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) && n >= 100 && n <= 599 ? Math.round(n) : undefined
}

function extractStatus(msg: string): number | undefined {
  const m = msg.match(/\b(?:HTTP|provider|status(?:\s+code)?)\s*[:=]?\s*(\d{3})\b/i) || msg.match(/^\s*(\d{3})\s/) || msg.match(/\bcode=(\d{3})\b/i)
  return m ? num(m[1]) : undefined
}

function parseBody(raw: string): { detail: string; code: string } {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const j = JSON.parse(raw.slice(start, end + 1))
      const errObj = j?.error ?? j?.response?.error ?? j
      const msg = typeof errObj?.message === 'string' ? errObj.message : (typeof j?.message === 'string' ? j.message : '')
      const code = errObj?.code ?? errObj?.type ?? j?.code ?? ''
      return { detail: msg || raw, code: code ? String(code) : '' }
    } catch { /* 非完整 JSON 走正则提取 */ }
  }
  const mMsg = raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  const mCode = raw.match(/"(?:code|type)"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  let detail = raw
  if (mMsg) {
    try { detail = JSON.parse(`"${mMsg[1]}"`) } catch { detail = mMsg[1] }
  }
  return { detail, code: mCode ? mCode[1] : '' }
}

/** 从 provider/HTTP/内部错误字符串或结构化对象归类错误，供协议下发与 UI 卡片共用 */
export function classifyError(input: ErrorInput | string | unknown): ErrorInfo {
  let msg = ''
  let status: number | undefined
  let code = ''
  let retryAfterMs: number | undefined

  if (typeof input === 'string') msg = input
  else if (input && typeof input === 'object') {
    const o = input as ErrorInput & { name?: string }
    msg = String(o.message ?? '')
    status = num(o.status)
    code = o.code ? String(o.code) : ''
    if (typeof o.retryAfterMs === 'number' && Number.isFinite(o.retryAfterMs) && o.retryAfterMs > 0) retryAfterMs = o.retryAfterMs
    if (!msg && o instanceof Error) msg = `${o.name}: ${o.message}`
  } else msg = String(input ?? '')

  const raw = String(msg || '').trim() || '未知错误'
  if (!status) status = extractStatus(raw)
  const parsed = parseBody(raw)
  const detail = parsed.detail || raw
  if (!code) code = parsed.code

  const hay = `${code} ${detail} ${raw.slice(0, 2000)}`.toLowerCase()
  const codeLower = code.toLowerCase()

  const make = (kind: ErrorKind, recoverable: boolean, action: ErrorAction): ErrorInfo => ({
    kind, recoverable, action, detail: detail.slice(0, 500), raw,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  })

  if (
    /context_length_exceeded/.test(codeLower) ||
    /context[_\s-]?length[_\s-]?(exceeded|limit)|maximum context length|context window.{0,20}(exceed|limit|length)|prompt is too long|input token count exceeds|too many tokens|上下文超出预算|上下文超出|超出.{0,12}上下文窗口/.test(hay)
  ) {
    return make('context-overflow', true, 'compact')
  }

  if (/content_filter|content_management_policy|moderation_blocked|safety.{0,20}(block|filter)/.test(codeLower) || /content_filter/.test(hay)) {
    return make('content-filter', false, 'none')
  }

  if (
    status === 401 || status === 403 ||
    /invalid_api_key|invalid_authentication|authentication_failed|unauthenticated|unauthorized|invalid_api_key|api[_\s-]?key.{0,24}(invalid|incorrect|expired|missing)|invalid.{0,12}(access[_\s-]?token|api[_\s-]?key)|forbidden|permission denied/.test(hay)
  ) {
    return make('auth', false, 'settings')
  }

  if (
    /exceeded_current_quota/.test(codeLower) ||
    /exceeded_current_quota_error|\b5[-\s]?hour\b|five[-\s]?hour|5\s*小时|hourly\s+usage|usage limit|weekly\s+(?:usage|limit|quota)|\b7[-\s]?day\b|window\s+(?:ends|reset|expires)|current\s+\S+\s+window|quota.{0,40}reset|reset.{0,20}(?:window|quota)|session\s+limit/.test(hay)
  ) {
    return make('quota-window', true, 'continue')
  }

  if (status === 402 || /insufficient_quota|insufficient_balance|billing|payment_required|purchase\s+(?:extra\s+)?(?:usage|credits)|top\s*up|recharge|余额不足|欠费|请充值/.test(hay)) {
    return make('quota-billing', false, 'settings')
  }

  if (
    status === 429 || status === 425 || status === 409 ||
    /rate[_\s-]?limit|too\s+many\s+requests|rpm\s+limit|tpm\s+limit|requests per (?:min|minute|hour)|throttl|限流|请求过于频繁/.test(hay)
  ) {
    return make('rate-limit', true, 'continue')
  }

  if (status === 408 || /sse 空闲|连接视为挂死|timed\s*out|timeout|etimedout|deadline exceeded|请求超时/.test(hay)) {
    return make('timeout', true, 'continue')
  }

  if (
    /fetch failed|econnreset|econnrefused|enotfound|eai_again|enetunreach|ehostunreach|econnaborted|und_err|socket hang up|socket closed|network\s*error|networkerror|connection (?:reset|refused|closed|aborted|lost)|tls handshake|ssl error|proxy error|unable to connect|网络错误|连接失败|连接中断/.test(hay)
  ) {
    return make('network', true, 'continue')
  }

  if ((status !== undefined && status >= 500) || /overloaded|overload_error|service unavailable|bad gateway|gateway timeout|internal server error/.test(hay)) {
    return make('server', true, 'continue')
  }

  if (
    (status !== undefined && (status === 400 || status === 404 || status === 422)) ||
    /invalid_request|invalid parameter|model_not_found|model not found|model.{0,20}does not exist|unsupported model|invalid json/.test(hay)
  ) {
    return make('invalid-request', false, 'retry')
  }

  return make('unknown', false, 'continue')
}

/** 主按钮行为判定：可恢复类恒为「继续」（resume 不重发原 prompt）；仅刚发出即失败的确定性请求错误为「重试」 */
export function primaryActionForError(info: ErrorInfo, hadProgress: boolean): ErrorAction {
  switch (info.kind) {
    case 'context-overflow': return 'compact'
    case 'auth':
    case 'quota-billing': return 'settings'
    case 'content-filter': return 'none'
    case 'quota-window':
    case 'rate-limit':
    case 'network':
    case 'timeout':
    case 'server': return 'continue'
    case 'invalid-request': return hadProgress ? 'continue' : 'retry'
    default: return 'continue'
  }
}
