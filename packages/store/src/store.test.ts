import { describe, test, expect, beforeEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Store } from './index.js'
import type { NewEvent, JournalEntry, SessionHeader, Project } from '@aganto/schema'
import { newId } from '@aganto/schema'

let store: Store
let dir: string

function setup() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-store-'))
  store = new Store(dir)
  const proj: Project = { id: 'p1', path: dir, name: 'test', permission: 'auto', createdAt: Date.now() }
  store.putProject(proj)
  const sess: SessionHeader = {
    id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now(),
  }
  store.putSession(sess)
  store.putSession({ ...sess, id: 's2', name: 'agent-1' })
}

const ue = (text: string, sessionId = 's1'): NewEvent => ({
  t: 'user.msg', projectId: 'p1', sessionId, runId: 'r1', payload: { text, source: 'user' },
})

beforeEach(setup)

describe('store', () => {
  test('commit 分配全局单调 seq，跨 session 共享', () => {
    const { events } = store.commit([ue('a'), ue('b', 's2'), ue('c')], [])
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(events[1].sessionId).toBe('s2')
    expect(store.maxSeq()).toBe(3)
  })

  test('事件与 journal 同事务：journal 非法则事件也不落', () => {
    const bad = { callId: 'c1' } as unknown as JournalEntry
    expect(() => store.commit([ue('x')], [bad])).toThrow()
    expect(store.maxSeq()).toBe(0)
  })

  test('事件 + journal 正常同事务落盘', () => {
    const j: JournalEntry = {
      callId: 'c1', txId: 'tx1', projectId: 'p1', sessionId: 's1', kind: 'intent',
      path: '/tmp/f', resourceKey: '/tmp/f', preHash: 'aaa', postHash: null, preBlobRef: null, existed: true,
    }
    store.commit([ue('x')], [j])
    expect(store.journalForCall('c1').length).toBe(1)
    expect(store.journalForSession('s1').length).toBe(1)
    expect(store.maxSeq()).toBe(1)
  })

  test('>32KB payload 强制 blob 化并可回读', () => {
    const big = 'x'.repeat(40 * 1024)
    const { events } = store.commit([ue(big)], [])
    const raw = store.db.query('SELECT payload FROM events WHERE seq=?').get(events[0].seq) as any
    expect(JSON.parse(raw.payload).$blob).toBeTruthy()
    const back = store.sessionEvents('s1')
    expect((back[0].payload as any).text).toBe(big)
  })

  test('blob CAS 内容寻址去重', () => {
    const r1 = store.blobPut('hello')
    const r2 = store.blobPut('hello')
    expect(r1).toBe(r2)
    expect(r1.length).toBe(64)
    expect(store.blobGet(r1)).toBe('hello')
    expect(() => store.blobGet('../etc')).toThrow()
  })

  test('eventsSince 游标 + session 过滤', () => {
    store.commit([ue('a'), ue('b', 's2'), ue('c')], [])
    expect(store.eventsSince(1).map((e) => e.seq)).toEqual([2, 3])
    expect(store.eventsSince(0, ['s2']).map((e) => e.seq)).toEqual([2])
    expect(store.eventsSince(0, [])).toEqual([])
  })

  test('deleteSessions 清理会话/事件/队列/授权/kv，不影响其它会话', () => {
    store.commit([ue('a', 's1'), ue('b', 's2')], [])
    store.queuePush({ id: 'q1', projectId: 'p1', sessionId: 's1', text: 'q', mode: 'queue', createdAt: Date.now() })
    store.grant('dev1', 's1')
    store.kvSet('fixedPerm:s1', 'manual')
    store.deleteSessions(['s1'])
    expect(store.getSession('s1')).toBeNull()
    expect(store.getSession('s2')?.id).toBe('s2')
    expect(store.sessionEvents('s1')).toEqual([])
    expect(store.sessionEvents('s2').length).toBe(1)
    expect(store.queueList('p1')).toEqual([])
    expect(store.hasGrant('dev1', 's1')).toBe(false)
    expect(store.kvGet('fixedPerm:s1', null)).toBeNull()
  })

  test('permission.change 项目级最新值', () => {
    expect(store.latestPermission('p1')).toBeNull()
    store.commit([
      { t: 'permission.change', projectId: 'p1', sessionId: 's1', payload: { from: 'auto', to: 'manual', by: 'user' } },
      { t: 'permission.change', projectId: 'p1', sessionId: 's2', payload: { from: 'manual', to: 'full', by: 'user' } },
    ], [])
    expect(store.latestPermission('p1')).toBe('full')
  })

  test('queue 持久化：推进/编辑/删除，不可重排（ord 固定）', () => {
    const mk = (id: string) => ({ id, projectId: 'p1', sessionId: 's1', text: id, mode: 'queue' as const, createdAt: Date.now() })
    store.queuePush(mk('q1')); store.queuePush(mk('q2'))
    store.queueEdit('q1', 'edited')
    store.queueRemove('q2')
    const list = store.queueList('p1')
    expect(list.length).toBe(1)
    expect(list[0].text).toBe('edited')
  })

  test('queue 附件持久化：attachments 随队列项存取', () => {
    const att = {
      blobRef: 'a'.repeat(64), name: 'a.png', mediaType: 'image/png', size: 3, kind: 'image' as const,
    }
    store.queuePush({ id: 'qa', projectId: 'p1', sessionId: 's1', text: '看图', mode: 'queue', createdAt: Date.now(), attachments: [att] })
    expect(store.queueList('p1')[0].attachments?.[0]).toEqual(att)
    expect(store.queueGet('qa')?.attachments?.[0].name).toBe('a.png')
    // 无附件的旧队列项仍正常读取
    store.queuePush({ id: 'qb', projectId: 'p1', sessionId: 's1', text: '纯文本', mode: 'queue', createdAt: Date.now() })
    expect(store.queueGet('qb')?.attachments).toBeUndefined()
  })

  test('审批记忆：前缀匹配 + 次数消耗 + TTL', () => {
    store.memoryAdd('p1', 'Edit', '/w/src/', 1800, 2)
    expect(store.memoryMatch('p1', 'Edit', ['/w/src/a.ts'])).toBe(true)
    expect(store.memoryMatch('p1', 'Edit', ['/w/src/a.ts', '/etc/passwd'])).toBe(false)
    store.memoryConsume('p1', 'Edit', ['/w/src/a.ts'])
    store.memoryConsume('p1', 'Edit', ['/w/src/a.ts'])
    expect(store.memoryMatch('p1', 'Edit', ['/w/src/a.ts'])).toBe(false)
  })

  test('设备与 grant：撤销即失访问', () => {
    const d = store.deviceCreate('hash1', 'test-device')
    store.grant(d.id, 's1')
    expect(store.hasGrant(d.id, 's1')).toBe(true)
    expect(store.deviceBySecret('hash1')?.id).toBe(d.id)
    store.deviceRevoke(d.id)
    expect(store.deviceBySecret('hash1')).toBeNull()
    expect(store.hasGrant(d.id, 's1')).toBe(false)
  })

  test('journal 保留策略：每路径 N 条 + TTL', () => {
    const j = (callId: string, ts: number): JournalEntry => ({
      callId, txId: callId, projectId: 'p1', sessionId: 's1', kind: 'result',
      path: '/w/f', resourceKey: '/w/f', ts,
    })
    for (let i = 0; i < 25; i++) store.commit([], [j('c' + i, Date.now())])
    store.commit([], [j('old', Date.now() - 30 * 86400_000)])
    store.pruneJournal(20, 7)
    expect(store.journalForPath('/w/f').length).toBe(20)
  })

  test('重启后事件完整回读（WAL 持久）', () => {
    store.commit([ue('persist')], [])
    store.close()
    const s2 = new Store(dir)
    expect((s2.sessionEvents('s1')[0].payload as any).text).toBe('persist')
    s2.close()
  })
})

