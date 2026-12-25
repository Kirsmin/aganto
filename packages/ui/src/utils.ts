import { reactive } from 'vue'
import { isUntitledSessionName } from '@aganto/schema'

// ---------- 会话标题 ----------
/** 空标题 / 历史占位名统一显示「无会话」，直到自动生成标题或手动命名；子会话名去掉历史 lead/ 前缀 */
export function sessionTitle(name: string | null | undefined): string {
  if (isUntitledSessionName(name)) return '无会话'
  let t = String(name).trim()
  if (t.startsWith('lead/')) t = t.slice('lead/'.length)
  return t || '无会话'
}

/** 附件大小展示（B / KB / MB） */
export function fmtBytes(n: number | undefined | null): string {
  const v = Number(n ?? 0)
  if (!Number.isFinite(v) || v <= 0) return '0 B'
  if (v < 1024) return `${Math.round(v)} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10 * 1024 ? 1 : 0)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}

// ---------- 数字/时间格式化 ----------
export function fmtTok(n: number | undefined | null): string {
  if (n == null || isNaN(n as number)) return '—'
  const v = n as number
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M'
  if (v >= 10000) return (v / 1000).toFixed(1) + 'k'
  if (v >= 1000) return (v / 1000).toFixed(2) + 'k'
  return String(Math.round(v))
}

export function fmtDur(ms: number | undefined | null): string {
  if (ms == null || isNaN(ms as number) || ms < 0) return '—'
  const v = ms as number
  if (v < 1000) return Math.round(v) + 'ms'
  if (v < 60000) return (v / 1000).toFixed(1) + 's'
  const m = Math.floor(v / 60000)
  return m + 'm' + String(Math.round((v % 60000) / 1000)).padStart(2, '0') + 's'
}

function p2(x: number): string { return String(x).padStart(2, '0') }

export function fmtTime(ts: number): string {
  const d = new Date(ts)
  return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds())
}

export function fmtDate(ts: number): string {
  const d = new Date(ts)
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
}

export function pct(a: number, b: number, digits = 1): string {
  if (!b) return '—'
  return (a / b * 100).toFixed(digits) + '%'
}

export function oneLine(s: any, n = 80): string {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

// ---------- LLM 原始报文取文本 ----------
export function respText(raw: any): string {
  if (raw == null) return ''
  const m = raw?.choices?.[0]?.message ?? raw?.message ?? raw
  const c = m?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c.map((p: any) => {
      if (typeof p === 'string') return p
      if (p?.type === 'text') return p.text ?? ''
      if (p?.type === 'output_text') return p.text ?? ''
      if (p?.type === 'tool_use') return `[tool_use ${p.name}]`
      return ''
    }).join('')
  }
  if (typeof raw?.content === 'string') return raw.content
  return ''
}

export function respReasoning(raw: any): string {
  if (raw == null) return ''
  const m = raw?.choices?.[0]?.message ?? raw?.message ?? raw
  if (typeof m?.reasoning_content === 'string') return m.reasoning_content
  if (typeof m?.reasoning === 'string') return m.reasoning
  const c = m?.content
  if (Array.isArray(c)) {
    return c.filter((p: any) => p?.type === 'reasoning').map((p: any) => p.reasoning ?? p.text ?? '').join('')
  }
  if (typeof raw?.reasoning_content === 'string') return raw.reasoning_content
  return ''
}

// ---------- 工具参数摘要 ----------
export function argSummary(tool: string, argv: any): string {
  const a = argv || {}
  switch (tool) {
    case 'Read': case 'Edit': case 'Write': case 'Delete': return a.file_path ?? ''
    case 'Move': return `${a.source ?? ''} → ${a.destination ?? ''}`
    case 'Glob': return a.pattern ?? ''
    case 'Grep': return String(a.pattern ?? '') + (a.path ? ' @' + a.path : '')
    case 'Bash': return oneLine(a.command ?? '', 70)
    case 'git': return [a.op, a.name ?? a.ref ?? '', a.message ? oneLine(a.message, 30) : '', (a.paths || []).join(' ')].filter(Boolean).join(' ')
    case 'TodoWrite': return `${a.todos?.length ?? 0} 项`
    case 'expand': return String(a.ref ?? '') + (a.offset != null ? ` @${a.offset}` : '')
    case 'subagent': return oneLine(a.description ?? a.prompt ?? '', 50)
    case 'send_message': return `→ ${a.agent_id ?? ''}：${oneLine(a.message ?? '', 36)}`
    case 'list_agents': return a.scope ?? 'children'
    case 'MultiEdit': return `${a.file_path ?? ''} · ${a.edits?.length ?? 0} 处`
    case 'job_output': return String(a.job_id ?? '') + (a.offset != null ? ` @${a.offset}` : '')
    case 'job_kill': return String(a.job_id ?? '')
    case 'web_fetch': return oneLine(a.url ?? '', 60)
    default: return oneLine(JSON.stringify(a), 60)
  }
}

// 工具结果是否被截断为 blob 引用
export function isBlob(result: any): boolean {
  return !!result && typeof result === 'object' && result.truncated === true && !!result.blobRef
}

// 工具结果是否为图片（Read 图片 / 多模态）
export function isImageResult(result: any): boolean {
  return !!result && typeof result === 'object' && result.kind === 'image' && !!result.blobRef
}

export function blobImageSrc(result: any): string {
  return `/api/blob-image/${encodeURIComponent(result.blobRef)}?mime=${encodeURIComponent(result.mediaType || 'image/png')}`
}

// ---------- 面向用户的文案映射 ----------
export const PERMISSION_OPTIONS = [
  { id: 'manual', label: '逐步确认', short: '每次操作均需确认', desc: '每次修改文件或执行命令前，都先征得你的同意。' },
  { id: 'auto', label: '敏感操作确认', short: '仅风险操作需确认', desc: '常规操作自动执行，遇到风险或不可逆操作时请求确认。' },
  { id: 'full', label: '完全自动', short: '所有操作自动执行', desc: '所有操作均自动执行，不再弹出确认。请确保项目已做好备份。' },
] as const

export const MESSAGE_MODE_OPTIONS = [
  { id: 'queue', label: '排队发送', short: '排队发送', desc: '等当前任务结束后，按顺序逐条执行。' },
  { id: 'insert', label: '立即插入', short: '立即插入', desc: '不打断当前任务，在当前步骤结束后立即插入对话。' },
  { id: 'abort-insert', label: '停止并发送', short: '停止并发送', desc: '立即停止当前任务，并发送新消息。' },
] as const

export const TOOL_LABELS: Record<string, string> = {
  Read: '读取文件', Edit: '修改文件', MultiEdit: '批量修改', Write: '写入文件', Delete: '删除文件', Move: '移动文件',
  Glob: '查找文件', Grep: '搜索内容', Bash: '执行命令', git: 'Git 操作', TodoWrite: '更新待办',
  expand: '读取完整结果', subagent: '调用子代理', send_message: '发送代理消息', list_agents: '查看代理列表',
  job_output: '读取任务输出', job_kill: '终止后台任务', web_fetch: '抓取网页',
}

export const STOP_REASON_LABELS: Record<string, string> = {
  stop: '已完成', tool_calls: '调用工具', length: '达到长度上限', aborted: '已中止', interrupted: '已中断', error: '执行出错',
}

export const TOOL_OUTCOME_LABELS: Record<string, string> = {
  ok: '成功', error: '失败', aborted: '已中止', indeterminate: '结果待确认', running: '执行中',
}

export const QUEUE_MODE_LABELS: Record<string, string> = {
  queue: '排队等待', insert: '立即插入', 'abort-insert': '中断后发送',
}

export const DECISION_BY_LABELS: Record<string, string> = {
  user: '你', reviewer: '辅助审核模型', memory: '已记住的授权', timeout: '超时策略',
}

export const CTX_OP_LABELS: Record<string, string> = {
  remove: '移除', insert: '插入', truncate: '截断', reorder: '调整顺序',
}

export const RULE_KIND_OPTIONS = [
  { id: 'path-outside-workspace', label: '项目目录外的路径', needsPattern: false, hint: '访问或修改当前项目目录之外的任何文件' },
  { id: 'path-glob', label: '指定文件或目录', needsPattern: true, hint: '匹配路径通配符，例如 **/.ssh/**' },
  { id: 'exec-bit', label: '赋予可执行权限', needsPattern: false, hint: '修改文件权限，使其可以作为程序执行' },
  { id: 'destructive', label: '不可逆操作', needsPattern: false, hint: '删除文件、丢弃工作区改动等无法恢复的操作' },
  { id: 'network', label: '访问外部网络', needsPattern: false, hint: '通过 curl、ssh 等命令连接外部服务' },
] as const

export const THINKING_OPTIONS = [
  { id: 'off', label: '关闭' }, { id: 'low', label: '低' }, { id: 'medium', label: '中' }, { id: 'high', label: '高' }, { id: 'max', label: '最高' },
]
export const API_STYLE_OPTIONS = [
  { id: 'chat', label: 'Chat Completions' }, { id: 'responses', label: 'Responses API' },
]
export const PASSBACK_OPTIONS = [
  { id: 'always', label: '始终回传' }, { id: 'when-tools', label: '仅工具调用时' }, { id: 'never', label: '不回传' },
]
export const CACHE_OPTIONS = [
  { id: 'none', label: '不统计' }, { id: 'deepseek', label: 'DeepSeek 格式' }, { id: 'openai', label: 'OpenAI 格式' },
]
export const TIMEOUT_OPTIONS = [
  { id: 'wait', label: '继续等待确认' }, { id: 'execute', label: '直接执行' }, { id: 'reviewer', label: '交由辅助模型审核' },
]

export function permissionLabel(mode: string): string {
  return PERMISSION_OPTIONS.find(p => p.id === mode)?.label || mode || '—'
}

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] || tool || '未知工具'
}

export function stopReasonLabel(sr: string): string {
  return STOP_REASON_LABELS[sr] || sr || ''
}

export function itemKindLabel(item: any): string {
  if (!item) return '—'
  if (item.readonly) return '只读操作'
  if (item.destructive) return '不可逆操作'
  return '常规操作'
}

export function translateGateReason(reason: string): string {
  return String(reason || '')
    .replace('人工档位，全部计划需人审', '当前为逐步确认模式')
    .replace('人工档位，全部写操作需人审', '当前为逐步确认模式')
    .replace('workspace 外路径', '项目目录外路径')
    .replace('敏感路径', '命中敏感路径')
    .replace('置可执行位', '将文件设为可执行')
    .replace('不可逆操作', '不可撤销操作')
    .replace('出站网络', '访问外部网络')
}

// ---------- 系统行文案 ----------
export function sysText(ev: any): string {
  const p = ev?.payload || {}
  switch (ev?.t) {
    case 'run.started': return `开始处理 · ${p.model || ''}`
    case 'run.finished': return p.error ? `处理失败：${oneLine(p.error, 90)}` : `处理结束 · ${stopReasonLabel(p.stopReason)}`
    case 'run.pause': return `已暂停 · ${p.reason ?? ''}`
    case 'run.resume': return '继续处理'
    case 'ctx.edit': return `已${CTX_OP_LABELS[p.op] || '调整'}上下文 · 第 ${p.anchorSeq} 条`
    case 'permission.change': return `确认方式调整为「${permissionLabel(p.to)}」`
    case 'plan.proposed': return `生成执行计划 · 共 ${(p.items || []).length} 项操作`
    case 'approval.requested': return `等待确认 · ${(p.reasons || []).map(translateGateReason).join('；') || '需要授权'}`
    case 'approval.decided': return `已${p.decision === 'approve' ? '允许' : '拒绝'}执行 · 由${DECISION_BY_LABELS[p.by] || p.by}`
    case 'undo.started': return `开始撤销 · 共 ${(p.callIds || []).length} 项修改`
    case 'undo.finished': {
      const ok = (p.results || []).filter((r: any) => r.status === 'restored').length
      return `撤销完成 · ${ok}/${(p.results || []).length} 项已恢复`
    }
    case 'subagent/catalog': return `启动子代理 · ${p.name}`
    case 'subagent/retired': return `子代理已归档 · ${oneLine(p.reason, 50)}`
    case 'subagent/descriptor': return `子代理信息已更新`
    case 'message.accepted': return `收到消息：${oneLine(p.text, 60)}`
    case 'plugin.crash': return `插件「${p.pluginId}」异常退出，已自动重启（第 ${p.restarts} 次）`
    case 'session.fork': return `从此处分叉为新会话`
    default: return ''
  }
}

// ---------- #tip 悬浮提示 ----------
export const tip = reactive({ show: false, x: 0, y: 0, text: '' })
export function showTip(e: MouseEvent, text: string) {
  tip.text = text || ''
  tip.show = true
  tip.x = Math.min(e.clientX + 14, window.innerWidth - 280)
  tip.y = e.clientY + 14
}
export function hideTip() { tip.show = false }

// ---------- unified diff 行分类 ----------
export function diffLines(diffText: string): Array<{ l: string; c: string }> {
  return String(diffText || '').split('\n').map(l => {
    let c = ''
    if (l.startsWith('@@')) c = 'hh'
    else if (l.startsWith('+++') || l.startsWith('---')) c = 'meta'
    else if (l.startsWith('+')) c = 'add'
    else if (l.startsWith('-')) c = 'del'
    return { l, c }
  })
}

export function stopClass(sr: string): string {
  return 's-' + String(sr || '').replace(/[^a-z_]/gi, '')
}

// ---------- 会话列表：相对时间 ----------
export function fmtRelative(ts: number | undefined | null, now = Date.now()): string {
  if (!ts) return ''
  const d = new Date(ts)
  const diff = now - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前'
  const today = new Date(now)
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  if (sameDay) return p2(d.getHours()) + ':' + p2(d.getMinutes())
  if (diff < 2 * 86_400_000) return '昨天'
  if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1}-${p2(d.getDate())}`
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
}

