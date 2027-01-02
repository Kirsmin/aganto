import { store, toast } from './store'
import type { PermissionMode, ReviewMode, UserAttachment, ThinkingLevel } from '@aganto/schema'

async function parseRes<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    store.authFailed = true
    toast('未认证：请用启动时打印的链接打开', true)
    throw new Error('未认证（401）')
  }
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch { /* ignore */ }
    try { const j = JSON.parse(detail); detail = j.error || j.message || detail } catch { /* not json */ }
    throw new Error(`${res.status} ${detail}`.slice(0, 300))
  }
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!text) return undefined as T
  try { return JSON.parse(text) as T } catch { return text as any }
}

export interface BrowseDirEntry { name: string; path: string; isDir: true; isGit: boolean; alreadyAdded: boolean }
export interface FsSuggestItem { path: string; absPath: string; name: string; kind: 'file' | 'directory' }

// 同源 fetch 封装：cookie 认证，401 → 提示用启动链接打开
async function req<T = any>(method: string, path: string, body?: any, opts?: { signal?: AbortSignal }): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: opts?.signal,
    })
  } catch (e: any) {
    throw new Error('网络错误：' + (e?.message || e))
  }
  return parseRes<T>(res)
}

export const api = {
  bootstrapState: () => req('GET', '/api/bootstrap-state'),

  createProject: (path: string) => req('POST', '/api/projects', { path }),
  deleteProject: (id: string) => req('DELETE', `/api/projects/${encodeURIComponent(id)}`),
  createSession: (projectId: string, profileId: string, name?: string) =>
    req('POST', '/api/sessions', { projectId, profileId, name }),
  sessions: (projectId?: string) =>
    req('GET', projectId ? `/api/sessions?projectId=${encodeURIComponent(projectId)}` : '/api/sessions'),
  sessionState: (id: string, cursor = 0, tail?: number) =>
    req('GET', `/api/session/${encodeURIComponent(id)}?cursor=${cursor}${tail ? `&tail=${tail}` : ''}`),
  sessionEventsBefore: (id: string, before: number, limit: number) =>
    req('GET', `/api/session/${encodeURIComponent(id)}?before=${before}&limit=${limit}`),
  sessionExportPage: (id: string, opts: { fromSeq?: number; limit?: number; includeRaw?: boolean; expandBlobs?: boolean } = {}) => {
    const q = new URLSearchParams()
    q.set('fromSeq', String(opts.fromSeq ?? 0))
    if (opts.limit) q.set('limit', String(opts.limit))
    if (opts.includeRaw) q.set('includeRaw', '1')
    if (opts.expandBlobs !== undefined) q.set('expandBlobs', opts.expandBlobs ? '1' : '0')
    return req('GET', `/api/session/${encodeURIComponent(id)}/export?${q.toString()}`)
  },
  grant: (id: string) => req('POST', `/api/session/${encodeURIComponent(id)}/grant`),
  retire: (id: string) => req('POST', `/api/session/${encodeURIComponent(id)}/retire`),
  restore: (id: string) => req('POST', `/api/session/${encodeURIComponent(id)}/restore`),
  deleteSession: (id: string) => req('DELETE', `/api/session/${encodeURIComponent(id)}`),
  renameSession: (id: string, name: string) => req('PATCH', `/api/session/${encodeURIComponent(id)}`, { name }),
  setSessionCwd: (id: string, cwd: string) => req('PATCH', `/api/session/${encodeURIComponent(id)}`, { cwd }),
  setSessionProfile: (id: string, profileId: string) => req('PATCH', `/api/session/${encodeURIComponent(id)}`, { profileId }),
  setSessionModel: (id: string, modelProviderId: string, modelName?: string) =>
    req('PATCH', `/api/session/${encodeURIComponent(id)}`, { modelProviderId, modelName }),

  // 主机目录浏览 / 新建文件夹 / 候选补全
  fsBrowse: (path?: string, signal?: AbortSignal) =>
    req('GET', `/api/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`, undefined, { signal }),
  fsHome: () => req<{ home: string; recentRoots: string[] }>('GET', '/api/fs/home'),
  fsSuggest: (p: { root: string; q: string; kind?: 'dir' | 'all'; limit?: number }, signal?: AbortSignal) => {
    const q = new URLSearchParams({ root: p.root, q: p.q, kind: p.kind ?? 'all', limit: String(p.limit ?? 50) })
    return req<{ items: FsSuggestItem[]; partial?: boolean }>('GET', `/api/fs/suggest?${q.toString()}`, undefined, { signal })
  },
  fsMkdir: (path: string) => req<{ path: string }>('POST', '/api/fs/mkdir', { path }),

  // 计划模式与结构化提问
  setPlanMode: (id: string, enabled: boolean) => req('POST', `/api/session/${encodeURIComponent(id)}/plan-mode`, { enabled }),
  decidePlan: (body: { planId: string; decision: 'approve' | 'reject'; feedback?: string }) => req('POST', '/api/plan', body),
  decideQuestion: (body: { questionId: string; outcome: 'answered' | 'dismissed'; answers?: Record<string, string> }) =>
    req('POST', '/api/question', body),

  // 输入框附件上传（图片/文档统一走 blob CAS）
  upload: async (file: File): Promise<{ attachment: UserAttachment }> => {
    const fd = new FormData()
    fd.append('file', file)
    let res: Response
    try {
      res = await fetch('/api/upload', { method: 'POST', credentials: 'same-origin', body: fd })
    } catch (e: any) {
      throw new Error('网络错误：' + (e?.message || e))
    }
    return parseRes<{ attachment: UserAttachment }>(res)
  },

  run: (body: {
    sessionId: string; text: string; mode: 'queue' | 'insert' | 'abort-insert'
    providerIdOverride?: string; model?: string; thinking?: ThinkingLevel; attachments?: UserAttachment[]; contextRefs?: string[]
  }) => req('POST', '/api/run', body),
  interrupt: (body: { sessionId: string; level: 'soft' | 'hard'; text?: string; providerIdOverride?: string; model?: string; thinking?: ThinkingLevel }) =>
    req('POST', '/api/interrupt', body),
  patchQueue: (id: string, text: string) => req('PATCH', `/api/queue/${encodeURIComponent(id)}`, { text }),
  deleteQueue: (id: string) => req('DELETE', `/api/queue/${encodeURIComponent(id)}`),
  sendQueue: (id: string) => req('POST', `/api/queue/${encodeURIComponent(id)}/send`),
  approval: (body: {
    approvalId: string; decision: 'approve' | 'reject'; remember?: boolean; sessionRemember?: boolean
    feedback?: string; password?: string; scope?: 'temporary' | 'permanent'; targetMode?: PermissionMode
  }) => req('POST', '/api/approval', body),
  pendingApprovals: () => req('GET', '/api/approvals/pending'),
  permission: (projectId: string, mode: PermissionMode) => req('POST', '/api/permission', { projectId, mode }),
  setReviewMode: (reviewMode: ReviewMode) => req('POST', '/api/permission/review-mode', { reviewMode }),

  journal: (sessionId: string) => req('GET', `/api/journal/${encodeURIComponent(sessionId)}`),
  diff: (sessionId: string, callId: string) =>
    req('GET', `/api/diff/${encodeURIComponent(sessionId)}/${encodeURIComponent(callId)}`),
  blob: (ref: string, offset?: number, limit?: number) => {
    const q = new URLSearchParams()
    if (offset != null) q.set('offset', String(offset))
    if (limit != null) q.set('limit', String(limit))
    const s = q.toString()
    return req('GET', `/api/blob/${encodeURIComponent(ref)}${s ? '?' + s : ''}`)
  },

  jobs: (sessionId?: string) => req('GET', `/api/jobs${sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''}`),
  job: (id: string) => req('GET', `/api/jobs/${encodeURIComponent(id)}`),
  killJob: (id: string) => req('POST', `/api/jobs/${encodeURIComponent(id)}/kill`),

  compact: (sessionId: string, instructions?: string) =>
    req('POST', `/api/compact/${encodeURIComponent(sessionId)}`, instructions ? { instructions } : undefined),
  continueSession: (sessionId: string) =>
    req('POST', `/api/session/${encodeURIComponent(sessionId)}/continue`),
  retrySudoInsight: (sessionId: string, approvalId: string) =>
    req('POST', `/api/session/${encodeURIComponent(sessionId)}/sudo-insight`, { approvalId }),
  undoRun: (sessionId: string, runId?: string) => req('POST', '/api/checkpoint/undo', { sessionId, ...(runId ? { runId } : {}) }),
  ctxEdit: (body: any) => req('POST', '/api/ctxedit', body),
  ctxEditMany: (sessionId: string, ops: any[]) => req('POST', '/api/ctxedit', { sessionId, ops }),
  resumeQueue: (sessionId: string) => req('POST', `/api/session/${encodeURIComponent(sessionId)}/queue/resume`),
  context: (sessionId: string) => req('GET', `/api/context/${encodeURIComponent(sessionId)}`),
  contextEstimate: (sessionId: string) => req('GET', `/api/context/estimate/${encodeURIComponent(sessionId)}`),
  ctxQuote: (body: { sessionId: string; ops: any[] }) => req('POST', '/api/ctx/quote', body),
  fork: (sessionId: string, fromSeq: number, isolation?: 'shared' | 'worktree') => req('POST', '/api/fork', { sessionId, fromSeq, ...(isolation ? { isolation } : {}) }),

  getSettings: () => req('GET', '/api/settings'),
  putSettings: (settings: any) => req('PUT', '/api/settings', settings),
  getProviders: () => req('GET', '/api/providers'),
  putProviders: (providers: any[]) => req('PUT', '/api/providers', providers),
  probeProvider: (provider: any) => req('POST', '/api/providers/probe', provider),
  fetchProviderModels: (provider: any) => req<{ ok: boolean; models: string[]; error?: string }>('POST', '/api/providers/models', provider),
  getProfiles: () => req('GET', '/api/profiles'),
  putProfiles: (profiles: any[]) => req('PUT', '/api/profiles', profiles),
  ensureBuiltinProfiles: () => req('POST', '/api/profiles/ensure-builtins', {}),

  devices: () => req('GET', '/api/devices'),
  revokeDevice: (id: string) => req('DELETE', `/api/devices/${encodeURIComponent(id)}`),
  revokeAllDevices: () => req('DELETE', '/api/devices'),

  plugins: () => req('GET', '/api/plugins'),
  reloadPlugin: (id: string) => req('POST', `/api/plugins/${encodeURIComponent(id)}/reload`),
  putPlugins: (plugins: any[]) => req('PUT', '/api/plugins', plugins),
  // 上传插件文件（multipart，不设 JSON Content-Type，浏览器自动带 boundary）
  uploadPlugin: async (file: File): Promise<{ plugins: any[] }> => {
    const fd = new FormData()
    fd.append('file', file)
    let res: Response
    try {
      res = await fetch('/api/plugins/upload', { method: 'POST', credentials: 'same-origin', body: fd })
    } catch (e: any) {
      throw new Error('网络错误：' + (e?.message || e))
    }
    return parseRes<{ plugins: any[] }>(res)
  },

  agents: (sessionId: string, scope: 'children' | 'descendants' = 'children') =>
    req('GET', `/api/agents/${encodeURIComponent(sessionId)}?scope=${scope}`),
  message: (toSessionId: string, text: string) => req('POST', '/api/message', { toSessionId, text }),
  link: () => req('GET', '/api/link'),
  usage: (projectId?: string) => req('GET', `/api/usage${projectId ? '?projectId=' + encodeURIComponent(projectId) : ''}`),
}
