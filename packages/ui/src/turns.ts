// 回合（turn）模型：对齐 kimi-code chatTurnRendering.ts 的分组、活动条带与回合折叠语义
import { respText, respReasoning, sysText, translateGateReason, permissionLabel, oneLine, CTX_OP_LABELS } from './utils'
import { argSummary, baseName, filePathOf, toolLabel, type ToolPair } from './toolsMeta'
import type { ErrorInfo } from '@aganto/schema'

export interface ThinkingBlockData { kind: 'thinking'; key: string; text: string; durationMs?: number }
export interface TextBlockData { kind: 'text'; key: string; text: string; final?: boolean }
export interface ToolBlockData { kind: 'tool'; key: string; tool: ToolPair }
export interface NoticeBlockData { kind: 'notice'; key: string; label: string; text: string }
export interface DividerBlockData { kind: 'divider'; key: string; text: string; tone?: 'muted' | 'warn' | 'error'; source?: string }

export type RawBlock = ThinkingBlockData | TextBlockData | ToolBlockData | NoticeBlockData | DividerBlockData

export type ActivityItem = ThinkingBlockData | ToolBlockData

export type RenderBlock =
  | RawBlock
  | { kind: 'activity-run'; key: string; items: ActivityItem[] }

export interface TokenUsage { inputTokens: number; outputTokens: number; cacheHitTokens: number }

export interface UserTurn {
  kind: 'user'
  key: string
  seq: number
  ts: number
  text: string
  source: string
  from?: string
  attachments: any[]
  contextRefs?: string[]
}

export interface AssistantTurn {
  kind: 'assistant'
  key: string
  runId: string | null
  model: string
  profileId?: string
  createdMs: number
  endedMs?: number
  durMs?: number
  lastSeq: number
  blocks: RawBlock[]
  rendered: RenderBlock[]
  folded: RenderBlock[]
  visible: RenderBlock[]
  stopReason: string
  error: string
  errorInfo?: ErrorInfo
  sawResponse?: boolean
  interrupted: boolean
  live: boolean
  usage: TokenUsage
  tools: ToolPair[]
}

export interface CueItem {
  kind: 'cue'
  key: string
  label: string
  text: string
  ts: number
}

export interface DividerItem {
  kind: 'divider'
  key: string
  text: string
  ts: number
  tone: 'muted' | 'warn' | 'error'
  source?: string
}

export type TimelineItem = UserTurn | AssistantTurn | CueItem | DividerItem

// ---------- 时长格式（kimi formatDuration） ----------
export function formatWorkDuration(ms: number | undefined | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 1000) return ''
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) {
    const rest = s % 60
    return rest === 0 ? `${m}m` : `${m}m${rest}s`
  }
  const h = Math.floor(m / 60)
  const rest = m % 60
  return rest === 0 ? `${h}h` : `${h}h${rest}m`
}

// ---------- 系统事件可见性（大幅降噪） ----------
const HIDDEN_SYS = new Set([
  'run.started', 'run.finished', 'plan.proposed', 'approval.requested', 'approval.explained', 'approval.reviewer_failed',
  'subagent/catalog', 'subagent/retired', 'subagent/descriptor', 'message.accepted', 'run.resume',
  'plan.presented', 'plan.decided', 'question.presented', 'question.decided',
])

export function sysKind(t: string): 'hidden' | 'divider' {
  return HIDDEN_SYS.has(t) || t === 'approval.decided' ? 'hidden' : 'divider'
}

