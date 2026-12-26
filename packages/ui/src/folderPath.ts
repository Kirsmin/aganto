import type { BrowseDirEntry } from './api'

export interface BrowsePayload {
  path: string
  parent: string | null
  home: string
  entries: BrowseDirEntry[]
  truncated?: boolean
}

export function pathTargetOf(input: string, currentPath: string): { directory: string; prefix: string } | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  const isWin = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes('\\')
  const sep = isWin ? '\\' : '/'
  const normalized = trimmed
  const isAbs = normalized.startsWith('/') || normalized.startsWith('~/') || normalized === '~' || isWin
  if (!isAbs && !normalized.startsWith('./') && !normalized.startsWith('../')) return null
  // 目录结尾视为进入该目录全量展示；否则末段作为前缀过滤
  const endsSep = normalized.endsWith('/') || normalized.endsWith('\\')
  if (endsSep) return { directory: normalized, prefix: '' }
  const lastSepIdx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  const dirPart = lastSepIdx >= 0 ? normalized.slice(0, lastSepIdx + 1) : (isAbs ? sep : (currentPath ? currentPath + sep : ''))
  const base = lastSepIdx >= 0 ? normalized.slice(lastSepIdx + 1) : normalized.replace(/^\.\//, '')
  return { directory: dirPart || sep, prefix: base }
}

export function isAbsoluteLikePathInput(input: string): boolean {
  const t = input.trim()
  return t.startsWith('/') || t === '~' || t.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(t) || t.startsWith('./') || t.startsWith('../')
}

export function isValidFolderNameClient(name: string): boolean {
  if (!name || name !== name.trim() || name === '.' || name === '..') return false
  if (/[\\/\0]/.test(name)) return false
  for (let i = 0; i < name.length; i++) if (name.charCodeAt(i) < 32) return false
  return true
}

export function joinChildPath(parent: string, name: string): string {
  if (!parent) return name
  return parent.endsWith('/') || parent.endsWith('\\') ? parent + name : `${parent}/${name}`
}
