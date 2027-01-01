import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(opts: { runtimeLimit?: number; runtimeIdleMs?: number } = {}) {
  const dir = mkTmpDir('aganto-lru-')
  const host = new Host({ dataDir: path.join(dir, 'data'), ...opts })
  cleanups.push(() => { try { host.close() } catch {} })
  host.store.putProject({ id: 'p1', path: dir, name: 'ws', permission: 'managed', createdAt: Date.now() })
  const mk = (id: string) => host.store.putSession({
    id, projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0,
    isSeeded: false, profileId: 'default', name: id, branchId: 'main', createdAt: Date.now(),
  })
  return { host, dir, mk }
}

describe('Runtime LRU 上限与空闲淘汰', () => {
  test('超过上限时淘汰最久未访问的 runtime；淘汰后从 store 重建', () => {
    const { host, mk } = setup({ runtimeLimit: 3 })
    for (const id of ['s1', 's2', 's3', 's4', 's5']) mk(id)
    for (const id of ['s1', 's2', 's3']) host.runtime(id)
    // 访问 s1 刷新 LRU（此时最旧是 s2）
    host.runtime('s1')
    host.runtime('s4')
    host.runtime('s5')
    expect(host.runtimes.size).toBe(3)
    expect(host.runtimes.has('s1')).toBe(true)
    expect(host.runtimes.has('s4')).toBe(true)
    expect(host.runtimes.has('s5')).toBe(true)
    expect(host.runtimes.has('s2')).toBe(false)
    expect(host.runtimes.has('s3')).toBe(false)
    // 淘汰后再次访问：从 store 重建（header 与投影仍可用）
    host.commit([{ t: 'user.msg', projectId: 'p1', sessionId: 's2', payload: { text: 'hi', source: 'user' } }])
    const rebuilt = host.runtime('s2')
    expect(rebuilt.header.id).toBe('s2')
    expect(host.projection('s2').events.length).toBe(1)
    expect(host.store.getSession('s2')?.name).toBe('s2')
  })

  test('有 activeRun / 待审 / queueHold / 注入的会话不被淘汰', () => {
    const { host, mk } = setup({ runtimeLimit: 2 })
    for (const id of ['active', 'approval', 'held', 'inject', 'n1', 'n2', 'n3']) mk(id)
    const active = host.runtime('active')
    ;(active as any).activeRun = { runId: 'r1', abort: new AbortController(), soft: false, stopIntent: 'none', status: 'running', done: Promise.resolve(), resolveDone: () => {} }
    const approval = host.runtime('approval')
    approval.approvalWaiters.set('a1', () => {})
    const held = host.runtime('held')
    held.queueHold = true
    const inject = host.runtime('inject')
    inject.injections.push({ text: 'x', source: 'user' })
    // 再创建 5 个普通会话触发淘汰
    for (const id of ['n1', 'n2', 'n3']) host.runtime(id)
    expect(host.runtimes.has('active')).toBe(true)
    expect(host.runtimes.has('approval')).toBe(true)
    expect(host.runtimes.has('held')).toBe(true)
    expect(host.runtimes.has('inject')).toBe(true)
    expect(host.runtimes.size).toBeLessThanOrEqual(4 + 2) // 4 个 pinned 保留 + 最近普通
  })

  test('evictIdleRuntimes 只淘汰空闲且未被钉住的 runtime', () => {
    const { host, mk } = setup({ runtimeLimit: 10, runtimeIdleMs: 5000 })
    for (const id of ['idle', 'held']) mk(id)
    host.runtime('idle')
    const held = host.runtime('held')
    held.queueHold = true
    expect(host.runtimes.size).toBe(2)
    host.evictIdleRuntimes(Date.now() + 6000)
    expect(host.runtimes.has('idle')).toBe(false)
    expect(host.runtimes.has('held')).toBe(true)
    // 未到空闲阈值不淘汰
    host.runtime('idle')
    host.evictIdleRuntimes(Date.now())
    expect(host.runtimes.has('idle')).toBe(true)
  })
})
