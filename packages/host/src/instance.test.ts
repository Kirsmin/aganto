import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { acquireInstanceLock, releaseInstanceLock, readInstance, readProcStartTicks, lockPathOf, infoPathOf } from './instance.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
function tmp(): string { const d = mkTmpDir('aganto-lock-'); dirs.push(d); return d }

describe('实例锁（原子 wx + PID/启动时间校验）', () => {
  test('首次获取成功；同进程再次获取被拒绝并返回现有信息；释放后可重新获取', () => {
    const dir = tmp()
    const a = acquireInstanceLock(dir, { bind: '127.0.0.1', port: 7887 })
    expect(a.ok).toBe(true)
    if (!a.ok) return
    expect(a.info.pid).toBe(process.pid)
    expect(fs.existsSync(lockPathOf(dir))).toBe(true)
    expect(readInstance(dir)?.port).toBe(7887)
    const b = acquireInstanceLock(dir, { bind: '127.0.0.1', port: 7888 })
    expect(b.ok).toBe(false)
    if (!b.ok) expect(b.info.port).toBe(7887)
    releaseInstanceLock(dir)
    expect(fs.existsSync(lockPathOf(dir))).toBe(false)
    expect(fs.existsSync(infoPathOf(dir))).toBe(false)
    const c = acquireInstanceLock(dir, { bind: '127.0.0.1', port: 7889 })
    expect(c.ok).toBe(true)
    releaseInstanceLock(dir)
  })

  test('死 PID 的过期锁被清理；PID 复用（startTicks 不匹配）也视为过期锁', () => {
    const dir = tmp()
    // 死进程
    fs.writeFileSync(lockPathOf(dir), JSON.stringify({ pid: 999999, port: 7887, bind: '127.0.0.1', startedAt: 1 }))
    const a = acquireInstanceLock(dir, { bind: '127.0.0.1', port: 7890 })
    expect(a.ok).toBe(true)
    releaseInstanceLock(dir)
    // 模拟 PID 复用：记录里的 startTicks 是旧进程的，与当前同 pid 进程不符
    const ticks = readProcStartTicks(process.pid)
    if (ticks) {
      fs.writeFileSync(lockPathOf(dir), JSON.stringify({ pid: process.pid, port: 7887, bind: '127.0.0.1', startedAt: 1, startTicks: '1' }))
      const b = acquireInstanceLock(dir, { bind: '127.0.0.1', port: 7891 })
      expect(b.ok).toBe(true)
      if (b.ok) expect(b.info.port).toBe(7891)
      releaseInstanceLock(dir)
    }
  })

  test('锁文件损坏时被覆盖（不阻塞启动）', () => {
    const dir = tmp()
    fs.writeFileSync(lockPathOf(dir), '{not-json')
    const r = acquireInstanceLock(dir, { bind: '0.0.0.0', port: 8000 })
    expect(r.ok).toBe(true)
    releaseInstanceLock(dir)
  })
})
