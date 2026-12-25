// 实例锁：原子 wx 锁文件（instance.lock）+ PID/启动时间校验，防双进程写同一 DB 与 PID 复用误判。
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface InstanceInfo {
  pid: number
  port: number
  bind: string
  startedAt: number
  startTicks?: string | null
}

/** 读取 /proc/<pid>/stat 的 starttime（Linux）；不可用返回 null */
export function readProcStartTicks(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    const rest = stat.slice(close + 2).split(' ')
    return rest[19] || null
  } catch { return null }
}

/** 实例是否仍存活：PID 存活且（若有记录）启动时间一致（排除 PID 复用） */
export function isInstanceAlive(info: Pick<InstanceInfo, 'pid' | 'startTicks'> | null | undefined): boolean {
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return false
  try { process.kill(info.pid, 0) } catch { return false }
  if (info.startTicks) {
    const cur = readProcStartTicks(info.pid)
    if (cur && cur !== info.startTicks) return false // PID 已被复用 → 旧实例已死
  }
  return true
}

export function lockPathOf(dataDir: string): string { return path.join(dataDir, 'instance.lock') }
export function infoPathOf(dataDir: string): string { return path.join(dataDir, 'instance.json') }

/** 读取当前实例信息（优先锁文件，兼容旧 instance.json） */
export function readInstance(dataDir: string): InstanceInfo | null {
  for (const p of [lockPathOf(dataDir), infoPathOf(dataDir)]) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (j && typeof j.pid === 'number') return j as InstanceInfo
    } catch { /* try next */ }
  }
  return null
}

export function writeInstanceInfo(dataDir: string, info: InstanceInfo) {
  fs.mkdirSync(dataDir, { recursive: true })
  // 锁文件内容与信息文件一起更新（锁本身由 acquire 以 wx 创建）
  try { fs.writeFileSync(lockPathOf(dataDir), JSON.stringify(info)) } catch { /* ignore */ }
  try { fs.writeFileSync(infoPathOf(dataDir), JSON.stringify(info)) } catch { /* ignore */ }
}

export function acquireInstanceLock(
  dataDir: string, meta: { bind: string; port: number }, opts: { pid?: number; startTicks?: string | null; now?: number } = {},
): { ok: true; info: InstanceInfo } | { ok: false; info: InstanceInfo } {
  fs.mkdirSync(dataDir, { recursive: true })
  const lock = lockPathOf(dataDir)
  const pid = opts.pid ?? process.pid
  const ticks = opts.startTicks !== undefined ? opts.startTicks : readProcStartTicks(pid)
  for (let attempt = 0; attempt < 5; attempt++) {
    const info: InstanceInfo = { bind: meta.bind, port: meta.port, pid, startedAt: opts.now ?? Date.now(), startTicks: ticks }
    try {
      const fd = fs.openSync(lock, 'wx') // 原子创建：已存在则 EEXIST
      try { fs.writeFileSync(fd, JSON.stringify(info)) } finally { fs.closeSync(fd) }
      try { fs.writeFileSync(infoPathOf(dataDir), JSON.stringify(info)) } catch { /* ignore */ }
      return { ok: true, info }
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e
      let existing: InstanceInfo | null = null
      try { existing = JSON.parse(fs.readFileSync(lock, 'utf8')) } catch { existing = null }
      if (existing && isInstanceAlive(existing)) return { ok: false, info: existing }
      // 过期锁 / 损坏 / PID 复用：清理后重试原子创建
      try { fs.unlinkSync(lock) } catch { /* 可能被其他进程抢先清理 */ }
    }
  }
  const existing = readInstance(dataDir)
  if (existing) return { ok: false, info: existing }
  throw new Error('无法获取实例锁')
}

export function releaseInstanceLock(dataDir: string, pid = process.pid) {
  for (const p of [lockPathOf(dataDir), infoPathOf(dataDir)]) {
    try {
      const cur = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (cur?.pid === pid) fs.unlinkSync(p)
    } catch { /* ignore */ }
  }
}
