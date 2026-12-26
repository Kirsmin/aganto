import { ref } from 'vue'

export type FontTarget = 'ui' | 'mono'
export type FontMode = 'default' | 'custom'

export interface FontTargetPrefs {
  mode: FontMode
  families: string[]
}

export type FontPrefsMap = Record<FontTarget, FontTargetPrefs>

export const FONT_TARGETS: FontTarget[] = ['ui', 'mono']

export const TARGET_CSS_VAR: Record<FontTarget, string> = {
  ui: '--font-ui',
  mono: '--font-mono',
}

export const TARGET_FALLBACK: Record<FontTarget, string> = {
  ui: 'sans-serif',
  mono: 'monospace',
}

const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'math', 'emoji', 'fangsong',
])
const SYSTEM_KEYWORDS = new Set(['-apple-system', 'blinkmacsystemfont'])

const LS_KEY = 'aganto.fontPrefs'

export function defaultFontPrefs(): FontPrefsMap {
  return {
    ui: { mode: 'default', families: [] },
    mono: { mode: 'default', families: [] },
  }
}

export function isGenericOrSystemFamily(family: string): boolean {
  const n = family.trim().toLowerCase()
  return GENERIC_FAMILIES.has(n) || SYSTEM_KEYWORDS.has(n)
}