describe('llm.request 逐消息 blob 去重', () => {
  test('messages 中的 $blob 引用在 hydrate 时还原', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-store-dedup-'))
    const store = new Store(dir)
    store.putSession({ id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
    const bigMsg = { role: 'user', content: 'x'.repeat(2000) }
    const ref = store.blobPut(JSON.stringify(bigMsg))
    store.commit([{ t: 'llm.request', projectId: 'p1', sessionId: 's1', payload: { ctxHash: 'h', model: 'm', raw: { model: 'm', messages: [{ $blob: ref }, { role: 'system', content: 's' }] } } }])
    const events = store.sessionEvents('s1', { requestRaw: true })
    const raw = (events[0].payload as any).raw
    expect(raw.messages[0]).toEqual(bigMsg)
    expect(raw.messages[1].content).toBe('s')
    // 相同消息再次提交 → 复用同一 blob（CAS 不新增文件）
    const before = fs.readdirSync(path.join(dir, 'blobs', ref.slice(0, 2))).length
    store.commit([{ t: 'llm.request', projectId: 'p1', sessionId: 's1', payload: { ctxHash: 'h2', model: 'm', raw: { model: 'm', messages: [{ $blob: ref }] } } }])
    const after = fs.readdirSync(path.join(dir, 'blobs', ref.slice(0, 2))).length
    expect(after).toBe(before)
    store.close()
  })
})

describe('二进制 blob', () => {
  test('blobPut(Uint8Array) → blobGetBytes 字节完整；与文本 blob 共存', () => {
    const bytes = new Uint8Array([0, 255, 128, 1, 2, 3])
    const ref = store.blobPut(bytes)
    expect(store.blobExists(ref)).toBe(true)
    expect(Buffer.from(store.blobGetBytes(ref))).toEqual(Buffer.from(bytes))
    const tref = store.blobPut('hello')
    expect(store.blobGet(tref)).toBe('hello')
    expect(ref).not.toBe(tref)
  })
})

describe('长会话分页', () => {
  test('sessionEventsTail：取最近 N 条且升序；hasMore 正确', () => {
    for (let i = 1; i <= 10; i++) store.commit([ue(`m${i}`)])
    const page = store.sessionEventsTail('s1', 4)
    expect(page.events.map((e) => e.seq)).toEqual([7, 8, 9, 10])
    expect(page.hasMore).toBe(true)
    const all = store.sessionEventsTail('s1', 10)
    expect(all.events.length).toBe(10)
    expect(all.hasMore).toBe(false)
    const over = store.sessionEventsTail('s1', 50)
    expect(over.events.length).toBe(10)
    expect(over.hasMore).toBe(false)
  })

  test('eventsBefore：seq < before 的最近 N 条升序；跨 session 不串', () => {
    for (let i = 1; i <= 10; i++) store.commit([ue(`m${i}`, i % 2 ? 's1' : 's2')])
    const page = store.eventsBefore('s1', 9, 2) // s1 的 seq: 1,3,5,7,9
    expect(page.events.map((e) => e.seq)).toEqual([5, 7])
    expect(page.hasMore).toBe(true)
    const first = store.eventsBefore('s1', 3, 10)
    expect(first.events.map((e) => e.seq)).toEqual([1])
    expect(first.hasMore).toBe(false)
  })
})
