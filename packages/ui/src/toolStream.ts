// 流式工具调用的容错解析、工具类型预测、增量行级 diff 统计与 token 速率估算（纯函数，便于 bun test）
import { argSummary, baseName, countLines, toolIcon, toolLabel, TOOL_LABELS } from './toolsMeta'

export const DEFAULT_KNOWN_TOOLS: readonly string[] = Object.keys(TOOL_LABELS)

export interface ToolTokenSample { t: number; tok: number }

export interface LiveToolSlot {
  index: number      // 本次响应内工具槽位序号（0 起；无 toolIndex 的旧流使用未占用的最小序号）
  legacyKey?: string // 仅当后端未提供 toolIndex 时用于按 callId 归并
  callId: string
  rawName: string    // 后端累计的函数名（可能仍是分片前缀）
  args: string       // 已累积的参数 JSON 字符串（可能未闭合）
  estTokens: number  // 参数 token 估算累计值（浮点累加避免小分片向上取整放大）
  firstAt: number    // 首个参数/文本分片到达时间（ms）
  lastAt: number     // 最近参数分片到达时间（ms）
  samples: ToolTokenSample[]
}

export interface LiveToolDeltaInput {
  text?: string
  callId?: string
  toolIndex?: number
  toolName?: string
}

/** 与 core/render.ts 一致的粗 token 权重：ASCII 0.25、非 ASCII 1 */
export function estimateDeltaTokens(text: string): number {
  let n = 0
  const s = String(text ?? '')
  for (let i = 0; i < s.length; i++) n += s.charCodeAt(i) < 128 ? 0.25 : 1
  return n
}

export function createLiveToolSlot(index: number, now: number, callId = '', rawName = ''): LiveToolSlot {
  return { index, callId, rawName, args: '', estTokens: 0, firstAt: now, lastAt: now, samples: [] }
}

/** 把一条流式 delta 归并进槽位列表（原地修改并返回同一数组；按 toolIndex 为主键，兼容无 toolIndex 时按 callId） */
export function applyToolSlotDelta(slots: LiveToolSlot[], d: LiveToolDeltaInput, now: number): LiveToolSlot[] {
  let slot: LiveToolSlot | undefined
  if (typeof d.toolIndex === 'number' && Number.isFinite(d.toolIndex) && d.toolIndex >= 0) {
    slot = slots.find((s) => s.index === d.toolIndex)
    if (!slot) {
      slot = createLiveToolSlot(Math.floor(d.toolIndex), now, d.callId || '', d.toolName || '')
      slots.push(slot)
    }
  } else {
    const key = d.callId || '_'
    slot = slots.find((s) => s.legacyKey === key)
    if (!slot) {
      let idx = 0
      while (slots.some((s) => s.index === idx)) idx++
      slot = { ...createLiveToolSlot(idx, now, key, d.toolName || ''), legacyKey: key }
      slots.push(slot)
    }
  }

  if (d.callId && slot.legacyKey === undefined && !slot.callId) slot.callId = d.callId
  if (d.toolName) slot.rawName = d.toolName

  const text = d.text || ''
  if (text) {
    slot.args += text
    slot.estTokens += estimateDeltaTokens(text)
    slot.lastAt = now
    if (!slot.firstAt) slot.firstAt = now
    slot.samples.push({ t: now, tok: slot.estTokens })
    // 只保留最近 4 秒的采样点（至少保留 1 个锚点）
    while (slot.samples.length > 1 && slot.samples[0].t < now - 4000) slot.samples.shift()
  } else if (!slot.lastAt) {
    slot.lastAt = now
  }
  return slots
}

/** 在相邻采样点间线性插值 t 时刻对应的累计 token 数（采样点外取端点值） */
function tokensAt(samples: ToolTokenSample[], t: number): number {
  if (!samples.length) return 0
  if (t <= samples[0].t) return samples[0].tok
  const last = samples[samples.length - 1]
  if (t >= last.t) return last.tok
  for (let i = 1; i < samples.length; i++) {
    const b = samples[i]
    if (b.t >= t) {
      const a = samples[i - 1]
      const span = b.t - a.t
      return span > 0 ? a.tok + (b.tok - a.tok) * ((t - a.t) / span) : b.tok
    }
  }
  return last.tok
}

