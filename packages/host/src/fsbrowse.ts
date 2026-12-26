import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const RECENT_ROOTS_LIMIT = 8

export class FsBrowseError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 = 400, public code = 'FS_INVALID') {
    super(message)
    this.name = 'FsBrowseError'
  }
}

export function expandHome(input: string): string {
  const s = String(input ?? '').trim()
  const home = os.homedir() || process.env.HOME || ''
  if (s === '~') return home || s
  if (s.startsWith('~/') || (process.platform === 'win32' && s.startsWith('~\\'))) return home ? path.join(home, s.slice(2)) : s
  return s
}

function mapFsErr(err: unknown, target: string): FsBrowseError {
  const code = (err as NodeJS.ErrnoException)?.code
  if (err instanceof FsBrowseError) return err
  if (code === 'EACCES' || code === 'EPERM') return new FsBrowseError(`permission denied: ${target}`, 403, 'FS_PERMISSION_DENIED')
  if (code === 'EEXIST') return new FsBrowseError(`path already exists: ${target}`, 409, 'FS_ALREADY_EXISTS')
  if (code === 'ENOENT' || code === 'ENOTDIR') return new FsBrowseError(`directory not found: ${target}`, 404, 'FS_PATH_NOT_FOUND')
  return new FsBrowseError(`cannot access directory: ${target}`, 400, 'FS_ERROR')
}

function realDirOrThrow(rawPath: string, requireAbsolute: boolean): string {
  const expanded = expandHome(rawPath)
  if (!expanded) throw new FsBrowseError('path is required', 400)
  if (requireAbsolute && !path.isAbsolute(expanded)) throw new FsBrowseError(`path must be absolute: ${expanded}`, 400)
  const abs = path.resolve(expanded)
  let real: string
  try {
    real = fs.realpathSync(abs)
  } catch (e) {
    throw mapFsErr(e, abs)
  }
  let st: fs.Stats
  try {
    st = fs.statSync(real)
  } catch (e) {
    throw mapFsErr(e, real)
  }
  if (!st.isDirectory()) throw new FsBrowseError(`path is not a directory: ${real}`, 400, 'FS_NOT_DIRECTORY')
  return real
}

function realpathSafe(p: string): string {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

export interface BrowseDirEntry { name: string; path: string; isDir: true; isGit: boolean; alreadyAdded: boolean }

export function browseDir(
  target: string | undefined,
  projects: Array<{ path: string }> = [],
): { path: string; parent: string | null; home: string; entries: BrowseDirEntry[]; truncated: boolean } {
  const home = os.homedir()
  const start = target && target.trim() ? target : home
  const realDir = realDirOrThrow(start, true)
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(realDir, { withFileTypes: true })
  } catch (e) {
    throw mapFsErr(e, realDir)
  }
  const dirs: Array<{ name: string; path: string }> = []
  for (const d of dirents) {
    if (d.isDirectory()) dirs.push({ name: d.name, path: path.join(realDir, d.name) })
    else if (d.isSymbolicLink()) {
      try {
        const full = path.join(realDir, d.name)
        if (fs.statSync(full).isDirectory()) dirs.push({ name: d.name, path: full })
      } catch { /* 断链或无权限跳过 */ }
    }
  }
  dirs.sort((a, b) => {
    const aDot = a.name.startsWith('.')
    const bDot = b.name.startsWith('.')
    if (aDot !== bDot) return aDot ? 1 : -1
    return a.name.localeCompare(b.name)
  })
  const MAX_ENTRIES = 2000
  const truncated = dirs.length > MAX_ENTRIES
  const shown = truncated ? dirs.slice(0, MAX_ENTRIES) : dirs
  const projectReals = new Set(projects.map((p) => realpathSafe(p.path)))
  const entries: BrowseDirEntry[] = shown.map((d, i) => ({
    name: d.name,
    path: d.path,
    isDir: true,
    isGit: i < 200 ? fs.existsSync(path.join(d.path, '.git')) : false,
    alreadyAdded: projectReals.has(realpathSafe(d.path)),
  }))
  const parent = path.dirname(realDir)
  return { path: realDir, parent: parent === realDir ? null : parent, home, entries, truncated }
}

