import { z } from 'zod'

export const SCHEMA_VERSION = 1

// ---------- 共享子结构 ----------
// Undo 机制已整体移除：PlanItem/tool.started 以 readonly/destructive 表达审批语义。
// 旧事件中的 undo 字段由 zod 剥离（非 strict），保证历史日志可读。

export const Usage = z.object({
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
  cacheHitTokens: z.number().optional(),
  cacheMissTokens: z.number().optional(),
})
export type Usage = z.infer<typeof Usage>

export const ToolIntent = z.object({
  kind: z.string(), // write-file | delete-file | move-file | bash | git | network | none
  resourceKeys: z.array(z.string()),
  summary: z.string(),
})
export type ToolIntent = z.infer<typeof ToolIntent>

export const PlanItem = z.object({
  callId: z.string(),
  tool: z.string(),
  argv: z.any(),
  resourceKeys: z.array(z.string()),
  readonly: z.boolean().default(false),
  destructive: z.boolean().default(false), // 不可逆（删除/git restore/未声明插件写操作）
  intent: ToolIntent,
  preview: z.string().optional(), // diff 预览（journal pre/post 副产品）
})
export type PlanItem = z.infer<typeof PlanItem>

export const PermissionMode = z.enum(['manual', 'auto', 'full'])
export type PermissionMode = z.infer<typeof PermissionMode>

export const StopReason = z.enum(['stop', 'aborted', 'error', 'interrupted', 'length', 'tool_calls'])
export type StopReason = z.infer<typeof StopReason>

export const ToolOutcome = z.enum(['ok', 'error', 'aborted', 'indeterminate'])
export type ToolOutcome = z.infer<typeof ToolOutcome>

// 图片结果：字节走 blob CAS，事件里只存引用与元信息
export const ToolImageResult = z.object({
  kind: z.literal('image'),
  blobRef: z.string(),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  size: z.number(),
  path: z.string().optional(),
})
export type ToolImageResult = z.infer<typeof ToolImageResult>

// 内联结果 / blob 引用（截断文本）/ 图片
export const ToolResult = z.union([
  z.string(),
  z.object({ blobRef: z.string(), size: z.number(), preview: z.string(), truncated: z.literal(true) }),
  ToolImageResult,
])
export type ToolResult = z.infer<typeof ToolResult>

export function isImageResult(r: unknown): r is ToolImageResult {
  return !!r && typeof r === 'object' && (r as any).kind === 'image' && typeof (r as any).blobRef === 'string'
}

// 用户消息附件：字节走 blob CAS；图片进入多模态输入，文档抽取文本随消息进入上下文
export const UserAttachment = z.object({
  blobRef: z.string(),
  name: z.string(),
  mediaType: z.string(),
  size: z.number(),
  kind: z.enum(['image', 'document']),
  text: z.string().optional(), // 文档文本抽取（有上限）；图片无
})
export type UserAttachment = z.infer<typeof UserAttachment>

// ---------- 事件 payload ----------
const P = {
  'user.msg': z.object({
    text: z.string(),
    source: z.enum(['user', 'agent-message', 'subagent-settled']),
    from: z.string().optional(),
    attachments: z.array(UserAttachment).optional(),
  }),
  'run.started': z.object({ profileId: z.string(), model: z.string(), providerId: z.string() }),
  'run.finished': z.object({ stopReason: StopReason, finalText: z.string().optional(), error: z.string().optional() }),
  'llm.request': z.object({ ctxHash: z.string(), model: z.string(), raw: z.any() }),
  'llm.response': z.object({ raw: z.any(), usage: Usage, stopReason: StopReason }),
  'ctx.edit': z.object({
    op: z.enum(['remove', 'insert', 'truncate', 'reorder']),
    anchorSeq: z.number(),
    position: z.enum(['before', 'after']).optional(),
    inclusive: z.boolean().optional(), // truncate：是否保留锚点消息本身
    message: z.any().optional(),
    order: z.array(z.number()).optional(),
  }),
  // 摘要式上下文压缩：把 [fromSeq,toSeq] 范围内的消息折叠为一条摘要（可回放）
  'ctx.compact': z.object({
    summary: z.string(),
    fromSeq: z.number(),
    toSeq: z.number(),
    model: z.string(),
    usage: Usage.default({}),
    trigger: z.enum(['auto', 'manual']).default('manual'),
  }),
  'plan.proposed': z.object({ planId: z.string(), items: z.array(PlanItem) }),
  'approval.requested': z.object({
    approvalId: z.string(), planId: z.string(), reasons: z.array(z.string()),
    callIds: z.array(z.string()).optional(), // 仅被阻塞子集需要审批；缺省 = 全部（旧事件）
  }),
  'approval.decided': z.object({
    approvalId: z.string(),
    decision: z.enum(['approve', 'reject']),
    modifiedPlan: z.array(PlanItem).optional(),
    by: z.enum(['user', 'reviewer', 'memory', 'timeout']),
  }),
  'approval.reviewer_failed': z.object({ approvalId: z.string(), error: z.string() }),
  'permission.change': z.object({ from: PermissionMode, to: PermissionMode, by: z.literal('user') }),
  'tool.started': z.object({
    callId: z.string(), tool: z.string(), toolVersion: z.string(),
    argv: z.any(), resourceKeys: z.array(z.string()),
    readonly: z.boolean().default(false),
    destructive: z.boolean().default(false),
    intent: ToolIntent,
  }),
  'tool.finished': z.object({
    callId: z.string(), outcome: ToolOutcome,
    result: ToolResult.optional(), error: z.string().optional(), durationMs: z.number().optional(),
  }),
  // legacy：Undo 机制已移除，仅保留 schema 以读取历史日志
  'undo.started': z.object({ undoId: z.string(), callIds: z.array(z.string()) }),
  'undo.finished': z.object({
    undoId: z.string(),
    results: z.array(z.object({
      callId: z.string(),
      status: z.enum(['restored', 'compensated', 'skipped', 'conflict', 'stale', 'irreversible', 'external']),
      detail: z.string().optional(),
    })),
  }),
  'subagent/catalog': z.object({
    childId: z.string(), mode: z.enum(['fork', 'spawn']), name: z.string(), label: z.string(),
    isolation: z.enum(['shared', 'worktree']).optional(),
    cwd: z.string().optional(),
    worktree: z.object({ path: z.string(), branch: z.string(), repoRoot: z.string() }).optional(),
  }),
  'subagent/retired': z.object({ childId: z.string(), reason: z.string() }),
  'subagent/descriptor': z.object({ childId: z.string(), descriptor: z.any() }),
  'message.accepted': z.object({ messageId: z.string(), from: z.string(), to: z.string(), text: z.string() }),
  'run.pause': z.object({ reason: z.string() }),
  'run.resume': z.object({}),
  'plugin.crash': z.object({ pluginId: z.string(), error: z.string(), restarts: z.number() }),
  'session.fork': z.object({
    fromSeq: z.number(), newBranchId: z.string(), fromSessionId: z.string(),
    isolation: z.enum(['shared', 'worktree']).optional(),
    worktreePath: z.string().optional(),
    worktreeBranch: z.string().optional(),
  }),
} as const

