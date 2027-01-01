import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkTmpDir } from './test-utils.js'
import * as path from 'node:path'
import { Store } from './index.js'
import { runPermissionV2Migration, PERMISSION_V2_MIGRATION_KEY } from './migrate-permission.js'
import { PermissionMode, Settings, DEFAULT_SETTINGS } from '@aganto/schema'

describe('权限 v2 一次性数据迁移（非运行时兼容）', () => {
  test('Store 启动自动改写 projects/settings/历史事件(含 $blob)/fixedPerm KV，迁移后严格 schema 只认新值', () => {
    const dir = mkTmpDir('aganto-perm-mig-')
    const s0 = new Store(dir)
    // 预置历史大 payload blob，供 permission.change $blob 迁移测试
    const big = 'x'.repeat(40 * 1024)
    const blobRef = s0.blobPut(JSON.stringify({ from: 'auto', to: 'full', by: 'user', pad: big }))
    s0.close()

    // 模拟未迁移的旧库：绕过 Store 直接写裸 SQL 与旧 KV
    const raw = new Database(path.join(dir, 'aganto.db'))
    const ts = Date.now()
    raw.query('INSERT INTO projects(id,json) VALUES(?,?)').run('p-old1', JSON.stringify({ id: 'p-old1', path: '/a', name: 'a', permission: 'manual', createdAt: ts }))
    raw.query('INSERT INTO projects(id,json) VALUES(?,?)').run('p-old2', JSON.stringify({ id: 'p-old2', path: '/b', name: 'b', permission: 'auto', createdAt: ts }))
    raw.query('INSERT INTO projects(id,json) VALUES(?,?)').run('p-old3', JSON.stringify({ id: 'p-old3', path: '/c', name: 'c', permission: 'full', createdAt: ts }))
    raw.query('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('settings', JSON.stringify({
      ...DEFAULT_SETTINGS,
      permission: { mode: 'auto' },
      approval: { ...DEFAULT_SETTINGS.approval, timeoutSec: 15, onTimeout: 'reviewer', reviewerProviderId: 'rv', reviewMode: 'model' },
    }))
    raw.query('INSERT INTO kv(key,value) VALUES(?,?)').run('fixedPerm:legacy', JSON.stringify('manual'))
    raw.query('DELETE FROM kv WHERE key=?').run(PERMISSION_V2_MIGRATION_KEY)
    const insEv = raw.query(`INSERT INTO events(ts,project_id,session_id,run_id,branch_id,schema_version,causation_id,t,payload)
      VALUES(?,?,?,?,?,?,?,?,?) RETURNING seq`)
    const r1 = insEv.get(ts, 'p-old2', 's1', null, 'main', 1, null, 'permission.change', JSON.stringify({ from: 'manual', to: 'auto', by: 'user' })) as { seq: number }
    const r2 = insEv.get(ts + 1, 'p-old2', 's1', null, 'main', 1, null, 'permission.change', JSON.stringify({ $blob: blobRef, size: big.length })) as { seq: number }
    raw.close()

    // 正常 Store 打开即自动完成持久化迁移
    const s = new Store(dir)
    try {
      expect(s.getProject('p-old1')?.permission).toBe('managed')
      expect(s.getProject('p-old2')?.permission).toBe('managed')
      expect(s.getProject('p-old3')?.permission).toBe('full')

      const rows = s.db.query("SELECT seq, payload FROM events WHERE t='permission.change' ORDER BY seq").all() as Array<{ seq: number; payload: string }>
      expect(rows.length).toBe(2)
      expect(JSON.parse(rows[0].payload)).toEqual({ from: 'managed', to: 'managed', by: 'user' })
      const p2 = JSON.parse(rows[1].payload)
      expect(p2.$blob).toBeUndefined()
      expect(p2.from).toBe('managed')
      expect(p2.to).toBe('full')
      expect(JSON.stringify(rows)).not.toContain('"manual"')
      expect(JSON.stringify(rows)).not.toContain('"auto"')

      const evs = s.sessionEvents('s1')
      expect(evs.length).toBe(2)
      expect(s.latestPermission('p-old2')).toBe('full')

      const rawSettings = s.kvGet<any>('settings', {})
      expect(rawSettings.permission.mode).toBe('managed')
      expect(rawSettings.approval).toMatchObject({ timeoutSec: 0, onTimeout: 'wait', reviewMode: 'model', reviewerProviderId: 'rv' })
      expect(Settings.parse(rawSettings).approval.timeoutSec).toBe(0)
      expect(s.kvGet('fixedPerm:legacy', null)).toBeNull()

      // 迁移幂等：直接重跑结果不变
      const before = JSON.stringify({ rows, settings: rawSettings, p: s.listProjects() })
      runPermissionV2Migration(s.db, (ref) => s.blobGet(ref))
      const afterRows = s.db.query("SELECT seq, payload FROM events WHERE t='permission.change' ORDER BY seq").all()
      expect(JSON.stringify({ rows: afterRows, settings: s.kvGet('settings', {}), p: s.listProjects() })).toBe(before)
    } finally { s.close() }

    // schema 本身不做旧枚举兼容
    expect(PermissionMode.safeParse('manual').success).toBe(false)
    expect(PermissionMode.safeParse('auto').success).toBe(false)
    expect(DEFAULT_SETTINGS.permission.mode).toBe('managed')
    expect(DEFAULT_SETTINGS.approval.reviewMode).toBe('rule')
    void r1; void r2
  })
})
