// Aganto 工具契约类型（docs/CONTRACT.md 第 1 节）
// 共享类型从 @aganto/schema 导入，禁止手写重复类型。
// Undo 机制已移除：以 readonly/destructive 表达审批语义。
import type { ToolIntent, ToolImageResult } from '@aganto/schema'
import type { ZodType } from 'zod'

export type { ToolIntent }

export interface ToolResultValue {
  content: string | { blobRef: string; size: number; preview: string; truncated: true } | ToolImageResult
  isError?: boolean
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

export interface FsJournalService {
  // 原子写：读前像 hash → 同目录 temp → fsync → chmod → rename → fsync 目录
  writeFile(path: string, content: string): Promise<FileOpMeta>
  deleteFile(path: string): Promise<FileOpMeta> // 前像落 blob（diff/对账用）
  moveFile(src: string, dst: string): Promise<FileOpMeta>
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
  list(scope: 'children' | 'descendants'): Array<{
    id: string
    name: string
    label: string
    status: 'running' | 'idle' | 'retired'
    mode: string
  }>
}

export interface JobInfo { jobId: string; command: string; done: boolean; exitCode: number | null }

export interface JobService {
  start(command: string, cwd: string, timeoutSec: number, sandbox?: boolean): Promise<{ jobId: string; preview: string }>
  output(jobId: string, offset?: number): { output: string; total: number; done: boolean; exitCode: number | null; command: string; nextOffset: number; droppedChars?: number }
  kill(jobId: string): { ok: boolean; alreadyDone: boolean }
  list(): JobInfo[]
}

export interface ToolContext {
  sessionId: string
  projectId: string
  cwd: string // session 工作目录（绝对）
  workspaceRoot: string // project 根（绝对）
  signal: AbortSignal
  deadlineMs: number // 默认 120_000
  /** 在 OS 沙箱中执行（auto 档免审 Bash）；缺省 false */
  sandbox?: boolean
  services: {
    fs: FsJournalService
    blobPut(data: string | Uint8Array): Promise<string>
    blobGet(ref: string): Promise<string>
    markRead(filePath: string, hash?: string): void // Read 成功后调用（可记录内容 hash）
    hasRead(filePath: string, hash?: string): boolean // Edit 前检查（session 内；带 hash 时校验文件未被外部改动）
    subagents: SubagentService
    jobs: JobService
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