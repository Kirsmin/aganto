// 模型服务表单的纯函数：自定义 headers/query 的文本互转 + JSON 对象编辑
export function parseKeyValueLines(text: string): { value: Record<string, string>; errors: string[] } {
  const value: Record<string, string> = {}
  const errors: string[] = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim()
    if (!raw || raw.startsWith('#')) continue
    const idx = raw.indexOf(':')
    const key = idx >= 0 ? raw.slice(0, idx).trim() : ''
    if (idx <= 0 || !key) { errors.push(`第 ${i + 1} 行缺少 "键: 值" 格式`); continue }
    value[key] = raw.slice(idx + 1).trim()
  }
  return { value, errors }
}

export function formatKeyValueLines(rec: Record<string, string> | undefined): string {
  return Object.entries(rec ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n')
}

/** JSON 对象文本 → 对象；空文本视为 {}；必须是普通对象（非数组/null） */
export function parseJsonObject(text: string): { ok: boolean; value?: Record<string, any>; error?: string } {
  const s = String(text ?? '').trim()
  if (!s) return { ok: true, value: {} }
  try {
    const v = JSON.parse(s)
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: '必须是 JSON 对象（{...}）' }
    return { ok: true, value: v }
  } catch (e: any) {
    return { ok: false, error: `JSON 解析失败：${e?.message ?? e}` }
  }
}

export function formatJsonObject(obj: Record<string, any> | undefined | null): string {
  if (!obj || typeof obj !== 'object' || !Object.keys(obj).length) return ''
  return JSON.stringify(obj, null, 2)
}

/** 合并 key:value 行与 JSON 对象结果；错误不抛异常，交给校验展示 */
export function parseHeadersOrQuery(text: string): { value: Record<string, string>; errors: string[] } {
  return parseKeyValueLines(text)
}

// ---------- 用户自定义模型档位（可增删；不内置预设） ----------
export interface TierRow { name: string; model: string; thinking: string; maxTokens: any }

export function normTiers(tiers: any[] | undefined): TierRow[] {
  if (!Array.isArray(tiers)) return []
  return tiers.map((t) => ({
    name: String(t?.name ?? ''),
    model: String(t?.model ?? ''),
    thinking: String(t?.thinking ?? ''),
    maxTokens: t?.maxTokens ?? '',
  }))
}

export function serializeTiers(rows: TierRow[]): Array<{ name: string; model: string; thinking?: 'off' | 'low' | 'medium' | 'high' | 'max'; maxTokens?: number }> {
  return (rows || []).map((r) => ({
    name: String(r.name ?? '').trim(),
    model: String(r.model ?? '').trim(),
    ...(r.thinking ? { thinking: r.thinking as any } : {}),
    ...(r.maxTokens !== '' && r.maxTokens != null ? { maxTokens: Number(r.maxTokens) } : {}),
  }))
}

export function tierErrors(rows: TierRow[]): string[] {
  const errs: string[] = []
  const names = new Set<string>()
  ;(rows || []).forEach((r, i) => {
    const tag = `档位 #${i + 1}`
    const name = String(r.name ?? '').trim()
    if (!name) errs.push(`${tag}：档位名不能为空`)
    else if (names.has(name)) errs.push(`${tag}：档位名重复（${name}）`)
    names.add(name)
    if (!String(r.model ?? '').trim()) errs.push(`${tag}：模型名不能为空`)
    if (r.maxTokens !== '' && r.maxTokens != null) {
      const n = Number(r.maxTokens)
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) errs.push(`${tag}：最大输出 Token 必须是正整数`)
    }
  })
  return errs
}

// ---------- 模型列表（同一 Provider 下多模型；每模型可独立覆盖思考档位等） ----------
import { THINKING_LEVELS, type ModelEntry, type ThinkingLevel } from '@aganto/schema'

export type LevelKey = 'off' | 'low' | 'medium' | 'high' | 'max'
export const LEVEL_KEYS: LevelKey[] = [...THINKING_LEVELS]

export interface ModelFormRow {
  model: string
  thinking: string
  reasoningPassback: string
  contextWindow: any
  defaultMaxTokens: any
  maxTokensParam: string
  supportsTools: string // '' 继承 | 'true' | 'false'
  vision: string        // '' 继承 | 'true' | 'false'
  extraBody: string
  levels: Record<LevelKey, string>
  _open?: boolean
}

function isPlainObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

export function emptyLevels(): Record<LevelKey, string> {
  return { off: '', low: '', medium: '', high: '', max: '' }
}

export function normLevelsMap(map: any): Record<LevelKey, string> {
  const out = emptyLevels()
  if (isPlainObj(map)) {
    for (const k of LEVEL_KEYS) {
      if (isPlainObj(map[k])) out[k] = JSON.stringify(map[k], null, 2)
    }
  }
  return out
}

export function normModelRow(m: any): ModelFormRow {
  const src = typeof m === 'string' ? { model: m } : (m ?? {})
  return {
    model: String(src.model ?? ''),
    thinking: src.thinking ? String(src.thinking) : '',
    reasoningPassback: src.reasoningPassback ? String(src.reasoningPassback) : '',
    contextWindow: src.contextWindow ?? '',
    defaultMaxTokens: src.defaultMaxTokens ?? '',
    maxTokensParam: String(src.maxTokensParam ?? ''),
    supportsTools: typeof src.supportsTools === 'boolean' ? String(src.supportsTools) : '',
    vision: typeof src.vision === 'boolean' ? String(src.vision) : '',
    extraBody: formatJsonObject(src.extraBody),
    levels: normLevelsMap(src.thinkingLevels),
    _open: false,
  }
}

/** Provider 表单行的模型列表规范化：旧配置无 models 时用原 model 字段生成首项（其余继承 Provider 默认） */
export function normModelRows(p: any): ModelFormRow[] {
  if (Array.isArray(p?.models) && p.models.length) return p.models.map(normModelRow)
  const single = String(p?.model ?? '').trim()
  return single ? [normModelRow({ model: single })] : []
}

function positiveIntOr(v: any): number | undefined {
  if (v === '' || v == null) return undefined
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

export function serializeModelRows(rows: ModelFormRow[]): ModelEntry[] {
  return (rows || []).map((r) => {
    const levels: Record<string, Record<string, any>> = {}
    for (const k of LEVEL_KEYS) {
      const txt = (r.levels?.[k] ?? '').trim()
      if (!txt) continue
      const parsed = parseJsonObject(txt)
      if (parsed.ok && parsed.value && Object.keys(parsed.value).length) levels[k] = parsed.value
      else if (parsed.ok) levels[k] = {}
    }
    const extra = parseJsonObject(r.extraBody)
    const out: ModelEntry = { model: String(r.model ?? '').trim() }
    if (r.thinking) out.thinking = r.thinking as ThinkingLevel
    if (Object.keys(levels).length) out.thinkingLevels = levels
    if (r.reasoningPassback) out.reasoningPassback = r.reasoningPassback as ModelEntry['reasoningPassback']
    const cw = positiveIntOr(r.contextWindow)
    const mt = positiveIntOr(r.defaultMaxTokens)
    if (cw !== undefined) out.contextWindow = cw
    if (mt !== undefined) out.defaultMaxTokens = mt
    if (String(r.maxTokensParam ?? '').trim()) out.maxTokensParam = String(r.maxTokensParam).trim()
    if (r.supportsTools === 'true' || r.supportsTools === 'false') out.supportsTools = r.supportsTools === 'true'
    if (r.vision === 'true' || r.vision === 'false') out.vision = r.vision === 'true'
    if (extra.ok && extra.value && Object.keys(extra.value).length) out.extraBody = extra.value
    return out
  })
}

function posIntErr(v: any): boolean {
  if (v === '' || v == null) return false
  const n = Number(v)
  return !Number.isInteger(n) || n < 1
}

export function modelRowErrors(rows: ModelFormRow[]): string[] {
  const errs: string[] = []
  if (!rows.length) errs.push('模型列表至少需要 1 个模型，可批量添加或点击「获取模型列表」')
  const seen = new Set<string>()
  rows.forEach((r, i) => {
    const tag = `模型 #${i + 1}（${String(r.model || '').trim() || '未命名'}）`
    const name = String(r.model ?? '').trim()
    if (!name) errs.push(`模型 #${i + 1}：模型名称不能为空`)
    else if (seen.has(name)) errs.push(`模型名称重复：${name}`)
    seen.add(name)
    if (posIntErr(r.contextWindow)) errs.push(`${tag}：上下文窗口必须是正整数`)
    if (posIntErr(r.defaultMaxTokens)) errs.push(`${tag}：默认输出上限必须是正整数`)
    for (const k of LEVEL_KEYS) {
      const txt = (r.levels?.[k] ?? '').trim()
      if (!txt) continue
      const p = parseJsonObject(txt)
      if (!p.ok) errs.push(`${tag}：思考档位「${k}」附加字段 ${p.error}`)
    }
    const extra = parseJsonObject(r.extraBody)
    if (!extra.ok) errs.push(`${tag}：额外请求体 ${extra.error}`)
  })
  return errs
}

/** 批量解析用户输入的模型名：支持换行、空格、中英文逗号、顿号、分号分隔 */
export function parseModelNamesInput(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of String(text ?? '').split(/[\s,，、;；]+/)) {
    const name = part.trim()
    if (name && !seen.has(name)) { seen.add(name); out.push(name) }
  }
  return out
}

