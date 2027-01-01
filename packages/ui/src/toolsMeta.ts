// 工具展示元数据与纯函数：动词、图标、摘要、结果 chip、本地行级 diff、Read 行解析
import { isBlob, isImageResult, oneLine } from './utils'

export interface ToolPair { callId: string; tool: string; started: any | null; finished: any | null; argv?: any }

export type ToolStatus = 'running' | 'ok' | 'error' | 'cancelled'

export function toolStatus(t: ToolPair): ToolStatus {
  if (!t.finished) return 'running'
  const o = t.finished.payload?.outcome
  if (o === 'ok') return 'ok'
  if (o === 'aborted') return 'cancelled'
  return 'error'
}

export const TOOL_LABELS: Record<string, string> = {
  Read: '读取', Edit: '编辑', MultiEdit: '编辑', Write: '写入', Delete: '删除', Move: '移动',
  Glob: '查找', Grep: '搜索', Bash: '运行', git: 'Git', TodoWrite: '待办',
  expand: '展开', subagent: '子代理', send_message: '发消息', list_agents: '代理列表',
  agent_output: '代理进度', agent_control: '代理控制',
  job_output: '任务输出', job_kill: '终止任务', web_fetch: '抓取', skill: '技能',
  present_plan: '呈递计划', ask_user_question: '提问', request_permission: '申请权限',
}

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] || tool || '工具'
}

export function toolIcon(tool: string): string {
  switch (tool) {
    case 'Read': return 'file-text'
    case 'Bash': case 'job_output': return 'terminal'
    case 'Edit': case 'MultiEdit': return 'pencil'
    case 'Write': return 'file-plus'
    case 'Delete': return 'trash'
    case 'Move': return 'arrow-right-left'
    case 'Glob': return 'glob'
    case 'Grep': return 'search'
    case 'git': return 'git-branch'
    case 'TodoWrite': return 'check-list'
    case 'expand': return 'expand'
    case 'subagent': return 'sparkles'
    case 'send_message': return 'message'
    case 'list_agents': return 'users'
    case 'agent_output': return 'activity'
    case 'agent_control': return 'sliders'
    case 'job_kill': return 'power'
    case 'web_fetch': return 'globe'
    case 'skill': return 'file-text'
    case 'present_plan': return 'layers'
    case 'ask_user_question': return 'message'
    case 'request_permission': return 'shield-check'
    default: return 'tool'
  }
}

export function baseName(p: string): string {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  return i >= 0 ? (s.slice(i + 1) || s) : s
}

export function dirName(p: string): string {
  const s = String(p || '').replace(/\\/g, '/')
  const i = s.lastIndexOf('/')
  return i >= 0 ? s.slice(0, i + 1) : ''
}

export function filePathOf(a: any): string {
  return String(a?.file_path ?? a?.path ?? '')
}

export function countLines(s: string): number {
  if (!s) return 0
  return s.replace(/\n$/, '').split('\n').length
}

/** git 完整参数摘要：op + remote/ref/name/amend/staged/create/all/limit/message/paths */
export function gitArgsSummary(argv: any): string {
  const a = argv || {}
  const parts: string[] = [String(a.op ?? '')]
  if (a.remote) parts.push(`remote=${a.remote}`)
  if (a.ref) parts.push(`ref=${a.ref}`)
  if (a.name) parts.push(`name=${a.name}`)
  if (a.amend) parts.push('--amend')
  if (a.staged) parts.push('--staged')
  if (a.create) parts.push('--create')
  if (a.all) parts.push('--all')
  if (a.limit != null) parts.push(`limit=${a.limit}`)
  if (a.message) parts.push(`msg=${oneLine(a.message, 40)}`)
  for (const p of a.paths || []) parts.push(String(p))
  return parts.filter(Boolean).join(' ')
}

/** 审批卡展示的 git 关键开关（push remote/ref、commit amend、staged 等） */
export function gitKeyFlags(argv: any): string[] {
  const a = argv || {}
  const out: string[] = []
  if (a.op === 'push') {
    out.push(`remote=${a.remote ?? 'origin'}`)
    out.push(`ref=${a.ref ?? '当前分支'}`)
  }
  if (a.ref && a.op !== 'push') out.push(`ref=${a.ref}`)
  if (a.name) out.push(`name=${a.name}`)
  if (a.amend) out.push('--amend（改写历史）')
  if (a.staged) out.push('--staged')
  if (a.create) out.push('--create')
  if (a.all) out.push('--all')
  if (Array.isArray(a.paths) && a.paths.length) out.push(`${a.paths.length} 个路径`)
  return out
}

