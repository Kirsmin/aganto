// 敏感规则「辅助配置」纯逻辑：提示词生成 + JSON 校验 + 应用（便于 bun test）
// 流程与 providerForm 的辅助配置一致：生成提示词 → 用户复制给 AI → 粘贴返回 JSON → 校验 → 应用/保存
import { RULE_KIND_OPTIONS } from './utils'
import { parseAssistedJsonInput } from './providerForm'

export interface AssistedRule {
  id: string
  kind: string
  pattern?: string
  enabled: boolean
}

const KIND_IDS: string[] = RULE_KIND_OPTIONS.map((o) => o.id)
const RULE_KEYS = new Set(['id', 'kind', 'pattern', 'enabled'])

function isPlainObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 基于现有规则列表与规则类型选项生成给 AI 的提示词 */
export function buildRulesAssistedPrompt(rules: any[] | undefined): string {
  const kindLines = RULE_KIND_OPTIONS.map((o) =>
    `   - "${o.id}"：${o.label}（${o.hint}）${o.needsPattern ? '，必须提供非空 pattern（路径通配符）' : '，不需要 pattern'}`)
  const current = JSON.stringify(Array.isArray(rules) ? rules : [], null, 2)
  const lines = [
    '请帮我管理 Aganto 的敏感操作规则列表（命中规则的敏感操作在执行前需要用户确认）。',
    '',
    '规则类型（kind 只能取以下值）：',
    ...kindLines,
    '',
    '当前规则列表（JSON，请在此基础上按我的需求增删改）：',
    '```json',
    current,
    '```',
    '',
    '要求：',
    '1. 返回修改后的完整规则列表：顶层为 JSON 数组，每个元素为 { "id": string, "kind": string, "pattern"?: string, "enabled": boolean }。',
    '2. id 必须唯一；新增规则可省略 id（会自动生成）。',
    '3. kind 为 "path-glob" 时必须提供非空 pattern（路径通配符，如 "**/.ssh/**"）；其他类型不要提供 pattern。',
    '4. enabled 为布尔值 true/false（省略视为 true）。',
    '5. 不要包含未列出的字段；布尔值不加引号。',
    '6. 仅输出一个 Markdown JSON 代码块。',
  ]
  return lines.join('\n')
}

/** 解析用户粘贴文本（支持 ```json 代码块包裹）并校验为规则列表 */
export function parseRulesAssistedInput(text: string): { ok: boolean; errors: string[]; value: AssistedRule[] } {
  const parsed = parseAssistedJsonInput(text)
  if (!parsed.ok) return { ok: false, errors: [parsed.error || 'JSON 解析失败'], value: [] }
  return validateRulesAssisted(parsed.value)
}

/** 校验 AI 返回的规则列表：kind 合法、path-glob 必填 pattern、id 去重/自动生成、enabled 布尔 */
export function validateRulesAssisted(input: unknown): { ok: boolean; errors: string[]; value: AssistedRule[] } {
  const errors: string[] = []
  const value: AssistedRule[] = []
  // 顶层为数组；也兼容 { "rules": [...] } 包裹
  const list = Array.isArray(input) ? input : (isPlainObj(input) && Array.isArray(input.rules) ? input.rules : null)
  if (!list) return { ok: false, errors: ['配置顶层必须是规则数组（[ { "kind": ... }, ... ]）'], value: [] }

  // 先收集显式 id，供自动生成时避让
  const usedIds = new Set<string>()
  for (const item of list) {
    if (isPlainObj(item) && typeof item.id === 'string' && item.id.trim()) usedIds.add(item.id.trim())
  }
  let autoSeq = 0
  const nextAutoId = (): string => {
    let id = ''
    do { id = `rule-${++autoSeq}` } while (usedIds.has(id))
    usedIds.add(id)
    return id
  }

  const seen = new Set<string>()
  list.forEach((item: any, i: number) => {
    const tag = `规则 #${i + 1}`
    if (!isPlainObj(item)) { errors.push(`${tag}：必须是 JSON 对象`); return }
    for (const f of Object.keys(item)) {
      if (!RULE_KEYS.has(f)) errors.push(`${tag}：包含不支持的字段「${f}」`)
    }
    const kind = typeof item.kind === 'string' ? item.kind.trim() : ''
    if (!KIND_IDS.includes(kind)) {
      errors.push(`${tag}：kind 必须是 ${KIND_IDS.join('/')} 之一`)
      return
    }
    const opt = RULE_KIND_OPTIONS.find((o) => o.id === kind)!
    let pattern: string | undefined
    if (opt.needsPattern) {
      if (typeof item.pattern !== 'string' || !item.pattern.trim()) {
        errors.push(`${tag}（${kind}）：必须提供非空 pattern`)
        return
      }
      pattern = item.pattern.trim()
    } else if ('pattern' in item) {
      errors.push(`${tag}（${kind}）：该类型不需要 pattern 字段`)
      return
    }
    let id: string
    if ('id' in item) {
      if (typeof item.id !== 'string' || !item.id.trim()) { errors.push(`${tag}：id 必须是非空字符串`); return }
      id = item.id.trim()
      if (seen.has(id)) { errors.push(`${tag}：id 重复（${id}）`); return }
    } else {
      id = nextAutoId()
    }
    seen.add(id)
    let enabled = true
    if ('enabled' in item) {
      if (typeof item.enabled !== 'boolean') { errors.push(`${tag}：enabled 必须是布尔值 true/false`); return }
      enabled = item.enabled
    }
    value.push({ id, kind, ...(pattern !== undefined ? { pattern } : {}), enabled })
  })

  const ok = errors.length === 0
  return { ok, errors: ok ? [] : errors, value: ok ? value : [] }
}

/** 应用：整体替换 settings.sensitiveRules（引用变更触发 dirty 快照 diff）；返回是否成功 */
export function applyRulesAssisted(settings: { sensitiveRules?: any[] } | null | undefined, rules: AssistedRule[]): boolean {
  if (!settings) return false
  settings.sensitiveRules = rules.map((r) => ({ ...r }))
  return true
}