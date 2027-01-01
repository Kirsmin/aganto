// 测试共享辅助：真实临时目录 + mock services
import * as fs from 'node:fs/promises'
import * as fss from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import type { ToolContext, FsJournalService, FileOpMeta, SubagentService, JobService, WriteEncoding } from './types.js'
import type { QuestionItem, TodoItem } from '@aganto/schema'

export const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)

const tmpDirs: string[] = []
afterEach(() => { for (const d of tmpDirs.splice(0)) { try { fss.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } } })

export async function makeTmpDir(prefix = 'aganto-tools-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

/** 简单原子写实现（temp + rename），返回 fake meta */
export function makeFsJournal(blobs: Map<string, string>): FsJournalService {
  const readPre = async (p: string): Promise<{ existed: boolean; pre: string | null }> => {
    try {
      const pre = await fs.readFile(p, 'utf8')
      return { existed: true, pre }
    } catch {
      return { existed: false, pre: null }
    }
  }
  const meta = (p: string, existed: boolean, pre: string | null, post: string | null): FileOpMeta => ({
    path: p,
    existed,
    preHash: pre == null ? null : sha(pre),
    postHash: post == null ? null : sha(post),
    preBlobRef: pre == null ? null : putBlob(blobs, pre),
  })
  return {
    async writeFile(p: string, content: string, opts?: { encoding?: WriteEncoding }): Promise<FileOpMeta> {
      const { existed, pre } = await readPre(p)
      await fs.mkdir(path.dirname(p), { recursive: true })
      const tmp = `${p}.tmp-${Math.random().toString(36).slice(2)}`
      const enc = opts?.encoding ?? 'utf8'
      const data = enc === 'utf16be' ? swapUtf16LeBe(Buffer.from(content, 'utf16le')) : enc === 'utf16le' ? Buffer.from(content, 'utf16le') : content
      await fs.writeFile(tmp, data)
      await fs.rename(tmp, p)
      return meta(p, existed, pre, content)
    },
    async deleteFile(p: string): Promise<FileOpMeta> {
      const { existed, pre } = await readPre(p)
      if (existed) await fs.unlink(p)
      return meta(p, existed, pre, null)
    },
    async moveFile(src: string, dst: string): Promise<FileOpMeta> {
      const { existed, pre } = await readPre(src)
      if (!existed) throw new Error(`源文件不存在：${src}`)
      await fs.mkdir(path.dirname(dst), { recursive: true })
      await fs.rename(src, dst)
      return meta(dst, existed, pre, pre)
    },
  }
}

export function swapUtf16LeBe(buf: Buffer): Buffer {
  const out = Buffer.from(buf)
  for (let i = 0; i + 1 < out.length; i += 2) {
    const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t
  }
  return out
}

export function putBlob(blobs: Map<string, string>, data: string | Uint8Array): string {
  // 字节内容以 base64 存入 stub（真实 Store 按原始字节 CAS）
  const s = typeof data === 'string' ? data : Buffer.from(data).toString('base64')
  const ref = `blob_${sha(s)}`
  blobs.set(ref, s)
  return ref
}

export interface StubState {
  blobs: Map<string, string>
  readSet: Set<string>
  jobs: Array<{ command: string; cwd: string; timeoutSec: number }>
  created: Array<{ description: string; prompt: string; name?: string; mode: string; background: boolean }>
  sent: Array<{ to: string; text: string }>
  agentRows: ReturnType<SubagentService['list']>
  inspectResult?: import('./types.js').AgentInspectResult
  settleResult: { stopReason: string; finalText: string }
  planRequests: string[]
  planDecision: { decision: 'approve' | 'reject'; feedback?: string }
  questionRequests: QuestionItem[][]
  questionDecision: { outcome: 'answered' | 'dismissed'; answers?: Record<string, string> }
  todos: TodoItem[]
}

export function makeCtx(cwd: string, overrides: Partial<ToolContext> = {}): { ctx: ToolContext; stub: StubState } {
  const stub: StubState = {
    blobs: new Map(),
    readSet: new Set(),
    jobs: [],
    created: [],
    sent: [],
    agentRows: [],
    settleResult: { stopReason: 'stop', finalText: 'child final text' },
    planRequests: [],
    planDecision: { decision: 'approve' },
    questionRequests: [],
    questionDecision: { outcome: 'dismissed' },
    todos: [],
  }
  const subagents: SubagentService = {
    async create(req) {
      stub.created.push(req)
      return { childId: `child_${stub.created.length}`, name: req.name ?? `agent-${stub.created.length}` }
    },
    async awaitSettled(_childId, _signal) {
      return stub.settleResult
    },
    async send(to, text) {
      stub.sent.push({ to, text })
      return { messageId: `msg_${stub.sent.length}` }
    },
    list(_scope) {
      return stub.agentRows
    },
    inspect(_agentKey, _limit) {
      if (stub.inspectResult) return stub.inspectResult
      const row = stub.agentRows[0]
      return {
        id: row?.id ?? 'child_1', name: row?.name ?? 'agent-1', label: row?.label ?? '', status: row?.status ?? 'idle', mode: row?.mode ?? 'spawn',
        finalText: stub.settleResult.finalText, recent: [], createdAt: 1, lastEventTs: 2,
        usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
      }
    },
    async wait(_agentKey, _timeoutMs, _sig) {
      return this.inspect!(_agentKey)
    },
    async interrupt(agentKey, _level, _message) {
      return { id: agentKey, name: agentKey, wasRunning: true }
    },
    retire(agentKey, _reason) {
      return { id: agentKey, name: agentKey }
    },
  }
  const jobs: JobService = {
    async start(command, jobCwd, timeoutSec) {
      stub.jobs.push({ command, cwd: jobCwd, timeoutSec })
      return { jobId: `job_${stub.jobs.length}`, preview: `(running) ${command}` }
    },
    output(jobId, offset = 0) {
      const i = Number(jobId.replace('job_', '')) - 1
      const j = stub.jobs[i]
      if (!j) throw new Error(`no such job ${jobId}`)
      return { output: `(stub output) ${j.command}`.slice(offset), total: `(stub output) ${j.command}`.length, done: true, exitCode: 0, command: j.command, nextOffset: `(stub output) ${j.command}`.length }
    },
    kill(jobId) {
      const i = Number(jobId.replace('job_', '')) - 1
      if (!stub.jobs[i]) throw new Error(`no such job ${jobId}`)
      return { ok: true, alreadyDone: true }
    },
    list() {
      return stub.jobs.map((j, i) => ({ jobId: `job_${i + 1}`, command: j.command, done: true, exitCode: 0 }))
    },
  }
  const ctx: ToolContext = {
    sessionId: 'sess_test',
    projectId: 'proj_test',
    cwd,
    workspaceRoot: cwd,
    signal: new AbortController().signal,
    deadlineMs: 120_000,
    services: {
      fs: makeFsJournal(stub.blobs),
      blobPut: async (data) => putBlob(stub.blobs, data),
      blobGet: async (ref) => {
        const d = stub.blobs.get(ref)
        if (d == null) throw new Error(`缓存内容不存在：${ref}`)
        return d
      },
      markRead: (p) => void stub.readSet.add(p),
      hasRead: (p) => stub.readSet.has(p),
      subagents,
      jobs,
      interaction: {
        async presentPlan(plan) {
          stub.planRequests.push(plan)
          return stub.planDecision
        },
        async askQuestion(questions) {
          stub.questionRequests.push(questions)
          return stub.questionDecision
        },
        async requestPermission(mode) {
          return { decision: 'approve', mode, scope: 'temporary' as const }
        },
      },
      getTodos: () => stub.todos,
    },
    ...overrides,
  }
  return { ctx, stub }
}

export function gitSync(args: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return {
    exitCode: p.exitCode,
    stdout: (p.stdout as Buffer).toString(),
    stderr: (p.stderr as Buffer).toString(),
  }
}

export async function initGitRepo(dir: string): Promise<void> {
  gitSync(['init', '-b', 'main'], dir)
  gitSync(['config', 'user.email', 'test@aganto.local'], dir)
  gitSync(['config', 'user.name', 'Aganto Test'], dir)
}