export function argSummary(tool: string, argv: any): string {
  const a = argv || {}
  switch (tool) {
    case 'Read': case 'Edit': case 'Write': case 'Delete': return filePathOf(a)
    case 'Move': return `${a.source ?? ''} → ${a.destination ?? ''}`
    case 'Glob': return a.pattern ?? ''
    case 'Grep': return String(a.pattern ?? '') + (a.path ? ` · ${a.path}` : '')
    case 'Bash': return oneLine(a.command ?? '', 120)
    case 'git': return gitArgsSummary(a)
    case 'TodoWrite': {
      const act = a.action ?? 'set'
      if (act === 'revise') {
        const parts: string[] = []
        if (a.edits?.length) parts.push(`改 ${a.edits.length} 项`)
        if (a.remove?.length) parts.push(`删 ${a.remove.length} 项`)
        if (a.append?.length) parts.push(`增 ${a.append.length} 项`)
        return parts.length ? `修正列表（${parts.join('，')}）` : '修正列表'
      }
      const idxs = [...(a.index != null ? [a.index] : []), ...(Array.isArray(a.indices) ? a.indices : [])]
      if (act === 'start') return `开始第 ${idxs.length ? idxs.join('、') : '?'} 项`
      if (act === 'complete') return `完成第 ${idxs.length ? idxs.join('、') : '?'} 项`
      const list = Array.isArray(a.todos) ? a.todos : []
      const cur = list.find((t: any) => t.status === 'in_progress')
      return cur?.content ? oneLine(cur.content, 60) : `更新列表（${list.length} 项）`
    }
    case 'expand': return String(a.ref ?? '') + (a.offset != null ? ` @${a.offset}` : '')
    case 'subagent': return oneLine(a.description ?? a.prompt ?? '', 60)
    case 'send_message': return `→ ${a.agent_id ?? a.to ?? ''}：${oneLine(a.message ?? a.text ?? '', 40)}`
    case 'list_agents': return a.scope ?? 'children'
    case 'agent_output': return `${a.agent_id ?? ''}${a.wait ? ' · 等待完成' : ''}`
    case 'agent_control': return `${a.action === 'retire' ? '退役' : '中断'} ${a.agent_id ?? ''}`
    case 'MultiEdit': return `${filePathOf(a)} · ${a.edits?.length ?? 0} 处`
    case 'job_output': return String(a.job_id ?? '') + (a.offset != null ? ` @${a.offset}` : '')
    case 'job_kill': return String(a.job_id ?? '')
    case 'skill': return String(a.name ?? '')
    case 'present_plan': return oneLine(a.plan ?? '', 100)
    case 'request_permission': return ({ readonly: '只读', workspace: '工作区', full: '完全权限', managed: '托管权限' } as Record<string, string>)[String(a.mode)] || String(a.mode ?? '')
    case 'ask_user_question': {
      const qs = Array.isArray(a.questions) ? a.questions : []
      return qs.length ? oneLine(qs[0]?.question || `${qs.length} 个问题`, 80) : ''
    }
    case 'web_fetch': {
      const u = String(a.url ?? '')
      try { const url = new URL(u); return url.host + (url.pathname !== '/' ? url.pathname : '') } catch { return oneLine(u, 60) }
    }
    default: {
      const s = JSON.stringify(a ?? {})
      return s && s !== '{}' ? oneLine(s, 80) : ''
    }
  }
}

export function toolResultText(t: ToolPair, loadedBlob?: string): string {
  const r = t.finished?.payload?.result
  if (r == null) return ''
  if (typeof r === 'string') return r
  if (isImageResult(r)) return `${r.path || ''} · ${r.mediaType || ''}`
  if (isBlob(r)) return loadedBlob ?? r.preview ?? ''
  if (typeof r === 'object' && typeof r.content === 'string') return r.content
  return String(r)
}

export function toolImage(t: ToolPair): any | null {
  const r = t.finished?.payload?.result
  return isImageResult(r) ? r : null
}

export function toolBlobRef(t: ToolPair): string {
  const r = t.finished?.payload?.result
  return isBlob(r) ? r.blobRef : ''
}

export function toolErrorText(t: ToolPair): string {
  return t.finished?.payload?.error || ''
}