function noticeText(ev: any, ctxOrdinal?: number): { text: string; tone: 'muted' | 'warn' | 'error' } | null {
  const t = ev?.t
  const p = ev?.payload || {}
  if (t === 'approval.decided') {
    if (p.decision === 'approve') return null
    return { text: p.by === 'timeout' ? '确认超时，已拒绝执行' : '已拒绝执行', tone: 'muted' }
  }
  if (HIDDEN_SYS.has(t)) return null
  switch (t) {
    case 'permission.change': return { text: `权限切换为「${permissionLabel(p.to)}」`, tone: 'muted' }
    case 'ctx.edit': {
      // payload.anchorSeq 是全局事件序号，不能当成「第几条消息」：能换算顺序号时用顺序号，否则只说操作类型
      const label = CTX_OP_LABELS[p.op] || '调整'
      return { text: ctxOrdinal ? `已${label}上下文 · 第 ${ctxOrdinal} 条` : `已${label}上下文`, tone: 'muted' }
    }
    case 'run.pause': return { text: `已暂停${p.reason ? ' · ' + p.reason : ''}`, tone: 'muted' }
    case 'ctx.compact': return { text: `上下文已压缩为摘要${p.trigger === 'manual' ? '（手动）' : '（自动）'} · 覆盖 #${p.fromSeq}-#${p.toSeq}`, tone: 'muted' }
    case 'session.fork': return { text: '已从此处分叉为新分支', tone: 'muted' }
    case 'session.plan_mode':
      return { text: p.enabled ? '计划模式已开启' : (p.reason === 'approved' ? '计划已批准，已退出计划模式' : '计划模式已关闭'), tone: 'muted' }
    case 'session.config': {
      const parts: string[] = []
      if (p.profileId) parts.push('工作模式已切换')
      if (p.cwd) parts.push('工作目录已更新')
      return parts.length ? { text: parts.join(' · '), tone: 'muted' } : null
    }
    case 'plugin.crash': return { text: `插件「${p.pluginId}」异常退出（第 ${p.restarts} 次重启）`, tone: 'warn' }
    case 'undo.started': return { text: sysText(ev), tone: 'muted' }
    case 'undo.finished': return { text: sysText(ev), tone: 'muted' }
    default: return null
  }
}

function sourceLabel(src: string): string {
  if (src === 'agent-message') return '代理消息'
  if (src === 'subagent-settled') return '子代理结果'
  return src || '消息'
}

// ---------- 活动分组（kimi assistantRenderBlocks） ----------
export function assistantRenderBlocks(blocks: RawBlock[]): RenderBlock[] {
  const rendered: RenderBlock[] = []
  let run: ActivityItem[] = []
  let lastTextIdx = -1
  blocks.forEach((b, i) => { if (b.kind === 'text' && b.text.trim()) lastTextIdx = i })

  const flushRun = () => {
    if (run.length === 1) rendered.push(run[0])
    else if (run.length > 1) rendered.push({ kind: 'activity-run', key: 'ar-' + run[0].key, items: run })
    run = []
  }

  blocks.forEach((b, i) => {
    if (b.kind === 'thinking' || b.kind === 'tool') { run.push(b); return }
    flushRun()
    if (b.kind === 'text') rendered.push({ ...b, final: i === lastTextIdx })
    else rendered.push(b)
  })
  flushRun()
  return rendered
}

// ---------- 回合折叠（kimi splitAssistantFold）：最后一次非空文本之前的过程收起 ----------
export function splitAssistantFold(rendered: RenderBlock[]): { folded: RenderBlock[]; visible: RenderBlock[] } {
  let splitAt = -1
  for (let i = rendered.length - 1; i >= 0; i--) {
    const b = rendered[i]
    if (b.kind === 'text' && b.text.trim().length > 0) { splitAt = i; break }
  }
  if (splitAt === -1) return { folded: rendered, visible: [] }
  return { folded: rendered.slice(0, splitAt), visible: rendered.slice(splitAt) }
}

function finalizeTurn(t: AssistantTurn): AssistantTurn {
  t.rendered = assistantRenderBlocks(t.blocks)
  const f = splitAssistantFold(t.rendered)
  t.folded = f.folded
  t.visible = f.visible
  t.tools = t.blocks.filter((b): b is ToolBlockData => b.kind === 'tool').map(b => b.tool)
  if (t.endedMs !== undefined && t.createdMs) t.durMs = Math.max(0, t.endedMs - t.createdMs)
  t.interrupted = t.stopReason === 'aborted' || t.stopReason === 'interrupted'
  return t
}