// ---------- 系统事件：哪些进对话流、以什么形式进 ----------
// hidden：完全不在消息流里出现（信息已在附近组件里）
// divider：以「分隔线内嵌标签」出现（回合/结构性边界）
export type SysKind = 'hidden' | 'divider'

const SYS_HIDDEN = new Set([
  'run.started', 'approval.requested', 'subagent/descriptor',
])

export function sysKind(t: string): SysKind {
  return SYS_HIDDEN.has(t) ? 'hidden' : 'divider'
}

// ---------- 工具说明（设置页工具开关用） ----------
export const TOOL_HINTS: Record<string, string> = {
  Read: '读取文件内容（可按行区间）',
  Edit: '精确匹配替换文件内容',
  MultiEdit: '一次原子写入多处替换',
  Write: '写入或覆盖文件',
  Glob: '按通配符查找文件',
  Grep: '按正则搜索文件内容',
  Bash: '执行 shell 命令（项目内免审）',
  git: 'git 操作（status/diff/commit/push 等）',
  Delete: '删除文件（不可逆，需确认）',
  Move: '移动或重命名文件',
  TodoWrite: '维护任务清单',
  expand: '读取被截断的完整结果',
  subagent: '派生子代理执行子任务',
  send_message: '给子代理发送消息',
  list_agents: '查看子代理列表',
  job_output: '读取后台任务输出',
  job_kill: '终止后台任务',
  web_fetch: '抓取公开网页文本',
}

export const TOOL_GROUPS: Array<{ label: string; tools: string[] }> = [
  { label: '文件', tools: ['Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep', 'Delete', 'Move'] },
  { label: '执行', tools: ['Bash', 'git', 'job_output', 'job_kill'] },
  { label: '协作', tools: ['TodoWrite', 'subagent', 'send_message', 'list_agents'] },
  { label: '其他', tools: ['expand', 'web_fetch'] },
]