export function canToolDiff(tool: string): boolean {
  return tool === 'Edit' || tool === 'MultiEdit' || tool === 'Write' || tool === 'Delete' || tool === 'Move'
}

// ---------- 本地行级 diff（LCS，大文件回退整段替换） ----------
export interface DiffRow {
  type: 'add' | 'del' | 'context' | 'hunk' | 'meta'
  text: string
  oldNo?: number
  newNo?: number
}

function lcsOps(a: string[], b: string[]): Array<{ t: 'same' | 'del' | 'add'; line: string }> {
  const n = a.length; const m = b.length
  if (n * m > 250_000) {
    return [...a.map(line => ({ t: 'del' as const, line })), ...b.map(line => ({ t: 'add' as const, line }))]
  }
  const width = m + 1
  const dp = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] = a[i] === b[j] ? dp[(i + 1) * width + j + 1] + 1 : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1])
    }
  }
  const ops: Array<{ t: 'same' | 'del' | 'add'; line: string }> = []
  let i = 0; let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: 'same', line: a[i] }); i++; j++ }
    else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) { ops.push({ t: 'del', line: a[i] }); i++ }
    else { ops.push({ t: 'add', line: b[j] }); j++ }
  }
  while (i < n) ops.push({ t: 'del', line: a[i++] })
  while (j < m) ops.push({ t: 'add', line: b[j++] })
  return ops
}

function splitLines(s: string): string[] {
  if (!s) return []
  return s.replace(/\n$/, '').split('\n')
}

export function localDiffRows(oldText: string, newText: string, context = 3): DiffRow[] {
  const ops = lcsOps(splitLines(oldText), splitLines(newText))
  const keep = new Uint8Array(ops.length)
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].t === 'same') continue
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = 1
  }
  if (!ops.some(o => o.t !== 'same')) return []
  const firstKept = keep.indexOf(1)
  let lastNonKept = -1
  for (let i = ops.length - 1; i >= 0; i--) { if (keep[i]) { lastNonKept = i; break } }
  const out: DiffRow[] = []
  if (firstKept > 0) out.push({ type: 'hunk', text: '···' })
  let oldNo = 1; let newNo = 1; let lastKept = -1
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (!keep[i]) {
      if (op.t !== 'add') oldNo++
      if (op.t !== 'del') newNo++
      continue
    }
    if (lastKept >= 0 && i - lastKept > 1) out.push({ type: 'hunk', text: '···' })
    lastKept = i
    if (op.t === 'same') { out.push({ type: 'context', text: op.line, oldNo: oldNo++, newNo: newNo++ }) }
    else if (op.t === 'del') { out.push({ type: 'del', text: op.line, oldNo: oldNo++ }) }
    else { out.push({ type: 'add', text: op.line, newNo: newNo++ }) }
  }
  if (lastNonKept >= 0 && lastNonKept < ops.length - 1) out.push({ type: 'hunk', text: '···' })
  return out
}

export function parseUnifiedDiff(text: string, opts?: { withFileHeaders?: boolean }): DiffRow[] {
  const out: DiffRow[] = []
  for (const raw of String(text || '').split('\n')) {
    if (!raw) continue
    if (raw.startsWith('diff --git')) {
      if (opts?.withFileHeaders) out.push({ type: 'meta', text: raw })
      continue
    }
    if (raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('new file') || raw.startsWith('deleted file') || raw.startsWith('rename ') || raw.startsWith('similarity ') || raw.startsWith('Binary ')) continue
    if (raw.startsWith('@@')) out.push({ type: 'hunk', text: raw })
    else if (raw.startsWith('+')) out.push({ type: 'add', text: raw.slice(1) })
    else if (raw.startsWith('-')) out.push({ type: 'del', text: raw.slice(1) })
    else if (raw.startsWith('\\')) continue
    else out.push({ type: 'context', text: raw.startsWith(' ') ? raw.slice(1) : raw })
  }
  return out
}

export function diffRowsStats(rows: DiffRow[]): { added: number; removed: number } {
  let added = 0; let removed = 0
  for (const r of rows) {
    if (r.type === 'add') added++
    else if (r.type === 'del') removed++
  }
  return { added, removed }
}