/**
 * 估算当前 token/s：2s 滑动窗口内对起点插值、终点取最后样本（避免样本滑出窗口时速率跳变）；
 * 停顿超过 0.3s 开始平滑衰减，2.1s 无新 token 降为 0。
 */
export function tokenRatePerSec(slot: Pick<LiveToolSlot, 'estTokens' | 'firstAt' | 'lastAt' | 'samples'>, now: number, windowMs = 2000): number {
  const samples = slot.samples
  if (slot.estTokens <= 0 || !samples.length) return 0
  const cutoff = now - windowMs
  const firstS = samples[0]
  const lastS = samples[samples.length - 1]
  const startT = Math.max(cutoff, firstS.t)
  const endT = Math.max(startT, Math.min(now, lastS.t))
  const dt = (endT - startT) / 1000
  let rate: number
  if (dt >= 0.05) {
    const startTok = tokensAt(samples, startT)
    rate = (lastS.tok - startTok) / dt
  } else {
    const elapsed = Math.max(0.08, (now - firstS.t) / 1000)
    rate = lastS.tok / elapsed
  }
  const idleMs = Math.max(0, now - lastS.t)
  if (idleMs > 300) rate *= Math.max(0, 1 - (idleMs - 300) / 1800)
  return Math.max(0, rate)
}

// ---------- 容错流式 JSON 词法扫描（不依赖 JSON.parse 闭合，正确处理转义与字符串内括号/假键名） ----------
interface StrToken { value: string; end: number; closed: boolean }

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t'
}

function skipWs(s: string, i: number): number {
  while (i < s.length && isWs(s[i])) i++
  return i
}

function isHex4(h: string): boolean {
  return h.length === 4 && /^[0-9a-fA-F]{4}$/.test(h)
}

/** 从 quoteIdx（必须是 `"`）读取 JSON 字符串，允许未闭合；末尾不完整转义/半 `\uXXXX` 安全丢弃（按片段切片拼接，避免逐字拼接大字符串） */
function readStringToken(s: string, quoteIdx: number): StrToken {
  const parts: string[] = []
  let segStart = quoteIdx + 1
  let i = quoteIdx + 1
  while (i < s.length) {
    const ch = s[i]
    if (ch === '"') {
      parts.push(s.slice(segStart, i))
      return { value: parts.join(''), end: i + 1, closed: true }
    }
    if (ch === '\\') {
      parts.push(s.slice(segStart, i))
      if (i + 1 >= s.length) return { value: parts.join(''), end: s.length, closed: false }
      const esc = s[i + 1]
      switch (esc) {
        case 'n': parts.push('\n'); i += 2; break
        case 'r': parts.push('\r'); i += 2; break
        case 't': parts.push('\t'); i += 2; break
        case 'b': parts.push('\b'); i += 2; break
        case 'f': parts.push('\f'); i += 2; break
        case '"': parts.push('"'); i += 2; break
        case '\\': parts.push('\\'); i += 2; break
        case '/': parts.push('/'); i += 2; break
        case 'u': {
          const hex = s.slice(i + 2, i + 6)
          if (!isHex4(hex)) return { value: parts.join(''), end: s.length, closed: false }
          parts.push(String.fromCharCode(parseInt(hex, 16)))
          i += 6
          break
        }
        default: parts.push(esc); i += 2; break
      }
      segStart = i
      continue
    }
    i++
  }
  parts.push(s.slice(segStart))
  return { value: parts.join(''), end: s.length, closed: false }
}

/** 跳过从 startIdx 开始的任意 JSON 值（字符串/对象/数组/原始值），允许未闭合 */
function skipJsonValue(s: string, startIdx: number): number {
  let i = skipWs(s, startIdx)
  if (i >= s.length) return s.length
  const ch = s[i]
  if (ch === '"') return readStringToken(s, i).end
  if (ch === '{' || ch === '[') {
    let depth = 0
    while (i < s.length) {
      const c = s[i]
      if (c === '"') {
        const t = readStringToken(s, i)
        i = t.end
        if (!t.closed) return s.length
        continue
      }
      if (c === '{' || c === '[') depth++
      else if (c === '}' || c === ']') {
        depth--
        if (depth <= 0) return i + 1
      }
      i++
    }
    return s.length
  }
  // primitive：到分隔符或空白为止
  while (i < s.length) {
    const c = s[i]
    if (c === ',' || c === '}' || c === ']' || isWs(c)) break
    i++
  }
  return i
}