// ---------- 从事件流构建回合 ----------
export interface PendingToolCall { callId: string; tool: string; argv?: any }

function parseRawToolArgv(rawArgs: any): any | undefined {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const v = JSON.parse(rawArgs)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v
    } catch { /* 参数 JSON 异常时不带 argv */ }
  }
  return undefined
}

/** 从 llm.response 的 raw 里取出模型声明的工具调用（OpenAI tool_calls / Anthropic tool_use），顺带解析 argv 供未 started 前展示文件名与 diff */
export function respToolCalls(raw: any): PendingToolCall[] {
  if (!raw || typeof raw !== 'object') return []
  const out: PendingToolCall[] = []
  const tcs = raw.tool_calls || raw.function_calls
  if (Array.isArray(tcs)) {
    for (const tc of tcs) {
      const id = String(tc?.id ?? tc?.call_id ?? '')
      const name = tc?.function?.name ?? tc?.name ?? ''
      const argv = parseRawToolArgv(tc?.function?.arguments ?? tc?.arguments)
      if (id) out.push({ callId: id, tool: String(name || ''), ...(argv ? { argv } : {}) })
    }
  } else if (raw.function_call && typeof raw.function_call === 'object') {
    const fc = raw.function_call
    const id = String(fc.id ?? 'fc')
    const argv = parseRawToolArgv(fc.arguments)
    out.push({ callId: id, tool: String(fc.name || ''), ...(argv ? { argv } : {}) })
  }
  const content = raw.content ?? raw.message?.content
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === 'tool_use' || b?.type === 'toolCall') {
        const id = String(b.id ?? '')
        const argv = parseRawToolArgv(b.input)
        if (id && !out.some(o => o.callId === id)) out.push({ callId: id, tool: String(b.name || ''), ...(argv ? { argv } : {}) })
      }
    }
  }
  return out
}

