import * as fs from 'node:fs'
import * as path from 'node:path'
import { blake3 } from '@noble/hashes/blake3.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { Store } from '@aganto/store'
import type { JournalEntry } from '@aganto/schema'
import { newId } from '@aganto/schema'
import type { FileOpMeta, FsJournalService, WriteEncoding } from '@aganto/tools'

export function hashBytes(buf: Uint8Array | string): string {
  return bytesToHex(blake3(typeof buf === 'string' ? new TextEncoder().encode(buf) : buf))
}

function realTarget(p: string): string {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return fs.realpathSync(p)
  } catch { /* 不存在 → 用原路径 */ }
  return p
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

function encodeContent(content: string, encoding: WriteEncoding = 'utf8'): Buffer {
  if (encoding === 'utf16le') return Buffer.from(content, 'utf16le')
  if (encoding === 'utf16be') {
    const b = Buffer.from(content, 'utf16le')
    for (let i = 0; i + 1 < b.length; i += 2) { const t = b[i]; b[i] = b[i + 1]; b[i + 1] = t }
    return b
  }
  return Buffer.from(content, 'utf8')
}

/** 原子写六步：preHash → 同目录 temp → fsync → chmod → rename → fsync 目录 */
export function makeFsService(store: Store): FsJournalService {
  return {
    async writeFile(p: string, content: string, opts?: { encoding?: WriteEncoding }): Promise<FileOpMeta> {
      p = realTarget(path.resolve(p))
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
      const bytes = encodeContent(content, opts?.encoding)
      const tmp = path.join(path.dirname(p), `.aganto-tmp-${newId()}`)
      const fd = fs.openSync(tmp, 'w')
      try {
        fs.writeFileSync(fd, bytes)
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      if (preMode !== undefined) fs.chmodSync(tmp, preMode & 0o7777)
      fs.renameSync(tmp, p)
      fsyncDir(path.dirname(p))
      const st = statMeta(p)!
      return { path: p, existed, preHash, postHash: hashBytes(bytes), preBlobRef, ...st }
    },

    async deleteFile(p: string): Promise<FileOpMeta> {
      // 删除符号链接本身，不删除其指向的目标
      const lexical = path.resolve(p)
      p = fs.existsSync(lexical) && fs.lstatSync(lexical).isSymbolicLink() ? lexical : path.resolve(p)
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
    const target = realTarget(rk)
    const existed = fs.existsSync(target)
    const st = existed ? statMeta(target) : null
    let preHash: string | null = null, preBlobRef: string | null = null
    if (existed && st && fs.statSync(target).isFile()) {
      const pre = fs.readFileSync(target)
      preHash = hashBytes(pre); preBlobRef = store.blobPut(pre)
    }
    out.push({
      ...base, kind: 'intent', path: target, resourceKey: rk,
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
