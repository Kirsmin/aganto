import * as fs from 'node:fs'
import * as path from 'node:path'
import { blake3 } from '@noble/hashes/blake3.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { Store } from '@aganto/store'
import type { JournalEntry, Event } from '@aganto/schema'
import { newId } from '@aganto/schema'
import type { FileOpMeta, FsJournalService } from '@aganto/tools'

export function hashBytes(buf: Uint8Array | string): string {
  return bytesToHex(blake3(typeof buf === 'string' ? new TextEncoder().encode(buf) : buf))
}

function statMeta(p: string): { mode: number; uid: number; mtime: number; inode: number } | null {
  try {
    const s = fs.statSync(p)
    return { mode: s.mode, uid: s.uid, mtime: s.mtimeMs, inode: s.ino }
  } catch { return null }
}

function fsyncDir(dir: string) {
  try {
    const fd = fs.openSync(dir, 'r')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  } catch { /* Windows 目录 fsync 不支持时忽略 */ }
}

/** 原子写六步：preHash → 同目录 temp → fsync → chmod → rename → fsync 目录 */
export function makeFsService(store: Store): FsJournalService {
  return {
    async writeFile(p: string, content: string): Promise<FileOpMeta> {
      p = path.resolve(p)
      const existed = fs.existsSync(p)
      let preHash: string | null = null, preBlobRef: string | null = null
      let preMode: number | undefined
      if (existed) {
        const pre = fs.readFileSync(p)
        preHash = hashBytes(pre)
        preBlobRef = store.blobPut(pre)
        preMode = statMeta(p)?.mode
      } else {
        fs.mkdirSync(path.dirname(p), { recursive: true })
      }
      const tmp = path.join(path.dirname(p), `.aganto-tmp-${newId()}`)
      const fd = fs.openSync(tmp, 'w')
      try {
        fs.writeFileSync(fd, content)
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      if (preMode !== undefined) fs.chmodSync(tmp, preMode & 0o7777)
      fs.renameSync(tmp, p)
      fsyncDir(path.dirname(p))
      const st = statMeta(p)!
      return { path: p, existed, preHash, postHash: hashBytes(content), preBlobRef, ...st }
    },

    async deleteFile(p: string): Promise<FileOpMeta> {
      p = path.resolve(p)
      if (!fs.existsSync(p)) throw new Error(`文件不存在: ${p}`)
      const pre = fs.readFileSync(p)
      const meta = statMeta(p)!
      const preBlobRef = store.blobPut(pre)
      fs.unlinkSync(p)
      fsyncDir(path.dirname(p))
      return { path: p, existed: true, preHash: hashBytes(pre), postHash: null, preBlobRef, ...meta }
    },

    async moveFile(src: string, dst: string): Promise<FileOpMeta> {
      src = path.resolve(src); dst = path.resolve(dst)
      if (!fs.existsSync(src)) throw new Error(`源不存在: ${src}`)
      if (fs.existsSync(dst)) throw new Error(`目标已存在: ${dst}`)
      const pre = fs.readFileSync(src)
      const meta = statMeta(src)!
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.renameSync(src, dst)
      fsyncDir(path.dirname(src)); fsyncDir(path.dirname(dst))
      return { path: dst, existed: true, preHash: hashBytes(pre), postHash: hashBytes(pre), preBlobRef: store.blobPut(pre), ...meta }
    },
  }
}

/** intent 前像扫描：execute 之前调用，与 tool.started 同事务落盘 */
export function scanIntent(
  store: Store, base: { callId: string; txId: string; projectId: string; sessionId: string },
  kind: string, resourceKeys: string[],
): JournalEntry[] {
  const out: JournalEntry[] = []
  if (!['write-file', 'delete-file', 'move-file'].includes(kind)) return out
  for (const rk of resourceKeys) {
    if (rk === 'unknown' || !path.isAbsolute(rk)) continue
    const existed = fs.existsSync(rk)
    const st = existed ? statMeta(rk) : null
    let preHash: string | null = null, preBlobRef: string | null = null
    if (existed && st && fs.statSync(rk).isFile()) {
      const pre = fs.readFileSync(rk)
      preHash = hashBytes(pre); preBlobRef = store.blobPut(pre)
    }
    out.push({
      ...base, kind: 'intent', path: rk, resourceKey: rk,
      preHash, preBlobRef, existed, ...st, ts: Date.now(),
    })
  }
  return out
}

export function resultEntries(
  store: Store,
  base: { callId: string; txId: string; projectId: string; sessionId: string },
  metas: FileOpMeta[],
): JournalEntry[] {
  return metas.map((m) => {
    let postBlobRef: string | null = null
    if (m.postHash) {
      try {
        const cur = fs.readFileSync(m.path)
        if (hashBytes(cur) === m.postHash) postBlobRef = store.blobPut(cur)
      } catch { /* 已删除 */ }
    }
    return {
      ...base, kind: 'result' as const, path: m.path, resourceKey: m.path,
      preHash: m.preHash, postHash: m.postHash, preBlobRef: m.preBlobRef, postBlobRef, existed: m.existed,
      mode: m.mode, uid: m.uid, mtime: m.mtime, inode: m.inode, ts: Date.now(),
    }
  })
}

// ---------- Undo ----------
export interface UndoResult { callId: string; status: 'restored' | 'compensated' | 'skipped' | 'conflict' | 'stale' | 'irreversible' | 'external'; detail?: string }

function currentHash(p: string): string | null {
  try { return hashBytes(fs.readFileSync(p)) } catch { return null }
}

function atomicRestore(p: string, content: string | null, mode?: number) {
  if (content === null) {
    if (fs.existsSync(p)) { fs.unlinkSync(p); fsyncDir(path.dirname(p)) }
    return
  }
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = path.join(path.dirname(p), `.aganto-undo-${newId()}`)
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeFileSync(fd, content); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  if (mode !== undefined) fs.chmodSync(tmp, mode & 0o7777)
  fs.renameSync(tmp, p)
  fsyncDir(path.dirname(p))
}

/**
 * 撤销：journal 优先。对账（preHash 未应用 / postHash 已应用 / 都不是 external）。
 * 陈旧拒绝；重叠冲突级联（restore 可逆部分）或拒绝；Bash unknown 保守全域。
 */
export function planUndo(
  store: Store, sessionId: string, callIds: string[], events: Event[], confirmCompensate: boolean,
): { order: string[]; results: UndoResult[]; rejected: boolean } {
  const journal = store.journalForSession(sessionId)
  const started = new Map<string, Extract<Event, { t: 'tool.started' }>>()
  for (const e of events) if (e.t === 'tool.started') started.set(e.payload.callId, e)
  const results: UndoResult[] = []
  const targets = new Set(callIds)

  // 冲突检测：目标之后（journal id 更大）资源重叠的操作
  const targetEntries = journal.filter((j) => targets.has(j.callId))
  const maxTargetId = Math.max(0, ...journal.filter((j) => targets.has(j.callId)).map((j) => (j as any).id ?? 0))
  const later = journal.filter((j) => !targets.has(j.callId) && started.has(j.callId) &&
    started.get(j.callId)!.seq > Math.min(...[...targets].map((c) => started.get(c)?.seq ?? Infinity)))
  const overlaps = (a: string, b: string) => a === 'unknown' || b === 'unknown' || a === b
  const conflicting = new Set<string>()
  for (const l of later) {
    if (targetEntries.some((t) => overlaps(t.resourceKey, l.resourceKey))) conflicting.add(l.callId)
  }
  // 级联：冲突方若全部 restore 可逆 → 一并撤销（逆序）；否则整体拒绝
  for (const c of conflicting) {
    const ev = started.get(c)!
    if (ev.payload.undo.kind === 'restore') targets.add(c)
    else {
      return {
        order: [], rejected: true,
        results: [...callIds].map((id) => ({ callId: id, status: 'conflict' as const, detail: `与后续不可逆操作 ${c}(${ev.payload.tool}) 资源重叠，拒绝撤销` })),
      }
    }
  }
  // 逆序执行
  const order = [...targets].sort((a, b) => (started.get(b)?.seq ?? 0) - (started.get(a)?.seq ?? 0))
  for (const callId of order) {
    const ev = started.get(callId)
    if (!ev) { results.push({ callId, status: 'skipped', detail: '无 tool.started' }); continue }
    const undo = ev.payload.undo
    const intent = ev.payload.intent
    if (undo.kind === 'none') { results.push({ callId, status: 'irreversible', detail: undo.reason }); continue }
    if (undo.kind === 'compensate') {
      if (!confirmCompensate) { results.push({ callId, status: 'skipped', detail: 'compensate 需确认（confirmCompensate）' }); continue }
      results.push({ callId, status: 'compensated', detail: intent.summary })
      continue
    }
    // restore：逐资源对账
    const intents = journal.filter((j) => j.callId === callId && j.kind === 'intent')
    const rslts = journal.filter((j) => j.callId === callId && j.kind === 'result')
    if (!intents.length) { results.push({ callId, status: 'skipped', detail: '无 intent 记录' }); continue }
    let all: UndoResult['status'] = 'restored'
    const details: string[] = []
    for (const it of intents) {
      const rs = rslts.find((r) => r.resourceKey === it.resourceKey)
      const cur = currentHash(it.path)
      if (it.existed === false && cur === null) { all = 'skipped'; details.push(`${it.path} 未应用`); continue }
      if (it.preHash && cur === it.preHash) { all = 'skipped'; details.push(`${it.path} 已是前像`); continue }
      const postHash = rs?.postHash ?? it.postHash ?? null
      if (postHash && cur !== postHash) {
        if (cur === null && it.existed === false) { all = 'skipped'; continue }
        // stat 比对：mtime/inode 不一致且 hash 不是 postHash → 外部干预
        all = 'external'
        details.push(`${it.path} 当前内容既非前像也非后像（外部干预），拒绝`)
        continue
      }
      if (rs && cur === postHash) {
        const st = statMeta(it.path)
        if (st && rs.inode !== undefined && st.inode !== rs.inode && rs.mtime !== undefined && Math.abs(st.mtime - rs.mtime) > 1) {
          // hash 相同但 inode/mtime 都变了：内容一致仍可信，但记录提示
          details.push(`${it.path} stat 变化但 hash 一致，按内容对账恢复`)
        }
      }
      if (all === 'external') continue
      try {
        if (intent.kind === 'move-file') {
          // 逆向 rename：dst → src（dst 内容须仍为源内容）
          const src = it.path
          const dst = rs?.path
          if (dst && fs.existsSync(dst) && !fs.existsSync(src)) {
            fs.renameSync(dst, src); fsyncDir(path.dirname(src)); fsyncDir(path.dirname(dst))
          } else { all = 'stale'; details.push(`move 目标状态已变化`) }
        } else {
          const content = it.preBlobRef ? store.blobGet(it.preBlobRef) : null
          if (it.existed === false) atomicRestore(it.path, null)
          else if (content !== null) atomicRestore(it.path, content, it.mode)
          else { all = 'stale'; details.push(`${it.path} 前像 blob 缺失`) }
        }
      } catch (err: any) {
        all = 'stale'; details.push(String(err?.message ?? err))
      }
    }
    results.push({ callId, status: all, detail: details.join('; ') || undefined })
  }
  return { order, results, rejected: results.some((r) => r.status === 'external' || r.status === 'conflict') }
}

// ---------- git 隐藏 ref 快照（兜底，含未跟踪） ----------
export async function gitSnapshot(cwd: string, runId: string): Promise<string | null> {
  try {
    const isRepo = await Bun.spawn(['git', 'rev-parse', '--is-inside-work-tree'], { cwd, stdout: 'pipe', stderr: 'pipe' }).exited
    if (isRepo !== 0) return null
    const tmpIndex = path.join(cwd, '.git', `aganto-index-${newId()}`)
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    const run = async (args: string[]) => {
      const p = Bun.spawn(['git', ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' })
      const out = await new Response(p.stdout).text()
      await p.exited
      return out.trim()
    }
    await run(['add', '-A'])
    const tree = await run(['write-tree'])
    const commit = await run(['commit-tree', tree, '-m', `aganto snapshot ${runId}`])
    const ref = `refs/aganto/snapshots/${runId}`
    await run(['update-ref', ref, commit])
    try { fs.unlinkSync(tmpIndex) } catch {}
    return ref
  } catch { return null }
}
