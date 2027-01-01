// 上下文裁切「辅助裁切」纯逻辑：提示词生成、上下文导出、外部 AI 命令解析 + 安全护栏校验 + 预览模拟
// 设计目标：外部 AI 只能删除已有条目或截断尾部（不能注入 system/tool 假消息、不能伪造配对、不能乱序）；
// 模拟结果与后端 applyCtxEdits + applyCompactions 的最终非虚拟条目保持一致；粘贴只预览，不自动执行。

export interface ContextItemLike {
  seq: number
  role: string
  text?: string
  summary?: string
  toolName?: string
  toolCalls?: Array<{ name?: string; arguments?: string }>
  isCompaction?: boolean
}

export interface CtxEditOpPayload {
  op: 'remove' | 'truncate'
  anchorSeq: number
  inclusive?: boolean
}

export interface AssistedPreviewRow {
  seq: number
  index: number // 原始 items 中的 1 起始位置
  role: string
  toolName: string
  summary: string
  reason: 'remove' | 'truncate'
}

export interface AssistedParseResult {
  ok: boolean
  errors: string[]
  ops: CtxEditOpPayload[]
  removedItems: AssistedPreviewRow[]
  baseCount: number
  remainCount: number
  remainSeqs: number[] // 按最终保留顺序排列的剩余条目 seq（含未消失的压缩摘要 seq）
}

const MAX_LIST_SEQS = 2000
const MAX_EXPORT_ITEMS_CHARS = 200_000

function isPlainObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isPosInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0
}

function isSystemReminderUser(it: ContextItemLike): boolean {
  return it.role === 'user' && !it.isCompaction && String(it.text ?? '').trimStart().startsWith('<system-reminder>')
}

function rowSummary(it: ContextItemLike): string {
  const s = it.summary ? String(it.summary) : String(it.text ?? '').replace(/\s+/g, ' ').trim()
  return s.slice(0, 120)
}

/** 从粘贴文本提取 JSON：支持 ```json 代码块、裸 JSON 数组/对象、散文中包裹的 JSON 数组或对象 */
export function extractContextAssistedJson(text: string): { ok: boolean; value?: unknown; error?: string } {
  const s = String(text ?? '').trim()
  if (!s) return { ok: false, error: '请粘贴 JSON 命令或包含 JSON 代码块的回复' }
  const candidates: string[] = []
  const pushUnique = (v: string) => { const t = v.trim(); if (t && !candidates.includes(t)) candidates.push(t) }

  const fenceRe = /```[^\n`]*\n([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = fenceRe.exec(s)) !== null) {
    let inner = m[1].trim()
    inner = inner.replace(/^json\s*/i, '').trim()
    if (inner) pushUnique(inner)
  }
  const inlineFenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  while ((m = inlineFenceRe.exec(s)) !== null) pushUnique(m[1])

  pushUnique(s)
  const firstObj = s.indexOf('{'); const lastObj = s.lastIndexOf('}')
  const firstArr = s.indexOf('['); const lastArr = s.lastIndexOf(']')
  if (firstObj >= 0 && lastObj > firstObj) pushUnique(s.slice(firstObj, lastObj + 1))
  if (firstArr >= 0 && lastArr > firstArr) pushUnique(s.slice(firstArr, lastArr + 1))

  for (const c of candidates) {
    try { return { ok: true, value: JSON.parse(c) } } catch { /* 尝试下一个候选 */ }
  }
  return { ok: false, error: 'JSON 解析失败：请确认包含完整的 JSON 命令数组或代码块' }
}

const REMOVE_KEYS = new Set(['op', 'seq', 'seqs', 'fromSeq', 'toSeq'])
const TRUNCATE_KEYS = new Set(['op', 'seq', 'inclusive'])

/**
 * 校验并模拟外部 AI 裁切命令：
 * - 返回原子 ctx.edit 操作序列（保持命令先后顺序，已剔除无效/空操作，去重 remove）；
 * - 护栏：未知字段/op 拒绝；seq 必须存在于当前 items 且不能指向压缩摘要；
 *   结果不得清空上下文；若原本有用户消息，结果必须保留至少一条非摘要用户消息，且最后一条真实用户请求不得被删掉或截掉。
 */
