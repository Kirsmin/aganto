import { api } from './api'
import { store, toast } from './store'
import { copyTextSafe } from './clipboard'
import { sessionTitle, respText, fmtBytes, TOOL_OUTCOME_LABELS } from './utils'
import { argSummary } from './toolsMeta'

export type SessionExportFormat = 'json' | 'markdown'

/** 超出该字节数即视为超出安全剪切板容量，自动改为下载文件 */
export const CLIPBOARD_LIMIT_BYTES = 2 * 1024 * 1024

export interface SessionExportData {
  session: any
  events: any[]
  usage?: any
  projectName?: string
  /** 主会话导出时附带的子代理对话（子会话自身导出不带 children） */
  children?: SessionExportData[]
}

export interface ExportSessionLike { id: string; parentSession?: string | null; createdAt?: number }

/** 导出作用域：子会话只导出自己；主会话附带全部后代（BFS，按创建时间排序，环保护） */
export function exportScopeChildIds(session: { id: string; parentSession?: string | null } | null | undefined, sessions: ExportSessionLike[]): string[] {
  if (!session?.id || session.parentSession) return []
  const childrenOf = new Map<string, ExportSessionLike[]>()
  for (const s of sessions) {
    if (!s.parentSession) continue
    const arr = childrenOf.get(s.parentSession) || []
    arr.push(s)
    childrenOf.set(s.parentSession, arr)
  }
  for (const arr of childrenOf.values()) arr.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const out: string[] = []
  const seen = new Set<string>([session.id])
  const queue = [session.id]
  while (queue.length) {
    const pid = queue.shift()!
    for (const c of childrenOf.get(pid) || []) {
      if (seen.has(c.id)) continue
      seen.add(c.id)
      out.push(c.id)
      queue.push(c.id)
    }
  }
  return out
}

export interface DeliverOptions {
  /** true = 直接下载文件；false/缺省 = 优先复制，超出上限或复制失败自动下载 */
  download?: boolean
  maxBytes?: number
  now?: Date
  copyFn?: (text: string) => Promise<boolean>
  downloadFn?: (filename: string, content: string, mime: string) => void
}