/** 字体名转 CSS font-family 片段：通用关键字与系统关键字不加引号，其余加双引号并转义 */
export function quoteFontFamily(family: string): string {
  const f = family.trim()
  if (!f) return ''
  if (isGenericOrSystemFamily(f)) return f
  return `"${f.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** 解析逗号分隔字体栈（去首尾引号、去空白、大小写不敏感去重、保序） */
export function parseFontFamilyList(value: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of String(value ?? '').split(',')) {
    let f = part.trim()
    if ((f.startsWith('"') && f.endsWith('"')) || (f.startsWith("'") && f.endsWith("'"))) f = f.slice(1, -1).trim()
    if (!f) continue
    const k = f.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(f)
  }
  return out
}

export function cleanFamilyList(list: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list || []) {
    const f = String(item ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim()
    if (!f || /[;\r\n{}]/.test(f)) continue // 拒绝可能破坏 CSS 声明的字符
    const k = f.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(f)
  }
  return out
}

/** 构建按优先级排列的 fallback CSS font-family 字符串；空列表返回 '' */
export function buildFontStack(families: readonly string[], target: FontTarget): string {
  const clean = cleanFamilyList(families)
  if (!clean.length) return ''
  const parts = clean.map(quoteFontFamily)
  const hasFallback = clean.some((f) => {
    const n = f.toLowerCase()
    return target === 'mono' ? (n === 'monospace' || n === 'ui-monospace') : (n === 'sans-serif' || n === 'serif' || n === 'system-ui')
  })
  if (!hasFallback) parts.push(TARGET_FALLBACK[target])
  return parts.join(', ')
}

export function moveFamilyInList(list: readonly string[], index: number, delta: -1 | 1): string[] {
  const out = [...list]
  const to = index + delta
  if (index < 0 || index >= out.length || to < 0 || to >= out.length) return out
  const [item] = out.splice(index, 1)
  out.splice(to, 0, item)
  return out
}

export function removeFamilyFromList(list: readonly string[], index: number): string[] {
  if (index < 0 || index >= list.length) return [...list]
  return list.filter((_, i) => i !== index)
}

export function addFamilyToList(list: readonly string[], family: string): string[] {
  const clean = cleanFamilyList([family])
  if (!clean.length) return [...list]
  const name = clean[0]
  if (list.some((f) => f.toLowerCase() === name.toLowerCase())) return [...list]
  return [...list, name]
}

export function effectiveTargetStack(prefs: FontTargetPrefs, target: FontTarget): string {
  if (prefs.mode !== 'custom' || !prefs.families.length) return ''
  return buildFontStack(prefs.families, target)
}

export function normalizeFontPrefs(raw: any): FontPrefsMap {
  const base = defaultFontPrefs()
  if (!raw || typeof raw !== 'object') return base
  for (const t of FONT_TARGETS) {
    const r = raw[t]
    if (!r || typeof r !== 'object') continue
    base[t] = {
      mode: r.mode === 'custom' ? 'custom' : 'default',
      families: Array.isArray(r.families) ? cleanFamilyList(r.families) : [],
    }
  }
  return base
}

export function applyFontPrefsToDocument(prefs: FontPrefsMap, doc?: Document): void {
  const d = doc ?? (typeof document !== 'undefined' ? document : undefined)
  if (!d?.documentElement) return
  for (const t of FONT_TARGETS) {
    const stack = effectiveTargetStack(prefs[t], t)
    const style = d.documentElement.style
    if (stack) style.setProperty(TARGET_CSS_VAR[t], stack)
    else style.removeProperty(TARGET_CSS_VAR[t])
  }
}

function loadStoredPrefs(): FontPrefsMap {
  try {
    if (typeof localStorage === 'undefined') return defaultFontPrefs()
    const raw = localStorage.getItem(LS_KEY)
    return raw ? normalizeFontPrefs(JSON.parse(raw)) : defaultFontPrefs()
  } catch { return defaultFontPrefs() }
}

export const fontPrefs = ref<FontPrefsMap>(loadStoredPrefs())

export function saveFontPrefs(next: FontPrefsMap) {
  fontPrefs.value = next
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(next))
  } catch { /* 隐私模式等存储失败仍保持内存生效 */ }
  applyFontPrefsToDocument(fontPrefs.value)
}

export function initFontPrefs() {
  fontPrefs.value = loadStoredPrefs()
  applyFontPrefsToDocument(fontPrefs.value)
}

export function setFontMode(target: FontTarget, mode: FontMode) {
  const cur = fontPrefs.value[target]
  let families = cur.families
  if (mode === 'custom' && !families.length) families = prefillFamilies(target)
  saveFontPrefs({ ...fontPrefs.value, [target]: { mode, families } })
}

export function setFontFamilies(target: FontTarget, families: string[]) {
  const mode = fontPrefs.value[target].mode === 'custom' || families.length > 0 ? 'custom' : 'default'
  saveFontPrefs({
    ...fontPrefs.value,
    [target]: { mode, families: cleanFamilyList(families) },
  })
}

/** 切换到自定义模式且列表为空时，以当前计算出的字体栈作为起点（去掉末尾通用项之外保持原序） */
export function prefillFamilies(target: FontTarget): string[] {
  try {
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
      const raw = getComputedStyle(document.documentElement).getPropertyValue(TARGET_CSS_VAR[target])
      const list = parseFontFamilyList(raw)
      if (list.length) return cleanFamilyList(list)
    }
  } catch { /* 忽略 */ }
  return target === 'mono'
    ? ['ui-monospace', 'SF Mono', 'Menlo', 'Consolas']
    : ['-apple-system', 'system-ui', 'PingFang SC', 'Microsoft YaHei']
}

// ---------- 浏览器本地字体列表导入 ----------

interface LocalFontFaceLike { family?: unknown; fullName?: unknown; style?: unknown }
interface QueryLocalFontsWindow { queryLocalFonts?: () => Promise<LocalFontFaceLike[]> }

/** Canvas 探测常见字体候选表（queryLocalFonts 不可用/未授权时的兜底自动导入来源） */
export const COMMON_FONT_CANDIDATES: string[] = [
  // 系统界面 / 无衬线
  'Inter', 'SF Pro Text', 'Roboto', 'Segoe UI', 'Segoe UI Variable Text', 'Helvetica Neue', 'Helvetica', 'Arial',
  'Ubuntu', 'Cantarell', 'Noto Sans', 'DejaVu Sans', 'Liberation Sans', 'Tahoma', 'Verdana', 'Open Sans', 'Source Sans Pro',
  // 中文与 CJK 常见字体
  'PingFang SC', 'PingFang TC', 'Microsoft YaHei', 'Microsoft JhengHei', 'Noto Sans CJK SC', 'Noto Sans SC',
  'Source Han Sans SC', 'Source Han Sans CN', 'Hiragino Sans GB', 'WenQuanYi Micro Hei', 'SimHei', 'SimSun',
  'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', 'Kaiti SC',
  // 等宽 / 编程字体
  'JetBrains Mono', 'Fira Code', 'Fira Mono', 'Cascadia Code', 'Cascadia Mono', 'SF Mono', 'Menlo', 'Monaco',
  'Consolas', 'DejaVu Sans Mono', 'Liberation Mono', 'Ubuntu Mono', 'Hack', 'Inconsolata', 'Source Code Pro',
  'IBM Plex Mono', 'Roboto Mono', 'Space Mono', 'PT Mono', 'Courier New', 'Courier',
  'Sarasa Mono SC', 'Sarasa Term SC', 'Maple Mono', 'Maple Mono NF', 'JetBrains Mono NL', 'Victor Mono', 'Iosevka', 'Iosevka Term',
  'LXGW WenKai Mono', 'LXGW WenKai',
]

export function fontAvailableCanvas(family: string, doc?: Document): boolean {
  const d = doc ?? (typeof document !== 'undefined' ? document : undefined)
  if (!d) return false
  try {
    const ctx = d.createElement('canvas').getContext('2d')
    if (!ctx) return false
    const sample = 'mmmmmmmmmmlliWWWW@#0123'
    const probe = (font: string) => { ctx.font = font; return ctx.measureText(sample).width }
    const bases = ['monospace', 'sans-serif', 'serif']
    const quoted = quoteFontFamily(family)
    return bases.some((base) => {
      const baseWidth = probe(`72px ${base}`)
      return probe(`72px ${quoted}, ${base}`) !== baseWidth
    })
  } catch { return false }
}

export function detectCommonFonts(doc?: Document): string[] {
  return COMMON_FONT_CANDIDATES.filter((f) => fontAvailableCanvas(f, doc)).sort((a, b) => a.localeCompare(b))
}

export interface LocalFontsResult {
  families: string[]
  viaApi: boolean // 是否来自完整 Local Font Access API
  state: 'ready' | 'unsupported' | 'denied' | 'error'
}

const fontAliases = new Map<string, Set<string>>()

export function fontSearchAliases(family: string): ReadonlySet<string> {
  return fontAliases.get(family) ?? new Set()
}

function mergeAliases(list: LocalFontFaceLike[]) {
  fontAliases.clear()
  for (const f of list) {
    if (typeof f?.family !== 'string' || !f.family) continue
    const set = fontAliases.get(f.family) ?? new Set<string>()
    if (typeof f.fullName === 'string' && f.fullName) set.add(f.fullName.toLowerCase())
    fontAliases.set(f.family, set)
  }
}

/** 静默导入：仅在权限已授予时调用 queryLocalFonts，否则自动用 Canvas 探测常见浏览器字体（不弹授权框） */
export async function autoImportLocalFonts(): Promise<LocalFontsResult> {
  const win = typeof window !== 'undefined' ? (window as unknown as QueryLocalFontsWindow) : undefined
  const nav = typeof navigator !== 'undefined' ? (navigator as any) : undefined
  if (typeof win?.queryLocalFonts === 'function' && typeof nav?.permissions?.query === 'function') {
    try {
      const status = await nav.permissions.query({ name: 'local-fonts' })
      if (status.state === 'granted') {
        try {
          const faces = await win.queryLocalFonts()
          mergeAliases(faces)
          const set = new Set<string>()
          for (const f of faces) if (typeof f?.family === 'string' && f.family.trim()) set.add(f.family.trim())
          return { families: [...set].sort((a, b) => a.localeCompare(b)), viaApi: true, state: 'ready' }
        } catch { /* 继续走探测兜底 */ }
      }
    } catch { /* 某些浏览器不支持 local-fonts 权限描述符 */ }
  }
  const detected = detectCommonFonts()
  const hasApi = typeof win?.queryLocalFonts === 'function'
  return { families: detected, viaApi: false, state: detected.length ? 'ready' : (hasApi ? 'denied' : 'unsupported') }
}

/** 主动请求完整本机字体列表（用户点击按钮触发授权弹窗）；被拒绝/不支持时保留自动探测结果 */
export async function requestFullLocalFonts(): Promise<LocalFontsResult> {
  const win = typeof window !== 'undefined' ? (window as unknown as QueryLocalFontsWindow) : undefined
  if (typeof win?.queryLocalFonts === 'function') {
    try {
      const faces = await win.queryLocalFonts()
      mergeAliases(faces)
      const set = new Set<string>()
      for (const f of faces) if (typeof f?.family === 'string' && f.family.trim()) set.add(f.family.trim())
      return { families: [...set].sort((a, b) => a.localeCompare(b)), viaApi: true, state: 'ready' }
    } catch (e: any) {
      const name = e?.name ?? ''
      const state = name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'error'
      return { families: detectCommonFonts(), viaApi: false, state }
    }
  }
  return { families: detectCommonFonts(), viaApi: false, state: 'unsupported' }
}
