import {
  Settings, DEFAULT_SETTINGS, ProviderProfile, WorkProfile, DEFAULT_PROFILE,
  PluginManifest,
} from '@aganto/schema'
import type { Store } from '@aganto/store'
import { applyProviderTier } from './llm.js'

/** 解析结果缓存：settings/providers/profiles 高频读取，避免每次 zod 全量 parse */
export class Config {
  private cache = new Map<string, any>()

  constructor(private store: Store) {}

  private cached<T>(key: string, load: () => T): T {
    if (!this.cache.has(key)) this.cache.set(key, load())
    return this.cache.get(key)
  }

  get settings(): Settings {
    return this.cached('settings', () => Settings.parse(this.store.kvGet('settings', DEFAULT_SETTINGS)))
  }
  saveSettings(s: Settings) {
    this.store.kvSet('settings', Settings.parse(s))
    this.cache.delete('settings')
  }

  get providers(): ProviderProfile[] {
    return this.cached('providers', () => ProviderProfile.array().parse(this.store.kvGet('providers', [])))
  }
  saveProviders(list: ProviderProfile[]) {
    this.store.kvSet('providers', ProviderProfile.array().parse(list))
    this.cache.delete('providers')
  }
  provider(id: string): ProviderProfile | null { return this.providers.find((p) => p.id === id) ?? null }

  get profiles(): WorkProfile[] {
    return this.cached('profiles', () => {
      const list = WorkProfile.array().parse(this.store.kvGet('profiles', [DEFAULT_PROFILE]))
      return list.length ? list : [DEFAULT_PROFILE]
    })
  }
  saveProfiles(list: WorkProfile[]) {
    this.store.kvSet('profiles', WorkProfile.array().parse(list))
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

  /** 解析工作模式使用的 provider：应用用户自定义档位（model / thinking / maxTokens 覆盖） */
  providerForProfile(profile: WorkProfile): ProviderProfile | null {
    const provider = this.provider(profile.providerId)
    return provider ? applyProviderTier(provider, profile.tier) : null
  }
}