export interface DeliverResult {
  action: 'copied' | 'downloaded'
  reason: 'copied' | 'requested' | 'too-large' | 'clipboard-failed'
  filename: string
  bytes: number
  format: SessionExportFormat
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function safeFileBase(name: string): string {
  const cleaned = sessionTitle(name)
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return cleaned || 'session'
}

export function exportFileName(session: any, format: SessionExportFormat, now = new Date()): string {
  const p2 = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`
  const ext = format === 'json' ? 'json' : 'md'
  return `${safeFileBase(session?.name)}-${stamp}.${ext}`
}

export function formatSessionJson(data: SessionExportData, now = new Date()): string {
  return JSON.stringify({
    format: 'aganto.session',
    version: 1,
    exportedAt: now.toISOString(),
    projectName: data.projectName || undefined,
    session: data.session || null,
    usage: data.usage ?? null,
    eventCount: (data.events || []).length,
    events: data.events || [],
    ...(data.children?.length ? {
      children: data.children.map(c => ({
        session: c.session || null,
        usage: c.usage ?? null,
        eventCount: (c.events || []).length,
        events: c.events || [],
      })),
    } : {}),
  }, null, 2)
}

function toolResultToText(p: any): string {
  if (p?.error) return String(p.error)
  const r = p?.result
  if (typeof r === 'string') return r
  if (r && typeof r === 'object') {
    if (r.kind === 'image' && r.blobRef) return `[图片结果 ${r.path || ''} ${r.mediaType} ref=${r.blobRef}]`
    if (r.truncated && r.blobRef) return `${r.preview}\n…[完整结果 ${r.size} 字符，blobRef=${r.blobRef}]`
    return JSON.stringify(r, null, 2)
  }
  return ''
}

function appendConversation(lines: string[], data: SessionExportData): void {
  const s = data.session || {}
  const events = [...(data.events || [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const callTools = new Map<string, string>()
  for (const e of events) {
    if (e.t === 'tool.started' && e.payload?.callId) callTools.set(e.payload.callId, e.payload.tool || '工具')
    if (e.t === 'llm.response') {
      for (const tc of e.payload?.raw?.tool_calls || []) {
        const name = tc?.function?.name || tc?.name || '工具'
        if (tc?.id) callTools.set(tc.id, name)
      }
    }
  }

  lines.push(`- 会话 ID：\`${s.id || ''}\``)
  if (data.projectName || s.cwd) lines.push(`- 项目：${data.projectName || ''}${s.cwd ? `（\`${s.cwd}\`）` : ''}`)
  if (s.createdAt) lines.push(`- 创建时间：${new Date(s.createdAt).toLocaleString()}`)
  if (s.retiredAt) lines.push(`- 状态：已归档（${new Date(s.retiredAt).toLocaleString()}）`)
  const u = data.usage
  if (u) lines.push(`- Token 用量：输入 ${u.inputTokens || 0} / 输出 ${u.outputTokens || 0} / 缓存命中 ${u.cacheHitTokens || 0}`)
  lines.push('')

  for (const e of events) {
    const p = e.payload || {}
    if (e.t === 'user.msg') {
      const src = p.source === 'agent-message' ? '（代理消息）' : p.source === 'subagent-settled' ? '（子代理结果）' : ''
      lines.push(`## 用户${src}`, '')
      if (p.text) lines.push(String(p.text), '')
      for (const a of p.attachments || []) {
        lines.push(`- 附件：${a.name}（${a.kind === 'image' ? '图片' : '文档'}，${fmtBytes(a.size)}）`)
      }
      if (p.attachments?.length) lines.push('')
    } else if (e.t === 'llm.response') {
      const raw = p.raw || {}
      const text = respText(raw)
      const tcs: any[] = Array.isArray(raw.tool_calls) ? raw.tool_calls : []
      if (!text.trim() && !tcs.length) continue
      lines.push('## 助手', '')
      if (text.trim()) lines.push(text.trim(), '')
      for (const tc of tcs) {
        const name = tc?.function?.name || tc?.name || 'tool'
        let argsRaw: any = tc?.function?.arguments ?? ''
        let argsObj: any = argsRaw
        if (typeof argsRaw === 'string') {
          try { argsObj = JSON.parse(argsRaw) } catch { argsObj = argsRaw }
        }
        const sum = typeof argsObj === 'object' && argsObj !== null ? argSummary(name, argsObj) : ''
        lines.push(`- 调用工具 \`${name}\`${sum ? ` — ${sum}` : ''}`)
        const prettyArgs = typeof argsRaw === 'string' && !sum ? argsRaw : JSON.stringify(argsObj, null, 2)
        lines.push('', '<details><summary>完整参数 JSON</summary>', '', '```json', prettyArgs || '{}', '```', '', '</details>', '')
      }
    } else if (e.t === 'tool.finished') {
      const tName = callTools.get(p.callId) || '工具'
      const outLabel = TOOL_OUTCOME_LABELS[p.outcome] || p.outcome || ''
      const body = toolResultToText(p)
      lines.push(`<details><summary>工具结果：${tName}（${outLabel}）</summary>`, '', '```text', body || '（空结果）', '```', '', '</details>', '')
    }
  }
}

export function formatSessionMarkdown(data: SessionExportData, now = new Date()): string {
  const lines: string[] = []
  lines.push(`# ${sessionTitle(data.session?.name)}`, '')
  lines.push(`- 导出时间：${now.toLocaleString()}`)
  appendConversation(lines, data)
  for (const c of data.children || []) {
    // 子代理段落：清晰分隔标题 + 自己的对话
    lines.push('---', '', `# 子代理 · ${sessionTitle(c.session?.name)}`, '')
    appendConversation(lines, c)
  }
  return lines.join('\n')
}

