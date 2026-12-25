import { Hono } from 'hono'
import { createBunWebSocket } from 'hono/bun'
import type { ServerWebSocket } from 'bun'
import * as path from 'node:path'
import * as fs from 'node:fs'
import {
  Settings, ProviderProfile, WorkProfile, PluginManifest, SessionHeader, Project,
  RunRequest, InterruptRequest, ApprovalDecision, CtxEditRequest,
  WsClient, newId, type Event,
} from '@aganto/schema'
import { renderContext, applyCtxEdits, baseMessages, parseBlobImageUrl } from '@aganto/core'
import { Host, diffText } from './host.js'
import { Auth, COOKIE_NAME } from './auth.js'
import { probeProvider } from './llm.js'
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, buildAttachment } from './attachments.js'

const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>()

interface SocketState { deviceId: string; sessions: Set<string>; cursor: number; ws: ServerWebSocket<any> | null }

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
      const r = auth.consumeToken(token, auth.fingerprint(c.req.raw.headers))
      if (r) {
        c.header('Set-Cookie', `${COOKIE_NAME}=${r.cookie}; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000`)
        return c.redirect('/')
      }
    }
    return next()
  })

  const deviceOf = (c: any) => auth.deviceFromCookie(auth.parseCookie(c.req.header('cookie'), COOKIE_NAME))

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
    devices: host.store.deviceList(),
    runtime: { bind: opts.bind, port: opts.port },
  }))

  // ---------- projects / sessions ----------
  app.post('/api/projects', async (c) => {
    const { path: p } = await c.req.json()
    const abs = path.resolve(String(p ?? '').replace(/^~/, process.env.HOME ?? '~'))
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return c.json({ error: `目录不存在: ${abs}` }, 400)
    const existing = host.store.listProjects().find((x) => x.path === abs)
    if (existing) return c.json({ project: existing })
    const project: Project = { id: newId('p'), path: abs, name: path.basename(abs), permission: host.config.settings.permission.mode, createdAt: Date.now() }
    host.store.putProject(project)
    // 会话延迟到首条消息发送时才创建
    return c.json({ project })
  })

  app.post('/api/sessions', async (c) => {
    const { projectId, profileId, name } = await c.req.json()
    const project = host.store.getProject(projectId)
    if (!project) return c.json({ error: '未知 project' }, 404)
    // 不预置 lead/session-N 这类无意义占位名：空串表示尚未生成标题（UI 显示「无会话」），首条消息发送成功后自动生成
    const givenName = typeof name === 'string' ? name.trim() : ''
    const session: SessionHeader = {
      id: newId('s'), projectId, cwd: project.path, parentSession: null, origin: 'user',
      delegationDepth: 0, isSeeded: false, profileId: profileId ?? (host.config.profiles[0]?.id ?? 'default'),
      name: givenName, branchId: 'main', createdAt: Date.now(),
    }
    host.store.putSession(session)
    host.store.grant((c as any).get('device').id, session.id)
    return c.json({ session })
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

  // 会话改名（自动标题之外的显式改名入口）
  app.patch('/api/session/:id', async (c) => {
    const id = c.req.param('id')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const { name } = await c.req.json()
    const next = String(name ?? '').trim()
    if (!next || next.length > 80) return c.json({ error: '标题需为 1–80 个字符' }, 400)
    host.renameSession(id, next)
    return c.json({ ok: true, name: next })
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
    const pending = proj.pendingApprovals[proj.pendingApprovals.length - 1] ?? null
    return c.json({
      session, events, hasMore,
      run: { runId: rt.activeRun?.runId ?? null, status: rt.activeRun?.status ?? 'idle' },
      queueHold: rt.queueHold,
      queue: host.store.queueList(session.projectId),
      permission: host.sessionPermission(id),
      agents: host.agentList(id, 'children'),
      todos: proj.todos,
      pendingApproval: pending ? { approvalId: pending.approvalId, planId: pending.planId, items: pending.items, reasons: pending.reasons } : null,
      pendingApprovals: proj.pendingApprovals.map((a) => ({ approvalId: a.approvalId, planId: a.planId, items: a.items, reasons: a.reasons })),
      usage: proj.usage,
      usageSeq: proj.events.length ? proj.events[proj.events.length - 1].seq : 0,
    })
  })

  // ---------- run / interrupt / queue ----------
  app.post('/api/run', async (c) => {
    const body = RunRequest.parse(await c.req.json())
    if (!requireGrant(c, body.sessionId)) return c.json({ error: '未授权' }, 403)
    try {
      const r = host.enqueueOrStart(body.sessionId, body.text, body.mode, body.providerIdOverride, body.attachments)
      return c.json(r)
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  app.post('/api/interrupt', async (c) => {
    const body = InterruptRequest.parse(await c.req.json())
    if (!requireGrant(c, body.sessionId)) return c.json({ error: '未授权' }, 403)
    if (body.level === 'hard' && body.text) {
      // 空闲时直接发新 run；运行中用持久化 abort-insert 队列项，run 结束后最高优先消费
      const rt = host.runtime(body.sessionId)
      if (rt.activeRun) host.enqueueOrStart(body.sessionId, body.text, 'abort-insert')
      else host.enqueueOrStart(body.sessionId, body.text, 'queue')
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

  // ---------- pause / resume ----------
  app.post('/api/pause', async (c) => {
    const { sessionId } = await c.req.json()
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    const rt = host.runtime(sessionId)
    if (rt.activeRun) {
      host.interrupt(sessionId, 'soft')
      const proj = host.projection(sessionId)
      host.commit([{ t: 'run.pause', projectId: rt.header.projectId, sessionId, runId: rt.activeRun.runId, payload: { reason: '用户暂停' } }])
    }
    return c.json({ ok: true })
  })
  app.post('/api/resume', async (c) => {
    const { sessionId } = await c.req.json()
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    const rt = host.runtime(sessionId)
    host.commit([{ t: 'run.resume', projectId: rt.header.projectId, sessionId, payload: {} }])
    host.enqueueOrStart(sessionId, '继续', 'queue')
    return c.json({ ok: true })
  })

  // ---------- approval / permission ----------
  app.post('/api/approval', async (c) => {
    const body = ApprovalDecision.parse(await c.req.json())
    const r = host.decideApproval(body.approvalId, body.decision, undefined, body.remember ?? false, 'user')
    return c.json(r, r.ok ? 200 : 400)
  })

  app.post('/api/permission', async (c) => {
    const { projectId, mode } = await c.req.json()
    const project = host.store.getProject(projectId)
    if (!project) return c.json({ error: '未知 project' }, 404)
    if (!['manual', 'auto', 'full'].includes(mode)) return c.json({ error: '非法档位' }, 400)
    const from = host.permission(projectId)
    project.permission = mode
    host.store.putProject(project)
    const leads = host.store.listSessions(projectId).filter((s) => !s.parentSession)
    if (leads.length) {
      // 事件写进所有根会话（审计 + 兼容 latestPermission），并广播项目级权限消息给所有设备
      host.commit(leads.map((lead) => ({ t: 'permission.change' as const, projectId, sessionId: lead.id, payload: { from, to: mode, by: 'user' as const } })))
    }
    host.broadcast({ type: 'permission', projectId, mode })
    return c.json({ ok: true })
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

  app.get('/api/jobs/:id', (c) => {
    const job = host.jobs.get(c.req.param('id'))
    if (!job) return c.json({ error: '无此 job' }, 404)
    return c.json({ command: job.command, sessionId: (job as any).sessionId, output: job.buf.slice(-30000), done: job.done, exitCode: job.exitCode })
  })
  app.get('/api/jobs', (c) => {
    const sid = c.req.query('sessionId')
    const entries = [...host.jobs.entries()].filter(([, j]) => !sid || (j as any).sessionId === sid)
    return c.json({ jobs: entries.map(([id, j]) => ({ id, command: j.command, sessionId: (j as any).sessionId, done: j.done, exitCode: j.exitCode })) })
  })

  // ---------- 上下文编辑 / 报价 / 分叉 ----------
  const renderEventsFor = (sessionId: string, events: Event[]) => {
    const profile = host.profileFor(sessionId)
    const provider = host.config.provider(profile.providerId)
    const rt = host.runtime(sessionId)
    return renderContext(events, {
      systemPrompt: host.systemPromptFor(sessionId, profile),
      capability: {
        thinking: (provider?.thinking ?? 'off') !== 'off',
        reasoningPassback: provider?.reasoningPassback ?? 'always',
        supportsTools: provider?.supportsTools ?? true,
        vision: provider?.vision ?? false,
      },
      toolVersions: Object.fromEntries((rt.pinnedTools ?? []).map((t) => [t.name, t.version])),
      modelParams: { model: provider?.model ?? '', ...profile.params },
    })
  }
  const renderFor = (sessionId: string) => renderEventsFor(sessionId, host.store.sessionEvents(sessionId))

  app.get('/api/context/estimate/:sessionId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const events = host.store.sessionEvents(id)
    const r = renderEventsFor(id, events)
    const profile = host.profileFor(id)
    const provider = host.config.provider(profile.providerId)
    const calib = provider ? host.config.calibration(provider.id, provider.model) : 1
    return c.json({
      estimateTokens: Math.round(r.estimateTokens * calib),
      rawEstimateTokens: r.estimateTokens,
      contextWindow: provider?.contextWindow ?? 0,
      calibrated: calib,
    })
  })

  app.get('/api/context/:sessionId', (c) => {
    const id = c.req.param('sessionId')
    if (!requireGrant(c, id)) return c.json({ error: '未授权' }, 403)
    const events = host.store.sessionEvents(id)
    const r = renderEventsFor(id, events)
    const edited = applyCtxEdits(baseMessages(events), host.projection(id).ctxEdits) as any[]
    const toolInfo = new Map<string, { tool: string; outcome: string; argv: any }>()
    for (const e of events) {
      if (e.t === 'tool.started') {
        toolInfo.set(e.payload.callId, { tool: e.payload.tool, outcome: '', argv: e.payload.argv })
      } else if (e.t === 'tool.finished') {
        const prev = toolInfo.get(e.payload.callId)
        toolInfo.set(e.payload.callId, { tool: prev?.tool || '', outcome: e.payload.outcome, argv: prev?.argv })
      }
    }
    const items = edited.map((m: any) => {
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
      const summary = role === 'user'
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
      }
    })
    const curSeqs = new Set(items.map((i) => i.seq))
    let removedCount = 0
    for (const m of baseMessages(events)) if (!curSeqs.has(m._seq)) removedCount++
    const profile = host.profileFor(id)
    const provider = host.config.provider(profile.providerId)
    return c.json({
      messages: r.anchored, ctxHash: r.ctxHash, estimateTokens: r.estimateTokens,
      contextWindow: provider?.contextWindow ?? 0,
      items, removedCount,
      history: items.map((i) => ({ seq: i.seq, t: i.role === 'user' ? 'user.msg' : i.role === 'assistant' ? 'llm.response' : 'tool.finished', summary: i.summary })),
    })
  })

  app.post('/api/ctxedit', async (c) => {
    const raw = await c.req.json()
    // 批量：{ sessionId, ops: [{op, anchorSeq, ...}] } → 一次事务、一次广播
    if (raw && Array.isArray(raw.ops)) {
      const sessionId = String(raw.sessionId ?? '')
      if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
      const rt = host.runtime(sessionId)
      if (rt.header.retiredAt) return c.json({ error: '会话已归档，请先恢复会话' }, 400)
      const events = raw.ops.map((op: any) => {
        const body = CtxEditRequest.parse({ ...op, sessionId })
        return {
          t: 'ctx.edit' as const, projectId: rt.header.projectId, sessionId,
          payload: { op: body.op, anchorSeq: body.anchorSeq, position: body.position, inclusive: body.inclusive, message: body.message, order: body.order },
        }
      })
      const committed = host.commit(events)
      return c.json({ ok: true, seqs: committed.map((e) => e.seq) })
    }
    const body = CtxEditRequest.parse(raw)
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
    const { sessionId, ops } = await c.req.json()
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    const events = host.store.sessionEvents(sessionId)
    const profile = host.profileFor(sessionId)
    const provider = host.config.provider(profile.providerId)
    const calib = provider ? host.config.calibration(provider.id, provider.model) : 1
    // 基准与虚拟应用都走完整 renderContext（含 system prompt / lint / 预算），保证差值可比
    const baseTokens = Math.round(renderEventsFor(sessionId, events).estimateTokens * calib)
    const pseudo = (ops ?? []).map((op: any, i: number) => ({
      t: 'ctx.edit', seq: 1e9 + i, ts: 0, projectId: '', sessionId, runId: null, branchId: '', schemaVersion: 1,
      payload: { op: op.op, anchorSeq: op.anchorSeq, position: op.position, message: op.message, order: op.order },
    })) as Extract<Event, { t: 'ctx.edit' }>[]
    const est = Math.round(renderEventsFor(sessionId, [...events, ...pseudo]).estimateTokens * calib)
    return c.json({ baseTokens, estimateTokens: est, deltaTokens: est - baseTokens })
  })

  app.post('/api/fork', async (c) => {
    const { sessionId, fromSeq } = await c.req.json()
    if (!requireGrant(c, sessionId)) return c.json({ error: '未授权' }, 403)
    const r = host.fork(sessionId, Number(fromSeq))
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
    const profile = ProviderProfile.parse(await c.req.json())
    if (/^\*\*\*\*/.test(profile.apiKey)) {
      const prev = host.config.provider(profile.id)
      if (prev) profile.apiKey = prev.apiKey
    }
    return c.json(await probeProvider(profile))
  })

  app.get('/api/profiles', (c) => c.json({ profiles: host.config.profiles }))
  app.put('/api/profiles', async (c) => {
    try {
      const list = WorkProfile.array().parse(await c.req.json())
      host.config.saveProfiles(list)
      return c.json({ profiles: list })
    } catch (e: any) { return c.json({ error: e.message }, 400) }
  })

  // ---------- devices ----------
  app.get('/api/devices', (c) => c.json({ devices: host.store.deviceList() }))
  const revokeDevice = (id: string) => {
    host.store.deviceRevoke(id)
    for (const s of sockets) {
      if (s.deviceId === id) {
        try { s.ws?.send(JSON.stringify({ type: 'revoked' })); s.ws?.close(4001, 'revoked') } catch {}
        sockets.delete(s)
      }
    }
  }
  const revokeAll = () => {
    const ids = host.store.deviceList().map((d) => d.id)
    for (const id of ids) revokeDevice(id)
    return { ok: true }
  }
  app.delete('/api/devices/all', (c) => c.json(revokeAll()))
  app.delete('/api/devices', (c) => c.json(revokeAll()))
  app.delete('/api/devices/:id', (c) => { revokeDevice(c.req.param('id')); return c.json({ ok: true }) })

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
    try { host.deliver(toSessionId, String(text), 'agent-message', 'user', messageId) }
    catch (e: any) { return c.json({ error: e.message }, 400) }
    return c.json({ messageId })
  })

  // ---------- usage（三计数：Cache Hit / Cache Miss / Output；费用统计已移除） ----------
  app.get('/api/usage', (c) => {
    const projectId = c.req.query('projectId')
    const sessions = host.store.listSessions(projectId || undefined)
    const total = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
    const byModel: Record<string, { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }> = {}
    for (const s of sessions) {
      const proj = host.projection(s.id)
      total.inputTokens += proj.usage.inputTokens
      total.outputTokens += proj.usage.outputTokens
      total.cacheHitTokens += proj.usage.cacheHitTokens
      total.cacheMissTokens += proj.usage.cacheMissTokens
      for (const step of proj.steps) {
        if (!step.usage) continue
        const m = byModel[step.model] ?? (byModel[step.model] = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 })
        m.inputTokens += step.usage.inputTokens
        m.outputTokens += step.usage.outputTokens
        m.cacheHitTokens += step.usage.cacheHitTokens ?? 0
        m.cacheMissTokens += step.usage.cacheMissTokens ?? 0
      }
    }
    return c.json({ ...total, byModel })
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
