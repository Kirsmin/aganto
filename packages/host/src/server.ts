import { Hono } from 'hono'
import { createBunWebSocket } from 'hono/bun'
import type { ServerWebSocket } from 'bun'
import * as path from 'node:path'
import * as fs from 'node:fs'
import {
  Settings, ProviderProfile, WorkProfile, PluginManifest, SessionHeader, Project,
  RunRequest, InterruptRequest, ApprovalDecision, CtxEditRequest,
  PlanModeRequest, PlanDecision, QuestionDecision,
  WsClient, PermissionMode, ReviewMode, newId, type Event,
} from '@aganto/schema'
import { renderContext, applyCtxEdits, applyCompactions, baseMessages, parseBlobImageUrl } from '@aganto/core'
import { Host, diffText } from './host.js'
import { Auth, COOKIE_NAME } from './auth.js'
import { probeProvider, fetchProviderModels } from './llm.js'
import { computeContextBudget } from './runloop.js'
import { browseDir, homeInfo, mkdirDir, suggestEntries, FsBrowseError, expandHome } from './fsbrowse.js'
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, buildAttachment } from './attachments.js'
import { createSessionJsonlStream, prepareExportEvent } from './session-export.js'

const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>()

interface SocketState { deviceId: string; sessions: Set<string>; cursor: number; ws: ServerWebSocket<any> | null }

/** 上传插件文件名清洗：去目录、去控制字符、限制字符集，防路径穿越 */
function safePluginFileName(raw: string): string {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '')
  const extRaw = path.extname(base)
  const stemRaw = extRaw ? base.slice(0, -extRaw.length) : base
  const stem = stemRaw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
  const extBody = extRaw.slice(1).replace(/[^a-zA-Z0-9]+/g, '')
  return `${stem || 'plugin'}${extBody ? `.${extBody.slice(0, 16)}` : ''}`
}

/** 插件 id：文件名去扩展名后清洗为合法标识 */
function pluginIdFromFileName(fileName: string): string {
  const ext = path.extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  const id = stem.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64)
  return id || 'plugin'
}

