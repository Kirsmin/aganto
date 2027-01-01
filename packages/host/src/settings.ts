import {
  Settings, DEFAULT_SETTINGS, ProviderProfile, WorkProfile, DEFAULT_PROFILE, BUILTIN_PROFILES,
  PluginManifest, resolveProviderModel, DEFAULT_SYSTEM_PROMPT, LEGACY_DEFAULT_SYSTEM_PROMPT,
} from '@aganto/schema'
import type { Store } from '@aganto/store'
import { applyProviderTier } from './llm.js'

const BUILTIN_SEED_KEY = 'builtinProfilesSeeded:v1'

export class Config {
  private cache = new Map<string, any>()

  constructor(private store: Store) {
    this.seedBuiltinProfilesOnce()
    this.migrateDefaultSystemPromptOnce()
  }

  private cached<T>(key: string, load: () => T): T {
    if (!this.cache.has(key)) this.cache.set(key, load())
    return this.cache.get(key)
  }

  get settings(): Settings {
    return this.cached('settings', () => Settings.parse(this.store.kvGet('settings', DEFAULT_SETTINGS)))
  }
  saveSettings(s: Settings) {
    const normalized: Settings = {
      ...s,
      approval: { ...s.approval, timeoutSec: 0, onTimeout: 'wait', reviewMode: s.approval?.reviewMode === 'model' ? 'model' : 'rule' },
    }
    this.store.kvSet('settings', Settings.parse(normalized))
    this.cache.delete('settings')
  }

  get providers(): ProviderProfile[] {
    return this.cached('providers', () => ProviderProfile.array().parse(this.store.kvGet('providers', [])))
  }
  saveProviders(list: ProviderProfile[]) {
    const parsed = ProviderProfile.array().parse(list).map((p) => {
      const first = p.models?.[0]
      return {
        ...p,
        // 默认 model 与模型列表首项保持一致（兼容仍读取 provider.model 的位置）
        ...(first ? { model: first.model } : {}),
        cacheUsageFields: 'default' as const,
      }
    })
    this.store.kvSet('providers', parsed)
    this.cache.delete('providers')
  }
  provider(id: string): ProviderProfile | null { return this.providers.find((p) => p.id === id) ?? null }

  private seedBuiltinProfilesOnce() {
    try {
      if (this.store.kvGet(BUILTIN_SEED_KEY, false)) return
      const raw = this.store.kvGet<WorkProfile[] | null>('profiles', null)
      const list = Array.isArray(raw) ? WorkProfile.array().parse(raw) : [DEFAULT_PROFILE]
      const merged = [...list]
      for (const bp of BUILTIN_PROFILES) {
        if (!merged.some((p) => p.id === bp.id)) merged.push(structuredClone(bp))
      }
      this.store.kvSet('profiles', WorkProfile.array().parse(merged))
      this.store.kvSet(BUILTIN_SEED_KEY, true)
    } catch {
      try { this.store.kvSet(BUILTIN_SEED_KEY, true) } catch { /* 忽略 */ }
    }
  }

  /** 存量默认工作模式提示词一次性升级：仅在仍是旧版默认原文时替换，用户自定义文案不覆盖 */
  private migrateDefaultSystemPromptOnce() {
    const KEY = 'defaultSystemPromptMigrated:v2'
    try {
      if (this.store.kvGet(KEY, false)) return
      const raw = this.store.kvGet<WorkProfile[] | null>('profiles', null)
      if (Array.isArray(raw) && raw.length) {
        const next = raw.map((p) => (p && p.id === 'default' && p.systemPrompt === LEGACY_DEFAULT_SYSTEM_PROMPT)
          ? { ...p, systemPrompt: DEFAULT_SYSTEM_PROMPT } : p)
        if (next.some((p, i) => p !== raw[i])) {
          this.store.kvSet('profiles', WorkProfile.array().parse(next))
          this.cache.delete('profiles')
        }
      }
      this.store.kvSet(KEY, true)
    } catch {
      try { this.store.kvSet(KEY, true) } catch { /* 忽略 */ }
    }
  }