export interface ObjectScanResult {
  values: Record<string, string>     // 目标字符串键的（可能未闭合）解码值
  valuePos: Record<string, number>   // 每个顶层键的 value 起始下标
  keys: string[]                     // 已读到 key 名的顶层键（含 value 尚未到达的键）
  partialKey: string                 // 若 EOF 落在 key 字符串中途，记录该不完整 key 前缀
  end: number
  closed: boolean
}

/** 扫描 s[startIdx] 处的 JSON 对象（startIdx 指向 `{`） */
export function scanObjectAt(s: string, startIdx: number, wantedStrings?: ReadonlySet<string>): ObjectScanResult {
  const values: Record<string, string> = {}
  const valuePos: Record<string, number> = {}
  const keys: string[] = []
  let partialKey = ''
  let i = skipWs(s, startIdx)
  if (s[i] !== '{') return { values, valuePos, keys, partialKey, end: i, closed: false }
  i++
  while (i < s.length) {
    i = skipWs(s, i)
    if (i >= s.length) break
    if (s[i] === '}') return { values, valuePos, keys, partialKey, end: i + 1, closed: true }
    if (s[i] === ',') { i++; continue }
    if (s[i] !== '"') {
      // 非字符串 key（异常输入）→ 跳过该 value 防死循环
      const colon = s.indexOf(':', i)
      if (colon < 0) return { values, valuePos, keys, partialKey, end: s.length, closed: false }
      i = skipJsonValue(s, colon + 1)
      continue
    }
    const kt = readStringToken(s, i)
    i = kt.end
    i = skipWs(s, i)
    if (i >= s.length || s[i] !== ':') {
      if (!kt.closed && kt.value) partialKey = kt.value
      break
    }
    const key = kt.value
    if (!keys.includes(key)) keys.push(key)
    i = skipWs(s, i + 1)
    valuePos[key] = i
    if (i >= s.length) break
    if (s[i] === '"') {
      const vt = readStringToken(s, i)
      if (wantedStrings && wantedStrings.has(key)) values[key] = vt.value
      i = vt.end
      if (!vt.closed) break
    } else {
      i = skipJsonValue(s, i)
    }
  }
  return { values, valuePos, keys, partialKey, end: s.length, closed: false }
}

const EDIT_STR_KEYS = new Set(['file_path', 'old_string', 'new_string'])
const MULTI_STR_KEYS = new Set(['file_path', 'old_string', 'new_string'])
const WRITE_STR_KEYS = new Set(['file_path', 'content'])

export function extractEditFields(argsText: string): { file_path: string; old_string: string; new_string: string } {
  const s = argsText || ''
  const r = scanObjectAt(s, 0, EDIT_STR_KEYS)
  return { file_path: r.values.file_path ?? '', old_string: r.values.old_string ?? '', new_string: r.values.new_string ?? '' }
}

export function extractMultiEditFields(argsText: string): { file_path: string; edits: Array<{ old_string: string; new_string: string }> } {
  const s = argsText || ''
  const root = scanObjectAt(s, 0, MULTI_STR_KEYS)
  const file_path = root.values.file_path ?? ''
  const edits: Array<{ old_string: string; new_string: string }> = []
  const ep = root.valuePos.edits
  if (ep === undefined) return { file_path, edits }
  let i = skipWs(s, ep)
  if (s[i] !== '[') return { file_path, edits }
  i++
  while (i < s.length) {
    i = skipWs(s, i)
    if (i >= s.length || s[i] === ']') break
    if (s[i] === ',') { i++; continue }
    if (s[i] === '{') {
      const sub = scanObjectAt(s, i, MULTI_STR_KEYS)
      if (sub.keys.length > 0 || sub.partialKey) {
        edits.push({ old_string: sub.values.old_string ?? '', new_string: sub.values.new_string ?? '' })
      }
      i = sub.end
      if (!sub.closed) break
    } else {
      i = skipJsonValue(s, i)
    }
  }
  return { file_path, edits }
}

