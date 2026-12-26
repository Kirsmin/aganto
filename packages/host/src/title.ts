// 会话标题：首条消息发送成功后先落兜底标题，再异步调用模型精炼（失败保留兜底）
import type { ProviderProfile, UserAttachment } from '@aganto/schema'
import { buildRequestBody, providerEndpoint, providerHeaders } from './llm.js'
import type { Host } from './host.js'

export const TITLE_TIMEOUT_MS = 20_000
export const TITLE_MAX_CHARS = 30
export const TITLE_MAX_TOKENS = 64

/** 清洗模型输出的标题：去引号/前缀/尾标点，压成单行并限长 */
export function cleanTitle(raw: any): string {
  const line = String(raw ?? '').replace(/\r/g, '').split('\n').map((s) => s.trim()).find(Boolean) || ''
  let t = line
  t = t.replace(/^#{1,6}\s*/, '')
  t = t.replace(/^(会话)?标题\s*[:：]\s*/i, '').replace(/^title\s*[:：]\s*/i, '')
  t = t.replace(/[\\/]+/g, ' ')
  // 反复去掉两端的引号/书名号/尾标点（如 “标题”。）
  for (let i = 0; i < 3; i++) t = t.replace(/^[\s"'“”‘’`《》]+|[\s"'“”‘’`《》。.!！?？;；:：,，]+$/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length > TITLE_MAX_CHARS) t = t.slice(0, TITLE_MAX_CHARS) + '…'
  return t
}

/** 标题生成失败/未配置模型时的兜底：首条消息压成一行并截断 */
export function fallbackTitle(text: string): string {
  const t = String(text || '').replace(/[\\/]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!t) return '新会话'
  return t.length > 24 ? t.slice(0, 24) + '…' : t
}

/** 标题输入：用户正文 + 附件名（图片-only 消息也能得到有意义的兜底） */
export function titleInput(text: string, attachments: UserAttachment[] = []): string {
  const parts: string[] = []
  const body = String(text || '').trim()
  if (body) parts.push(body)
  const names = attachments.map((a) => a.name).filter(Boolean)
  if (names.length) parts.push(`附件：${names.join('、')}`)
  return parts.join('\n') || '新会话'
}

function titlePrompt(source: string): string {
  return [
    '你负责为对话生成标题。根据下面的首条用户消息，用与用户消息相同的语言生成一个简洁的会话标题。',
    '要求：中文不超过 16 个字，英文不超过 8 个词；只输出标题文本本身，不要引号、书名号、句号或任何解释。',
    '',
    '用户消息：',
    source.slice(0, 2000),
  ].join('\n')
}

function responseText(provider: ProviderProfile, j: any): string {
  if (provider.apiStyle === 'responses') {
    const out = Array.isArray(j?.output) ? j.output : []
    for (const it of out) {
      if (it?.type !== 'message') continue
      const c = it.content
      if (typeof c === 'string') return c
      if (Array.isArray(c)) {
        return c.map((p: any) => typeof p === 'string' ? p : (p?.type === 'output_text' || p?.type === 'text' ? p.text ?? '' : '')).join('')
      }
    }
    return typeof j?.output_text === 'string' ? j.output_text : ''
  }
  const c = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.text ?? ''
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p: any) => typeof p === 'string' ? p : p?.text ?? '').join('')
  return ''
}

export class TitleGenerator {
  private pending = new Set<string>()

  constructor(private host: Host) {}

  /** 首条用户消息落盘后调用：命名（兜底）→ 异步生成更精炼的标题 */
  maybeGenerate(sessionId: string, text: string, attachments: UserAttachment[] = [], providerIdOverride?: string) {
    const host = this.host
    const header = host.store.getSession(sessionId)
    // 仅空名（新建/已迁移）触发；历史占位名由 Host 启动迁移置空
    if (!header || header.parentSession || header.retiredAt || header.name.trim()) return
    if (this.pending.has(sessionId)) return
    const source = titleInput(text, attachments)
    const fallback = fallbackTitle(source)
    const provider = this.host.runtime(sessionId).lastProvider
      ?? this.host.resolveSessionProvider(sessionId, providerIdOverride ? { providerIdOverride } : {})
    host.renameSession(sessionId, fallback)
    if (!provider) return
    this.pending.add(sessionId)
    void this.generateWithProvider(provider, source).then((title) => {
      if (!title || title === fallback) return
      // 用户期间手动改名（或其它来源）则不覆盖
      const cur = host.store.getSession(sessionId)
      if (cur && cur.name === fallback) host.renameSession(sessionId, title)
    }).catch(() => { /* 生成失败保留兜底标题 */ }).finally(() => this.pending.delete(sessionId))
  }

  async generate(providerId: string, source: string): Promise<string | null> {
    const provider = this.host.config.resolveModelProvider(providerId)
    if (!provider) return null
    return this.generateWithProvider(provider, source)
  }

  private async generateWithProvider(provider: ProviderProfile, source: string): Promise<string | null> {
    // 标题生成：强制 thinking 关闭 + 低预算，避免 reasoning 模型把 64 token 全花在思考上返回空标题；
    // 用户配置的 thinkingOff / extraBody 仍会按 buildRequestBody 规则应用。
    const titleProfile = { ...provider, thinking: 'off' as const }
    const body = buildRequestBody(titleProfile, [{ role: 'user', content: titlePrompt(source) }], undefined, { maxTokens: TITLE_MAX_TOKENS }, false)
    const url = providerEndpoint(provider, provider.apiStyle === 'responses' ? '/responses' : '/chat/completions')
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TITLE_TIMEOUT_MS)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: providerHeaders(provider, { 'content-type': 'application/json' }),
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
      if (!res.ok) return null
      const j: any = await res.json()
      return cleanTitle(responseText(provider, j)) || null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}
