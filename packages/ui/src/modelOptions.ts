import { providerModels, resolveProviderModel, THINKING_LEVELS, type ProviderProfile, type ThinkingLevel } from '@aganto/schema'

export interface ModelSelection {
  providerId: string
  model: string
}

export interface ModelOption extends ModelSelection {
  key: string
  label: string
  providerName: string
}

/** 无歧义编码 (providerId, model) 选择键 */
export function modelSelectionKey(providerId: string, model: string): string {
  return `${encodeURIComponent(providerId)}|${encodeURIComponent(model)}`
}

export function parseModelSelectionKey(key: string): ModelSelection | null {
  const idx = String(key ?? '').indexOf('|')
  if (idx < 0) return null
  try {
    const providerId = decodeURIComponent(key.slice(0, idx))
    const model = decodeURIComponent(key.slice(idx + 1))
    return providerId && model ? { providerId, model } : null
  } catch { return null }
}

/** 列出所有 Provider 下全部可选模型（同一 Provider 多模型全部展开） */
export function listModelOptions(providers: Array<Pick<ProviderProfile, 'id' | 'model' | 'models'>>): ModelOption[] {
  const out: ModelOption[] = []
  for (const p of providers || []) {
    for (const m of providerModels(p)) {
      out.push({ key: modelSelectionKey(p.id, m.model), providerId: p.id, model: m.model, label: m.label?.trim() || m.model, providerName: p.id })
    }
  }
  return out
}

export function isValidModelSelection(providers: Array<Pick<ProviderProfile, 'id' | 'model' | 'models'>>, sel: ModelSelection | null | undefined): boolean {
  if (!sel || !sel.providerId || !sel.model) return false
  const p = (providers || []).find((x) => x.id === sel.providerId)
  if (!p) return false
  return providerModels(p).some((m) => m.model === sel.model)
}

type ThinkingProvider = Pick<ProviderProfile, 'id' | 'model' | 'models'> & { thinking?: ThinkingLevel }

export function resolveEffectiveThinkingLevel(
  providers: ThinkingProvider[],
  sel: ModelSelection | null | undefined,
  explicit?: ThinkingLevel | null,
): ThinkingLevel {
  if (explicit && THINKING_LEVELS.includes(explicit)) return explicit
  const p = (providers || []).find((x) => x.id === sel?.providerId) ?? (providers || [])[0]
  if (!p) return 'off'
  const models = providerModels(p)
  const entry = models.find((m) => m.model === sel?.model) ?? models[0]
  return entry?.thinking ?? p.thinking ?? 'off'
}

/**
 * 计算当前生效模型选择（无「跟随工作模式」模式）：
 * 1) 显式选择（store/用户点选）；2) 会话头记录的模型；3) 首个 Provider 的首个模型；无可用模型返回 null。
 */
export function resolveEffectiveModelSelection(
  providers: Array<Pick<ProviderProfile, 'id' | 'model' | 'models'>>,
  explicit?: ModelSelection | null,
  sessionSel?: ModelSelection | null,
): ModelSelection | null {
  if (isValidModelSelection(providers, explicit)) return { providerId: explicit!.providerId, model: explicit!.model }
  if (isValidModelSelection(providers, sessionSel)) return { providerId: sessionSel!.providerId, model: sessionSel!.model }
  const first = (providers || [])[0]
  if (!first) return null
  const m = providerModels(first)[0]?.model
  return m ? { providerId: first.id, model: m } : null
}