/** 把一批模型名追加到列表末尾（自动跳过已存在名称） */
export function appendModelNames(rows: ModelFormRow[], names: string[]): { added: number; skipped: number } {
  const existing = new Set(rows.map((r) => r.model.trim()).filter(Boolean))
  let added = 0
  let skipped = 0
  for (const raw of names) {
    const name = String(raw ?? '').trim()
    if (!name) continue
    if (existing.has(name)) { skipped++; continue }
    existing.add(name)
    rows.push(normModelRow({ model: name }))
    added++
  }
  return { added, skipped }
}

// ---------- 辅助配置模式（提示词动态生成 + JSON/Markdown 粘贴解析 + 严格校验 + 应用） ----------

export type AssistedModelPatch = Partial<Omit<ModelEntry, 'model'>>

export function buildAssistedPrompt(modelNames: string[]): string {
  const names: string[] = []
  const seen = new Set<string>()
  for (const n of modelNames || []) {
    const name = String(n ?? '').trim()
    if (name && !seen.has(name)) { seen.add(name); names.push(name) }
  }
  if (!names.length) return ''
  const exampleKey = names[0]
  const exampleBody = {
    thinking: 'high',
    thinkingLevels: {
      off: { thinking: { type: 'disabled' } },
      low: { reasoning_effort: 'low' },
      medium: { reasoning_effort: 'medium' },
      high: { reasoning_effort: 'high' },
      max: { reasoning_effort: 'max' },
    },
    reasoningPassback: 'always',
    contextWindow: 128000,
    defaultMaxTokens: 8192,
    maxTokensParam: 'max_tokens',
    supportsTools: true,
    vision: false,
    extraBody: {},
  }
  const tpl: Record<string, any> = {}
  for (const n of names) tpl[n] = exampleBody
  const lines = [
    `我正在配置模型 ${names.join('、')} ，需要使用 Json 格式的配置文件，配置文件的要求格式如下`,
    '```json',
    JSON.stringify(tpl, null, 2),
    '```',
    '',
    '格式要求：',
    `1. 顶层必须是 JSON 对象，key 为模型名称（必须是上面列出的名称：${names.join('、')}），每个模型对应一个配置对象。上面模板为每个模型列出了相同占位结构，请替换为各模型自己的真实参数值。`,
    '2. 每个模型支持的字段（只写该模型实际支持或需要覆盖的字段，不需要的字段直接省略；字段值类型必须正确）：',
    '   - thinking：默认思考档位，字符串，取值只能是 "off" | "low" | "medium" | "high" | "max"。',
    '   - thinkingLevels：各思考档位独立对应的 API 请求体附加字段映射（对象），key 只能是 "off"/"low"/"medium"/"high"/"max"，每个 value 是合并进请求体的 JSON 对象（按该模型厂商官方文档的真实参数填写，例如 {"reasoning_effort":"high"}、{"thinking":{"type":"enabled"}}、{"enable_thinking":true} 等；档位参数名各厂商不同，请查证后填写）。',
    '   - reasoningPassback：思考内容回传方式，字符串，取值 "always" | "when-tools" | "never"。',
    '   - contextWindow：上下文窗口 token 数，正整数（如 128000）。',
    '   - defaultMaxTokens：默认最大输出 token 数，正整数（如 8192）。',
    '   - maxTokensParam：输出上限请求字段名，非空字符串（如 "max_tokens" 或 "max_completion_tokens"）。',
    '   - supportsTools：是否支持工具调用，布尔值 true/false。',
    '   - vision：是否支持图片输入，布尔值 true/false。',
    '   - extraBody：始终合并进请求体的额外 JSON 对象（不要放 temperature）。',
    '3. 不要输出 temperature 字段，不要输出上面未列出的字段，不要写注释，所有值使用合法 JSON 类型（不要用字符串代替数字或布尔值）。',
    '',
    '你需要通过联网搜索收集这些模型的具体信息，输出 Json 格式的配置文件，置于 Markdown 代码块中',
  ]
  return lines.join('\n')
}

