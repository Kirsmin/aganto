// 后台任务进程校验：重启后只清理「确认是自己启动的」孤儿进程，绝不盲杀可能被复用的 PID。
import * as fs from 'node:fs'
import type { JobRecord } from '@aganto/store'

export interface ProcStat { pgid: number; startTicks: string }

/** 读取 /proc/<pid>/stat 的进程组与启动时间（Linux）；不可用/进程不存在返回 null */
export function readProcStat(pid: number): ProcStat | null {
  if (!Number.isFinite(pid) || pid <= 0) return null
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    // comm 字段可能包含空格/括号：从最后一个 ')' 之后切
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    const rest = stat.slice(close + 2).split(' ')
    // rest[0]=state(3), rest[1]=ppid(4), rest[2]=pgrp(5), ..., rest[19]=starttime(22)
    const pgid = Number(rest[2])
    const startTicks = rest[19]
    if (!Number.isFinite(pgid) || !startTicks) return null
    return { pgid, startTicks }
  } catch { return null }
}

/** 读取 /proc/<pid>/cmdline（空格分隔）；不可用返回 '' */
export function readProcCmdline(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
  } catch { return '' }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/**
 * 验证 pid 仍是当初启动的那个任务进程：启动时间（starttime ticks）与 pgid 必须全部一致。
 * 没有记录 startTicks（非 Linux / 无法读取）时一律视为「无法验证」，返回 false（不杀）。
 */
export function isVerifiedJobProcess(pid: number | null, pgid: number | null, startTicks: string | null): boolean {
  if (!pid || !startTicks) return false
  const info = readProcStat(pid)
  if (!info) return false
  if (info.startTicks !== startTicks) return false
  if (pgid && info.pgid !== pgid) return false
  return true
}

/** 清理孤儿：仅当进程仍存活且校验通过才杀进程组；返回 killed / mismatch / dead */
export function killOrphanJobProcess(row: Pick<JobRecord, 'pid' | 'pgid' | 'startTicks'>): 'killed' | 'mismatch' | 'dead' {
  const pid = row.pid
  if (!pid) return 'dead'
  const info = readProcStat(pid)
  if (!info) return 'dead'
  if (!isVerifiedJobProcess(pid, row.pgid, row.startTicks)) return 'mismatch'
  try {
    process.kill(-(row.pgid || pid), 'SIGKILL')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch { return 'dead' }
  }
  return 'killed'
}
