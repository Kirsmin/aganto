import { Database } from 'bun:sqlite'
import { blake3 } from '@noble/hashes/blake3.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  Event, NewEvent, JournalEntry, SessionHeader, Project, QueueItem, DeviceInfo,
  SCHEMA_VERSION, newId,
} from '@aganto/schema'
import type { PermissionMode } from '@aganto/schema'
import { upcast } from '@aganto/core'
import { maybeMigratePermissionV2 } from './migrate-permission.js'

const BLOB_THRESHOLD = 32 * 1024

export interface CommitResult { events: Event[] }

// 后台任务持久化记录（job 运行期输出只在内存环形缓冲；DB 存元信息/状态）
export interface JobRecord {
  jobId: string
  sessionId: string | null
  projectId: string | null
  command: string
  cwd: string
  pid: number | null
  pgid: number | null
  startTicks: string | null
  startedAt: number
  done: boolean
  exitCode: number | null
  status: string // running | exited | killed | timeout | orphaned | lost | shutdown
}

export class Store {
  db: Database
  blobDir: string
  private blobCache = new Map<string, string>()
  private static BLOB_CACHE_MAX = 256

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true })
    this.blobDir = path.join(dataDir, 'blobs')
    fs.mkdirSync(this.blobDir, { recursive: true })
    this.db = new Database(path.join(dataDir, 'aganto.db'))
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
    this.migrate()
  }

  private migrate() {
    this.db.exec(`
    CREATE TABLE IF NOT EXISTS events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
      project_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT,
      branch_id TEXT NOT NULL, schema_version INTEGER NOT NULL,
      causation_id TEXT, t TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id, seq);
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS journal(
      id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, tx_id TEXT NOT NULL,
      project_id TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL,
      path TEXT NOT NULL, resource_key TEXT NOT NULL,
      pre_hash TEXT, post_hash TEXT, pre_blob_ref TEXT, post_blob_ref TEXT, existed INTEGER,
      mode INTEGER, uid INTEGER, mtime REAL, inode INTEGER, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_journal_session ON journal(session_id, id);
    CREATE INDEX IF NOT EXISTS idx_journal_path ON journal(path, id);
    CREATE TABLE IF NOT EXISTS queue(
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
      text TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, ord INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS devices(
      id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, label TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, fingerprint TEXT);
    CREATE TABLE IF NOT EXISTS grants(device_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY(device_id, session_id));
    CREATE TABLE IF NOT EXISTS approval_memory(
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, tool TEXT NOT NULL,
      resource_prefix TEXT NOT NULL, expires_at INTEGER NOT NULL, uses_left INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS session_counts(session_id TEXT PRIMARY KEY, n INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS usage(
      session_id TEXT NOT NULL, model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_hit_tokens INTEGER NOT NULL DEFAULT 0, cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(session_id, model));
    CREATE TABLE IF NOT EXISTS session_last_model(session_id TEXT PRIMARY KEY, model TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs(
      job_id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT,
      command TEXT NOT NULL, cwd TEXT NOT NULL,
      pid INTEGER, pgid INTEGER, start_ticks TEXT, started_at INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0, exit_code INTEGER, status TEXT NOT NULL DEFAULT 'running');
    CREATE INDEX IF NOT EXISTS idx_jobs_session ON jobs(session_id, started_at);
    `)
    try { this.db.exec('ALTER TABLE journal ADD COLUMN post_blob_ref TEXT') } catch { /* 已存在 */ }
    try { this.db.exec('ALTER TABLE queue ADD COLUMN attachments TEXT') } catch { /* 已存在 */ }
    try { this.db.exec('ALTER TABLE queue ADD COLUMN meta TEXT') } catch { /* 已存在 */ }
    try {
      const cnt = (this.db.query('SELECT COUNT(*) AS n FROM session_counts').get() as any).n
      if (Number(cnt) === 0) {
        this.db.exec('INSERT OR REPLACE INTO session_counts(session_id,n) SELECT session_id, COUNT(*) FROM events GROUP BY session_id')
      }
    } catch { /* ignore */ }
    // sessions 增加 project_id 列（真 WHERE 过滤，避免全表读 JSON）
    try {
      this.db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT')
      const rows = this.db.query('SELECT id, json FROM sessions').all() as any[]
      const upd = this.db.query('UPDATE sessions SET project_id=? WHERE id=?')
      for (const r of rows) { try { upd.run(JSON.parse(r.json).projectId, r.id) } catch { /* ignore */ } }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id)')
    } catch { /* 已存在 */ }
    // usage 表回填（首次升级）：从历史 llm.request/llm.response 事件按会话汇总
    try {
      const ucnt = (this.db.query('SELECT COUNT(*) AS n FROM usage').get() as any).n
      const ecnt = (this.db.query("SELECT COUNT(*) AS n FROM events WHERE t IN ('llm.request','llm.response')").get() as any).n
      if (Number(ucnt) === 0 && Number(ecnt) > 0) this.backfillUsage()
    } catch { /* 回填失败不阻塞启动 */ }
    maybeMigratePermissionV2(this.db, (ref) => this.blobGet(ref))
  }

  private readPayloadJson(payload: string): any {
    try {
      const p = JSON.parse(payload)
      if (p && typeof p === 'object' && p.$blob) return JSON.parse(this.blobGet(p.$blob))
      return p
    } catch { return null }
  }

  /** 从历史事件重建 usage 汇总（升级迁移用） */
  private backfillUsage() {
    const rows = this.db.query("SELECT session_id, t, payload FROM events WHERE t IN ('llm.request','llm.response') ORDER BY seq").all() as any[]
    const lastModel = new Map<string, string>()
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        const p = this.readPayloadJson(r.payload)
        if (!p) continue
        if (r.t === 'llm.request') {
          if (typeof p.model === 'string') lastModel.set(r.session_id, p.model)
          continue
        }
        const u = p.usage
        if (!u) continue
        this.addUsageRow(r.session_id, lastModel.get(r.session_id) ?? '', u)
      }
      for (const [sid, model] of lastModel) {
        this.db.query('INSERT INTO session_last_model(session_id,model) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET model=excluded.model').run(sid, model)
      }
    })
    tx()
  }

  private addUsageRow(sessionId: string, model: string, u: any) {
    const n = [u.inputTokens, u.outputTokens, u.cacheHitTokens, u.cacheMissTokens].map((x) => Number(x) || 0)
    if (!n.some((x) => x !== 0)) return // 全零（分叉复制的归零用量）不建行，避免重复计费
    this.db.query(
      `INSERT INTO usage(session_id,model,input_tokens,output_tokens,cache_hit_tokens,cache_miss_tokens)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(session_id,model) DO UPDATE SET
         input_tokens=input_tokens+excluded.input_tokens,
         output_tokens=output_tokens+excluded.output_tokens,
         cache_hit_tokens=cache_hit_tokens+excluded.cache_hit_tokens,
         cache_miss_tokens=cache_miss_tokens+excluded.cache_miss_tokens`,
    ).run(sessionId, model, Number(u.inputTokens) || 0, Number(u.outputTokens) || 0, Number(u.cacheHitTokens) || 0, Number(u.cacheMissTokens) || 0)
  }

  // ---------- blob CAS ----------
  blobPut(data: string | Uint8Array): string {
    const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data
    const ref = bytesToHex(blake3(buf))
    const p = this.blobPath(ref)
    if (!fs.existsSync(p)) {
      fs.mkdirSync(path.dirname(p), { recursive: true })
      const tmp = p + '.tmp' + newId()
      fs.writeFileSync(tmp, buf)
      fs.renameSync(tmp, p)
    }
    return ref
  }
  blobGet(ref: string): string {
    const hit = this.blobCache.get(ref)
    if (hit !== undefined) {
      // LRU：命中后移到队尾
      this.blobCache.delete(ref)
      this.blobCache.set(ref, hit)
      return hit
    }
    const text = fs.readFileSync(this.blobPath(ref), 'utf8')
    this.blobCache.set(ref, text)
    if (this.blobCache.size > Store.BLOB_CACHE_MAX) {
      const oldest = this.blobCache.keys().next().value
      if (oldest !== undefined) this.blobCache.delete(oldest)
    }
    return text
  }
  blobGetBytes(ref: string): Uint8Array<ArrayBuffer> {
    const b = fs.readFileSync(this.blobPath(ref))
    const out = new Uint8Array(b.byteLength)
    out.set(b)
    return out
  }
  blobExists(ref: string): boolean { return fs.existsSync(this.blobPath(ref)) }
  private blobPath(ref: string): string {
    if (!/^[0-9a-f]{64}$/.test(ref)) throw new Error('bad blob ref')
    return path.join(this.blobDir, ref.slice(0, 2), ref)
  }

  // ---------- 唯一写入口：事件 + journal（+ 队列出/入）单事务 ----------
  commit(events: NewEvent[], journal: JournalEntry[] = [], opts: { queueDelete?: string[]; queueInsert?: QueueItem[] } = {}): CommitResult {
    const out: Event[] = []
    const ts = Date.now()
    const tx = this.db.transaction(() => {
      for (const ne of events) {
        const branchId = ne.branchId ?? this.getSession(ne.sessionId)?.branchId ?? 'main'
        let payloadJson = JSON.stringify(ne.payload)
        if (payloadJson.length > BLOB_THRESHOLD) {
          const ref = this.blobPut(payloadJson)
          payloadJson = JSON.stringify({ $blob: ref, size: payloadJson.length })
        }
        const row = this.db.query(
          `INSERT INTO events(ts,project_id,session_id,run_id,branch_id,schema_version,causation_id,t,payload)
           VALUES(?,?,?,?,?,?,?,?,?) RETURNING seq`,
        ).get(ts, ne.projectId, ne.sessionId, ne.runId ?? null, branchId, SCHEMA_VERSION,
          ne.causationId ?? null, ne.t, payloadJson) as { seq: number }
        out.push(this.hydrate({ ...row, ts, project_id: ne.projectId, session_id: ne.sessionId, run_id: ne.runId ?? null, branch_id: branchId, schema_version: SCHEMA_VERSION, causation_id: ne.causationId, t: ne.t, payload: payloadJson }))
      }
      for (const j of journal) {
        JournalEntry.parse(j)
        this.db.query(
          `INSERT INTO journal(call_id,tx_id,project_id,session_id,kind,path,resource_key,pre_hash,post_hash,pre_blob_ref,post_blob_ref,existed,mode,uid,mtime,inode,ts)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(j.callId, j.txId, j.projectId, j.sessionId, j.kind, j.path, j.resourceKey,
          j.preHash ?? null, j.postHash ?? null, j.preBlobRef ?? null, j.postBlobRef ?? null, j.existed === undefined ? null : (j.existed ? 1 : 0),
          j.mode ?? null, j.uid ?? null, j.mtime ?? null, j.inode ?? null, j.ts ?? ts)
      }
      for (const id of opts.queueDelete ?? []) this.db.query('DELETE FROM queue WHERE id=?').run(id)
      for (const item of opts.queueInsert ?? []) this.insertQueueRow(item)
      const counts = new Map<string, number>()
      for (const e of out) counts.set(e.sessionId, (counts.get(e.sessionId) ?? 0) + 1)
      for (const [sid, n] of counts) {
        this.db.query('INSERT INTO session_counts(session_id,n) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET n=n+excluded.n').run(sid, n)
      }
      // usage 增量维护（commit 时同步更新，/api/usage 不再全量 fold 所有会话）
      for (const e of out) {
        if (e.t === 'llm.request') {
          const model = String((e.payload as any)?.model ?? '')
          this.db.query('INSERT INTO session_last_model(session_id,model) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET model=excluded.model').run(e.sessionId, model)
        } else if (e.t === 'llm.response') {
          const u = (e.payload as any)?.usage
          if (!u) continue
          const lm = this.db.query('SELECT model FROM session_last_model WHERE session_id=?').get(e.sessionId) as any
          this.addUsageRow(e.sessionId, lm?.model ?? '', u)
        }
      }
    })
    tx()
    return { events: out }
  }

  private insertQueueRow(item: QueueItem) {
    const ord = (this.db.query('SELECT COALESCE(MAX(ord),0)+1 AS o FROM queue').get() as any).o
    const metaObj: Record<string, unknown> = {}
    if (item.providerIdOverride) metaObj.providerIdOverride = item.providerIdOverride
    if (item.modelOverride) metaObj.modelOverride = item.modelOverride
    if (item.thinkingOverride) metaObj.thinkingOverride = item.thinkingOverride
    if (item.contextRefs?.length) metaObj.contextRefs = item.contextRefs
    const meta = Object.keys(metaObj).length ? JSON.stringify(metaObj) : null
    this.db.query('INSERT INTO queue(id,project_id,session_id,text,mode,created_at,ord,attachments,meta) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(item.id, item.projectId, item.sessionId, item.text, item.mode, item.createdAt, ord,
        item.attachments?.length ? JSON.stringify(item.attachments) : null, meta)
  }

  private hydrate(r: any, opts: { requestRaw?: boolean } = {}): Event {
    let payload = JSON.parse(r.payload)
    if (payload && payload.$blob) payload = JSON.parse(this.blobGet(payload.$blob))
    // llm.request 的逐消息 blob 去重：默认**不**还原历史请求报文（模型上下文/UI 都不需要它），
    // 避免每次 sessionEvents 触发 O(N²) 同步文件读取；需要审计/导出时传 { requestRaw: true }。
    if (payload?.raw?.messages && Array.isArray(payload.raw.messages)) {
      if (r.t === 'llm.request' && !opts.requestRaw) {
        const count = payload.raw.messages.length
        payload.raw = { ...payload.raw, messages: [], messageCount: count, messagesOmitted: true }
      } else {
        payload.raw.messages = payload.raw.messages.map((m: any) =>
          m && m.$blob ? JSON.parse(this.blobGet(m.$blob)) : m)
      }
    }
    return upcast({
      seq: r.seq, ts: r.ts, projectId: r.project_id, sessionId: r.session_id,
      runId: r.run_id, branchId: r.branch_id, schemaVersion: r.schema_version,
      causationId: r.causation_id ?? undefined, t: r.t, payload,
    })
  }

  eventsSince(cursor: number, sessionIds?: string[], limit = 5000, opts: { requestRaw?: boolean } = {}): Event[] {
    if (sessionIds && !sessionIds.length) return []
    let rows: any[]
    if (sessionIds?.length) {
      const ph = sessionIds.map(() => '?').join(',')
      rows = this.db.query(`SELECT * FROM events WHERE seq>? AND session_id IN (${ph}) ORDER BY seq LIMIT ?`).all(cursor, ...sessionIds, limit)
    } else {
      rows = this.db.query('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(cursor, limit)
    }
    return rows.map((r) => this.hydrate(r, opts))
  }

  sessionEvents(sessionId: string, opts: { requestRaw?: boolean } = {}): Event[] {
    return (this.db.query('SELECT * FROM events WHERE session_id=? ORDER BY seq').all(sessionId) as any[]).map((r) => this.hydrate(r, opts))
  }

  /** 会话内按 seq 正向游标分页（seq > afterSeq，严格升序），供长会话完整流式/分页导出使用 */
  sessionEventsPage(sessionId: string, afterSeq: number, limit = 500, opts: { requestRaw?: boolean } = {}): { events: Event[]; hasMore: boolean } {
    const lim = Math.max(1, Math.floor(limit))
    const rows = this.db.query('SELECT * FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?').all(sessionId, afterSeq, lim + 1) as any[]
    const hasMore = rows.length > lim
    return { events: rows.slice(0, lim).map((r) => this.hydrate(r, opts)), hasMore }
  }

  /** 单会话 token 用量汇总（直接查增量维护的 usage 表，无需全量折叠事件） */
  sessionUsage(sessionId: string): { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number } {
    const rows = this.db.query('SELECT input_tokens, output_tokens, cache_hit_tokens, cache_miss_tokens FROM usage WHERE session_id=?').all(sessionId) as any[]
    const total = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
    for (const r of rows) {
      total.inputTokens += Number(r.input_tokens) || 0
      total.outputTokens += Number(r.output_tokens) || 0
      total.cacheHitTokens += Number(r.cache_hit_tokens) || 0
      total.cacheMissTokens += Number(r.cache_miss_tokens) || 0
    }
    return total
  }

  /** 尾部窗口：最近 limit 条（长会话首屏懒加载），hasMore=还有更早事件 */
  sessionEventsTail(sessionId: string, limit: number, opts: { requestRaw?: boolean } = {}): { events: Event[]; hasMore: boolean } {
    const rows = this.db.query('SELECT * FROM events WHERE session_id=? ORDER BY seq DESC LIMIT ?').all(sessionId, limit + 1) as any[]
    const hasMore = rows.length > limit
    return { events: rows.slice(0, limit).reverse().map((r) => this.hydrate(r, opts)), hasMore }
  }

  /** 向前翻页：seq < before 的最近 limit 条（按 seq 升序返回） */
  eventsBefore(sessionId: string, before: number, limit: number, opts: { requestRaw?: boolean } = {}): { events: Event[]; hasMore: boolean } {
    const rows = this.db.query('SELECT * FROM events WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(sessionId, before, limit + 1) as any[]
    const hasMore = rows.length > limit
    return { events: rows.slice(0, limit).reverse().map((r) => this.hydrate(r, opts)), hasMore }
  }

  sessionEventCounts(): Record<string, number> {
    // 维护表（commit 时增量更新），避免每次列表刷新全表 GROUP BY
    const rows = this.db.query('SELECT session_id, n FROM session_counts').all() as any[]
    const out: Record<string, number> = {}
    for (const r of rows) out[r.session_id] = Number(r.n) || 0
    return out
  }

  maxSeq(): number {
    return (this.db.query('SELECT COALESCE(MAX(seq),0) AS m FROM events').get() as any).m
  }

  latestPermission(projectId: string): PermissionMode | null {
    const r = this.db.query(`SELECT payload FROM events WHERE project_id=? AND t='permission.change' ORDER BY seq DESC LIMIT 1`).get(projectId) as any
    if (!r) return null
    const p = JSON.parse(r.payload)
    return (p.$blob ? JSON.parse(this.blobGet(p.$blob)) : p).to as PermissionMode
  }

  // ---------- sessions / projects ----------
  putSession(h: SessionHeader) {
    this.db.query('INSERT INTO sessions(id,json,project_id) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json, project_id=excluded.project_id').run(h.id, JSON.stringify(h), h.projectId)
  }
  getSession(id: string): SessionHeader | null {
    const r = this.db.query('SELECT json FROM sessions WHERE id=?').get(id) as any
    return r ? JSON.parse(r.json) : null
  }
  listSessions(projectId?: string): SessionHeader[] {
    const rows = (projectId
      ? this.db.query('SELECT json FROM sessions WHERE project_id=?').all(projectId)
      : this.db.query('SELECT json FROM sessions').all()) as any[]
    return rows.map((r) => JSON.parse(r.json) as SessionHeader)
  }

  /** 永久删除会话及其事件、journal、队列、设备授权与关联 kv（保留共享 blob CAS） */
  deleteSessions(ids: string[]) {
    if (!ids.length) return
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        this.db.query('DELETE FROM events WHERE session_id=?').run(id)
        this.db.query('DELETE FROM journal WHERE session_id=?').run(id)
        this.db.query('DELETE FROM queue WHERE session_id=?').run(id)
        this.db.query('DELETE FROM grants WHERE session_id=?').run(id)
        this.db.query('DELETE FROM sessions WHERE id=?').run(id)
        this.db.query('DELETE FROM session_counts WHERE session_id=?').run(id)
        this.db.query('DELETE FROM jobs WHERE session_id=?').run(id)
        this.db.query('DELETE FROM usage WHERE session_id=?').run(id)
        this.db.query('DELETE FROM session_last_model WHERE session_id=?').run(id)
        this.db.query("DELETE FROM kv WHERE key='fixedPerm:' || ? OR key LIKE 'settledConsumed:' || ? || ':%'").run(id, id)
      }
    })
    tx()
  }
  deleteProject(id: string) {
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM approval_memory WHERE project_id=?').run(id)
      this.db.query('DELETE FROM jobs WHERE project_id=?').run(id)
      this.db.query('DELETE FROM projects WHERE id=?').run(id)
    })
    tx()
  }
  putProject(p: Project) {
    this.db.query('INSERT INTO projects(id,json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(p.id, JSON.stringify(p))
  }
  getProject(id: string): Project | null {
    const r = this.db.query('SELECT json FROM projects WHERE id=?').get(id) as any
    return r ? JSON.parse(r.json) : null
  }
  listProjects(): Project[] {
    return (this.db.query('SELECT json FROM projects').all() as any[]).map((r) => JSON.parse(r.json))
  }

  // ---------- journal ----------
  journalForSession(sessionId: string): JournalEntry[] {
    return (this.db.query('SELECT * FROM journal WHERE session_id=? ORDER BY id').all(sessionId) as any[]).map(rowToJournal)
  }
  journalForCall(callId: string): JournalEntry[] {
    return (this.db.query('SELECT * FROM journal WHERE call_id=? ORDER BY id').all(callId) as any[]).map(rowToJournal)
  }
  journalForPath(p: string): JournalEntry[] {
    return (this.db.query('SELECT * FROM journal WHERE path=? ORDER BY id').all(p) as any[]).map(rowToJournal)
  }
  /** 清理 journal：按 call 成对删除（不留孤立 intent/result）；分组维度 project+session+path；TTL 按整 call 判断 */
  pruneJournal(retainPerPath: number, ttlDays: number) {
    const cutoff = Date.now() - ttlDays * 86400_000
    const rows = this.db.query(
      `SELECT call_id, project_id, session_id, path, MIN(ts) AS min_ts, MAX(id) AS mid
       FROM journal GROUP BY call_id, project_id, session_id, path ORDER BY mid DESC`,
    ).all() as any[]
    const del: string[] = []
    const groups = new Map<string, number>()
    for (const r of rows) {
      if (Number(r.min_ts) < cutoff) { del.push(r.call_id); continue }
      const key = `${r.project_id}\u0000${r.session_id}\u0000${r.path}`
      const keep = (groups.get(key) ?? 0) + 1
      groups.set(key, keep)
      if (keep > retainPerPath) del.push(r.call_id)
    }
    if (!del.length) return
    const tx = this.db.transaction(() => {
      for (const callId of del) this.db.query('DELETE FROM journal WHERE call_id=?').run(callId)
    })
    tx()
  }

  /** blob 垃圾回收：扫描 DB 内所有 64 位 hex 引用（事件/日志附件/队列/项目/会话），删除无引用且超过 minAge 的 blob 文件 */
  gcBlobs(minAgeMs = 24 * 3600_000): number {
    const refs = new Set<string>()
    const re = /[0-9a-f]{64}/g
    const scan = (text: string | null | undefined) => {
      if (!text) return
      for (const m of String(text).matchAll(re)) refs.add(m[0])
    }
    for (const r of this.db.query('SELECT payload FROM events').all() as any[]) scan(r.payload)
    for (const r of this.db.query('SELECT pre_blob_ref, post_blob_ref FROM journal').all() as any[]) { scan(r.pre_blob_ref); scan(r.post_blob_ref) }
    for (const r of this.db.query('SELECT attachments FROM queue').all() as any[]) scan(r.attachments)
    for (const r of this.db.query('SELECT json FROM sessions').all() as any[]) scan(r.json)
    for (const r of this.db.query('SELECT json FROM projects').all() as any[]) scan(r.json)
    for (const r of this.db.query('SELECT value FROM kv').all() as any[]) scan(r.value)
    let removed = 0
    const now = Date.now()
    try {
      for (const d of fs.readdirSync(this.blobDir)) {
        const dir = path.join(this.blobDir, d)
        let st: fs.Stats
        try { st = fs.statSync(dir) } catch { continue }
        if (!st.isDirectory()) continue
        for (const f of fs.readdirSync(dir)) {
          if (!/^[0-9a-f]{64}$/.test(f) || refs.has(f)) continue
          const fp = path.join(dir, f)
          try {
            const fst = fs.statSync(fp)
            if (now - fst.mtimeMs < minAgeMs) continue
            fs.unlinkSync(fp)
            removed++
          } catch { /* ignore */ }
        }
      }
    } catch { /* blobDir 不存在 */ }
    return removed
  }

  // ---------- queue ----------
  private rowToQueue(r: any): QueueItem {
    const item: QueueItem = {
      id: r.id, projectId: r.project_id, sessionId: r.session_id, text: r.text, mode: r.mode, createdAt: r.created_at,
    }
    if (r.attachments) {
      try { item.attachments = JSON.parse(r.attachments) } catch { /* 忽略损坏的附件列 */ }
    }
    if (r.meta) {
      try {
        const meta = JSON.parse(r.meta)
        if (typeof meta?.providerIdOverride === 'string') item.providerIdOverride = meta.providerIdOverride
        if (typeof meta?.modelOverride === 'string') item.modelOverride = meta.modelOverride
        if (typeof meta?.thinkingOverride === 'string' && ['off', 'low', 'medium', 'high', 'max'].includes(meta.thinkingOverride)) item.thinkingOverride = meta.thinkingOverride as QueueItem['thinkingOverride']
        if (Array.isArray(meta?.contextRefs) && meta.contextRefs.every((x: unknown) => typeof x === 'string')) {
          item.contextRefs = meta.contextRefs
        }
      } catch { /* 忽略损坏的 meta 列 */ }
    }
    return item
  }
  queuePush(item: QueueItem) {
    this.insertQueueRow(item)
  }
  queueSetMode(id: string, mode: QueueItem['mode'], providerIdOverride?: string) {
    if (providerIdOverride !== undefined) {
      const prev = this.queueGet(id)
      const metaObj: Record<string, unknown> = {}
      if (providerIdOverride) metaObj.providerIdOverride = providerIdOverride
      if (prev?.modelOverride) metaObj.modelOverride = prev.modelOverride
      if (prev?.thinkingOverride) metaObj.thinkingOverride = prev.thinkingOverride
      if (prev?.contextRefs?.length) metaObj.contextRefs = prev.contextRefs
      this.db.query('UPDATE queue SET mode=?, meta=? WHERE id=?').run(mode, Object.keys(metaObj).length ? JSON.stringify(metaObj) : null, id)
    } else {
      this.db.query('UPDATE queue SET mode=? WHERE id=?').run(mode, id)
    }
  }
  queueList(projectId: string): QueueItem[] {
    return (this.db.query('SELECT * FROM queue WHERE project_id=? ORDER BY ord').all(projectId) as any[])
      .map((r) => this.rowToQueue(r))
  }
  queueGet(id: string): QueueItem | null {
    const r = this.db.query('SELECT * FROM queue WHERE id=?').get(id) as any
    return r ? this.rowToQueue(r) : null
  }
  queueEdit(id: string, text: string) { this.db.query('UPDATE queue SET text=? WHERE id=?').run(text, id) }
  queueRemove(id: string) { this.db.query('DELETE FROM queue WHERE id=?').run(id) }

  // ---------- 崩溃恢复用 SQL 查询（避免启动时全量投影所有会话） ----------
  /** 最后一条 run.started/run.finished 生命周期事件是 run.started 的会话（未完成 run） */
  unfinishedRunSessions(): string[] {
    const rows = this.db.query(
      `SELECT session_id, t FROM events WHERE t IN ('run.started','run.finished')
       GROUP BY session_id
       HAVING (SELECT t FROM events e2 WHERE e2.session_id=events.session_id AND e2.t IN ('run.started','run.finished') ORDER BY e2.seq DESC LIMIT 1)='run.started'`,
    ).all() as any[]
    return rows.map((r) => r.session_id)
  }

  /** 存在未决审批（approval.requested 无对应 approval.decided）的会话 */
  pendingApprovalSessions(): string[] {
    const rows = this.db.query("SELECT session_id, t, payload FROM events WHERE t IN ('approval.requested','approval.decided') ORDER BY seq").all() as any[]
    const requested = new Map<string, Set<string>>()
    const decided = new Map<string, Set<string>>()
    for (const r of rows) {
      const p = this.readPayloadJson(r.payload)
      const id = p?.approvalId
      if (typeof id !== 'string') continue
      const map = r.t === 'approval.requested' ? requested : decided
      const set = map.get(r.session_id) ?? new Set<string>()
      set.add(id)
      map.set(r.session_id, set)
    }
    const out: string[] = []
    for (const [sid, ids] of requested) {
      const done = decided.get(sid) ?? new Set<string>()
      if ([...ids].some((id) => !done.has(id))) out.push(sid)
    }
    return out
  }

  /** 未消费的 inbox 消息（message.accepted 且无 user.msg.causationId 消费） */
  inboxPendingMessages(): Array<{ sessionId: string; messageId: string; from: string; text: string }> {
    const consumed = new Set<string>()
    for (const r of this.db.query("SELECT DISTINCT causation_id FROM events WHERE t='user.msg' AND causation_id IS NOT NULL").all() as any[]) {
      if (r.causation_id) consumed.add(r.causation_id)
    }
    const out: Array<{ sessionId: string; messageId: string; from: string; text: string }> = []
    for (const r of this.db.query("SELECT session_id, payload FROM events WHERE t='message.accepted' ORDER BY seq").all() as any[]) {
      const p = this.readPayloadJson(r.payload)
      if (!p || p.to !== r.session_id || typeof p.messageId !== 'string') continue
      if (consumed.has(p.messageId)) continue
      out.push({ sessionId: r.session_id, messageId: p.messageId, from: String(p.from ?? ''), text: String(p.text ?? '') })
    }
    return out
  }

  /** 某会话最后一条 run 生命周期事件 */
  sessionLastLifecycle(sessionId: string): { t: 'run.started' | 'run.finished'; runId: string | null; payload: any } | null {
    const r = this.db.query(
      "SELECT t, run_id, payload FROM events WHERE session_id=? AND t IN ('run.started','run.finished') ORDER BY seq DESC LIMIT 1",
    ).get(sessionId) as any
    if (!r) return null
    return { t: r.t, runId: r.run_id ?? null, payload: this.readPayloadJson(r.payload) ?? {} }
  }

  /** 父会话是否已收到某子代理的结算通知（SQL 过滤 user.msg 后再解析） */
  hasSubagentSettledNotice(sessionId: string, from: string): boolean {
    for (const r of this.db.query("SELECT payload FROM events WHERE session_id=? AND t='user.msg' AND payload LIKE '%subagent-settled%'").all(sessionId) as any[]) {
      const p = this.readPayloadJson(r.payload)
      if (p?.source === 'subagent-settled' && p?.from === from) return true
    }
    return false
  }

  // ---------- usage（commit 时增量维护的会话/模型汇总） ----------
  usageSummary(projectId?: string): {
    inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number
    byModel: Record<string, { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }>
  } {
    const rows = (projectId
      ? this.db.query(
        `SELECT u.model, u.input_tokens, u.output_tokens, u.cache_hit_tokens, u.cache_miss_tokens
         FROM usage u JOIN sessions s ON s.id=u.session_id WHERE s.project_id=?`,
      ).all(projectId)
      : this.db.query('SELECT model, input_tokens, output_tokens, cache_hit_tokens, cache_miss_tokens FROM usage').all()) as any[]
    const total = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
    const byModel: Record<string, { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }> = {}
    for (const r of rows) {
      const m = byModel[r.model] ?? (byModel[r.model] = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 })
      for (const [key, col] of [['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'], ['cacheHitTokens', 'cache_hit_tokens'], ['cacheMissTokens', 'cache_miss_tokens']] as const) {
        const v = Number(r[col]) || 0
        total[key] += v
        m[key] += v
      }
    }
    return { ...total, byModel }
  }

  // ---------- jobs（后台任务元信息持久化） ----------
  jobPut(j: JobRecord) {
    this.db.query(
      `INSERT INTO jobs(job_id,session_id,project_id,command,cwd,pid,pgid,start_ticks,started_at,done,exit_code,status)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(job_id) DO UPDATE SET session_id=excluded.session_id, project_id=excluded.project_id,
         command=excluded.command, cwd=excluded.cwd, pid=excluded.pid, pgid=excluded.pgid,
         start_ticks=excluded.start_ticks, started_at=excluded.started_at, done=excluded.done,
         exit_code=excluded.exit_code, status=excluded.status`,
    ).run(j.jobId, j.sessionId, j.projectId, j.command, j.cwd, j.pid, j.pgid, j.startTicks, j.startedAt,
      j.done ? 1 : 0, j.exitCode, j.status)
  }
  jobFinish(jobId: string, exitCode: number | null, status: string) {
    this.db.query('UPDATE jobs SET done=1, exit_code=?, status=? WHERE job_id=?').run(exitCode, status, jobId)
  }
  jobGet(jobId: string): JobRecord | null {
    const r = this.db.query('SELECT * FROM jobs WHERE job_id=?').get(jobId) as any
    return r ? rowToJob(r) : null
  }
  jobRows(sessionId?: string): JobRecord[] {
    const rows = (sessionId
      ? this.db.query('SELECT * FROM jobs WHERE session_id=? ORDER BY started_at DESC, job_id DESC').all(sessionId)
      : this.db.query('SELECT * FROM jobs ORDER BY started_at DESC, job_id DESC').all()) as any[]
    return rows.map(rowToJob)
  }

  // ---------- kv ----------
  kvGet<T>(key: string, fallback: T): T {
    const r = this.db.query('SELECT value FROM kv WHERE key=?').get(key) as any
    return r ? JSON.parse(r.value) : fallback
  }
  kvSet(key: string, value: any) {
    this.db.query('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value))
  }

  // ---------- devices / grants ----------
  deviceCreate(secretHash: string, label: string, fingerprint?: string): DeviceInfo {
    const d: DeviceInfo = { id: newId('dev'), label, createdAt: Date.now(), lastSeen: Date.now(), fingerprint }
    this.db.query('INSERT INTO devices(id,secret_hash,label,created_at,last_seen,fingerprint) VALUES(?,?,?,?,?,?)')
      .run(d.id, secretHash, label, d.createdAt, d.lastSeen, fingerprint ?? null)
    return d
  }
  deviceBySecret(secretHash: string): DeviceInfo | null {
    const r = this.db.query('SELECT * FROM devices WHERE secret_hash=?').get(secretHash) as any
    if (!r) return null
    this.db.query('UPDATE devices SET last_seen=? WHERE id=?').run(Date.now(), r.id)
    return { id: r.id, label: r.label, createdAt: r.created_at, lastSeen: r.last_seen, fingerprint: r.fingerprint ?? undefined }
  }
  deviceList(): DeviceInfo[] {
    return (this.db.query('SELECT * FROM devices ORDER BY created_at').all() as any[])
      .map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, lastSeen: r.last_seen, fingerprint: r.fingerprint ?? undefined }))
  }
  deviceRevoke(id: string) {
    this.db.query('DELETE FROM devices WHERE id=?').run(id)
    this.db.query('DELETE FROM grants WHERE device_id=?').run(id)
  }
  deviceRevokeAll() { this.db.exec('DELETE FROM devices; DELETE FROM grants;') }
  grant(deviceId: string, sessionId: string) {
    this.db.query('INSERT OR IGNORE INTO grants(device_id,session_id) VALUES(?,?)').run(deviceId, sessionId)
  }
  hasGrant(deviceId: string, sessionId: string): boolean {
    return !!this.db.query('SELECT 1 FROM grants WHERE device_id=? AND session_id=?').get(deviceId, sessionId)
  }
  grantedSessions(deviceId: string): string[] {
    return (this.db.query('SELECT session_id FROM grants WHERE device_id=?').all(deviceId) as any[]).map((r) => r.session_id)
  }

  // ---------- approval memory ----------
  memoryAdd(projectId: string, tool: string, resourcePrefix: string, ttlSec: number, maxUses: number) {
    this.db.query('INSERT INTO approval_memory(id,project_id,tool,resource_prefix,expires_at,uses_left) VALUES(?,?,?,?,?,?)')
      .run(newId('mem'), projectId, tool, resourcePrefix, Date.now() + ttlSec * 1000, maxUses)
  }
  memoryMatch(projectId: string, tool: string, resourceKeys: string[]): boolean {
    const rows = this.db.query('SELECT * FROM approval_memory WHERE project_id=? AND tool=? AND expires_at>? AND uses_left>0')
      .all(projectId, tool, Date.now()) as any[]
    if (!rows.length || !resourceKeys.length) return false
    return resourceKeys.every((k) => rows.some((r) => memoryCoversKey(k, r.resource_prefix)))
  }
  memoryConsume(projectId: string, tool: string, resourceKeys: string[]) {
    const rows = this.db.query('SELECT * FROM approval_memory WHERE project_id=? AND tool=? AND expires_at>? AND uses_left>0')
      .all(projectId, tool, Date.now()) as any[]
    // 每个记忆行在一次审批里最多扣减一次（多资源键命中同一目录记忆时不重复扣）
    const consumed = new Set<string>()
    for (const k of resourceKeys) {
      const r = rows.find((x) => !consumed.has(x.id) && memoryCoversKey(k, x.resource_prefix))
      if (r) {
        consumed.add(r.id)
        this.db.query('UPDATE approval_memory SET uses_left=uses_left-1 WHERE id=?').run(r.id)
      }
    }
  }
  memoryList(projectId: string) {
    return this.db.query('SELECT * FROM approval_memory WHERE project_id=?').all(projectId)
  }
  memoryClear(projectId: string) { this.db.query('DELETE FROM approval_memory WHERE project_id=?').run(projectId) }

  close() { this.blobCache.clear(); this.db.close() }
}

// 记忆覆盖判定：cmd: 精确相等；目录前缀必须以 / 结尾或按路径边界匹配，避免 /ws/a.ts 覆盖 /ws/a.ts.bak
export function memoryCoversKey(key: string, prefix: string): boolean {
  if (key.startsWith('cmd:')) return key === prefix
  if (key === prefix) return true
  if (prefix.endsWith('/')) return key.startsWith(prefix)
  return key.startsWith(prefix + '/')
}

function rowToJob(r: any): JobRecord {
  return {
    jobId: r.job_id, sessionId: r.session_id ?? null, projectId: r.project_id ?? null,
    command: r.command, cwd: r.cwd, pid: r.pid ?? null, pgid: r.pgid ?? null,
    startTicks: r.start_ticks ?? null, startedAt: r.started_at,
    done: !!r.done, exitCode: r.exit_code ?? null, status: r.status ?? (r.done ? 'exited' : 'running'),
  }
}

function rowToJournal(r: any): JournalEntry {
  return {
    callId: r.call_id, txId: r.tx_id, projectId: r.project_id, sessionId: r.session_id,
    kind: r.kind, path: r.path, resourceKey: r.resource_key,
    preHash: r.pre_hash, postHash: r.post_hash, preBlobRef: r.pre_blob_ref, postBlobRef: r.post_blob_ref,
    existed: r.existed === null ? undefined : !!r.existed,
    mode: r.mode ?? undefined, uid: r.uid ?? undefined, mtime: r.mtime ?? undefined,
    inode: r.inode ?? undefined, ts: r.ts,
  }
}