export function extractWriteFields(argsText: string): { file_path: string; content: string } {
  const r = scanObjectAt(argsText || '', 0, WRITE_STR_KEYS)
  return { file_path: r.values.file_path ?? '', content: r.values.content ?? '' }
}

const SUMMARY_STR_KEYS: Record<string, readonly string[]> = {
  Bash: ['command'],
  Grep: ['pattern', 'path'],
  Glob: ['pattern'],
  Read: ['file_path', 'path'],
  Delete: ['file_path'],
  Move: ['source', 'destination'],
  web_fetch: ['url'],
  subagent: ['description', 'prompt'],
  send_message: ['agent_id', 'message'],
  agent_output: ['agent_id'],
  agent_control: ['action', 'agent_id'],
  job_output: ['job_id'],
  job_kill: ['job_id'],
  skill: ['name'],
  git: ['op'],
  expand: ['ref'],
}

/** 提取当前工具用于摘要展示的已知字符串参数子集（供 argSummary 复用） */
export function extractSummaryArgs(tool: string, argsText: string): Record<string, string> {
  const list = SUMMARY_STR_KEYS[tool]
  if (!list) return {}
  const r = scanObjectAt(argsText || '', 0, new Set(list))
  return r.values
}

/** 基于不完整工具名前缀 + 已出现的参数键预测工具名（高置信才返回，猜不准返回空串走通用「工具」） */
export function predictToolName(rawName: string, argsText: string, knownNames: readonly string[] = DEFAULT_KNOWN_TOOLS): string {
  const raw = String(rawName || '').trim()
  const args = argsText || ''
  if (raw) {
    if (knownNames.includes(raw)) return raw
    if (raw.startsWith('mcp_') && args.trim()) return raw
    const candidates = knownNames.filter((n) => n.startsWith(raw))
    if (candidates.length === 1) return candidates[0]
    if (args.trim()) return raw // 参数已到达而名字仍非内置前缀：通常为 MCP/自定义工具全名
    if (candidates.length > 1) return '' // 如 "agent_" 同时匹配 agent_output/agent_control，暂不盲猜
    return raw
  }

  if (!args.trim()) return ''
  const scan = scanObjectAt(args, 0)
  const K = new Set(scan.keys)
  const pk = scan.partialKey
  const hasKey = (k: string) => K.has(k) || (pk.length >= 3 && k.startsWith(pk))
  const has = (k: string) => K.has(k)

  // TodoWrite：顶层 action + todos/edits/indices 等（与 MultiEdit 的 edits 区分）
  if (has('todos') || (has('action') && (has('edits') || has('indices') || has('index') || has('append') || has('remove')))) return 'TodoWrite'
  if ((has('file_path') || hasKey('file_path')) && (has('edits') || hasKey('edits'))) {
    // 若参数已出现 old_string/new_string（或 edits 键本身）→ 高置信 MultiEdit
    if (has('edits') || args.includes('"old_string"')) return 'MultiEdit'
  }
  if (has('old_string') || has('new_string') || hasKey('old_string') || hasKey('new_string')) {
    return has('edits') ? 'MultiEdit' : 'Edit'
  }
  if ((has('content') || hasKey('content')) && (has('file_path') || hasKey('file_path'))) return 'Write'
  if (has('command') || hasKey('command')) return 'Bash'
  if (has('pattern')) {
    if (has('output_mode') || has('-i') || has('type') || has('glob')) return 'Grep'
    if (has('limit')) return 'Glob'
    return ''
  }
  if (has('url') || hasKey('url')) return 'web_fetch'
  if (has('questions')) return 'ask_user_question'
  if (has('plan')) return 'present_plan'
  if (has('description') && (has('prompt') || hasKey('prompt'))) return 'subagent'
  if (has('ref') && (has('char_offset') || has('offset') || hasKey('char_offset') || hasKey('char_limit'))) return 'expand'
  return ''
}

