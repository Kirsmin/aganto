import { describe, test, expect } from 'bun:test'
import * as os from 'node:os'
import * as path from 'node:path'
import { mkTmpDir } from './test-utils.js'
import { matchPlanRegionBlacklist } from './plan-blacklist.js'
import { HoldQueue } from './holdqueue.js'
import type { PlanItem } from '@aganto/schema'
import type { Host, ActiveRun } from './host.js'

const fakeItem = (callId: string): PlanItem => ({
  callId, tool: 'Bash', argv: { command: callId }, resourceKeys: [], readonly: false, destructive: false,
  intent: { kind: 'bash', resourceKeys: [], summary: '' },
} as any)

describe('matchPlanRegionBlacklist 纯函数行为', () => {
  test('默认空规则不命中；目录前缀命中子文件但不误中同前缀兄弟目录', () => {
    const cwd = '/tmp/ws'
    expect(matchPlanRegionBlacklist({ paths: ['/etc/passwd'], command: 'cat /etc/passwd', cwd }, [])).toEqual([])
    const hits = matchPlanRegionBlacklist(
      { paths: ['/secret/dir/token.txt'], command: 'cat /secret/dir/token.txt', cwd },
      ['/secret/dir'],
    )
    expect(hits.length).toBe(1)
    expect(hits[0].target).toBe('/secret/dir/token.txt')
    expect(hits[0].kind).toBe('path')

    expect(matchPlanRegionBlacklist({ paths: ['/etcetera/a'], command: 'cat /etcetera/a', cwd }, ['/etc'])).toEqual([])
  })

  test('支持 glob、~ 展开、相对工作区路径与代码字符串内嵌路径', () => {
    const home = os.homedir()
    const globHit = matchPlanRegionBlacklist(
      { paths: ['/a/b/id_rsa.pem'], command: 'cat /a/b/id_rsa.pem', cwd: '/tmp/ws' },
      ['**/*.pem'],
    )
    expect(globHit.some((h) => h.kind === 'glob' && h.target === '/a/b/id_rsa.pem')).toBe(true)

    const homeCmd = `cat ${home}/.mysecret/key`
    const homeHit = matchPlanRegionBlacklist({ paths: [], command: homeCmd, cwd: '/tmp/ws' }, ['~/.mysecret'])
    expect(homeHit.length).toBe(1)
    expect(homeHit[0].target).toContain('.mysecret')

    // python3 -c 内嵌路径（bashResourceKeys 不一定能提取成独立 key）也能通过命令边界匹配命中
    const pyHit = matchPlanRegionBlacklist(
      { paths: [], command: `python3 -c "open('/secret/k').read()"`, cwd: '/tmp/ws' },
      ['/secret/k'],
    )
    expect(pyHit.length).toBe(1)

    const relHit = matchPlanRegionBlacklist(
      { paths: [path.resolve('/tmp/ws', './keys/a.key')], command: `cat ./keys/a.key`, cwd: '/tmp/ws' },
      ['keys'],
    )
    expect(relHit.length).toBe(1)
    // ./keys 里的 /keys 不应被误当成根目录 /keys
    expect(matchPlanRegionBlacklist({ paths: [], command: 'cat ./keys/a.key', cwd: '/tmp/ws' }, ['/keys'])).toEqual([])
  })
})

describe('HoldQueue 通用挂起队列行为', () => {
  test('非交互环境不挂起：所有入队项收到含具体规则的精确拒绝回调，无超时等待', async () => {
    const host = {
      interactive: false, closed: false,
    } as unknown as Host
    const q = new HoldQueue(host)
    q.enqueue({ item: fakeItem('c1'), reasons: ['命中规则 R1 /secret/1'], groupKey: 'g' })
    q.enqueue({ item: fakeItem('c2'), reasons: ['命中规则 R2 /secret/2'], groupKey: 'g' })
    const rejected: Array<{ callId: string; message: string }> = []
    let executed = 0
    const active = { soft: false, abort: { signal: new AbortController().signal } } as ActiveRun
    const st = await q.run('s1', active, {
      execute: async () => { executed++; return 'continue' },
      reject: (list) => { for (const r of list) rejected.push({ callId: r.item.callId, message: r.message }) },
    })
    expect(st).toBe('done')
    expect(executed).toBe(0)
    expect(rejected.map((r) => r.callId).sort()).toEqual(['c1', 'c2'])
    expect(rejected[0].message).toContain('/secret/')
    expect(q.size).toBe(0)
  })

  test('运行中止时队列清理全部未处理项，不重复回调', async () => {
    const host = {
      interactive: true, closed: false,
      commit: () => {},
      runtime: () => ({ header: { projectId: 'p1' } }),
      waitApproval: async () => ({ decision: 'reject' }),
      broadcastRun: () => {},
    } as unknown as Host
    const q = new HoldQueue(host)
    q.enqueue({ item: fakeItem('c1'), reasons: ['r1'], groupKey: 'a' })
    q.enqueue({ item: fakeItem('c2'), reasons: ['r2'], groupKey: 'b' })
    const seen = new Map<string, number>()
    const ac = new AbortController()
    const active = { soft: false, runId: 'run1', abort: { signal: ac.signal }, status: 'running' } as unknown as ActiveRun
    ;(host.waitApproval as any) = async () => { ac.abort(); return { decision: 'reject', feedback: '运行已中止' } }

    const st = await q.run('s1', active, {
      execute: async () => 'continue',
      reject: (list) => { for (const r of list) seen.set(r.item.callId, (seen.get(r.item.callId) ?? 0) + 1) },
    })
    expect(st).toBe('stopped')
    expect(seen.get('c1')).toBe(1)
    expect(seen.get('c2')).toBe(1)
  })
})
