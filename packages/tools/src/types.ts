// Aganto 工具契约类型（docs/CONTRACT.md 第 1 节）
// 共享类型从 @aganto/schema 导入，禁止手写重复类型。
// 以 readonly/destructive 表达审批语义；文件回滚由 host checkpoint/undo 基于 journal 提供。
import type { ToolIntent, ToolImageResult, QuestionItem, TodoItem, PermissionMode } from '@aganto/schema'

export type SystemdScope = 'user' | 'system'
export interface BashSandboxSpec {
  mode: 'readonly' | 'workspace'
  /** readonly：额外确保只读可见的根；workspace：允许读写的根（通常为 workspaceRoots） */
  roots: string[]
}
import type { ZodType } from 'zod'

export type { ToolIntent }

export interface ToolResultValue {
  content: string | { blobRef: string; size: number; preview: string; truncated: true } | ToolImageResult
  isError?: boolean
  /** TodoWrite 成功后算出的完整最新任务列表，由 host 写入 tool.finished 事件 */
  todos?: TodoItem[]
}

export interface FileOpMeta {
  path: string
  existed: boolean
  preHash: string | null
  postHash: string | null
  preBlobRef: string | null
  mode?: number
  uid?: number
  mtime?: number
  inode?: number
}

export type WriteEncoding = 'utf8' | 'utf16le' | 'utf16be'

export interface FsJournalService {
  // 原子写：读前像 hash → 同目录 temp → fsync → chmod → rename → fsync 目录
  writeFile(path: string, content: string, opts?: { encoding?: WriteEncoding }): Promise<FileOpMeta>
  deleteFile(path: string): Promise<FileOpMeta> // 前像落 blob（diff/对账用）
  moveFile(src: string, dst: string): Promise<FileOpMeta>
}

export interface AgentListRow {
  id: string
  name: string
  label: string
  status: 'running' | 'waiting-approval' | 'idle' | 'retired'
  mode: string
  model?: string
  providerId?: string
  lastActivity?: string
  pendingApprovals?: number
  stopReason?: string
  depth?: number
  cwd?: string
  isolation?: string
}

export interface AgentInspectResult extends AgentListRow {
  finalText: string
  error?: string
  recent: string[]
  usage: { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }
  createdAt: number
  lastEventTs: number
  worktreePath?: string
  worktreeBranch?: string
  waitTimedOut?: boolean
}

export interface SubagentService {
  create(req: {
    description: string
    prompt: string
    name?: string
    mode: 'fork' | 'spawn'
    background: boolean
    profileId?: string
    providerId?: string
    model?: string
    cwd?: string
    isolation?: 'shared' | 'worktree'
  }): Promise<{
    childId: string; name: string
    isolation?: 'shared' | 'worktree'
    cwd?: string
    worktree?: { path: string; branch: string; repoRoot: string }
  }>
  awaitSettled(childId: string, signal: AbortSignal): Promise<{ stopReason: string; finalText: string }>
  send(toNameOrId: string, text: string): Promise<{ messageId: string }> // 相对当前 session 解析相邻血缘
  list(scope: 'children' | 'descendants'): AgentListRow[]
  inspect?(agentKey: string, limit?: number): AgentInspectResult
  wait?(agentKey: string, timeoutMs: number, signal: AbortSignal): Promise<AgentInspectResult>
  interrupt?(agentKey: string, level: 'soft' | 'hard', message?: string): Promise<{ id: string; name: string; wasRunning: boolean }>
  retire?(agentKey: string, reason?: string): { id: string; name: string; alreadyRetired?: boolean }
}

export interface JobInfo { jobId: string; command: string; done: boolean; exitCode: number | null }

export interface JobService {
  start(command: string, cwd: string, timeoutSec: number, opts?: { sandbox?: BashSandboxSpec; sudoPassword?: string; sudoBinary?: string }): Promise<{ jobId: string; preview: string }>
  output(jobId: string, offset?: number): { output: string; total: number; done: boolean; exitCode: number | null; command: string; nextOffset: number; droppedChars?: number }
  kill(jobId: string): { ok: boolean; alreadyDone: boolean }
  list(): JobInfo[]
}

export interface InteractionService {
  presentPlan(plan: string, signal: AbortSignal): Promise<{ decision: 'approve' | 'reject'; feedback?: string }>
  askQuestion(questions: QuestionItem[], signal: AbortSignal): Promise<{ outcome: 'answered' | 'dismissed'; answers?: Record<string, string> }>
  requestPermission(mode: PermissionMode, reason: string, signal: AbortSignal): Promise<{ decision: 'approve' | 'reject'; mode?: PermissionMode; scope?: 'temporary' | 'permanent'; feedback?: string }>
}

export interface ToolContext {
  sessionId: string
  callId?: string
  projectId: string
  cwd: string // session 工作目录（绝对）
  workspaceRoot: string // project 根（绝对）
  signal: AbortSignal
  deadlineMs: number // 默认 120_000
  /** 当前会话实际可用工具名，用于工具错误/续读提示不引导不存在的工具 */
  enabledTools?: string[]
  /** Bash 非 sudo 命令的文件系统隔离要求（只读 / 工作区可写根） */
  bashSandbox?: BashSandboxSpec
  /** 一次性内存 sudo 密码（仅限 Host 已通过密码验证并显式批准后注入；绝不序列化或持久化） */
  sudoPassword?: string
  /** Host 解析的可信 sudo 绝对路径（不接受模型参数覆盖） */
  sudoBinary?: string
  services: {
    fs: FsJournalService
    blobPut(data: string | Uint8Array): Promise<string>
    blobGet(ref: string): Promise<string>
    markRead(filePath: string, hash?: string): void // Read 成功后调用（可记录内容 hash）
    hasRead(filePath: string, hash?: string): boolean // Edit 前检查（session 内；带 hash 时校验文件未被外部改动）
    subagents: SubagentService
    jobs: JobService
    interaction: InteractionService
    /** 读取当前会话已提交投影中的任务列表（供 TodoWrite 增量操作） */
    getTodos?: () => TodoItem[]
  }
}

export interface ToolDef {
  name: string
  description: string // 给模型看的英文描述
  params: ZodType // 从 @aganto/schema ToolParams 取
  version: string
  readonly: boolean // 静态只读（免审 + 可并行）
  readonlyFor?(argv: any, ctx: ToolContext): boolean // 按参数判定的只读（如 git status）
  destructiveFor?(argv: any, ctx: ToolContext): boolean // 不可逆操作（auto 档人审）
  resourceKeys(argv: any, ctx: ToolContext): string[] // 绝对路径；无法静态分析时 best-effort
  intentFor(argv: any, ctx: ToolContext): ToolIntent
  execute(argv: any, ctx: ToolContext): Promise<ToolResultValue>
}