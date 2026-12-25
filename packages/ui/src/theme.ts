import { ref } from 'vue'

export type ColorScheme = 'light' | 'dark' | 'system'
export type FontScale = 'small' | 'medium' | 'large'

const LS_KEY = 'aganto.colorScheme'
const LS_FONT = 'aganto.fontScale'

export const colorScheme = ref<ColorScheme>('system')
export const fontScale = ref<FontScale>('medium')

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
  el.dataset.fontScale = fontScale.value
}

export function applyScheme(s: ColorScheme) {
  colorScheme.value = s
  try { localStorage.setItem(LS_KEY, s) } catch { /* ignore */ }
  paint()
}

export function applyFontScale(s: FontScale) {
  fontScale.value = s
  try { localStorage.setItem(LS_FONT, s) } catch { /* ignore */ }
  paint()
}

export function initScheme() {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(LS_KEY)
    const fs = localStorage.getItem(LS_FONT)
    fontScale.value = fs === 'small' || fs === 'medium' || fs === 'large' ? fs : 'medium'
  } catch { /* ignore */ }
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