export function buildApp(host: Host, opts: { uiDist: string; embedMap?: Record<string, string>; bind: string; port: number }) {
  const app = new Hono()
  const auth = new Auth(host.store)
  const sockets = new Set<SocketState>()

  // 安全头 + 日志不记 query
  app.use('*', async (c, next) => {
    await next()
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
  })

  // ---------- bootstrap：token → cookie ----------
  app.get('/', async (c, next) => {
    const token = c.req.query('token')
    if (token) {
      // 已有有效设备 cookie：直接进主页，不消费 token、不新建、不覆盖 cookie
      if (auth.deviceFromCookie(auth.parseCookie(c.req.header('cookie'), COOKIE_NAME))) return c.redirect('/')
      const headers = c.req.raw.headers
      const r = auth.consumeToken(token, auth.fingerprint(headers), headers.get('user-agent') ?? '')
      if (r) {
        c.header('Set-Cookie', `${COOKIE_NAME}=${r.cookie}; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000`)
        return c.redirect('/')
      }
    }
    return next()
  })

  const deviceOf = (c: any) => auth.deviceFromCookie(auth.parseCookie(c.req.header('cookie'), COOKIE_NAME))
  const devicesWithCurrent = (currentId?: string) =>
    host.store.deviceList()
      .map((d) => ({ ...d, isCurrent: d.id === currentId }))
      .sort((a, b) => Number(!!b.isCurrent) - Number(!!a.isCurrent) || a.createdAt - b.createdAt)

  // API 认证
  app.use('/api/*', async (c, next) => {
    const device = deviceOf(c)
    if (!device) return c.json({ error: '未认证：请用启动时打印的链接打开' }, 401)
    ;(c as any).set('device', device)
    return next()
  })

  // 配对设备 = 全权（设备 cookie 是唯一鉴权边界；per-session grant 仅作历史兼容字段保留）
  const requireGrant = (_c: any, sessionId: string): boolean => !!host.store.getSession(sessionId)

  const maskProviders = (list: ProviderProfile[]) =>
    list.map((p) => ({ ...p, apiKey: p.apiKey ? `****${p.apiKey.slice(-4)}` : '' }))

  // ---------- bootstrap-state ----------
  app.get('/api/bootstrap-state', (c) => c.json({
    projects: host.store.listProjects(),
    settings: host.config.settings,
    providers: maskProviders(host.config.providers),
    profiles: host.config.profiles,
    plugins: host.supervisor.list(),
    mcp: host.mcp.list(),
    devices: devicesWithCurrent(deviceOf(c)?.id),
    pendingApprovals: host.pendingApprovalsList(),
    runtime: { bind: opts.bind, port: opts.port },
  }))

  // ---------- 主机目录浏览 / 新建目录 / 候选搜索（目录选择器与 @ 提及后端） ----------
  const sendFsError = (c: any, e: any) => {
    if (e instanceof FsBrowseError) return c.json({ error: e.message, code: e.code }, e.status)
    return c.json({ error: String(e?.message ?? e ?? '目录操作失败') }, 400)
  }
  app.get('/api/fs/browse', (c) => {
    try { return c.json(browseDir(c.req.query('path'), host.store.listProjects())) }
    catch (e: any) { return sendFsError(c, e) }
  })
  app.get('/api/fs/home', (c) => {
    try {
      const projects = host.store.listProjects()
      const sessions = host.store.listSessions()
      const lastByProj = new Map<string, number>()
      for (const s of sessions) {
        const prev = lastByProj.get(s.projectId) ?? 0
        if (s.createdAt > prev) lastByProj.set(s.projectId, s.createdAt)
      }
      const enriched = projects.map((p) => ({ path: p.path, createdAt: Math.max(p.createdAt, lastByProj.get(p.id) ?? 0) }))
      return c.json(homeInfo(enriched))
    } catch (e: any) { return sendFsError(c, e) }
  })
  app.get('/api/fs/suggest', (c) => {
    try {
      return c.json(suggestEntries({
        root: c.req.query('root') ?? '',
        query: c.req.query('q') ?? '',
        kind: c.req.query('kind') === 'dir' ? 'dir' : 'all',
        limit: Number(c.req.query('limit') ?? 50) || 50,
      }))
    } catch (e: any) { return sendFsError(c, e) }
  })
  app.post('/api/fs/mkdir', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      return c.json(mkdirDir(String(body?.path ?? '')))
    } catch (e: any) { return sendFsError(c, e) }
  })

  // ---------- projects / sessions ----------
  app.post('/api/projects', async (c) => {
    const { path: p } = await c.req.json()
    const expanded = expandHome(String(p ?? ''))
    const abs = path.resolve(expanded)
    if (!expanded || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return c.json({ error: `目录不存在: ${abs}` }, 400)
    const real = fs.realpathSync(abs)
    const existing = host.store.listProjects().find((x) => x.path === real || x.path === abs)
    if (existing) return c.json({ project: existing })
    const project: Project = { id: newId('p'), path: real, name: path.basename(real) || real, permission: host.config.settings.permission.mode, createdAt: Date.now() }
    host.store.putProject(project)
    // 会话延迟到首条消息发送时才创建
    return c.json({ project })
  })

  app.post('/api/sessions', async (c) => {
    const { projectId, profileId, name } = await c.req.json()
    const project = host.store.getProject(projectId)
    if (!project) return c.json({ error: '未知 project' }, 404)
    const pid = typeof profileId === 'string' && profileId ? profileId : (host.config.profiles[0]?.id ?? 'default')
    if (!host.config.profile(pid)) return c.json({ error: `未知工作模式 ${pid}` }, 400)
    // 不预置 lead/session-N 这类无意义占位名：空串表示尚未生成标题（UI 显示「无会话」），首条消息发送成功后自动生成
    const givenName = typeof name === 'string' ? name.trim() : ''
    const session: SessionHeader = {
      id: newId('s'), projectId, cwd: project.path, parentSession: null, origin: 'user',
      delegationDepth: 0, isSeeded: false, profileId: pid,
      name: givenName, branchId: 'main', createdAt: Date.now(),
    }
    host.store.putSession(session)
    host.store.grant((c as any).get('device').id, session.id)
    return c.json({ session })
  })

  app.delete('/api/projects/:id', (c) => {
    const id = c.req.param('id')
    if (!host.store.getProject(id)) return c.json({ error: '未知 project' }, 404)
    try { return c.json(host.deleteProject(id)) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.get('/api/sessions', (c) => {
    const projectId = c.req.query('projectId')
    const counts = host.store.sessionEventCounts()
    const sessions = host.store.listSessions(projectId || undefined).map((s) => ({ ...s, eventCount: counts[s.id] || 0 }))
    return c.json({ sessions })
  })

  app.post('/api/session/:id/grant', (c) => {
    const id = c.req.param('id')
    if (!host.store.getSession(id)) return c.json({ error: '未知 session' }, 404)
    host.store.grant((c as any).get('device').id, id)
    return c.json({ ok: true })
  })

  app.post('/api/session/:id/retire', (c) => {
    try { host.retire(c.req.param('id'), '用户归档'); return c.json({ ok: true }) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/session/:id/restore', (c) => {
    const id = c.req.param('id')
    try {
      const session = host.restoreSession(id)
      host.store.grant((c as any).get('device').id, id)
      return c.json({ ok: true, session })
    } catch (e: any) { return c.json({ error: e.message }, 404) }
  })

  app.delete('/api/session/:id', (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    try {
      const deleted = host.deleteSession(id)
      return c.json({ ok: true, deleted })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  // 会话改名 / 独立工作目录（monorepo 子包等）
  app.patch('/api/session/:id', async (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const body = await c.req.json()
    const out: any = { ok: true }
    // 先统一校验再落盘，避免 name 非法时前面的 cwd/profileId 已被部分写入
    if (body.name !== undefined) {
      const next = String(body.name ?? '').trim()
      if (!next || next.length > 80) return c.json({ error: '标题需为 1–80 个字符' }, 400)
    }
    if (body.profileId !== undefined && (typeof body.profileId !== 'string' || !host.config.profile(body.profileId))) {
      return c.json({ error: `未知工作模式 ${String(body.profileId ?? '')}` }, 400)
    }
    if (body.modelProviderId !== undefined) {
      if (typeof body.modelProviderId !== 'string' || !host.config.provider(body.modelProviderId)) {
        return c.json({ error: `未知模型服务 ${String(body.modelProviderId ?? '')}` }, 400)
      }
    }
    if (body.modelName !== undefined && (typeof body.modelName !== 'string' || body.modelName.length > 200)) {
      return c.json({ error: '模型名称不合法' }, 400)
    }
    try {
      if (body.profileId !== undefined) out.profileId = host.updateSessionProfile(id, body.profileId).profileId
      if (body.modelProviderId !== undefined) {
        const h = host.setSessionModelSelection(id, body.modelProviderId, body.modelName)
        out.modelProviderId = h.modelProviderId
        out.modelName = h.modelName
      }
      if (body.cwd !== undefined) out.cwd = host.updateSessionCwd(id, String(body.cwd)).cwd
      if (body.name !== undefined) {
        const next = String(body.name).trim()
        host.renameSession(id, next)
        out.name = next
      }
    } catch (e: any) { return c.json({ error: e.message }, 400) }
    return c.json(out)
  })

  // 输入框附件上传：multipart/form-data（字段 file）或 JSON base64；字节进 blob CAS，返回附件元信息
  app.post('/api/upload', async (c) => {
    const declared = Number(c.req.header('content-length') || 0)
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 1024 * 1024) {
      return c.json({ error: `文件过大（上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB）` }, 413)
    }
    let name = '', mediaType = '', bytes: Uint8Array | null = null
    const ct = (c.req.header('content-type') || '').toLowerCase()
    try {
      if (ct.startsWith('multipart/form-data')) {
        const form = await c.req.parseBody()
        const picked = form['file'] ?? Object.values(form).find((v) => v instanceof File)
        const f = Array.isArray(picked) ? picked[0] : picked
        if (f instanceof File) {
          name = f.name || 'file'
          mediaType = f.type || ''
          bytes = new Uint8Array(await f.arrayBuffer())
        }
      } else if (ct.startsWith('application/json')) {
        const j: any = await c.req.json()
        if (typeof j?.dataBase64 === 'string') {
          name = String(j.name ?? 'file')
          mediaType = String(j.mediaType ?? j.type ?? '')
          bytes = new Uint8Array(Buffer.from(j.dataBase64, 'base64'))
        }
      } else {
        name = String(c.req.query('name') ?? 'file')
        mediaType = String(c.req.query('type') ?? '')
        bytes = new Uint8Array(await c.req.arrayBuffer())
      }
    } catch {
      return c.json({ error: '无法解析上传内容' }, 400)
    }
    if (!bytes) return c.json({ error: '缺少上传文件' }, 400)
    if (bytes.length > MAX_UPLOAD_BYTES) return c.json({ error: `文件过大（上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB）` }, 413)
    const blobRef = host.store.blobPut(bytes)
    const attachment = buildAttachment(blobRef, name, mediaType, bytes)
    return c.json({ attachment, maxAttachments: MAX_ATTACHMENTS })
  })

  app.get('/api/session/:id', (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权该 session（先 grant）' }, 403)
    const session = host.store.getSession(id)!
    const cursor = Number(c.req.query('cursor') ?? 0)
    // 向前翻页：只回事件页（长会话懒加载更早历史）
    const before = Number(c.req.query('before') ?? 0)
    if (before > 0) {
      const limit = Math.min(2000, Math.max(1, Number(c.req.query('limit') ?? 200)))
      return c.json(host.store.eventsBefore(id, before, limit))
    }
    const proj = host.projection(id)
    const rt = host.runtime(id)
    // tail=N：首屏只取最近 N 条；缺省全量（兼容旧客户端）
    const tail = Number(c.req.query('tail') ?? 0)
    let events: Event[]
    let hasMore = false
    if (cursor > 0) {
      events = host.store.eventsSince(cursor, [id])
    } else if (tail > 0) {
      const page = host.store.sessionEventsTail(id, Math.min(5000, tail))
      events = page.events
      hasMore = page.hasMore
    } else {
      events = proj.events
    }
    const livePending = proj.pendingApprovals.filter((a) => rt.approvalWaiters.has(a.approvalId))
    const toolPending = livePending.filter((a) => (a.kind ?? 'tool') === 'tool')
    const pending = toolPending[0] ?? null
    const packAp = (a: typeof livePending[number]) => ({
      approvalId: a.approvalId, planId: a.planId, items: a.items, reasons: a.reasons,
      kind: a.kind ?? 'tool', ...(a.targetMode ? { targetMode: a.targetMode } : {}), seq: a.seq,
    })
    return c.json({
      session, events, hasMore,
      run: { runId: rt.activeRun?.runId ?? null, status: rt.activeRun?.status ?? 'idle', planModeLocked: host.planModeLocked(id) },
      queueHold: rt.queueHold,
      queue: host.store.queueList(session.projectId),
      permission: host.sessionPermission(id),
      permissionTemporary: host.sessionPermissionTemporary(id),
      agents: host.agentList(id, 'children'),
      todos: proj.todos,
      pendingApproval: pending ? packAp(pending) : null,
      pendingApprovals: toolPending.map(packAp),
      planModeLocked: host.planModeLocked(id),
      planMode: host.planModeEffective(id),
      pendingPlan: proj.pendingPlan,
      pendingQuestion: proj.pendingQuestion,
      usage: proj.usage,
      usageSeq: proj.events.length ? proj.events[proj.events.length - 1].seq : 0,
    })
  })

  // 长会话完整导出：按 seq 游标分页 JSON 或流式 JSONL（每行一个完整事件）。
  // 默认展开超长截断工具结果的 blob（自包含）；includeRaw=1 可还原 llm.request 的逐消息快照（O(N²) 体积，按需显式开启）。
  app.get('/api/session/:id/export', (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权该 session（先 grant）' }, 403)
    const session = host.store.getSession(id)
    if (!session) return c.json({ error: '会话不存在' }, 404)

    const truthy = (v: string | undefined) => v === '1' || v === 'true'
    const falsy = (v: string | undefined) => v === '0' || v === 'false'
    const requestRaw = truthy(c.req.query('includeRaw')) || truthy(c.req.query('requestRaw'))
    const expandBlobs = !falsy(c.req.query('expandBlobs'))

    if (c.req.query('format') === 'jsonl') {
      const stream = createSessionJsonlStream(host.store, id, { requestRaw, expandBlobs })
      const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_')
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': `attachment; filename="session-${safeId}.jsonl"`,
          'cache-control': 'no-store',
        },
      })
    }

    const fromSeq = Math.max(0, Math.floor(Number(c.req.query('fromSeq') ?? 0)) || 0)
    const limit = Math.min(2000, Math.max(1, Math.floor(Number(c.req.query('limit') ?? 500)) || 500))
    const page = host.store.sessionEventsPage(id, fromSeq, limit, { requestRaw })
    const events = page.events.map((ev) => prepareExportEvent(host.store, ev, { requestRaw, expandBlobs }))
    const last = events[events.length - 1]
    return c.json({
      ...(fromSeq === 0 ? { session, usage: host.store.sessionUsage(id) } : {}),
      events,
      nextSeq: last ? last.seq : fromSeq,
      hasMore: page.hasMore,
    })
  })

  // ---------- run / interrupt / queue ----------
  app.post('/api/run', async (c) => {
    const body = RunRequest.parse(await c.req.json())
    if (!requireGrant(c, body.sessionId)) return c.json({ error: '未授权' }, 403)
    try {
      const r = host.enqueueOrStart(body.sessionId, body.text, body.mode, body.providerIdOverride, body.attachments, body.contextRefs, body.model, body.thinking)
      return c.json(r)
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/session/:id/continue', async (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    try { return c.json(host.continueSession(id)) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/session/:id/sudo-insight', async (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const body = await c.req.json().catch(() => ({} as any))
    const approvalId = String(body?.approvalId || '')
    if (!approvalId) return c.json({ error: '缺少 approvalId' }, 400)
    if (host.approvalGate.kindOf(approvalId) !== 'sudo' || !host.approvalGate.hasWaiter(approvalId)) return c.json({ error: '该 sudo 授权已结束' }, 400)
    const command = String(host.approvalGate.metaOf(approvalId)?.items?.[0]?.argv?.command ?? '')
    host.requestSudoInsight(id, approvalId, { command, force: true })
    return c.json({ ok: true })
  })

  app.post('/api/interrupt', async (c) => {
    const body = InterruptRequest.parse(await c.req.json())
    if (!requireGrant(c, body.sessionId)) return c.json({ error: '未授权' }, 403)
    if (body.level === 'hard' && body.text) {
      // 空闲时直接发新 run；运行中用持久化 abort-insert 队列项，run 结束后最高优先消费
      const rt = host.runtime(body.sessionId)
      if (rt.activeRun) host.enqueueOrStart(body.sessionId, body.text, 'abort-insert', body.providerIdOverride, undefined, undefined, body.model, body.thinking)
      else host.enqueueOrStart(body.sessionId, body.text, 'queue', body.providerIdOverride, undefined, undefined, body.model, body.thinking)
      return c.json({ ok: true })
    }
    host.interrupt(body.sessionId, body.level)
    return c.json({ ok: true })
  })

  app.patch('/api/queue/:id', async (c) => {
    const { text } = await c.req.json()
    const item = host.store.queueGet(c.req.param('id'))
    if (!item) return c.json({ error: '无此队列项' }, 404)
    host.store.queueEdit(item.id, String(text))
    host.broadcastQueue(item.projectId)
    return c.json({ ok: true })
  })
  app.delete('/api/queue/:id', (c) => {
    const item = host.store.queueGet(c.req.param('id'))
    if (!item) return c.json({ error: '无此队列项' }, 404)
    host.store.queueRemove(item.id)
    host.broadcastQueue(item.projectId)
    return c.json({ ok: true })
  })
  app.post('/api/session/:id/queue/resume', (c) => {
    const id = c.req.param('id')
    if (!host.store.getSession(id)) return c.json({ error: '未知 session' }, 404)
    return c.json(host.resumeQueue(id))
  })
  app.post('/api/queue/:id/send', (c) => {
    const item = host.store.queueGet(c.req.param('id'))
    if (!item) return c.json({ error: '无此队列项' }, 404)
    if (!requireGrant(c, item.sessionId)) return c.json({ error: '未授权' }, 403)
    try { return c.json({ ok: true, ...host.sendQueueNow(item.id) }) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  // 说明：旧 /api/pause、/api/resume 已删除（D13）。暂停队列的语义统一走硬停 + queueHold +
  // POST /api/session/:id/queue/resume；run.pause / run.resume 事件 schema 仅为历史日志读兼容保留。

  // ---------- approval / permission ----------
  app.get('/api/approvals/pending', (c) => c.json({ items: host.pendingApprovalsList() }))

  app.post('/api/approval', async (c) => {
    let body: ReturnType<typeof ApprovalDecision.parse>
    try { body = ApprovalDecision.parse(await c.req.json()) } catch { return c.json({ ok: false, error: '审批请求参数不合法' }, 400) }
    const kind = host.approvalGate.kindOf(body.approvalId)
    if (!kind || !host.approvalGate.hasWaiter(body.approvalId)) {
      return c.json({ ok: false, error: '无此待审或审批已失效' }, 400)
    }
    const toolKind = kind === 'tool'
    let targetMode: PermissionMode | undefined
    if (body.decision === 'approve' && kind === 'sudo') {
      if (!body.password) return c.json({ ok: false, error: '请输入系统密码' }, 400)
      // 先验证系统密码：错误时 waiter 保持挂起，弹窗可继续输入，AI 不会收到假批准
      const ok = await host.verifySudoPasswordForUser(body.password)
      if (!ok) return c.json({ ok: false, error: '系统密码验证失败，请重新输入' }, 403)
      if (!host.approvalGate.hasWaiter(body.approvalId)) return c.json({ ok: false, error: '审批已失效' }, 400)
    }
    if (body.decision === 'approve' && kind === 'escalate') {
      const tm = body.targetMode ?? host.approvalGate.metaOf(body.approvalId)?.targetMode
      const parsed = PermissionMode.safeParse(tm)
      if (!parsed.success) return c.json({ ok: false, error: '提权目标模式非法' }, 400)
      targetMode = parsed.data
    }
    const r = host.decideApproval(body.approvalId, body.decision, undefined, toolKind ? (body.remember ?? false) : false, 'user', body.feedback, {
      ...(toolKind && body.sessionRemember ? { sessionRemember: true } : {}),
      ...(body.decision === 'approve' && body.password && kind === 'sudo' ? { sudoPassword: body.password } : {}),
      ...(targetMode ? { targetMode } : {}),
      ...(body.scope ? { scope: body.scope } : {}),
    })
    return c.json(r, r.ok ? 200 : 400)
  })

  app.post('/api/session/:id/plan-mode', async (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    try {
      const body = PlanModeRequest.parse(await c.req.json())
      const r = host.setPlanMode(id, body.enabled)
      return c.json({ ok: true, planMode: r.planMode })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })
  app.post('/api/plan', async (c) => {
    try {
      const body = PlanDecision.parse(await c.req.json())
      const r = host.decidePlan(body.planId, body.decision, body.feedback)
      return c.json(r, r.ok ? 200 : 400)
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })
  app.post('/api/question', async (c) => {
    try {
      const body = QuestionDecision.parse(await c.req.json())
      const r = host.decideQuestion(body.questionId, body.outcome, body.answers)
      return c.json(r, r.ok ? 200 : 400)
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/permission', async (c) => {
    const { projectId, mode } = await c.req.json()
    if (!host.store.getProject(projectId)) return c.json({ error: '未知 project' }, 404)
    const parsed = PermissionMode.safeParse(mode)
    if (!parsed.success) return c.json({ error: '非法权限模式' }, 400)
    try { host.setPermissionMode(projectId, parsed.data) } catch (e: any) { return c.json({ error: e.message }, 400) }
    return c.json({ ok: true })
  })

  app.post('/api/permission/review-mode', async (c) => {
    const body = await c.req.json().catch(() => null)
    const parsed = ReviewMode.safeParse(body?.reviewMode ?? body?.mode)
    if (!parsed.success) return c.json({ error: '非法审核方式' }, 400)
    const s = host.config.settings
    host.saveSettingsSafe({ ...s, approval: { ...s.approval, reviewMode: parsed.data } })
    return c.json({ ok: true, reviewMode: parsed.data })
  })

  // ---------- journal / diff / blob ----------
  app.get('/api/journal/:sessionId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    return c.json({ entries: host.store.journalForSession(id) })
  })

  app.get('/api/diff/:sessionId/:callId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const d = host.diff(id, c.req.param('callId'))
    return d ? c.json(d) : c.json({ error: '无 journal 记录' }, 404)
  })

  app.get('/api/blob/:ref', (c) => {
    const ref = c.req.param('ref')
    if (!host.store.blobExists(ref)) return c.json({ error: '无此 blob' }, 404)
    const content = host.store.blobGet(ref)
    const lines = content.split('\n')
    const hasLimit = c.req.query('limit') !== undefined || c.req.query('offset') !== undefined
    const offset = Math.max(1, Number(c.req.query('offset') ?? 1))
    const limit = Math.max(1, Number(c.req.query('limit') ?? lines.length))
    // 显式分页时切片并告知 total/truncated；不传分页参数时返回完整内容（UI「加载完整结果」）
    const slice = hasLimit ? lines.slice(offset - 1, offset - 1 + limit) : lines
    const shownEnd = hasLimit ? Math.min(lines.length, offset - 1 + slice.length) : lines.length
    return c.json({ content: slice.join('\n'), size: content.length, offset, totalLines: lines.length, truncated: shownEnd < lines.length, nextOffset: shownEnd < lines.length ? shownEnd + 1 : null })
  })

  // 图片 blob：UI <img> 直接引用（cookie 认证）；mime 白名单防注入
  app.get('/api/blob-image/:ref', (c) => {
    const ref = c.req.param('ref')
    if (!host.store.blobExists(ref)) return c.json({ error: '无此 blob' }, 404)
    const mime = c.req.query('mime') ?? 'image/png'
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) return c.json({ error: '非法 mime' }, 400)
    return new Response(host.store.blobGetBytes(ref), {
      headers: { 'content-type': mime, 'cache-control': 'private, max-age=31536000, immutable' },
    })
  })

  app.get('/api/jobs', (c) => {
    const sid = c.req.query('sessionId')
    return c.json({ jobs: host.listJobs(sid) })
  })
  app.get('/api/jobs/:id', (c) => {
    const d = host.jobDetails(c.req.param('id'))
    if (!d) return c.json({ error: '无此 job' }, 404)
    return c.json(d)
  })
  app.post('/api/jobs/:id/kill', (c) => {
    try { return c.json(host.killJob(c.req.param('id'))) }
    catch (e: any) { return c.json({ error: e.message }, 404) }
  })

  // ---------- 上下文编辑 / 报价 / 分叉 ----------
  const providerForContext = (sessionId: string) => {
    const rt = host.runtime(sessionId)
    return rt.lastProvider ?? host.resolveSessionProvider(sessionId)
  }
  const renderEventsFor = (sessionId: string, events: Event[]) => {
    const profile = host.profileFor(sessionId)
    const provider = providerForContext(sessionId)
    return renderContext(events, {
      systemPrompt: host.systemPromptFor(sessionId, profile),
      capability: {
        thinking: (provider?.thinking ?? 'off') !== 'off',
        reasoningPassback: provider?.reasoningPassback ?? 'always',
        supportsTools: provider?.supportsTools ?? true,
        vision: provider?.vision ?? false,
      },
      toolVersions: Object.fromEntries(host.hostTools(sessionId).map((t) => [t.name, t.version])),
      modelParams: { model: provider?.model ?? '', ...profile.params },
    })
  }
  const renderFor = (sessionId: string) => renderEventsFor(sessionId, host.store.sessionEvents(sessionId))

  app.get('/api/context/estimate/:sessionId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const events = host.store.sessionEvents(id)
    const r = renderEventsFor(id, events)
    const provider = providerForContext(id)
    const calib = provider ? host.config.calibration(provider.id, provider.model) : 1
    const tools = host.hostTools(id).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.jsonSchema } }))
    const budgetTokens = computeContextBudget(provider, tools) ?? 0
    return c.json({
      estimateTokens: Math.round(r.estimateTokens * calib),
      rawEstimateTokens: r.estimateTokens,
      contextWindow: provider?.contextWindow ?? 0,
      budgetTokens,
      calibrated: calib,
    })
  })

  app.get('/api/context/:sessionId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const events = host.store.sessionEvents(id)
    const r = renderEventsFor(id, events)
    const proj = host.projection(id)
    const edited = applyCtxEdits(baseMessages(events), proj.ctxEdits) as any[]
    // items 与实际发送给模型的消息口径一致：应用 ctx.compact 折叠；压缩摘要条目单独标记且不允许直接裁剪
    const compSeqs = new Set(proj.compactions.map((ev) => ev.seq))
    const projected = applyCompactions(edited, proj.compactions) as any[]
    const toolInfo = new Map<string, { tool: string; outcome: string; argv: any }>()
    for (const e of events) {
      if (e.t === 'tool.started') {
        toolInfo.set(e.payload.callId, { tool: e.payload.tool, outcome: '', argv: e.payload.argv })
      } else if (e.t === 'tool.finished') {
        const prev = toolInfo.get(e.payload.callId)
        toolInfo.set(e.payload.callId, { tool: prev?.tool || '', outcome: e.payload.outcome, argv: prev?.argv })
      }
    }
    const items = projected.map((m: any) => {
      const role: string = m.role
      const tc = m.tool_call_id ? toolInfo.get(m.tool_call_id) : undefined
      let text = ''
      if (typeof m.content === 'string') text = m.content
      else if (Array.isArray(m.content)) {
        text = m.content.map((p: any) => (p?.type === 'text' ? (p.text ?? '') : '[图片内容]')).join('\n')
      }
      const toolCalls = Array.isArray(m.tool_calls)
        ? m.tool_calls.map((t: any) => ({ id: t.id || '', name: t.function?.name || t.name || 'tool', arguments: t.function?.arguments ?? '' }))
        : []
      const images: Array<{ blobRef: string; mediaType: string }> = []
      if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p?.type === 'image_url' && typeof p.image_url?.url === 'string') {
            const parsed = parseBlobImageUrl(p.image_url.url)
            if (parsed) images.push({ blobRef: parsed.ref, mediaType: parsed.mediaType })
          }
        }
      }
      const isCompaction = compSeqs.has(m._seq)
      const summary = isCompaction
        ? '上下文摘要'
        : role === 'user'
          ? (text.trim() || '[附件消息]').replace(/\s+/g, ' ').slice(0, 100)
          : role === 'assistant'
            ? (text.trim() ? text.replace(/\s+/g, ' ').slice(0, 100) : (toolCalls.length ? `调用工具：${toolCalls.map((t: any) => t.name).join('、')}` : '（空回复）'))
            : `${tc?.tool || '工具'} 返回结果`
      return {
        seq: m._seq ?? 0,
        role,
        text,
        reasoning: typeof m.reasoning_content === 'string' ? m.reasoning_content : '',
        images,
        toolCalls,
        toolCallId: m.tool_call_id ?? null,
        toolName: role === 'tool' ? (tc?.tool || '') : '',
        toolOutcome: role === 'tool' ? (tc?.outcome || '') : '',
        toolArgv: role === 'tool' ? (tc?.argv ?? null) : null,
        summary,
        ...(isCompaction ? { isCompaction: true } : {}),
      }
    })
    const projectedOrigSeqs = new Set(items.filter((i: any) => !i.isCompaction).map((i: any) => i.seq))
    const afterEditSeqs = new Set(edited.map((m: any) => m._seq))
    let removedCount = 0
    let compactedCount = 0
    for (const m of baseMessages(events)) {
      if (!afterEditSeqs.has(m._seq)) removedCount++
      else if (!projectedOrigSeqs.has(m._seq)) compactedCount++
    }
    const provider = providerForContext(id)
    return c.json({
      messages: r.anchored, ctxHash: r.ctxHash, estimateTokens: r.estimateTokens,
      contextWindow: provider?.contextWindow ?? 0,
      items, removedCount, compactedCount,
      history: items.map((i) => ({ seq: i.seq, t: i.role === 'user' ? 'user.msg' : i.role === 'assistant' ? 'llm.response' : 'tool.finished', summary: i.summary })),
    })
  })

  app.post('/api/ctxedit', async (c) => {
    const raw = await c.req.json()
    // 批量：{ sessionId, ops: [{op, anchorSeq, ...}] } → 先全量校验，再一次事务、一次广播（非法则零落盘）
    if (raw && Array.isArray(raw.ops)) {
      const sessionId = String(raw.sessionId ?? '')
      if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
      const rt = host.runtime(sessionId)
      if (rt.header.retiredAt) return c.json({ error: '会话已归档，请先恢复会话' }, 400)
      if (raw.ops.length > 5000) return c.json({ error: '单次批量操作过多（上限 5000 条）' }, 400)
      let bodies: Array<ReturnType<typeof CtxEditRequest.parse>>
      try {
        bodies = raw.ops.map((op: any) => CtxEditRequest.parse({ ...op, sessionId }))
      } catch {
        return c.json({ error: '裁切操作参数不合法' }, 400)
      }
      const events = bodies.map((body) => ({
        t: 'ctx.edit' as const, projectId: rt.header.projectId, sessionId,
        payload: { op: body.op, anchorSeq: body.anchorSeq, position: body.position, inclusive: body.inclusive, message: body.message, order: body.order },
      }))
      const committed = host.commit(events)
      return c.json({ ok: true, seqs: committed.map((e) => e.seq) })
    }
    let body: ReturnType<typeof CtxEditRequest.parse>
    try { body = CtxEditRequest.parse(raw) } catch { return c.json({ error: '裁切操作参数不合法' }, 400) }
    if (!requireGrant(c, body.sessionId)) return c.json({ error: '未授权' }, 403)
    const rt = host.runtime(body.sessionId)
    if (rt.header.retiredAt) return c.json({ error: '会话已归档，请先恢复会话' }, 400)
    const [ev] = host.commit([{
      t: 'ctx.edit', projectId: rt.header.projectId, sessionId: body.sessionId,
      payload: { op: body.op, anchorSeq: body.anchorSeq, position: body.position, inclusive: body.inclusive, message: body.message, order: body.order },
    }])
    return c.json({ ok: true, seq: ev.seq })
  })

  app.post('/api/ctx/quote', async (c) => {
    const rawBody = await c.req.json()
    const sessionId = String(rawBody?.sessionId ?? '')
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    const rawOps = Array.isArray(rawBody?.ops) ? rawBody.ops : []
    if (rawOps.length > 5000) return c.json({ error: '单次报价操作过多（上限 5000 条）' }, 400)
    let parsedOps: Array<ReturnType<typeof CtxEditRequest.parse>>
    try {
      parsedOps = rawOps.map((op: any) => CtxEditRequest.parse({ ...op, sessionId }))
    } catch {
      return c.json({ error: '报价操作参数不合法' }, 400)
    }
    const events = host.store.sessionEvents(sessionId)
    const provider = providerForContext(sessionId)
    const calib = provider ? host.config.calibration(provider.id, provider.model) : 1
    // 基准与虚拟应用都走完整 renderContext（含 system prompt / lint / 预算），保证差值可比；inclusive 与真实提交保持一致
    const baseTokens = Math.round(renderEventsFor(sessionId, events).estimateTokens * calib)
    const pseudo = parsedOps.map((body, i) => ({
      t: 'ctx.edit', seq: 1e9 + i, ts: 0, projectId: '', sessionId, runId: null, branchId: '', schemaVersion: 1,
      payload: { op: body.op, anchorSeq: body.anchorSeq, position: body.position, inclusive: body.inclusive, message: body.message, order: body.order },
    })) as Extract<Event, { t: 'ctx.edit' }>[]
    const est = Math.round(renderEventsFor(sessionId, [...events, ...pseudo]).estimateTokens * calib)
    return c.json({ baseTokens, estimateTokens: est, deltaTokens: est - baseTokens })
  })

  app.post('/api/checkpoint/undo', async (c) => {
    const { sessionId, runId } = await c.req.json()
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    try {
      const r = host.undoRun(sessionId, { runId: runId ? String(runId) : undefined })
      if (!r.ok) return c.json(r, r.conflicts?.length ? 409 : 400)
      return c.json(r)
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/compact/:sessionId', async (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const rt = host.store.getSession(id)
    if (!rt) return c.json({ error: '未知 session' }, 404)
    if (rt.retiredAt) return c.json({ error: '会话已归档，请先恢复会话' }, 400)
    if (host.runtime(id).activeRun) return c.json({ error: '会话正在运行中，请结束后再手动压缩上下文' }, 400)
    const j = await c.req.json().catch(() => ({} as any))
    const instructions = typeof j?.instructions === 'string' ? j.instructions : undefined
    try { return c.json(await host.compactSession(id, { trigger: 'manual', instructions })) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/fork', async (c) => {
    const { sessionId, fromSeq, isolation } = await c.req.json()
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    if (isolation !== undefined && isolation !== 'shared' && isolation !== 'worktree') return c.json({ error: 'isolation 只能是 shared 或 worktree' }, 400)
    const r = host.fork(sessionId, Number(fromSeq), isolation ? { isolation } : {})
    host.store.grant((c as any).get('device').id, r.newSessionId)
    return c.json(r)
  })

  // ---------- settings / providers / profiles ----------
  app.get('/api/settings', (c) => c.json({ settings: host.config.settings }))
  app.put('/api/settings', async (c) => {
    try {
      const s = Settings.parse(await c.req.json())
      host.saveSettingsSafe(s)
      return c.json({ settings: host.config.settings })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.get('/api/providers', (c) => c.json({ providers: maskProviders(host.config.providers) }))
  app.put('/api/providers', async (c) => {
    try {
      const list = ProviderProfile.array().parse(await c.req.json())
      const old = host.config.providers
      // 掩码回填：****xxxx 未变则保留旧 key
      for (const p of list) {
        if (/^\*\*\*\*/.test(p.apiKey)) {
          const prev = old.find((o) => o.id === p.id)
          if (prev && p.apiKey === `****${prev.apiKey.slice(-4)}`) p.apiKey = prev.apiKey
        }
      }
      host.config.saveProviders(list)
      return c.json({ providers: maskProviders(list) })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })
  app.post('/api/providers/probe', async (c) => {
    try {
      const profile = ProviderProfile.parse(await c.req.json())
      if (/^\*\*\*\*/.test(profile.apiKey)) {
        const prev = host.config.provider(profile.id)
        if (prev) profile.apiKey = prev.apiKey
      }
      return c.json(await probeProvider(profile))
    } catch (e: any) { return c.json({ ok: false, report: e.message }, 400) }
  })
  app.post('/api/providers/models', async (c) => {
    try {
      const profile = ProviderProfile.parse(await c.req.json())
      if (/^\*\*\*\*/.test(profile.apiKey)) {
        const prev = host.config.provider(profile.id)
        if (prev) profile.apiKey = prev.apiKey
      }
      return c.json(await fetchProviderModels(profile))
    } catch (e: any) { return c.json({ ok: false, models: [], error: e.message }, 400) }
  })

  app.get('/api/profiles', (c) => c.json({ profiles: host.config.profiles }))
  app.put('/api/profiles', async (c) => {
    try {
      const list = WorkProfile.array().parse(await c.req.json())
      host.config.saveProfiles(list)
      return c.json({ profiles: host.config.profiles })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })
  app.post('/api/profiles/ensure-builtins', (c) => {
    try { return c.json({ profiles: host.config.ensureBuiltinProfiles() }) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  // ---------- devices ----------
  app.get('/api/devices', (c) => c.json({ devices: devicesWithCurrent(deviceOf(c)?.id) }))
  const revokeDevice = (id: string, currentId?: string): boolean => {
    if (id === currentId) return false // 撤销授权只适用于非当前设备
    host.store.deviceRevoke(id)
    for (const s of [...sockets]) {
      if (s.deviceId === id) {
        try { s.ws?.send(JSON.stringify({ type: 'revoked' })); s.ws?.close(4001, 'revoked') } catch {}
        sockets.delete(s)
      }
    }
    return true
  }
  const revokeAll = (currentId?: string) => {
    const ids = host.store.deviceList().map((d) => d.id).filter((id) => id !== currentId)
    for (const id of ids) revokeDevice(id, currentId)
    return { ok: true, revoked: ids.length, devices: devicesWithCurrent(currentId) }
  }
  app.delete('/api/devices/all', (c) => c.json(revokeAll(deviceOf(c)?.id)))
  app.delete('/api/devices', (c) => c.json(revokeAll(deviceOf(c)?.id)))
  app.delete('/api/devices/:id', (c) => {
    const currentId = deviceOf(c)?.id
    if (!revokeDevice(c.req.param('id'), currentId)) return c.json({ error: '不能撤销当前设备授权' }, 400)
    return c.json({ ok: true })
  })

  app.get('/api/link', (c) => {
    // 复用未消费的 bootstrap token（不废旧链接）；已被消费才生成新的一次性 token
    const token = auth.peekToken() ?? auth.newBootstrapToken()
    // 绑定 0.0.0.0 / :: 时用客户端实际访问的 Host 头（否则生成不可达链接）；IPv6 补方括号
    const reqHost = c.req.header('host')
    let host = opts.bind
    if ((host === '0.0.0.0' || host === '::') && reqHost) {
      host = reqHost.replace(/:\d+$/, '')
    }
    if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`
    const port = reqHost && (opts.bind === '0.0.0.0' || opts.bind === '::') ? `:${reqHost.split(':').pop()}` : `:${opts.port}`
    return c.json({ url: `http://${host}${port}/?token=${token}` })
  })

  // ---------- plugins ----------
  app.get('/api/plugins', (c) => c.json({ plugins: host.supervisor.list() }))
  app.put('/api/plugins', async (c) => {
    try {
      const list = PluginManifest.array().parse(await c.req.json())
      host.config.savePlugins(list)
      return c.json({ plugins: host.supervisor.list() })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })
  // 上传插件脚本：单文件 multipart 字段 file → <dataDir>/plugins/<清洗后的原文件名>，并注册插件配置
  app.post('/api/plugins/upload', async (c) => {
    const declared = Number(c.req.header('content-length') || 0)
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 1024 * 1024) {
      return c.json({ error: `文件过大（上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB）` }, 413)
    }
    if (!(c.req.header('content-type') || '').toLowerCase().startsWith('multipart/form-data')) {
      return c.json({ error: '需要 multipart/form-data（字段名 file）' }, 400)
    }
    let file: File | null = null
    try {
      const form = await c.req.parseBody()
      const picked = form['file']
      const f = Array.isArray(picked) ? picked[0] : picked
      if (f instanceof File) file = f
    } catch { return c.json({ error: '无法解析上传内容' }, 400) }
    if (!file) return c.json({ error: '缺少上传文件' }, 400)
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (bytes.length > MAX_UPLOAD_BYTES) {
      return c.json({ error: `文件过大（上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB）` }, 413)
    }
    const fileName = safePluginFileName(file.name || 'plugin.js')
    const id = pluginIdFromFileName(fileName)
    const list = host.config.plugins
    if (list.some((p) => p.id === id)) return c.json({ error: '插件 id 已存在' }, 400)
    const pluginDir = path.resolve(host.dataDir, 'plugins')
    const dest = path.resolve(pluginDir, fileName)
    if (path.dirname(dest) !== pluginDir) return c.json({ error: '非法文件名' }, 400)
    try {
      fs.mkdirSync(pluginDir, { recursive: true })
      fs.writeFileSync(dest, bytes)
    } catch (e: any) { return c.json({ error: `保存插件失败: ${e?.message ?? e}` }, 500) }
    host.config.savePlugins([...list, PluginManifest.parse({ id, command: 'bun', args: [dest], autoStart: false })])
    return c.json({ plugins: host.supervisor.list() })
  })
  app.post('/api/plugins/:id/reload', async (c) => {
    try {
      const tools = await host.supervisor.reload(c.req.param('id'))
      return c.json({ ok: true, tools: tools.map((t) => t.name) })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  // ---------- agents / message ----------
  app.get('/api/agents/:sessionId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const scope = (c.req.query('scope') ?? 'children') as 'children' | 'descendants'
    return c.json({ agents: host.agentList(id, scope) })
  })

  app.post('/api/message', async (c) => {
    const { toSessionId, text } = await c.req.json()
    if (!requireGrant(c, toSessionId)) return c.json({ error: '未授权' }, 403)
    const messageId = newId('msg')
    const target = host.store.getSession(toSessionId)
    if (!target) return c.json({ error: '未知 session' }, 404)
    if (target.retiredAt) return c.json({ error: '会话已归档，请先恢复会话' }, 400)
    host.commit([{ t: 'message.accepted', projectId: target.projectId, sessionId: toSessionId, payload: { messageId, from: 'user', to: toSessionId, text: String(text) } }])
    try {
      host.runtime(toSessionId).queueHold = false
      host.deliver(toSessionId, String(text), 'agent-message', 'user', messageId)
    }
    catch (e: any) { return c.json({ error: e.message }, 400) }
    return c.json({ messageId })
  })

  // ---------- usage（三计数：Cache Hit / Cache Miss / Output；commit 时增量维护 usage 表） ----------
  app.get('/api/usage', (c) => {
    const projectId = c.req.query('projectId')
    return c.json(host.store.usageSummary(projectId || undefined))
  })

  // ---------- WS ----------
  app.get('/ws', upgradeWebSocket((c) => {
    const device = auth.deviceFromCookie(auth.parseCookie(c.req.header('cookie'), COOKIE_NAME))
    let state: SocketState | null = null
    let listener: ((msg: any) => void) | null = null
    return {
      onOpen(_evt, ws) {
        if (!device) { ws.close(4001, 'unauthorized'); return }
        state = { deviceId: device.id, sessions: new Set(), cursor: 0, ws: ws.raw as ServerWebSocket<any> }
        sockets.add(state)
        ws.send(JSON.stringify({ type: 'hello', time: Date.now() }))
        listener = (msg: any) => {
          if (!state) return
          try {
            if (msg.type === 'events') {
              const filtered = msg.events.filter((e: any) => state!.sessions.has(e.sessionId))
              if (!filtered.length) return
              state.cursor = Math.max(state.cursor, ...filtered.map((e: any) => e.seq))
              ws.send(JSON.stringify({ type: 'events', events: filtered }))
            } else if (msg.type === 'delta' || msg.type === 'run' || msg.type === 'session') {
              if (state.sessions.has(msg.sessionId)) ws.send(JSON.stringify(msg))
            } else if (msg.type === 'session-permission' || msg.type === 'permission' || msg.type === 'approval-review' || msg.type === 'pending-approvals') {
              ws.send(JSON.stringify(msg))
            } else if (msg.type === 'queue') {
              // 仅推送给订阅了该项目会话的设备
              let interested = false
              for (const sid of state!.sessions) {
                const h = host.store.getSession(sid)
                if (h && h.projectId === msg.projectId) { interested = true; break }
              }
              if (interested) ws.send(JSON.stringify(msg))
            }
          } catch {}
        }
        host.listeners.add(listener)
      },
      onMessage(evt, ws) {
        if (!state) return
        let msg: any
        try { msg = WsClient.parse(JSON.parse(String(evt.data))) } catch { return }
        if (msg.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return }
        if (msg.type === 'subscribe') {
          const granted = msg.sessionIds.filter((id: string) => !!host.store.getSession(id))
          state.sessions = new Set(granted)
          state.cursor = msg.cursor
          // 断线补齐：仅在订阅了具体会话时按会话过滤补齐；空订阅绝不回传全库事件
          if (granted.length) {
            const grantedSet = new Set(granted)
            let cursor = msg.cursor
            for (let i = 0; i < 100; i++) {
              const batch = host.store.eventsSince(cursor, granted, 5000).filter((e) => grantedSet.has(e.sessionId))
              if (!batch.length) break
              ws.send(JSON.stringify({ type: 'events', events: batch }))
              cursor = batch[batch.length - 1].seq
              state.cursor = cursor
              if (batch.length < 5000) break
            }
          }
        }
      },
      onClose() {
        if (state) sockets.delete(state)
        if (listener) host.listeners.delete(listener)
        state = null
      },
    }
  }))

  // ---------- 静态 UI ----------
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
    '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon',
  }
  const serveStatic = async (reqPath: string): Promise<Response | null> => {
    const clean = reqPath === '/' ? '/index.html' : reqPath
    if (clean.includes('..')) return null
    const embedded = opts.embedMap?.[clean]
    if (embedded) {
      const f = Bun.file(embedded)
      if (await f.exists()) return new Response(f, { headers: { 'content-type': mime[path.extname(clean)] ?? 'application/octet-stream' } })
    }
    const disk = path.join(opts.uiDist, clean)
    if (fs.existsSync(disk) && fs.statSync(disk).isFile()) {
      return new Response(Bun.file(disk), { headers: { 'content-type': mime[path.extname(clean)] ?? 'application/octet-stream' } })
    }
    return null
  }
  app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404))

  app.get('*', async (c) => {
    const r = await serveStatic(c.req.path)
    if (r) return r
    const index = await serveStatic('/')
    if (index) return index
    return c.text('Agento UI 未构建：先 bun run build:ui', 404)
  })

  return { app, websocket, auth }
}
