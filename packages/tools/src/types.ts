// Aganto 工具插件契约类型（docs/CONTRACT.md 第 1 节，逐字实现）
// 共享类型从 @aganto/schema 导入，禁止手写重复类型。
import type { UndoCapability, ToolIntent } from '@aganto/schema'
import type { ZodType } from 'zod'

export type { UndoCapability, ToolIntent }

export interface ToolResultValue {
  content: string | { blobRef: string; size: number; preview: string; truncated: true }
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
  deleteFile(path: string): Promise<FileOpMeta> // 前像落 blob
  moveFile(src: string, dst: string): Promise<FileOpMeta>
}

export interface SubagentService {
  create(req: {
    description: string
    prompt: string
    name?: string
    mode: 'fork' | 'spawn'
    background: boolean
  }): Promise<{ childId: string; name: string }>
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

export interface JobService {
  start(command: string, cwd: string, timeoutSec: number): Promise<{ jobId: string; preview: string }>
}

export interface ToolContext {
  sessionId: string
  projectId: string
  cwd: string // session 工作目录（绝对）
  workspaceRoot: string // project 根（绝对）
  signal: AbortSignal
  deadlineMs: number // 默认 120_000
  services: {
    fs: FsJournalService
    blobPut(data: string): Promise<string>
    blobGet(ref: string): Promise<string>
    markRead(filePath: string): void // Read 成功后调用
    hasRead(filePath: string): boolean // Edit 前检查（session 内）
    subagents: SubagentService
    jobs: JobService
  }
}

export interface ToolDef {
  name: string
  description: string // 给模型看的英文描述
  params: ZodType // 从 @aganto/schema ToolParams 取
  version: string // '1'
  readonly: boolean // 只读免审
  resourceKeys(argv: any, ctx: ToolContext): string[] // 绝对路径；Bash → ['unknown']
  undoFor(argv: any, ctx: ToolContext): UndoCapability | Promise<UndoCapability>
  intentFor(argv: any, ctx: ToolContext): ToolIntent
  execute(argv: any, ctx: ToolContext): Promise<ToolResultValue>
}
