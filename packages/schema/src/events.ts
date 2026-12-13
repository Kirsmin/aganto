import { z } from 'zod'

export const SCHEMA_VERSION = 1

// ---------- 共享子结构 ----------
export const UndoCapability = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('restore'),
    fidelity: z.literal('exact'),
    validUntil: z.union([z.literal('next-write'), z.number()]).optional(),
  }),
  z.object({ kind: z.literal('compensate'), fidelity: z.literal('semantic'), requiresConfirm: z.literal(true) }),
  z.object({ kind: z.literal('none'), reason: z.string() }),
])
export type UndoCapability = z.infer<typeof UndoCapability>

export const Usage = z.object({
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
  cacheHitTokens: z.number().optional(),
  cacheMissTokens: z.number().optional(),
  cost: z.number().optional(),
})
export type Usage = z.infer<typeof Usage>

export const ToolIntent = z.object({
  kind: z.string(), // write-file | delete-file | move-file | bash | git | none
  resourceKeys: z.array(z.string()),
  summary: z.string(),
})
export type ToolIntent = z.infer<typeof ToolIntent>

export const PlanItem = z.object({
  callId: z.string(),
  tool: z.string(),
  argv: z.any(),
  resourceKeys: z.array(z.string()),
  undo: UndoCapability,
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

// 内联结果或 blob 引用
export const ToolResult = z.union([
  z.string(),
  z.object({ blobRef: z.string(), size: z.number(), preview: z.string(), truncated: z.literal(true) }),
])
export type ToolResult = z.infer<typeof ToolResult>

// ---------- 事件 payload ----------
const P = {
  'user.msg': z.object({
    text: z.string(),
    source: z.enum(['user', 'agent-message', 'subagent-settled']),
    from: z.string().optional(),
  }),
  'run.started': z.object({ profileId: z.string(), model: z.string(), providerId: z.string() }),
  'run.finished': z.object({ stopReason: StopReason, finalText: z.string().optional(), error: z.string().optional() }),
  'llm.request': z.object({ ctxHash: z.string(), model: z.string(), raw: z.any() }),
  'llm.response': z.object({ raw: z.any(), usage: Usage, stopReason: StopReason }),
  'ctx.edit': z.object({
    op: z.enum(['remove', 'insert', 'truncate', 'reorder']),
    anchorSeq: z.number(),
    position: z.enum(['before', 'after']).optional(),
    message: z.any().optional(),
    order: z.array(z.number()).optional(),
  }),
  'plan.proposed': z.object({ planId: z.string(), items: z.array(PlanItem) }),
  'approval.requested': z.object({ approvalId: z.string(), planId: z.string(), reasons: z.array(z.string()) }),
  'approval.decided': z.object({
    approvalId: z.string(),
    decision: z.enum(['approve', 'reject']),
    modifiedPlan: z.array(PlanItem).optional(),
    by: z.enum(['user', 'reviewer', 'memory', 'timeout']),
  }),
  'permission.change': z.object({ from: PermissionMode, to: PermissionMode, by: z.literal('user') }),
  'tool.started': z.object({
    callId: z.string(), tool: z.string(), toolVersion: z.string(),
    argv: z.any(), resourceKeys: z.array(z.string()), undo: UndoCapability, intent: ToolIntent,
  }),
  'tool.finished': z.object({
    callId: z.string(), outcome: ToolOutcome,
    result: ToolResult.optional(), error: z.string().optional(), durationMs: z.number().optional(),
  }),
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
  }),
  'subagent/retired': z.object({ childId: z.string(), reason: z.string() }),
  'subagent/descriptor': z.object({ childId: z.string(), descriptor: z.any() }),
  'message.accepted': z.object({ messageId: z.string(), from: z.string(), to: z.string(), text: z.string() }),
  'run.pause': z.object({ reason: z.string() }),
  'run.resume': z.object({}),
  'plugin.crash': z.object({ pluginId: z.string(), error: z.string(), restarts: z.number() }),
  'session.fork': z.object({ fromSeq: z.number(), newBranchId: z.string(), fromSessionId: z.string() }),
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
export const SessionHeader = z.object({
  id: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  parentSession: z.string().nullable(),
  origin: z.enum(['user', 'fork', 'spawn']).nullable(),
  delegationDepth: z.number(),
  isSeeded: z.boolean(),
  profileId: z.string(),
  name: z.string(), // 全名 lead / reviewer/checker
  branchId: z.string(),
  createdAt: z.number(),
  retiredAt: z.number().nullable().optional(),
})
export type SessionHeader = z.infer<typeof SessionHeader>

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
})
export type QueueItem = z.infer<typeof QueueItem>
