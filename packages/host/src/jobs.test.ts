import { describe, test, expect, afterEach } from 'bun:test'
import { readProcStat, isVerifiedJobProcess, killOrphanJobProcess, isProcessAlive, readProcCmdline } from './jobs.js'

const spawned: Array<{ pid: number; kill: () => void }> = []
afterEach(() => {
  for (const s of spawned.splice(0)) { try { process.kill(-s.pid, 'SIGKILL') } catch { try { process.kill(s.pid, 'SIGKILL') } catch {} } }
})

function spawnSleep(sec = 30): { pid: number; kill: () => void } {
  const proc = Bun.spawn(['bash', '-c', `sleep ${sec}`], { stdout: 'ignore', stderr: 'ignore', detached: true } as any)
  const h = { pid: proc.pid, kill: () => { try { process.kill(-proc.pid, 'SIGKILL') } catch {}; try { proc.kill('SIGKILL') } catch {} } }
  spawned.push(h)
  return h
}

describe('后台任务孤儿进程校验', () => {
  test('readProcStat 读取 pgid 与 startTicks；验证必须 startTicks+pgid 一致', () => {
    const s = spawnSleep()
    const info = readProcStat(s.pid)!
    expect(info).not.toBeNull()
    expect(info.pgid).toBe(s.pid) // detached → 自己就是进程组长
    expect(isVerifiedJobProcess(s.pid, s.pid, info.startTicks)).toBe(true)
    expect(isVerifiedJobProcess(s.pid, s.pid, String(BigInt(info.startTicks) + 1n))).toBe(false)
    expect(isVerifiedJobProcess(s.pid, s.pid + 1, info.startTicks)).toBe(false)
    expect(isVerifiedJobProcess(s.pid, s.pid, null)).toBe(false)
    expect(readProcCmdline(s.pid)).toContain('sleep')
  })

  test('killOrphanJobProcess：验证通过才杀；startTicks 不匹配时不杀（防 PID 复用误杀）', async () => {
    const verified = spawnSleep()
    const info = readProcStat(verified.pid)!
    expect(killOrphanJobProcess({ pid: verified.pid, pgid: verified.pid, startTicks: info.startTicks })).toBe('killed')
    // 等进程退出
    const dead = spawnSleep()
    const deadInfo = readProcStat(dead.pid)!
    dead.kill()
    for (let i = 0; i < 100 && isProcessAlive(dead.pid); i++) await new Promise((r) => setTimeout(r, 10))
    expect(isProcessAlive(dead.pid)).toBe(false)
    expect(killOrphanJobProcess({ pid: dead.pid, pgid: dead.pid, startTicks: deadInfo.startTicks })).toBe('dead')

    // 模拟 PID 复用：记录里的 startTicks 属于旧进程，当前 pid 仍存活（另一个 sleep）→ 不杀
    const reuse = spawnSleep()
    const reuseInfo = readProcStat(reuse.pid)!
    const wrongTicks = String(BigInt(reuseInfo.startTicks) + 100n)
    expect(killOrphanJobProcess({ pid: reuse.pid, pgid: reuse.pid, startTicks: wrongTicks })).toBe('mismatch')
    expect(isProcessAlive(reuse.pid)).toBe(true)
  })
})
