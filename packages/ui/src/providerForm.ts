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
