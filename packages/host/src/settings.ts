import {
  Settings, DEFAULT_SETTINGS, ProviderProfile, WorkProfile, DEFAULT_PROFILE,
  PluginManifest, PROVIDER_PRESETS,
} from '@aganto/schema'
import type { Store } from '@aganto/store'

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

  // token 估算校准系数：providerId → actual/estimate 滑动平均
  calibration(providerId: string): number {
    return this.store.kvGet(`calib:${providerId}`, 1)
  }
  calibrate(providerId: string, estimate: number, actualInput: number) {
    if (estimate <= 0 || actualInput <= 0) return
    const ratio = actualInput / estimate
    const prev = this.calibration(providerId)
    this.store.kvSet(`calib:${providerId}`, prev * 0.7 + ratio * 0.3)
  }

  preset(name: string): Partial<ProviderProfile> | null { return PROVIDER_PRESETS[name] ?? null }
}