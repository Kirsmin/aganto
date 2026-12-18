import { ref } from 'vue'

export type ColorScheme = 'light' | 'dark' | 'system'
const LS_KEY = 'aganto.colorScheme'

export const colorScheme = ref<ColorScheme>('system')

// 系统偏好只在这里解析一次 → CSS 里只需要两套（light/dark）令牌，
// 不再复制一遍 @media prefers-color-scheme 的暗色块。
const mq = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null

export function resolvedScheme(s: ColorScheme): 'light' | 'dark' {
  if (s === 'system') return mq?.matches ? 'dark' : 'light'
  return s
}

function paint() {
  const el = document.documentElement
  el.dataset.colorScheme = resolvedScheme(colorScheme.value)
  el.dataset.colorSchemePref = colorScheme.value
}

export function applyScheme(s: ColorScheme) {
  colorScheme.value = s
  try { localStorage.setItem(LS_KEY, s) } catch { /* ignore */ }
  paint()
}

export function initScheme() {
  let saved: string | null = null
  try { saved = localStorage.getItem(LS_KEY) } catch { /* ignore */ }
  colorScheme.value = saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system'
  paint()
  mq?.addEventListener?.('change', () => { if (colorScheme.value === 'system') paint() })
}

export function schemeLabel(s: ColorScheme): string {
  return s === 'light' ? '浅色' : s === 'dark' ? '深色' : '跟随系统'
}

export function schemeIcon(s: ColorScheme): string {
  return s === 'light' ? 'sun' : s === 'dark' ? 'moon' : 'monitor'
}
