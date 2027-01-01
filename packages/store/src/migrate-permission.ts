// 【一次性数据迁移：权限 v2】旧 manual/auto/full → readonly/workspace/full/managed。
// 本模块在 Store 打开数据库、读取任何事件/项目/设置之前执行，直接改写 SQLite 中的持久化数据：
//   1. projects.json.permission；2. kv.settings（permission.mode、审批超时归零、reviewMode）；
//   3. 历史 permission.change 事件 payload.from/to（含 $blob 编码）；4. 清理废弃 fixedPerm:* kv。
// 迁移完成后 schema 只接受新枚举，不做运行时旧值兼容。
// 后续移除空间：确认所有部署均已完成迁移后，可整体删除本文件、Store.migrate 末尾的一行调用与对应测试，无需改动业务代码。
import type { Database } from 'bun:sqlite'

export const PERMISSION_V2_MIGRATION_KEY = 'migration:permission-v2'

const LEGACY_PERMISSION_MAP: Record<string, string> = {
  manual: 'managed',
  auto: 'managed',
  readonly: 'readonly',
  workspace: 'workspace',
  full: 'full',
  managed: 'managed',
}

function mapMode(v: unknown): string {
  return typeof v === 'string' && LEGACY_PERMISSION_MAP[v] ? LEGACY_PERMISSION_MAP[v] : 'managed'
}

/** 幂等执行权限 v2 数据迁移；readBlob 用于解包超过阈值被 CAS 化的历史事件 payload */
export function runPermissionV2Migration(db: Database, readBlob: (ref: string) => string): void {
  const tx = db.transaction(() => {
    // 1. projects.json
    const projRows = db.query('SELECT id, json FROM projects').all() as Array<{ id: string; json: string }>
    const updProj = db.query('UPDATE projects SET json=? WHERE id=?')
    for (const r of projRows) {
      try {
        const p = JSON.parse(r.json)
        const nextMode = mapMode(p.permission)
        if (p.permission !== nextMode) {
          p.permission = nextMode
          updProj.run(JSON.stringify(p), r.id)
        }
      } catch { /* 损坏行跳过，由后续 schema 校验报告 */ }
    }

    // 2. kv.settings
    const srow = db.query('SELECT value FROM kv WHERE key=?').get('settings') as { value: string } | null
    if (srow) {
      try {
        const s = JSON.parse(srow.value)
        if (s && typeof s === 'object') {
          s.permission = { ...(s.permission || {}), mode: mapMode(s.permission?.mode) }
          s.approval = {
            ...(s.approval || {}),
            timeoutSec: 0,
            onTimeout: 'wait',
            reviewMode: s.approval?.reviewMode === 'model' ? 'model' : 'rule',
          }
          db.query('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify(s), 'settings')
        }
      } catch { /* ignore */ }
    }

    // 3. 历史 permission.change 事件（直接改写在 events 表中的存储 payload，而非读取时兼容）
    const evRows = db.query("SELECT seq, payload FROM events WHERE t='permission.change'").all() as Array<{ seq: number; payload: string }>
    const updEv = db.query('UPDATE events SET payload=? WHERE seq=?')
    for (const r of evRows) {
      try {
        let raw = JSON.parse(r.payload)
        const ref = raw && typeof raw === 'object' && typeof raw.$blob === 'string' ? raw.$blob : null
        if (ref) raw = JSON.parse(readBlob(ref))
        if (!raw || typeof raw !== 'object') continue
        const from = mapMode(raw.from)
        const to = mapMode(raw.to)
        if (raw.from !== from || raw.to !== to || ref) {
          // permission.change payload 很小，直接内联为普通 JSON，消除旧 $blob 包装
          updEv.run(JSON.stringify({ ...raw, from, to }), r.seq)
        }
      } catch { /* 跳过不可读行 */ }
    }

    // 4. 清理已废弃的子会话固定权限 KV
    db.query("DELETE FROM kv WHERE key LIKE 'fixedPerm:%'").run()
    db.query('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(PERMISSION_V2_MIGRATION_KEY, JSON.stringify(1))
  })
  tx()
}

export function maybeMigratePermissionV2(db: Database, readBlob: (ref: string) => string): void {
  const row = db.query('SELECT value FROM kv WHERE key=?').get(PERMISSION_V2_MIGRATION_KEY) as { value: string } | null
  if (row) {
    try { if (JSON.parse(row.value) === 1) return } catch { /* 标记损坏则重跑（幂等） */ }
  }
  runPermissionV2Migration(db, readBlob)
}