export function validateContextAssisted(input: unknown, items: ContextItemLike[]): AssistedParseResult {
  const baseCount = items.length
  const empty = (errors: string[]): AssistedParseResult => ({
    ok: false, errors, ops: [], removedItems: [], baseCount, remainCount: baseCount, remainSeqs: items.map((it) => it.seq),
  })

  let list: unknown[] | null = null
  if (Array.isArray(input)) list = input
  else if (isPlainObj(input)) {
    if (Array.isArray(input.ops)) list = input.ops
    else if (Array.isArray(input.commands)) list = input.commands
    else if (typeof input.op === 'string') list = [input]
  }
  if (!list) return empty(['顶层必须是命令数组，或包含 ops 数组的对象'])
  if (list.length > 2000) return empty(['命令条数过多（上限 2000 条）'])
  if (!list.length) {
    return { ok: true, errors: [], ops: [], removedItems: [], baseCount, remainCount: baseCount, remainSeqs: items.map((it) => it.seq) }
  }

  const bySeq = new Map<number, { item: ContextItemLike; pos: number }>()
  items.forEach((it, i) => { if (!bySeq.has(it.seq)) bySeq.set(it.seq, { item: it, pos: i }) })

  const errors: string[] = []
  const resolved: Array<{ kind: 'remove'; seqs: number[] } | { kind: 'truncate'; seq: number; inclusive: boolean }> = []

  list.forEach((raw, i) => {
    const tag = `#${i + 1}`
    if (!isPlainObj(raw)) { errors.push(`${tag}：必须是 JSON 对象`); return }
    const op = raw.op
    if (op !== 'remove' && op !== 'truncate') {
      errors.push(`${tag}：op 只支持 remove / truncate`)
      return
    }

    if (op === 'remove') {
      for (const k of Object.keys(raw)) if (!REMOVE_KEYS.has(k)) errors.push(`${tag}：不支持字段 ${k}`)
      const hasSeq = 'seq' in raw
      const hasSeqs = 'seqs' in raw
      const hasFrom = 'fromSeq' in raw
      const hasTo = 'toSeq' in raw
      const modes = (hasSeq ? 1 : 0) + (hasSeqs ? 1 : 0) + ((hasFrom || hasTo) ? 1 : 0)
      if (modes !== 1 || (hasFrom !== hasTo)) {
        errors.push(`${tag}：remove 需且只需提供 seq、seqs 或 fromSeq+toSeq 之一`)
        return
      }
      let seqs: number[] = []
      if (hasSeq) {
        if (!isPosInt(raw.seq)) { errors.push(`${tag}：seq 必须是正整数`); return }
        seqs = [raw.seq]
      } else if (hasSeqs) {
        if (!Array.isArray(raw.seqs) || !raw.seqs.length || raw.seqs.length > MAX_LIST_SEQS || !raw.seqs.every(isPosInt)) {
          errors.push(`${tag}：seqs 必须是 1～${MAX_LIST_SEQS} 个正整数组成的非空数组`)
          return
        }
        seqs = [...new Set(raw.seqs as number[])]
      } else {
        if (!isPosInt(raw.fromSeq) || !isPosInt(raw.toSeq)) { errors.push(`${tag}：fromSeq 与 toSeq 必须是正整数`); return }
        const f = bySeq.get(raw.fromSeq); const t = bySeq.get(raw.toSeq)
        if (!f || !t) { errors.push(`${tag}：区间端点不在当前上下文条目中`); return }
        if (f.item.isCompaction || t.item.isCompaction) { errors.push(`${tag}：区间端点不能是压缩摘要（seq ${f.item.isCompaction ? raw.fromSeq : raw.toSeq}）`); return }
        if (f.pos > t.pos) { errors.push(`${tag}：fromSeq 在列表中的位置晚于 toSeq`); return }
        seqs = items.slice(f.pos, t.pos + 1).filter((it) => !it.isCompaction).map((it) => it.seq)
      }
      resolved.push({ kind: 'remove', seqs })
      return
    }

    // truncate
    for (const k of Object.keys(raw)) if (!TRUNCATE_KEYS.has(k)) errors.push(`${tag}：不支持字段 ${k}`)
    if (!isPosInt(raw.seq)) { errors.push(`${tag}：seq 必须是正整数`); return }
    const inclusive = 'inclusive' in raw ? raw.inclusive : true
    if (typeof inclusive !== 'boolean') { errors.push(`${tag}：inclusive 必须是布尔值 true/false`); return }
    resolved.push({ kind: 'truncate', seq: raw.seq, inclusive })
  })

  // 锚点存在性校验（针对当前输入 items）
  for (const r of resolved) {
    if (r.kind === 'remove') {
      for (const s of r.seqs) {
        const entry = bySeq.get(s)
        if (!entry) { errors.push(`seq ${s} 不在当前上下文条目中`); break }
        if (entry.item.isCompaction) { errors.push(`seq ${s} 是压缩摘要，不可直接移除`); break }
      }
    } else {
      const entry = bySeq.get(r.seq)
      if (!entry) errors.push(`截断锚点 seq ${r.seq} 不在当前上下文条目中`)
      else if (entry.item.isCompaction) errors.push(`截断锚点 seq ${r.seq} 是压缩摘要，不可作为截断锚点`)
    }
  }
  if (errors.length) return empty([...new Set(errors)].slice(0, 30))

  // 顺序模拟（remove 幂等去重跳过已移除项；truncate 锚点若已被前序操作移除则报错，防止静默误解）
  let cur: number[] = items.map((it) => it.seq)
  const ops: CtxEditOpPayload[] = []
  const reasonBySeq = new Map<number, 'remove' | 'truncate'>()
  const nonRemovable = new Set(items.filter((it) => it.isCompaction).map((it) => it.seq))

  for (let i = 0; i < resolved.length; i++) {
    const r = resolved[i]
    if (r.kind === 'remove') {
      const present = new Set(cur)
      const targets: number[] = []
      const tset = new Set<number>()
      for (const s of r.seqs) {
        if (nonRemovable.has(s) || !present.has(s) || tset.has(s)) continue
        tset.add(s)
        targets.push(s)
      }
      if (!targets.length) continue
      for (const s of targets) { if (!reasonBySeq.has(s)) reasonBySeq.set(s, 'remove') }
      cur = cur.filter((s) => !tset.has(s))
      for (const s of targets) ops.push({ op: 'remove', anchorSeq: s })
    } else {
      const idx = cur.indexOf(r.seq)
      if (idx === -1) return empty([`#${i + 1}：截断锚点 seq ${r.seq} 已被前序命令移除`])
      const next = r.inclusive ? cur.slice(0, idx + 1) : cur.slice(0, idx)
      if (next.length === cur.length) continue // 无实际截断效果则不产生多余事件
      const nextSet = new Set(next)
      for (const s of cur) {
        if (!nextSet.has(s) && !nonRemovable.has(s) && !reasonBySeq.has(s)) reasonBySeq.set(s, 'truncate')
      }
      cur = next
      ops.push({ op: 'truncate', anchorSeq: r.seq, inclusive: r.inclusive })
    }
  }

  // 硬安全护栏：结果结构完整性
  if (cur.length === 0) return empty(['裁切后上下文不能为空'])
  const itemBySeq = new Map(items.map((it) => [it.seq, it]))
  const curSet = new Set(cur)
  const origNonCompUsers = items.filter((it) => it.role === 'user' && !it.isCompaction)
  const remainNonCompUsers = cur.filter((s) => {
    const it = itemBySeq.get(s)
    return it && it.role === 'user' && !it.isCompaction
  }).length
  if (origNonCompUsers.length > 0 && remainNonCompUsers === 0) {
    return empty(['裁切后至少需要保留一条用户消息'])
  }
  const realUsers = origNonCompUsers.filter((it) => !isSystemReminderUser(it))
  const protectedUser = realUsers.length ? realUsers[realUsers.length - 1] : (origNonCompUsers[origNonCompUsers.length - 1] ?? null)
  if (protectedUser && !curSet.has(protectedUser.seq)) {
    return empty([`不可移除或截掉最近的用户请求（seq ${protectedUser.seq}）`])
  }

  const removedItems: AssistedPreviewRow[] = []
  items.forEach((it, idx) => {
    if (it.isCompaction || curSet.has(it.seq)) return
    removedItems.push({
      seq: it.seq, index: idx + 1, role: it.role,
      toolName: String(it.toolName ?? ''), summary: rowSummary(it),
      reason: reasonBySeq.get(it.seq) ?? 'remove',
    })
  })

  return { ok: true, errors: [], ops, removedItems, baseCount, remainCount: cur.length, remainSeqs: cur }
}