export function buildTurns(evs: any[], running = false, opts: { ordinalBase?: number; initialTs?: number } = {}): TimelineItem[] {
  const items: TimelineItem[] = []
  const state: { cur: AssistantTurn | null } = { cur: null }
  let lastReqTs = 0
  let lastCtxMerge: { block: any; op: string; count: number } | null = null
  const toolByCall = new Map<string, ToolPair>()
  const toolKeyCount = new Map<string, number>()
  // 上下文条目顺序号：ctx.edit 的 anchorSeq 是全局事件序号，直接显示成「第 N 条」会误导
  const msgOrdinal = new Map<number, number>()
  const ordBase = opts.ordinalBase ?? 0

  let lastEvTs = opts.initialTs ?? 0
  const pairsByCall = new Map<string, ToolPair[]>()
  const nextToolKey = (callId: string): string => {
    const n = (toolKeyCount.get(callId) || 0) + 1
    toolKeyCount.set(callId, n)
    return n === 1 ? `tool-${callId}` : `tool-${callId}#${n}`
  }
  const addPair = (t: AssistantTurn, tp: ToolPair) => {
    const arr = pairsByCall.get(tp.callId) || []
    arr.push(tp)
    pairsByCall.set(tp.callId, arr)
    toolByCall.set(tp.callId, tp)
    t.blocks.push({ kind: 'tool', key: nextToolKey(tp.callId), tool: tp })
  }
  /** 最近一个未配对（未 finished / 可选要求已 started）的同 callId 工具块 */
  const lastUnfinished = (callId: string, requireStarted: boolean): ToolPair | null => {
    const arr = pairsByCall.get(callId) || []
    for (let i = arr.length - 1; i >= 0; i--) {
      const p = arr[i]
      if (p.finished) continue
      if (requireStarted && !p.started) continue
      return p
    }
    return null
  }
  // endedMs 只有在该回合真的结束时才写；否则末尾的未结束回合会被误标为已完成，live 永远为 false
  const closeTurn = (endMs?: number) => {
    if (state.cur) {
      if (endMs !== undefined && state.cur.endedMs === undefined) state.cur.endedMs = endMs
      if (state.cur.blocks.length > 0 || state.cur.error) items.push(finalizeTurn(state.cur))
    }
    state.cur = null
    lastReqTs = 0
  }
  const noteMsgSeq = (ev: any) => {
    if (typeof ev?.seq === 'number' && !msgOrdinal.has(ev.seq)) msgOrdinal.set(ev.seq, ordBase + msgOrdinal.size + 1)
  }

  const ensureTurn = (ev: any): AssistantTurn => {
    if (!state.cur) {
      state.cur = {
        kind: 'assistant', key: 'a' + (ev.seq ?? ev.ts), runId: ev.runId ?? null,
        model: ev.payload?.model || '', createdMs: ev.ts || Date.now(), lastSeq: ev.seq || 0,
        blocks: [], rendered: [], folded: [], visible: [], stopReason: '', error: '', interrupted: false,
        usage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 }, tools: [], live: false,
      }
    }
    if (typeof ev.seq === 'number') state.cur.lastSeq = Math.max(state.cur.lastSeq, ev.seq)
    return state.cur
  }

  const pushNotice = (ev: any, label: string, text: string) => {
    if (!text.trim()) return
    if (state.cur) {
      state.cur.blocks.push({ kind: 'notice', key: 'n' + ev.seq, label, text })
      state.cur.lastSeq = Math.max(state.cur.lastSeq, ev.seq || 0)
    } else {
      items.push({ kind: 'cue', key: 'c' + (ev.seq ?? items.length), label, text, ts: ev.ts || 0 })
    }
  }

  // 连续的同类提示合并：同文案去重；连续的 permission.change 只保留最后一条（避免反复切换刷屏）
  const mergeInto = (last: { kind: string; text: string; key: string; tone?: string; source?: string; ts?: number } | undefined, ev: any, text: string, tone: 'muted' | 'warn' | 'error'): boolean => {
    if (last?.kind !== 'divider') return false
    if (last.text === text) return true
    if (ev.t === 'permission.change' && last.source === 'permission.change') {
      last.text = text
      last.tone = tone
      last.key = 'd' + (ev.seq ?? last.key)
      if (typeof last.ts === 'number') last.ts = ev.ts || last.ts
      return true
    }
    return false
  }
  const pushDivider = (ev: any, text: string, tone: 'muted' | 'warn' | 'error') => {
    if (!text) return
    if (state.cur) {
      const last = state.cur.blocks[state.cur.blocks.length - 1]
      if (mergeInto(last as any, ev, text, tone)) return
      state.cur.blocks.push({ kind: 'divider', key: 'd' + ev.seq, text, tone, source: ev.t })
      state.cur.lastSeq = Math.max(state.cur.lastSeq, ev.seq || 0)
    } else {
      const last = items[items.length - 1]
      if (mergeInto(last as any, ev, text, tone)) return
      items.push({ kind: 'divider', key: 'd' + (ev.seq ?? items.length), text, ts: ev.ts || 0, tone, source: ev.t })
    }
  }

  for (const ev of evs) {
    if (typeof ev.ts === 'number') lastEvTs = Math.max(lastEvTs, ev.ts)
    if (ev.t !== 'ctx.edit') lastCtxMerge = null
    switch (ev.t) {
      case 'user.msg': {
        const p = ev.payload || {}
        const src = p.source || 'user'
        noteMsgSeq(ev)
        if (src === 'user') {
          // 新的用户消息确实终结了上一个回合（哪怕服务端还没写 run.finished）
          closeTurn(lastEvTs)
          items.push({
            kind: 'user', key: 'u' + (ev.seq ?? items.length), seq: ev.seq ?? 0, ts: ev.ts || 0,
            text: p.text || '', source: src, from: p.from,
            attachments: Array.isArray(p.attachments) ? p.attachments : [],
            contextRefs: Array.isArray(p.contextRefs) ? p.contextRefs : [],
          })
        } else if (src !== 'system-reminder') {
          pushNotice(ev, sourceLabel(src) + (p.from ? ` · ${p.from}` : ''), p.text || '')
        }
        break
      }
      case 'run.started': {
        if (state.cur && state.cur.blocks.length && state.cur.endedMs !== undefined) closeTurn()
        const t = ensureTurn(ev)
        if (!t.model && ev.payload?.model) t.model = ev.payload.model
        if (!t.runId && ev.runId) t.runId = ev.runId
        break
      }
      case 'llm.request': {
        const t = ensureTurn(ev)
        lastReqTs = ev.ts || 0
        if (!t.model && ev.payload?.model) t.model = ev.payload.model
        break
      }
      case 'llm.response': {
        const t = ensureTurn(ev)
        t.sawResponse = true
        noteMsgSeq(ev)
        if (!t.model && ev.payload?.model) t.model = ev.payload.model
        const raw = ev.payload?.raw
        const reasoning = respReasoning(raw).trim()
        if (reasoning) {
          const dur = lastReqTs && ev.ts > lastReqTs ? ev.ts - lastReqTs : undefined
          t.blocks.push({ kind: 'thinking', key: 'th' + (ev.seq ?? t.blocks.length), text: reasoning, durationMs: dur })
        }
        const text = respText(raw).trim()
        if (text) t.blocks.push({ kind: 'text', key: 'tx' + (ev.seq ?? t.blocks.length), text })
        const u = ev.payload?.usage
        if (u) {
          t.usage.inputTokens += u.inputTokens || 0
          t.usage.outputTokens += u.outputTokens || 0
          t.usage.cacheHitTokens += u.cacheHitTokens || 0
        }
        // 模型已声明但尚未执行的 tool_calls：先建 pending/running 块，等 tool.started 合并同一 callId
        for (const tc of respToolCalls(raw)) {
          if (toolByCall.get(tc.callId) && !lastUnfinished(tc.callId, false)) continue
          const tp: ToolPair = { callId: tc.callId, tool: tc.tool || '工具', started: null, finished: null, ...(tc.argv ? { argv: tc.argv } : {}) }
          addPair(t, tp)
        }
        break
      }
      case 'tool.started': {
        const t = ensureTurn(ev)
        const callId = ev.payload.callId
        const existing = lastUnfinished(callId, false)
        if (existing && !existing.started) {
          existing.started = ev
          if (!existing.tool || existing.tool === '工具') existing.tool = ev.payload.tool || '工具'
          break
        }
        const tp: ToolPair = { callId, tool: ev.payload.tool, started: ev, finished: null }
        addPair(t, tp)
        break
      }
      case 'tool.finished': {
        noteMsgSeq(ev)
        const callId = ev.payload.callId
        let tp = lastUnfinished(callId, true) || lastUnfinished(callId, false)
        if (tp) {
          tp.finished = ev
          if (!tp.started) tp.tool = ev.payload.tool || tp.tool || '工具'
          if (state.cur && state.cur.lastSeq < (ev.seq || 0)) state.cur.lastSeq = ev.seq
          break
        }
        const t = ensureTurn(ev)
        tp = { callId, tool: ev.payload.tool || '工具', started: null, finished: ev }
        addPair(t, tp)
        break
      }
      case 'run.finished': {
        const p = ev.payload || {}
        if (!state.cur) {
          if (p.stopReason === 'error' && p.error) {
            items.push({ kind: 'divider', key: 'd' + (ev.seq ?? items.length), text: `处理失败：${oneLine(p.error, 100)}`, ts: ev.ts || 0, tone: 'error' })
          }
          break
        }
        state.cur.endedMs = ev.ts
        state.cur.stopReason = p.stopReason || 'stop'
        state.cur.error = p.error || ''
        if (p.errorInfo) state.cur.errorInfo = p.errorInfo
        if (ev.seq) state.cur.lastSeq = Math.max(state.cur.lastSeq, ev.seq)
        const hasText = state.cur.blocks.some(b => b.kind === 'text' && b.text.trim())
        if (!hasText && p.finalText && String(p.finalText).trim()) {
          state.cur.blocks.push({ kind: 'text', key: 'tf' + (ev.seq ?? ''), text: String(p.finalText).trim() })
        }
        closeTurn()
        break
      }
      case 'ctx.edit': {
        // 同一批连续相同 op 的 ctx.edit 合并成一条分隔行，避免批量裁切几十条刷屏
        const p = ev.payload || {}
        const op = String(p.op || '')
        if (lastCtxMerge && lastCtxMerge.op === op) {
          lastCtxMerge.count++
          lastCtxMerge.block.text = `已${CTX_OP_LABELS[op] || '调整'}上下文 · 共 ${lastCtxMerge.count} 条`
          break
        }
        const ord = msgOrdinal.get(p.anchorSeq)
        if (op === 'insert') noteMsgSeq(ev)
        const n = noticeText(ev, ord)
        if (n) {
          pushDivider(ev, n.text, n.tone)
          const block = state.cur ? state.cur.blocks[state.cur.blocks.length - 1] : items[items.length - 1]
          lastCtxMerge = block && block.kind === 'divider' ? { block, op, count: 1 } : null
        }
        break
      }
      default: {
        const n = noticeText(ev)
        if (n) pushDivider(ev, n.text, n.tone)
        else if (ev.t === 'approval.decided' || ev.t === 'plan.proposed' || ev.t === 'approval.requested') {
          // 审批类事件不产生分隔行；content 已在审批卡和工具行中体现
        } else if (!HIDDEN_SYS.has(ev.t)) {
          const s = sysText(ev)
          if (s) pushDivider(ev, s, 'muted')
        }
        break
      }
    }
  }
  closeTurn()
  if (running) {
    const last = items[items.length - 1]
    if (last?.kind === 'assistant' && last.endedMs === undefined) last.live = true
  } else {
    // 回合已结束（不在运行）：模型声明但从未 tool.started 的块不要永远挂在“执行中”
    for (const it of items) {
      if (it.kind !== 'assistant') continue
      const keep = it.blocks.filter(b => b.kind !== 'tool' || b.tool.started || b.tool.finished)
      if (keep.length !== it.blocks.length) { it.blocks = keep; finalizeTurn(it) }
    }
  }
  return items
}

