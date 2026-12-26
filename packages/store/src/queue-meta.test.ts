import { describe, test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Store } from './index.js'

describe('队列 meta 合并与 contextRefs 持久化', () => {
  test('contextRefs 与 providerIdOverride 入队/出队/queueSetMode 后不丢失', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aganto-qmeta-'))
    const store = new Store(dir)
    try {
      store.queuePush({
        id: 'q1', projectId: 'p1', sessionId: 's1', text: 'hi', mode: 'queue', createdAt: 1,
        providerIdOverride: 'p1prov', thinkingOverride: 'high', contextRefs: ['src/a.ts'],
      })
      const before = store.queueGet('q1')!
      expect(before.contextRefs).toEqual(['src/a.ts'])
      expect(before.thinkingOverride).toBe('high')
      store.queueSetMode('q1', 'insert', 'p2prov')
      const after = store.queueGet('q1')!
      expect(after.mode).toBe('insert')
      expect(after.providerIdOverride).toBe('p2prov')
      expect(after.thinkingOverride).toBe('high')
      expect(after.contextRefs).toEqual(['src/a.ts'])
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