export type EventType = keyof typeof P

const envelope = {
  seq: z.number(),
  ts: z.number(),
  projectId: z.string(),
  sessionId: z.string(),
  runId: z.string().nullable(),
  branchId: z.string(),
  schemaVersion: z.number(),
  causationId: z.string().optional(),
}

export const Event = z.discriminatedUnion(
  't',
  (Object.keys(P) as EventType[]).map((t) =>
    z.object({ t: z.literal(t), ...envelope, payload: P[t] }),
  ) as any,
)
export type Event = {
  [K in EventType]: { t: K; payload: z.infer<(typeof P)[K]> } & z.infer<z.ZodObject<typeof envelope>>
}[EventType]

// 提交用：无 seq/ts/schemaVersion（store 分配）
export type NewEvent = {
  [K in EventType]: {
    t: K
    projectId: string
    sessionId: string
    runId?: string | null
    branchId?: string
    causationId?: string
    payload: z.infer<(typeof P)[K]>
  }
}[EventType]

export const EventSchemas = P
export { envelope as EventEnvelope }

// ---------- Journal ----------
// journal 保留：diff 展示 + 崩溃对账（Undo 已移除，不再用于回滚）
export const JournalEntry = z.object({
  callId: z.string(),
  txId: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  kind: z.enum(['intent', 'result']),
  path: z.string(),
  resourceKey: z.string(),
  preHash: z.string().nullable().optional(),
  postHash: z.string().nullable().optional(),
  preBlobRef: z.string().nullable().optional(),
  postBlobRef: z.string().nullable().optional(),
  existed: z.boolean().optional(),
  mode: z.number().optional(),
  uid: z.number().optional(),
  mtime: z.number().optional(),
  inode: z.number().optional(),
  ts: z.number().optional(),
})
export type JournalEntry = z.infer<typeof JournalEntry>

// ---------- Session / Project ----------
export const SessionWorktree = z.object({
  path: z.string(),
  branch: z.string(),
  repoRoot: z.string(),
})
export type SessionWorktree = z.infer<typeof SessionWorktree>

export const SessionHeader = z.object({
  id: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  parentSession: z.string().nullable(),
  origin: z.enum(['user', 'fork', 'spawn']).nullable(),
  delegationDepth: z.number(),
  isSeeded: z.boolean(),
  profileId: z.string(),
  name: z.string(), // 全名（根会话可为空串 = 尚未生成标题）/ 子会话 a/b
  branchId: z.string(),
  createdAt: z.number(),
  retiredAt: z.number().nullable().optional(),
  // 文件隔离：worktree 子代理/分叉使用独立 worktree 目录与 aganto/<sessionId> 分支
  isolation: z.enum(['shared', 'worktree']).optional(),
  worktree: SessionWorktree.optional(),
})
export type SessionHeader = z.infer<typeof SessionHeader>

/** 空标题 / 历史默认占位名（lead、session-N）都视为「尚未生成标题」 */
export function isUntitledSessionName(name: string | null | undefined): boolean {
  const n = String(name ?? '').trim()
  return !n || n === 'lead' || /^session-\d+$/.test(n)
}

export const Project = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  permission: PermissionMode.default('auto'),
  createdAt: z.number(),
})
export type Project = z.infer<typeof Project>

export const QueueItem = z.object({
  id: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  text: z.string(),
  mode: z.enum(['queue', 'insert', 'abort-insert']),
  createdAt: z.number(),
  attachments: z.array(UserAttachment).optional(),
  providerIdOverride: z.string().optional(),
})
export type QueueItem = z.infer<typeof QueueItem>