import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Store } from '@aganto/store'
import type { JournalEntry } from '@aganto/schema'
import { hashBytes } from './fsjournal.js'

export interface SnapStamp { hash: string; blobRef: string; mode?: number }
export interface CachedStamp extends SnapStamp { size: number; mtimeMs: number }

const MAX_SNAP_FILES = 10_000
const MAX_SNAP_DEPTH = 20
const MAX_FILE_BYTES = 10 * 1024 * 1024
const WALK_SKIP = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.cache', 'dist', 'build', 'target'])

export function listWorkspacePaths(wsRoot: string): string[] {
  const root = path.resolve(wsRoot)
  let gitOk = false
  let relPaths: string[] = []
  try {
    const r = Bun.spawnSync(['git', 'ls-files', '-co', '--exclude-standard', '-z'], {
      cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 5000,
    })
    if (r.exitCode === 0) {
      gitOk = true
      relPaths = Buffer.from(r.stdout).toString('utf8').split('\0').filter(Boolean)
    }
  } catch { /* 非 git 或 git 不可用 → 走目录遍历 */ }

  const out: string[] = []
  const pushFile = (abs: string) => {
    if (out.length >= MAX_SNAP_FILES) return false
    try {
      const st = fs.lstatSync(abs)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return true
      const rel = path.relative(root, abs)
      if (rel.startsWith('..') || path.isAbsolute(rel)) return true
      out.push(abs)
      return out.length < MAX_SNAP_FILES
    } catch { return true }
  }

  if (gitOk) {
    for (const rel of relPaths) {
      if (!pushFile(path.resolve(root, rel))) break
    }
    return out
  }

  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (stack.length > 0 && out.length < MAX_SNAP_FILES) {
    const cur = stack.pop()!
    let dirents: fs.Dirent[]
    try { dirents = fs.readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const d of dirents) {
      if (out.length >= MAX_SNAP_FILES) break
      const full = path.join(cur.dir, d.name)
      if (d.isDirectory()) {
        if (WALK_SKIP.has(d.name) || cur.depth >= MAX_SNAP_DEPTH) continue
        stack.push({ dir: full, depth: cur.depth + 1 })
      } else if (d.isFile()) {
        pushFile(full)
      }
    }
  }
  return out
}

export function takeWorkspaceSnapshot(
  wsRoot: string, store: Store, cache: Map<string, CachedStamp>,
): Map<string, SnapStamp> {
  const paths = listWorkspacePaths(wsRoot)
  const alive = new Set(paths)
  const snap = new Map<string, SnapStamp>()
  for (const p of paths) {
    try {
      const st = fs.lstatSync(p)
      const prev = cache.get(p)
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
        snap.set(p, { hash: prev.hash, blobRef: prev.blobRef, mode: prev.mode })
        continue
      }
      const buf = fs.readFileSync(p)
      if (buf.length > MAX_FILE_BYTES) continue
      const hash = hashBytes(buf)
      const blobRef = store.blobPut(buf)
      cache.set(p, { hash, blobRef, mode: st.mode, size: st.size, mtimeMs: st.mtimeMs })
      snap.set(p, { hash, blobRef, mode: st.mode })
    } catch { /* 扫描与读取之间消失的文件跳过 */ }
  }
  for (const k of cache.keys()) if (!alive.has(k)) cache.delete(k)
  return snap
}

export function changedPathsBetween(pre: Map<string, SnapStamp>, post: Map<string, SnapStamp>): string[] {
  const keys = new Set([...pre.keys(), ...post.keys()])
  const out: string[] = []
  for (const p of keys) {
    if (pre.get(p)?.hash !== post.get(p)?.hash) out.push(p)
  }
  return out.sort()
}

export function snapshotJournalEntries(
  base: { callId: string; txId: string; projectId: string; sessionId: string },
  pre: Map<string, SnapStamp>, post: Map<string, SnapStamp>, ts = Date.now(),
): JournalEntry[] {
  const out: JournalEntry[] = []
  for (const p of changedPathsBetween(pre, post)) {
    const a = pre.get(p)
    const b = post.get(p)
    out.push({
      ...base, kind: 'intent', path: p, resourceKey: p,
      preHash: a?.hash ?? null, preBlobRef: a?.blobRef ?? null, existed: !!a,
      ...(a?.mode !== undefined ? { mode: a.mode } : {}), ts,
    })
    out.push({
      ...base, kind: 'result', path: p, resourceKey: p,
      preHash: a?.hash ?? null, postHash: b?.hash ?? null,
      preBlobRef: a?.blobRef ?? null, postBlobRef: b?.blobRef ?? null, existed: !!a,
      ...(a?.mode !== undefined ? { mode: a.mode } : {}), ts,
    })
  }
  return out
}