/** 从用户粘贴文本中提取 JSON：支持整段 AI Markdown 回复（含 ```json 代码块）或直接粘贴的 JSON */
export function parseAssistedJsonInput(text: string): { ok: boolean; value?: any; error?: string } {
  const s = String(text ?? '').trim()
  if (!s) return { ok: false, error: '请粘贴 JSON 配置或包含 JSON 代码块的回复' }
  const candidates: string[] = []
  const fenceRe = /```[^\n`]*\n([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = fenceRe.exec(s)) !== null) {
    const inner = m[1].trim().replace(/^json\s*/i, '').trim()
    if (inner) candidates.push(inner)
  }
  const inlineFence = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/gi
  while ((m = inlineFence.exec(s)) !== null) candidates.push(m[1].trim())
  candidates.push(s)
  const firstBrace = s.indexOf('{')
  const lastBrace = s.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(s.slice(firstBrace, lastBrace + 1))
  for (const c of candidates) {
    try { return { ok: true, value: JSON.parse(c) } } catch { /* 尝试下一个候选 */ }
  }
  return { ok: false, error: 'JSON 解析失败：请确认粘贴的是合法 JSON 对象或包含完整 JSON 代码块的回复' }
}

const ASSISTED_KEYS = new Set([
  'thinking', 'thinkingLevels', 'reasoningPassback', 'contextWindow', 'defaultMaxTokens',
  'maxTokensParam', 'supportsTools', 'vision', 'extraBody',
])
const PASSBACK_VALUES = ['always', 'when-tools', 'never']
const THINKING_VALUES: readonly string[] = THINKING_LEVELS