export function homeInfo(projects: Array<{ path: string; createdAt?: number }>): { home: string; recentRoots: string[] } {
  const sorted = [...projects].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const recentRoots: string[] = []
  const seen = new Set<string>()
  for (const p of sorted) {
    const key = realpathSafe(p.path)
    if (seen.has(key)) continue
    seen.add(key)
    recentRoots.push(p.path)
    if (recentRoots.length >= RECENT_ROOTS_LIMIT) break
  }
  return { home: os.homedir(), recentRoots }
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

export function isValidNewFolderName(name: string): boolean {
  if (!name || name !== name.trim() || name === '.' || name === '..') return false
  if (/[\\/\0]/.test(name)) return false
  for (let i = 0; i < name.length; i++) if (name.charCodeAt(i) < 32) return false
  if (process.platform === 'win32' && (/[<>:"|?*]/.test(name) || name.endsWith('.') || WIN_RESERVED.test(name))) return false
  return true
}

export function mkdirDir(target: string): { path: string } {
  const expanded = expandHome(target)
  if (!expanded || !path.isAbsolute(expanded)) throw new FsBrowseError(`path must be absolute: ${expanded}`, 400)
  const trimmedSep = expanded.replace(/[\\/]+$/, '')
  const rawName = trimmedSep.split(/[\\/]/).pop() ?? ''
  if (!isValidNewFolderName(rawName)) throw new FsBrowseError(`invalid folder name: ${rawName}`, 400)
  const abs = path.resolve(expanded)
  const parent = path.dirname(abs)
  const name = path.basename(abs)
  if (abs === parent || name !== rawName || !isValidNewFolderName(name)) throw new FsBrowseError(`invalid folder name: ${name}`, 400)
  let pst: fs.Stats
  try {
    pst = fs.statSync(parent)
  } catch (e) {
    throw mapFsErr(e, parent)
  }
  if (!pst.isDirectory()) throw new FsBrowseError(`parent is not a directory: ${parent}`, 400)
  try {
    fs.mkdirSync(abs)
  } catch (e) {
    throw mapFsErr(e, abs)
  }
  try {
    return { path: fs.realpathSync(abs) }
  } catch {
    return { path: abs }
  }
}

export interface SuggestItem { path: string; absPath: string; name: string; kind: 'file' | 'directory' }

const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.cache'])
const normLower = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '')

function isSubsequence(nameLower: string, q: string): boolean {
  if (q.length < 2) return false
  let idx = 0
  for (const ch of q) {
    const found = nameLower.indexOf(ch, idx)
    if (found < 0) return false
    idx = found + 1
  }
  return true
}

function matchTier(name: string, relLower: string, q: string): number {
  if (!q) return 1
  const nl = name.toLowerCase()
  if (nl === q) return 60
  if (nl.startsWith(q)) return 50
  const pos = nl.indexOf(q)
  if (pos >= 0) return pos === 0 ? 45 : 35 - Math.min(5, pos / 20)
  const compactQ = normLower(q)
  if (compactQ && normLower(name).includes(compactQ)) return 22
  if (relLower.includes(q)) return 16
  if (isSubsequence(nl, q)) return 10
  return 0
}

export function suggestEntries(opts: {
  root: string
  query: string
  kind?: 'dir' | 'all'
  limit?: number
}): { items: SuggestItem[]; partial: boolean } {
  const rootReal = realDirOrThrow(opts.root, true)
  const kind = opts.kind === 'dir' ? 'dir' : 'all'
  const limit = Math.min(150, Math.max(1, Math.floor(opts.limit ?? 50)))
  const q = (opts.query ?? '').trim().toLowerCase()

  const candidates: Array<{ item: SuggestItem; tier: number; relLen: number }> = []
  const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: rootReal, rel: '', depth: 0 }]
  let visitedDirs = 0
  const MAX_VISIT_DIRS = 4000
  const MAX_CANDIDATES = 6000
  const deadline = Date.now() + 900
  let partial = false

  while (queue.length > 0) {
    if (visitedDirs >= MAX_VISIT_DIRS || candidates.length >= MAX_CANDIDATES || Date.now() > deadline) {
      partial = queue.length > 0
      break
    }
    const cur = queue.shift()!
    visitedDirs++
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true })
    } catch { continue }
    for (const d of entries) {
      const isDir = d.isDirectory()
      const isFile = d.isFile()
      if (!isDir && !isFile) continue
      if (isDir && SKIP_DIRS.has(d.name)) continue
      const relFs = cur.rel ? path.join(cur.rel, d.name) : d.name
      const relLabel = relFs.split(path.sep).join('/')
      if (cur.depth < 8 && isDir && !SKIP_DIRS.has(d.name)) {
        queue.push({ dir: path.join(cur.dir, d.name), rel: relFs, depth: cur.depth + 1 })
      }
      if (kind === 'dir' && !isDir) continue
      const tier = matchTier(d.name, relLabel.toLowerCase(), q)
      if (tier <= 0) continue
      candidates.push({
        item: {
          path: isDir ? `${relLabel}/` : relLabel,
          absPath: path.join(cur.dir, d.name),
          name: d.name,
          kind: isDir ? 'directory' : 'file',
        },
        tier,
        relLen: relLabel.length,
      })
    }
  }

  candidates.sort((a, b) =>
    b.tier - a.tier
    || a.relLen - b.relLen
    || (a.item.kind === b.item.kind ? 0 : a.item.kind === 'directory' ? -1 : 1)
    || a.item.path.localeCompare(b.item.path),
  )
  return { items: candidates.slice(0, limit).map((c) => c.item), partial }
}