export function previewRows(it: any): DiffRow[] {
  const a = it?.argv || {}
  if (typeof it?.preview === 'string' && it.preview.trim()) {
    const parsed = parseUnifiedDiff(it.preview)
    if (parsed.length) return parsed
  }
  const tool = it?.tool
  if (tool === 'Edit') return localDiffRows(a.old_string ?? '', a.new_string ?? '')
  if (tool === 'MultiEdit' && Array.isArray(a.edits)) {
    const out: DiffRow[] = []
    for (const e of a.edits) {
      const rows = localDiffRows(e.old_string ?? '', e.new_string ?? '')
      if (out.length && rows.length) out.push({ type: 'hunk', text: '···' })
      out.push(...rows)
    }
    return out
  }
  if (tool === 'Write') return localDiffRows('', a.content ?? '')
  return []
}

export interface HeadChip { text: string; tone: 'faint' | 'add' | 'del' }

export function toolChips(tool: string, t: ToolPair, diffStats?: { added: number; removed: number } | null, loadedBlob?: string): HeadChip[] {
  const a = t.started?.payload?.argv || {}
  const st = toolStatus(t)
  if (canToolDiff(tool)) {
    if (st === 'error' || st === 'cancelled') return []
    let stats = diffStats
    if (!stats) {
      if (tool === 'Edit' && typeof a.old_string === 'string' && typeof a.new_string === 'string') {
        stats = diffRowsStats(localDiffRows(a.old_string, a.new_string))
      } else if (tool === 'MultiEdit' && Array.isArray(a.edits)) {
        let added = 0; let removed = 0
        for (const e of a.edits) {
          const s = diffRowsStats(localDiffRows(e.old_string ?? '', e.new_string ?? ''))
          added += s.added; removed += s.removed
        }
        stats = { added, removed }
      } else if (tool === 'Write' && typeof a.content === 'string' && st === 'ok') {
        return [{ text: `${countLines(a.content)} 行`, tone: 'faint' }]
      }
    }
    if (stats && (stats.added || stats.removed)) {
      const out: HeadChip[] = []
      if (stats.added) out.push({ text: `+${stats.added}`, tone: 'add' })
      if (stats.removed) out.push({ text: `−${stats.removed}`, tone: 'del' })
      return out
    }
    return st === 'ok' ? [{ text: '已修改', tone: 'faint' }] : []
  }
  if (st !== 'ok') return []
  const res = toolResultText(t, loadedBlob)
  if (tool === 'Read') {
    if (toolImage(t)) return [{ text: '1 张图片', tone: 'faint' }]
    const n = res.split('\n').filter(l => l.trim()).length
    return n ? [{ text: `${n} 行`, tone: 'faint' }] : []
  }
  if (tool === 'Grep') {
    if (!res || res.trim() === '无匹配' || res === 'no matches' || /^no matches/i.test(res.trim())) return [{ text: '无匹配', tone: 'faint' }]
    const n = res.split('\n').filter(l => l.trim() && !l.startsWith('[')).length
    return n ? [{ text: `${n} 个结果`, tone: 'faint' }] : []
  }
  if (tool === 'ask_user_question' || tool === 'present_plan') {
    if (tool === 'present_plan') return [{ text: '计划', tone: 'faint' }]
    const qs = Array.isArray(a.questions) ? a.questions.length : 0
    return qs ? [{ text: `${qs} 问`, tone: 'faint' }] : []
  }
  if (tool === 'Glob') {
    if (!res || res.startsWith('无匹配文件（') || /^No files matched/i.test(res.trim())) return [{ text: '无文件', tone: 'faint' }]
    const n = res.split('\n').filter(l => l.trim() && !l.startsWith('[')).length
    return n ? [{ text: `${n} 个文件`, tone: 'faint' }] : []
  }
  if (tool === 'Bash' && a.run_in_background) return [{ text: '后台运行', tone: 'faint' }]
  return []
}

export function readRange(argv: any): string {
  const start = argv?.offset
  const limit = argv?.limit
  if (typeof start === 'number' && typeof limit === 'number' && limit > 0) return `:${start}-${start + limit - 1}`
  if (typeof start === 'number') return `:${start}`
  return ''
}

export interface ReadRow { no: number | null; text: string }

export function parseReadRows(text: string): ReadRow[] {
  const out: ReadRow[] = []
  for (const raw of String(text || '').replace(/\n$/, '').split('\n')) {
    if (!raw && !text) continue
    const m = raw.match(/^\s*(\d+)→(.*)$/)
    if (m) out.push({ no: Number(m[1]), text: m[2] })
    else out.push({ no: null, text: raw })
  }
  return out
}