// ---------- O(n) 行级 diff 统计（首尾公共行裁剪 + 行频次 multiset，适合高频流式刷新） ----------
function splitNonEmptyTail(s: string): string[] {
  if (!s) return []
  return s.replace(/\n$/, '').split('\n')
}

export function streamingDiffStats(oldText: string, newText: string): { added: number; removed: number } {
  const a = splitNonEmptyTail(oldText ?? '')
  const b = splitNonEmptyTail(newText ?? '')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let aEnd = a.length; let bEnd = b.length
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd-- }

  const counts = new Map<string, number>()
  for (let i = start; i < aEnd; i++) {
    const line = a[i]
    counts.set(line, (counts.get(line) || 0) + 1)
  }
  let added = 0
  for (let i = start; i < bEnd; i++) {
    const line = b[i]
    const c = counts.get(line) || 0
    if (c > 0) counts.set(line, c - 1)
    else added++
  }
  let removed = 0
  for (const c of counts.values()) removed += c
  return { added, removed }
}

export interface LiveToolView {
  key: string
  index: number
  name: string
  label: string
  icon: string
  filePath: string
  fileName: string
  summary: string
  speedText: string
  isDiff: boolean
  isWrite: boolean
  added: number
  removed: number
  lines: number
  editsCount: number
}

function isArgsJsonComplete(args: string): boolean {
  let i = 0
  while (i < args.length && isWs(args[i])) i++
  if (i >= args.length || args[i] !== '{') return false
  return scanObjectAt(args, i).closed
}

/** 槽位 → 实时展示视图模型（文件名 / 速度 t/s / +a −d 等全部在纯函数算好） */
export function buildLiveToolView(slot: LiveToolSlot, now: number, knownNames?: readonly string[]): LiveToolView {
  const name = predictToolName(slot.rawName, slot.args, knownNames)
  const speed = tokenRatePerSec(slot, now)
  // 速度仅在编辑文件工具显示；参数 JSON 流完成（闭合）或速度归零时立即隐藏，不残留 0t/s
  const isFileEdit = name === 'Edit' || name === 'MultiEdit' || name === 'Write'
  const showSpeed = isFileEdit
    && !isArgsJsonComplete(slot.args)
    && slot.estTokens >= 4 && now - slot.firstAt >= 80
    && speed >= 0.5
  const speedText = showSpeed ? `${Math.round(speed)}t/s` : ''

  const view: LiveToolView = {
    key: `live-tool-${slot.index}`,
    index: slot.index,
    name,
    label: toolLabel(name),
    icon: toolIcon(name),
    filePath: '',
    fileName: '',
    summary: '',
    speedText,
    isDiff: false,
    isWrite: false,
    added: 0,
    removed: 0,
    lines: 0,
    editsCount: 0,
  }

  if (name === 'Edit') {
    const f = extractEditFields(slot.args)
    view.filePath = f.file_path
    view.fileName = baseName(f.file_path)
    view.isDiff = true
    const st = streamingDiffStats(f.old_string, f.new_string)
    view.added = st.added
    view.removed = st.removed
    return view
  }
  if (name === 'MultiEdit') {
    const m = extractMultiEditFields(slot.args)
    view.filePath = m.file_path
    view.fileName = baseName(m.file_path)
    view.isDiff = true
    view.editsCount = m.edits.length
    for (const e of m.edits) {
      const st = streamingDiffStats(e.old_string, e.new_string)
      view.added += st.added
      view.removed += st.removed
    }
    return view
  }
  if (name === 'Write') {
    const w = extractWriteFields(slot.args)
    view.filePath = w.file_path
    view.fileName = baseName(w.file_path)
    view.isWrite = true
    view.lines = countLines(w.content)
    view.added = w.content ? view.lines : 0
    return view
  }
  if (name === 'Read' || name === 'Delete') {
    const p = extractSummaryArgs(name, slot.args)
    const fp = String(p.file_path || p.path || '')
    view.filePath = fp
    view.fileName = baseName(fp)
    return view
  }
  const partial = extractSummaryArgs(name, slot.args)
  view.summary = name ? argSummary(name, partial) : ''
  return view
}