  /** 显式恢复缺失的内置工作模式（不覆盖用户已有的同名模式） */
  ensureBuiltinProfiles(): WorkProfile[] {
    const cur = this.profiles
    const next = [...cur]
    for (const bp of BUILTIN_PROFILES) {
      if (!next.some((p) => p.id === bp.id)) next.push(structuredClone(bp))
    }
    if (next.length !== cur.length) this.saveProfiles(next)
    return this.profiles
  }

  get profiles(): WorkProfile[] {
    return this.cached('profiles', () => {
      const list = WorkProfile.array().parse(this.store.kvGet('profiles', [DEFAULT_PROFILE]))
      const effective = list.length ? list : [DEFAULT_PROFILE]
      // 启用了 subagent 的工作模式自动具备子代理列表/监视/控制能力（旧配置无需手动补勾）
      return effective.map((p) => {
        if (!p.tools.includes('subagent') && !p.tools.includes('*')) return p
        const extra = ['list_agents', 'agent_output', 'agent_control'].filter((t) => !p.tools.includes(t))
        return extra.length ? { ...p, tools: [...p.tools, ...extra] } : p
      })
    })
  }
  saveProfiles(list: WorkProfile[]) {
    const ids = new Set<string>()
    for (const p of list) {
      if (!p.id || !p.id.trim()) throw new Error('工作模式 id 不能为空')
      if (ids.has(p.id)) throw new Error(`工作模式 id 重复: ${p.id}`)
      ids.add(p.id)
    }
    const parsed = WorkProfile.array().parse(list)
    this.store.kvSet('profiles', parsed)
    this.cache.delete('profiles')
  }
  profile(id: string): WorkProfile | null { return this.profiles.find((p) => p.id === id) ?? null }

  get plugins(): PluginManifest[] {
    return this.cached('plugins', () => PluginManifest.array().parse(this.store.kvGet('plugins', [])))
  }
  savePlugins(list: PluginManifest[]) {
    this.store.kvSet('plugins', PluginManifest.array().parse(list))
    this.cache.delete('plugins')
  }

  // token 估算校准系数：按 providerId+model 区分（换模型后比例不串用）；旧 key 作回退
  calibration(providerId: string, model?: string): number {
    if (model) {
      const v = this.store.kvGet<number | null>(`calib:${providerId}:${model}`, null)
      if (typeof v === 'number' && Number.isFinite(v)) return v
    }
    return this.store.kvGet(`calib:${providerId}`, 1)
  }
  calibrate(providerId: string, estimate: number, actualInput: number, model?: string) {
    if (estimate <= 0 || actualInput <= 0) return
    const ratio = actualInput / estimate
    const key = model ? `calib:${providerId}:${model}` : `calib:${providerId}`
    const prev = model ? this.calibration(providerId, model) : this.calibration(providerId)
    this.store.kvSet(key, prev * 0.7 + ratio * 0.3)
  }

  /** 基础 provider：profile.providerId 为空时回退到首个已配置 provider；显式指定的 provider 不存在则不静默换模型 */
  baseProviderForProfile(profile: WorkProfile): ProviderProfile | null {
    return profile.providerId ? this.provider(profile.providerId) : (this.providers[0] ?? null)
  }

  /** 解析工作模式使用的 provider：应用用户自定义档位（model / thinking / maxTokens 覆盖） */
  providerForProfile(profile: WorkProfile): ProviderProfile | null {
    const provider = this.baseProviderForProfile(profile)
    return provider ? applyProviderTier(provider, profile.tier) : null
  }

  providerIdForProfile(profile: WorkProfile): string {
    return this.baseProviderForProfile(profile)?.id ?? ''
  }

  /** 按 providerId（缺省首个 Provider）与可选模型名解析实际请求用的 ProviderProfile（合并模型级覆盖） */
  resolveModelProvider(providerId?: string | null, model?: string | null): ProviderProfile | null {
    const base = providerId ? this.provider(providerId) : (this.providers[0] ?? null)
    if (!base) return null
    return resolveProviderModel(base, model)
  }
}
