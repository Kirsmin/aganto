import { describe, test, expect } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Store } from './index.js'

function tmp() {
  return mkTmpDir('aganto-store-reg-')
}

describe('存储回归：llm.request 默认不还原历史报文', () => {
  test('默认跳过 raw.messages 的 blob hydrate；requestRaw 显式还原', () => {
    const dir = tmp()
    const store = new Store(dir)
    store.putSession({ id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now() })
    const bigMsg = { role: 'user', content: 'x'.repeat(2000) }
    const ref = store.blobPut(JSON.stringify(bigMsg))
    store.commit([{ t: 'llm.request', projectId: 'p1', sessionId: 's1', payload: { ctxHash: 'h', model: 'm', raw: { model: 'm', messages: [{ $blob: ref }] } } }])
    const lazy = store.sessionEvents('s1')[0].payload as any
    expect(lazy.raw.messages).toEqual([])
    expect(lazy.raw.messageCount).toBe(1)
    expect(lazy.raw.messagesOmitted).toBe(true)
    const full = store.sessionEvents('s1', { requestRaw: true })[0].payload as any
    expect(full.raw.messages[0]).toEqual(bigMsg)
    store.close()
  })
})

describe('存储回归：队列原子出/入', () => {
  test('commit 的 queueDelete + queueInsert 在同一事务内生效', () => {
    const dir = tmp()
    const store = new Store(dir)
    const a = { id: 'q1', projectId: 'p1', sessionId: 's1', text: 'a', mode: 'queue' as const, createdAt: 1 }
    const b = { id: 'q2', projectId: 'p1', sessionId: 's1', text: 'b', mode: 'abort-insert' as const, createdAt: 2, providerIdOverride: 'pr2' }
    store.queuePush?.(a as any)
    store.commit([], [], { queueDelete: ['q1'], queueInsert: [b as any] })
    const list = store.queueList('p1')
    expect(list.map((x) => x.id)).toEqual(['q2'])
    expect(list[0].mode).toBe('abort-insert')
    expect(list[0].providerIdOverride).toBe('pr2')
    store.close()
  })
})
