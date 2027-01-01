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
  if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + 'M'
  if (v >= 1024) return (v >= 102400 ? String(Math.round(v / 1024)) : (v / 1024).toFixed(1)) + 'k'
  return String(Math.round(v))
}

/** 紧凑数字（十进制单位）：<1000 原样；≥1000 k；≥1e6 M；≥1e8 亿。<10 保留 1 位小数，其余取整；四舍五入进位到下一单位 */
export function fmtCompact(n: number | undefined | null): string {
  if (n == null || !Number.isFinite(n as number)) return '—'
  const v = n as number
  const sign = v < 0 ? '-' : ''
  const abs = Math.abs(v)
  const tiers: Array<[number, string]> = [[1e8, '亿'], [1e6, 'M'], [1e3, 'k']]
  for (let i = 0; i < tiers.length; i++) {
    const [div, suffix] = tiers[i]
    if (abs >= div) {
      const x = abs / div
      const val = x >= 10 ? Math.round(x) : Math.round(x * 10) / 10
      if (val >= 1000 && i > 0) {
        // 999.95k → 1000k 不好看：进位到上一级单位
        const [d2, s2] = tiers[i - 1]
        const x2 = abs / d2
        return sign + (x2 >= 10 ? Math.round(x2) : Math.round(x2 * 10) / 10) + s2
      }
      return sign + val + suffix
    }
  }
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
      if (p?.type === 'text' || p?.type === 'output_text') return p.text ?? ''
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

// 工具参数摘要 / 动词标签 / 图标见 toolsMeta.ts（单一来源）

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
  { id: 'readonly', label: '只读', short: '只读', desc: '不可修改磁盘文件' },
  { id: 'workspace', label: '工作区', short: '工作区', desc: '修改工作区文件与执行命令' },
  { id: 'full', label: '完全权限', short: '完全权限', desc: '当前用户权限自动执行' },
  { id: 'managed', label: '托管权限', short: '托管权限', desc: '支持 sudo 提权，敏感项按规则/模型审核' },
] as const

export const REVIEW_MODE_OPTIONS = [
  { value: 'rule', label: '规则模式' },
  { value: 'model', label: '审核模式' },
] as const

/** 保留末尾的头部省略截断：超长时返回 '...' + 末尾 (maxChars - 3) 个字符 */
export function tailEllipsis(text: string, maxChars = 28): string {
  const s = String(text ?? '')
  if (maxChars <= 3 || s.length <= maxChars) return s
  return '...' + s.slice(-(maxChars - 3))
}

export const MESSAGE_MODE_OPTIONS = [
  { id: 'queue', label: '排队发送', short: '排队发送', desc: '等当前任务结束后，按顺序逐条执行。' },
  { id: 'insert', label: '立即插入', short: '立即插入', desc: '不打断当前任务，在当前步骤结束后立即插入对话。' },
  { id: 'abort-insert', label: '停止并发送', short: '停止并发送', desc: '立即停止当前任务，并发送新消息。' },
] as const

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
export function permissionLabel(mode: string): string {
  return PERMISSION_OPTIONS.find(p => p.id === mode)?.label || mode || '—'
}

/** 设备列表展示顺序：当前设备置顶，其余保持原顺序 */
export function sortDevicesForDisplay<T extends { isCurrent?: boolean }>(list: T[]): T[] {
  return (Array.isArray(list) ? list : []).map((d, i) => ({ d, i }))
    .sort((a, b) => (Number(!!b.d.isCurrent) - Number(!!a.d.isCurrent)) || (a.i - b.i))
    .map((x) => x.d)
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
    // anchorSeq 是全局事件序号（消息锚点），不是「第几条消息」：写成「锚点 #N」避免误导
    case 'ctx.edit': return `已${CTX_OP_LABELS[p.op] || '调整'}上下文 · 锚点 #${p.anchorSeq}`
    case 'permission.change': return `权限切换为「${permissionLabel(p.to)}」`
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

// ---------- 工具说明（设置页工具开关用） ----------
export const TOOL_HINTS: Record<string, string> = {
  Read: '读取文件',
  Edit: '替换编辑文件',
  MultiEdit: '多处替换',
  Write: '写入文件',
  Glob: '通配查找文件',
  Grep: '搜索文件内容',
  Bash: '执行命令',
  git: 'Git 操作',
  Delete: '删除文件',
  Move: '移动/重命名',
  TodoWrite: '任务清单',
  expand: '读取完整结果',
  subagent: '派生子代理',
  send_message: '发送消息给子代理',
  list_agents: '子代理列表',
  agent_output: '查看子代理进度',
  agent_control: '控制子代理',
  job_output: '后台任务输出',
  job_kill: '终止后台任务',
  web_fetch: '抓取网页',
  skill: '加载技能说明',
  ask_user_question: '向用户提问',
}

export const TOOL_GROUPS: Array<{ label: string; tools: string[] }> = [
  { label: '文件', tools: ['Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep', 'Delete', 'Move'] },
  { label: '执行', tools: ['Bash', 'git', 'job_output', 'job_kill'] },
  { label: '协作', tools: ['TodoWrite', 'subagent', 'send_message', 'list_agents', 'agent_output', 'agent_control', 'ask_user_question'] },
  { label: '其他', tools: ['expand', 'web_fetch', 'skill'] },
]