/** 解析粘贴文本并执行校验/模拟（实时 computed 预览直接调用） */
export function parseContextAssistedInput(text: string, items: ContextItemLike[]): AssistedParseResult {
  const parsed = extractContextAssistedJson(text)
  if (!parsed.ok) return { ok: false, errors: [parsed.error || 'JSON 解析失败'], ops: [], removedItems: [], baseCount: items.length, remainCount: items.length, remainSeqs: items.map((it) => it.seq) }
  return validateContextAssisted(parsed.value, items)
}

export function contextExportFileName(sessionId: string, now = new Date()): string {
  const p2 = (n: number) => String(n).padStart(2, '0')
  const safeSid = String(sessionId || 'session').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'session'
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`
  return `context-${safeSid}-${stamp}.json`
}

/** 生成供外部 AI 阅读的上下文 JSON（每项带 seq 锚点与 1 起始 index；省略空的可选字段减小体积） */
export function buildContextExport(opts: { items: ContextItemLike[]; estimateTokens?: number; sessionId?: string; now?: Date }): string {
  const items = (opts.items || []).map((it, i) => {
    const entry: Record<string, unknown> = {
      index: i + 1,
      seq: it.seq,
      role: it.role,
    }
    if (it.isCompaction) entry.isCompaction = true
    if (it.toolName) entry.toolName = it.toolName
    const content = String(it.text ?? '')
    entry.content = content.length > MAX_EXPORT_ITEMS_CHARS ? content.slice(0, MAX_EXPORT_ITEMS_CHARS) : content
    entry.chars = content.length
    if (Array.isArray(it.toolCalls) && it.toolCalls.length) {
      entry.toolCalls = it.toolCalls.map((tc) => ({ name: String(tc?.name ?? ''), arguments: String(tc?.arguments ?? '') }))
    }
    return entry
  })
  return JSON.stringify({
    format: 'aganto.context',
    version: 1,
    exportedAt: (opts.now ?? new Date()).toISOString(),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(typeof opts.estimateTokens === 'number' ? { estimateTokens: opts.estimateTokens } : {}),
    itemCount: items.length,
    items,
  }, null, 2)
}

export function buildContextAssistedPrompt(): string {
  return [
    '你是上下文裁切审查员。用户会给你一份 AI 编程助手会话的当前上下文 JSON（aganto.context 格式，作为附件上传或直接粘贴给你）。请阅读并检查这些上下文，找出可以安全裁切且不影响后续任务执行的历史内容，最后输出上下文裁切命令（由用户审阅预览后决定是否执行，你不要直接调用任何工具）。',
    '',
    '【上下文 JSON 格式】',
    '- 顶层为 { "format": "aganto.context", "items": [...] }，items 按当前上下文顺序排列。',
    '- 每个元素字段：seq（条目唯一锚点编号，也是界面上的 #编号，命令里一律用它引用条目）、index（1 起始的当前顺序号，仅供阅读定位，不要当 seq 用）、role（user/assistant/tool）、content（正文文本）、chars、可选 toolName、toolCalls、isCompaction。',
    '- isCompaction=true 表示系统生成的压缩摘要条目（它的 seq 是摘要事件编号，不是普通消息编号）。',
    '',
    '【裁切策略（节省 token 但保证任务连续性）】',
    '1. 优先裁掉：',
    '   - 已被后续读取或修改取代的旧文件内容（如旧 Read 大段输出、同一文件多次读取中的旧版本）；',
    '   - 已用完信息的大型工具输出（探索阶段的 Grep/Glob/Bash 长输出、测试长日志、已解决问题的大量报错堆栈、重复探索结果）；',
    '   - 冗余重复的工具调用及其结果、已被后续结论取代的无效中间试错过程。',
    '2. 必须保留：',
    '   - 用户的原始目标、全部约束/偏好/纠偏，尤其是最近一条真实用户请求（它若被删掉或截掉，整个命令集会被系统拒绝执行）；',
    '   - 已确认的方案决策、最终代码/接口结论、继续当前未完成任务所需的关键状态、尚未解决的问题及关键错误原因。',
    '3. 工具调用配对机制（重要）：',
    '   - 带工具调用的 assistant 条目（toolCalls）与随后对应的 tool 结果是一组。',
    '   - 若保留 assistant 工具调用条目而只 remove 部分 tool 结果，系统会为缺失结果保留一条简短的「用户已移除该工具结果」占位；若 remove 发起调用的 assistant 条目，失去配对的孤儿 tool 结果会被自动丢弃。',
    '   - 清理一整轮已无价值的工具探索时，优先把发起调用的 assistant 条目与其对应的全部 tool 结果一起放进 remove；只想精简结果体积而保留「曾调用过该工具」的事实时，再单独 remove 工具结果。',
    '4. 保守原则：拿不准是否还有用的内容宁可保留；优先给出高把握、高收益的裁切，不要为了压体积破坏上下文连贯性。',
    '',
    '【输出格式（严格遵守）】',
    '只输出一个 ```json 代码块，代码块内外都不要写解释散文；代码块内是如下 JSON 对象：',
    '{ "ops": [ ...命令... ] }',
    '（也兼容直接输出命令数组 [...]，但推荐 { "ops": [...] }。）仅允许以下两种 op：',
    '1. remove：删除条目（三种指定方式三选一，不要混用）',
    '   - {"op":"remove","seq":123}                    删除 seq=123 这一条',
    '   - {"op":"remove","seqs":[12,15,18]}            删除列出的多个条目（可非连续）',
    '   - {"op":"remove","fromSeq":120,"toSeq":150}    删除当前列表中从 seq=120 所在位置到 seq=150 所在位置之间的连续整段（含两端及区间内条目，压缩摘要自动跳过；fromSeq 位置必须 ≤ toSeq 位置）',
    '2. truncate：截断到指定条目（是“保留到该条为止”，不是删除这一条）',
    '   - {"op":"truncate","seq":88,"inclusive":true}  保留到 seq=88（含它本身），截掉其后全部条目',
    '   - inclusive 可省略（默认 true）；false 表示只保留它之前的条目（不含它本身）',
    '',
    '硬性规则（违反会被本地安全校验拒绝，不会执行）：',
    '- 所有 seq/fromSeq/toSeq 必须取自输入 items 中非 isCompaction 条目的 seq；必须是整数，不加引号，绝不编造不存在的编号；',
    '- 不允许对 isCompaction=true 的条目直接执行 remove，也不允许把它的 seq 当作 truncate 锚点或区间端点；',
    '- 只允许上述字段：remove 只能有 op/seq（或 seqs，或 fromSeq+toSeq）；truncate 只能有 op/seq/inclusive；inclusive 是布尔值 true/false；',
    '- 禁止 insert、reorder、compact 或任何其它 op 与字段（不能注入新消息、不能改写角色、不能调整顺序）；',
    '- 模拟执行完全部命令后必须满足：剩余上下文非空；若原本存在非摘要用户消息，则至少保留一条；最近一条真实用户消息必须仍在剩余内容里（包括不被 truncate 截掉）；',
    '- 若某条目的 seq 已被前面的命令删除，后续 truncate 不要再以它为锚点（会报错）；相同 remove 目标会自动去重；',
    '- 若没有值得裁切的内容，输出 {"ops":[]}。',
  ].join('\n')
}