export function validateAssistedConfig(input: unknown, allowedModels: string[]): { ok: boolean; errors: string[]; value: Record<string, AssistedModelPatch> } {
  const errors: string[] = []
  const value: Record<string, AssistedModelPatch> = {}
  if (!isPlainObj(input)) return { ok: false, errors: ['配置文件顶层必须是 JSON 对象（{ "模型名": { ... } }）'], value }
  const keys = Object.keys(input)
  if (!keys.length) return { ok: false, errors: ['配置文件为空：至少需要一个模型的配置项'], value }
  const allowed = new Set((allowedModels || []).map((m) => String(m ?? '').trim()).filter(Boolean))

  const unknownModels = keys.filter((k) => !allowed.has(k.trim()))
  if (unknownModels.length) errors.push(`以下模型名不在当前模型列表/勾选范围内：${unknownModels.join('、')}`)

  for (const rawKey of keys) {
    const key = rawKey.trim()
    if (!allowed.has(key)) continue
    const v = (input as Record<string, any>)[rawKey]
    if (!isPlainObj(v) || !Object.keys(v).length) {
      errors.push(`模型「${key}」的配置必须是非空 JSON 对象`)
      continue
    }
    const patch: AssistedModelPatch = {}
    for (const f of Object.keys(v)) {
      if (!ASSISTED_KEYS.has(f)) {
        errors.push(f === 'temperature'
          ? `模型「${key}」不支持 temperature 字段（温度配置已移除）`
          : `模型「${key}」包含不支持的字段「${f}」`)
      }
    }
    if ('thinking' in v) {
      if (typeof v.thinking === 'string' && THINKING_VALUES.includes(v.thinking)) patch.thinking = v.thinking as ThinkingLevel
      else errors.push(`模型「${key}」thinking 必须是 off/low/medium/high/max 之一`)
    }
    if ('thinkingLevels' in v) {
      if (!isPlainObj(v.thinkingLevels)) {
        errors.push(`模型「${key}」thinkingLevels 必须是对象`)
      } else {
        const tl: Record<string, Record<string, any>> = {}
        for (const lk of Object.keys(v.thinkingLevels)) {
          const lv = v.thinkingLevels[lk]
          if (!THINKING_VALUES.includes(lk)) errors.push(`模型「${key}」thinkingLevels 含未知思考档位「${lk}」（仅支持 off/low/medium/high/max）`)
          else if (!isPlainObj(lv)) errors.push(`模型「${key}」thinkingLevels.${lk} 必须是 JSON 对象`)
          else tl[lk] = lv
        }
        if (Object.keys(tl).length) patch.thinkingLevels = tl
      }
    }
    if ('reasoningPassback' in v) {
      if (typeof v.reasoningPassback === 'string' && PASSBACK_VALUES.includes(v.reasoningPassback)) patch.reasoningPassback = v.reasoningPassback as ModelEntry['reasoningPassback']
      else errors.push(`模型「${key}」reasoningPassback 必须是 always/when-tools/never 之一`)
    }
    if ('contextWindow' in v) {
      if (typeof v.contextWindow === 'number' && Number.isInteger(v.contextWindow) && v.contextWindow > 0) patch.contextWindow = v.contextWindow
      else errors.push(`模型「${key}」contextWindow 必须是正整数（数字类型）`)
    }
    if ('defaultMaxTokens' in v) {
      if (typeof v.defaultMaxTokens === 'number' && Number.isInteger(v.defaultMaxTokens) && v.defaultMaxTokens > 0) patch.defaultMaxTokens = v.defaultMaxTokens
      else errors.push(`模型「${key}」defaultMaxTokens 必须是正整数（数字类型）`)
    }
    if ('maxTokensParam' in v) {
      if (typeof v.maxTokensParam === 'string' && v.maxTokensParam.trim()) patch.maxTokensParam = v.maxTokensParam.trim()
      else errors.push(`模型「${key}」maxTokensParam 必须是非空字符串`)
    }
    if ('supportsTools' in v) {
      if (typeof v.supportsTools === 'boolean') patch.supportsTools = v.supportsTools
      else errors.push(`模型「${key}」supportsTools 必须是布尔值 true/false`)
    }
    if ('vision' in v) {
      if (typeof v.vision === 'boolean') patch.vision = v.vision
      else errors.push(`模型「${key}」vision 必须是布尔值 true/false`)
    }
    if ('extraBody' in v) {
      if (isPlainObj(v.extraBody)) patch.extraBody = v.extraBody
      else errors.push(`模型「${key}」extraBody 必须是 JSON 对象`)
    }
    if (Object.keys(patch).length) value[key] = patch
  }
  const ok = errors.length === 0 && Object.keys(value).length > 0
  return { ok, errors: ok ? [] : (errors.length ? errors : ['没有可应用的有效模型配置']), value }
}

export function applyAssistedPatch(row: ModelFormRow, patch: AssistedModelPatch): void {
  if (patch.thinking !== undefined) row.thinking = patch.thinking
  if (patch.reasoningPassback !== undefined) row.reasoningPassback = patch.reasoningPassback
  if (patch.contextWindow !== undefined) row.contextWindow = patch.contextWindow
  if (patch.defaultMaxTokens !== undefined) row.defaultMaxTokens = patch.defaultMaxTokens
  if (patch.maxTokensParam !== undefined) row.maxTokensParam = patch.maxTokensParam
  if (patch.supportsTools !== undefined) row.supportsTools = String(patch.supportsTools)
  if (patch.vision !== undefined) row.vision = String(patch.vision)
  if (patch.extraBody !== undefined) row.extraBody = Object.keys(patch.extraBody).length ? JSON.stringify(patch.extraBody, null, 2) : ''
  if (patch.thinkingLevels) {
    for (const k of LEVEL_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch.thinkingLevels, k)) {
        row.levels[k] = JSON.stringify(patch.thinkingLevels[k], null, 2)
      }
    }
  }
}