export function buildSessionContent(data: SessionExportData, format: SessionExportFormat, now = new Date()): string {
  return format === 'json' ? formatSessionJson(data, now) : formatSessionMarkdown(data, now)
}

export function downloadTextFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => { try { URL.revokeObjectURL(url) } catch { /* ignore */ } }, 1000)
}

/** 生成会话导出内容并按策略复制或下载（纯决策逻辑，便于测试注入 copyFn/downloadFn） */
export async function deliverSessionExport(
  data: SessionExportData,
  format: SessionExportFormat,
  opts: DeliverOptions = {},
): Promise<DeliverResult> {
  const now = opts.now || new Date()
  const content = buildSessionContent(data, format, now)
  const filename = exportFileName(data.session, format, now)
  const bytes = utf8Bytes(content)
  const maxBytes = opts.maxBytes ?? CLIPBOARD_LIMIT_BYTES
  const mime = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8'
  const doDownload = opts.downloadFn || downloadTextFile
  const doCopy = opts.copyFn || copyTextSafe

  if (opts.download) {
    doDownload(filename, content, mime)
    return { action: 'downloaded', reason: 'requested', filename, bytes, format }
  }
  if (bytes > maxBytes) {
    doDownload(filename, content, mime)
    return { action: 'downloaded', reason: 'too-large', filename, bytes, format }
  }
  const ok = await doCopy(content).catch(() => false)
  if (ok) return { action: 'copied', reason: 'copied', filename, bytes, format }
  doDownload(filename, content, mime)
  return { action: 'downloaded', reason: 'clipboard-failed', filename, bytes, format }
}

/** 拉取会话全量事件（含历史分页之外的部分）后导出/复制 */
export async function exportSessionById(
  sessionId: string,
  format: SessionExportFormat,
  opts: { download?: boolean } = {},
): Promise<DeliverResult | null> {
  if (!sessionId) { toast('请先选择会话', true); return null }
  try {
    try { await api.grant(sessionId) } catch { /* ignore */ }
    const st = await api.sessionState(sessionId, 0)
    const s = st?.session || (store.session?.id === sessionId ? store.session : null)
    const events = Array.isArray(st?.events) ? st.events : (store.sessionId === sessionId ? store.events : [])
    const projName = store.projects.find(p => p.id === (s?.projectId || store.projectId))?.name
    // 作用域：子会话只导出自己；主会话附带全部子代理对话（拉最新会话列表构建子树）
    let sessions: any[] = store.allSessions
    try { const r = await api.sessions(); if (Array.isArray(r?.sessions)) sessions = r.sessions } catch { /* 用已有列表兜底 */ }
    const childIds = exportScopeChildIds(s || { id: sessionId }, sessions)
    const children: SessionExportData[] = []
    for (const cid of childIds) {
      try {
        try { await api.grant(cid) } catch { /* ignore */ }
        const cst = await api.sessionState(cid, 0)
        children.push({
          session: cst?.session || { id: cid, name: '' },
          events: Array.isArray(cst?.events) ? cst.events : [],
          usage: cst?.usage,
          projectName: projName,
        })
      } catch { /* 单个子会话拉取失败不阻塞整体导出 */ }
    }
    const data: SessionExportData = { session: s || { id: sessionId, name: '' }, events, usage: st?.usage, projectName: projName, children }
    const r = await deliverSessionExport(data, format, { download: opts.download })
    if (r.action === 'copied') {
      toast(format === 'json' ? '会话 JSON 已复制到剪贴板' : '会话 Markdown 已复制到剪贴板')
    } else if (r.reason === 'too-large') {
      toast(`会话较大（${fmtBytes(r.bytes)}），已下载 ${r.filename}`)
    } else if (r.reason === 'clipboard-failed') {
      toast(`剪贴板写入失败，已下载 ${r.filename}`)
    } else {
      toast(`已导出 ${r.filename}`)
    }
    return r
  } catch (e: any) {
    toast('导出失败：' + (e?.message || e), true)
    return null
  }
}