// ---------- 活动条带摘要（kimi activitySummary 中文版） ----------
type ClauseKind = 'read' | 'bash' | 'edit' | 'write' | 'grep' | 'glob' | 'web_fetch' | 'plan' | 'other'

function clauseKind(tool: string): ClauseKind {
  switch (tool) {
    case 'present_plan': return 'plan'
    case 'Read': return 'read'
    case 'Bash': return 'bash'
    case 'Edit': case 'MultiEdit': return 'edit'
    case 'Write': return 'write'
    case 'Grep': return 'grep'
    case 'Glob': return 'glob'
    case 'web_fetch': return 'web_fetch'
    default: return 'other'
  }
}

function doneText(kind: ClauseKind, count: number): string {
  switch (kind) {
    case 'read': return `读取了 ${count} 个文件`
    case 'bash': return `运行了 ${count} 条命令`
    case 'edit': return `编辑了 ${count} 处`
    case 'write': return `写入了 ${count} 个文件`
    case 'grep': return `搜索了 ${count} 次`
    case 'glob': return `查找了 ${count} 次文件`
    case 'web_fetch': return `抓取了 ${count} 个页面`
    case 'plan': return `呈递了 ${count} 次执行计划`
    default: return `执行了 ${count} 次操作`
  }
}

export interface SummaryFragment { text: string; tone: 'normal' | 'faint' | 'error' | 'live' }

