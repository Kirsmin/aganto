import { ref } from 'vue'

export type ColorScheme = 'light' | 'dark' | 'system'
const LS_KEY = 'aganto.colorScheme'

export const colorScheme = ref<ColorScheme>('system')

export function applyScheme(s: ColorScheme) {
  colorScheme.value = s
  document.documentElement.dataset.colorScheme = s
  try { localStorage.setItem(LS_KEY, s) } catch { /* ignore */ }
}

export function initScheme() {
  let saved: string | null = null
  try { saved = localStorage.getItem(LS_KEY) } catch { /* ignore */ }
  const s: ColorScheme = saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system'
  document.documentElement.dataset.colorScheme = s
  colorScheme.value = s
}

export function cycleScheme() {
  const order: ColorScheme[] = ['system', 'light', 'dark']
  const next = order[(order.indexOf(colorScheme.value) + 1) % order.length]
  applyScheme(next)
}

export function schemeLabel(s: ColorScheme): string {
  return s === 'light' ? '浅色' : s === 'dark' ? '深色' : '跟随系统'
}