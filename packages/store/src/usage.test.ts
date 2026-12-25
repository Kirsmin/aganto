import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Store } from './index.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
function makeStore(): { store: Store; dir: string } {
  const dir = mkTmpDir('aganto-usage-')
  dirs.push(dir)
  return { store: new Store(dir), dir }
}

const req = (sid: string, model: string) => ({
  t: 'llm.request' as const, projectId: 'p1', sessionId: sid,
  payload: { ctxHash: 'h', model, raw: {} },
})
const res = (sid: string, input: number, output: number, hit = 0) => ({
  t: 'llm.response' as const, projectId: 'p1', sessionId: sid,
  payload: { raw: {}, usage: { inputTokens: input, outputTokens: output, cacheHitTokens: hit, cacheMissTokens: input - hit }, stopReason: 'stop' as const },
})

describe('usage 增量表', () => {
  test('commit 时按 session/model 累计；分叉复制零用量不重复计费；删除会话清理', () => {
    const { store } = makeStore()
    store.putSession({ id: 's1', projectId: 'p1', cwd: '/tmp', parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: 1 })
    store.commit([req('s1', 'm-a')])
    store.commit([res('s1', 100, 10, 20)])
    store.commit([req('s1', 'm-a')])
    store.commit([res('s1', 50, 5, 0)])
    let u = store.usageSummary()
    expect(u.inputTokens).toBe(150)
    expect(u.outputTokens).toBe(15)
    expect(u.cacheHitTokens).toBe(20)
    expect(u.cacheMissTokens).toBe(130)
    expect(u.byModel['m-a']).toEqual({ inputTokens: 150, outputTokens: 15, cacheHitTokens: 20, cacheMissTokens: 130 })

    // 分叉会话：复制来的 llm.response usage 全 0 → 不增加总量
    store.putSession({ id: 's2', projectId: 'p1', cwd: '/tmp', parentSession: null, origin: 'fork', delegationDepth: 0, isSeeded: true, profileId: 'default', name: '', branchId: 'b', createdAt: 2 })
    store.commit([req('s2', 'm-a'), {
      t: 'llm.response', projectId: 'p1', sessionId: 's2',
      payload: { raw: {}, usage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }, stopReason: 'stop' },
    }])
    expect(store.usageSummary().inputTokens).toBe(150)

    // 换模型：按模型分开统计
    store.commit([req('s2', 'm-b'), res('s2', 10, 2)])
    u = store.usageSummary()
    expect(u.inputTokens).toBe(160)
    expect(u.byModel['m-b'].inputTokens).toBe(10)
    expect(store.usageSummary('other-project').inputTokens).toBe(0)

    // 删除会话 → usage 行清理
    store.deleteSessions(['s1'])
    u = store.usageSummary()
    expect(u.inputTokens).toBe(10)
    expect(u.byModel['m-a']).toBeUndefined()
    store.close()
  })

  test('历史事件迁移回填 usage 表（payload 含 $blob 也能读）', () => {
    const { store, dir } = makeStore()
    store.putSession({ id: 's1', projectId: 'p1', cwd: '/tmp', parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: 1 })
    store.commit([req('s1', 'legacy-model'), res('s1', 80, 8, 8)])
    // 模拟升级前的旧库：usage 表存在但为空
    store.db.exec('DELETE FROM usage; DELETE FROM session_last_model;')
    store.close()
    const reopened = new Store(dir)
    dirs.push(dir)
    const u = reopened.usageSummary()
    expect(u.inputTokens).toBe(80)
    expect(u.outputTokens).toBe(8)
    expect(u.byModel['legacy-model']).toEqual({ inputTokens: 80, outputTokens: 8, cacheHitTokens: 8, cacheMissTokens: 72 })
    reopened.close()
  })
})