export function toolDoingText(tool: string, argv: any): string {
  const a = argv || {}
  const subj = baseName(filePathOf(a))
  switch (clauseKind(tool)) {
    case 'read': return subj ? `正在读取 ${subj}` : '正在读取…'
    case 'bash': return '正在运行命令'
    case 'edit': return subj ? `正在编辑 ${subj}` : '正在编辑…'
    case 'write': return subj ? `正在写入 ${subj}` : '正在写入…'
    case 'grep': return a.pattern ? `正在搜索 ${oneLine(String(a.pattern), 32)}` : '正在搜索…'
    case 'glob': return a.pattern ? `正在匹配 ${oneLine(String(a.pattern), 32)}` : '正在匹配…'
    case 'web_fetch': return argSummary('web_fetch', a) ? `正在抓取 ${argSummary('web_fetch', a)}` : '正在抓取…'
    case 'plan': return '正在呈递执行计划'
    default: return tool ? `正在调用 ${toolLabel(tool)}` : '正在执行…'
  }
}

export function summarizeRun(items: ActivityItem[], opts: { live?: boolean; durationMs?: number } = {}): SummaryFragment[] {
  const current = opts.live ? findCurrentItem(items) : null
  const rest = current ? items.filter(i => i !== current && !(i.kind === 'tool' && toolRunning(i.tool))) : items
  const order: ClauseKind[] = []
  const acc = new Map<ClauseKind, { count: number; errors: number }>()
  for (const it of rest) {
    if (it.kind !== 'tool') continue
    const k = clauseKind(it.tool.tool)
    let a = acc.get(k)
    if (!a) { a = { count: 0, errors: 0 }; acc.set(k, a); order.push(k) }
    a.count++
    if (it.tool.finished && it.tool.finished.payload?.outcome !== 'ok') a.errors++
  }
  const out: SummaryFragment[] = []
  const pushSep = () => { if (out.length) out.push({ text: ' · ', tone: 'faint' }) }

  if (current) {
    let text = '正在思考…'
    if (current.kind === 'tool') text = toolDoingText(current.tool.tool, current.tool.started?.payload?.argv ?? current.tool.argv)
    pushSep(); out.push({ text, tone: 'live' })
  }
  for (const k of order) {
    const a = acc.get(k)!
    pushSep()
    out.push({ text: doneText(k, a.count), tone: opts.live ? 'faint' : 'normal' })
    if (a.errors > 0) out.push({ text: `（${a.errors} 失败）`, tone: 'error' })
  }
  if (opts.live && !current) {
    const last = items[items.length - 1]
    if (last?.kind === 'thinking') { pushSep(); out.push({ text: '正在思考…', tone: 'live' }) }
    else { pushSep(); out.push({ text: '正在处理…', tone: 'live' }) }
  }
  if (!opts.live && order.length === 0) {
    const thinkN = items.filter(i => i.kind === 'thinking').length
    pushSep()
    out.push({ text: thinkN > 0 ? '思考过程' : '工作过程', tone: 'normal' })
  }
  if (opts.durationMs !== undefined) {
    const d = formatWorkDuration(opts.durationMs)
    if (d) { pushSep(); out.push({ text: d, tone: 'faint' }) }
  }
  return out
}

function toolRunning(t: ToolPair): boolean { return !t.finished }

function findCurrentItem(items: ActivityItem[]): ActivityItem | null {
  const last = items[items.length - 1]
  if (last?.kind === 'thinking') return last
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'tool' && toolRunning(it.tool)) return it
  }
  return last || null
}

export { translateGateReason }
