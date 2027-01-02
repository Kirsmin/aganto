import { z } from 'zod'
import { Event, QueueItem, UserAttachment, PlanItem } from './events.js'
import { ThinkingLevel, PermissionMode, ReviewMode } from './config.js'
import { ApprovalInsightSchema } from './errors.js'

// ---------- WebSocket 协议 ----------
// client → server
export const WsClient = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), cursor: z.number(), sessionIds: z.array(z.string()) }),
  z.object({ type: z.literal('ping') }),
])
export type WsClient = z.infer<typeof WsClient>

export const PendingApprovalWire = z.object({
  approvalId: z.string(),
  planId: z.string(),
  sessionId: z.string(),
  projectId: z.string(),
  sessionLabel: z.string().optional(),
  kind: z.enum(['tool', 'sudo', 'escalate']).default('tool'),
  targetMode: PermissionMode.optional(),
  reasons: z.array(z.string()),
  items: z.array(PlanItem),
  seq: z.number(),
  insight: ApprovalInsightSchema.optional(),
})
export type PendingApprovalWire = z.infer<typeof PendingApprovalWire>

// server → client
export const WsServer = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), time: z.number() }),
  z.object({ type: z.literal('events'), events: z.array(Event) }),
  z.object({
    type: z.literal('delta'), sessionId: z.string(), runId: z.string(),
    kind: z.enum(['text', 'reasoning', 'tool-args']), callId: z.string().optional(), text: z.string(),
    toolIndex: z.number().int().nonnegative().optional(), // 本次 LLM 响应内工具槽位序号（0 起，密集稳定）
    toolName: z.string().optional(), // 当前已累积的函数名（工具名到达/变化时即时下发，参数片亦携带便于断线自愈）
  }),
  z.object({
    type: z.literal('run'), sessionId: z.string(), runId: z.string().nullable(),
    status: z.enum(['running', 'idle', 'waiting-approval']),
    planModeLocked: z.boolean().optional(),
    permission: PermissionMode.optional(),
    permissionTemporary: z.boolean().optional(),
  }),
  // LLM 请求失败重试的可视化（瞬态，不落事件日志）
  z.object({
    type: z.literal('llm-retry'), sessionId: z.string(), runId: z.string(),
    attempt: z.number(), maxAttempts: z.number(), delayMs: z.number(), error: z.string(),
  }),
  z.object({ type: z.literal('queue'), projectId: z.string(), items: z.array(QueueItem) }),
  // 会话元信息更新（自动生成标题 / 改名 / 归档恢复 / 删除）
  z.object({
    type: z.literal('session'), sessionId: z.string(),
    name: z.string().optional(), retiredAt: z.number().nullable().optional(), deleted: z.boolean().optional(),
    profileId: z.string().optional(), cwd: z.string().optional(),
    modelProviderId: z.string().optional(), modelName: z.string().optional(),
  }),
  z.object({ type: z.literal('permission'), projectId: z.string(), mode: PermissionMode }),
  z.object({
    type: z.literal('session-permission'), sessionId: z.string(), rootSessionId: z.string(),
    mode: PermissionMode, temporary: z.boolean(),
  }),
  z.object({ type: z.literal('approval-review'), mode: ReviewMode }),
  z.object({ type: z.literal('pending-approvals'), items: z.array(PendingApprovalWire) }),
  z.object({ type: z.literal('revoked') }),
  z.object({ type: z.literal('pong') }),
])
export type WsServer = z.infer<typeof WsServer>

// ---------- HTTP API 摘要（详见 docs/CONTRACT.md） ----------
export const RunRequest = z.object({
  sessionId: z.string(),
  text: z.string(),
  mode: z.enum(['queue', 'insert', 'abort-insert']).default('queue'),
  providerIdOverride: z.string().optional(),
  model: z.string().optional(),
  thinking: ThinkingLevel.optional(),
  attachments: z.array(UserAttachment).max(20).optional(),
  contextRefs: z.array(z.string().min(1).max(1024)).max(20).optional(),
})
export const InterruptRequest = z.object({
  sessionId: z.string(),
  level: z.enum(['soft', 'hard']),
  text: z.string().optional(),
  providerIdOverride: z.string().optional(),
  model: z.string().optional(),
  thinking: ThinkingLevel.optional(),
})
// 用户 API 不接受 modifiedPlan：修改计划只允许来自审核模型，且必须由 Host 重算资源键并重新过门。
// （未知字段被 zod 剥离；即便客户端伪造 modifiedPlan 也不会改变待执行计划。）
export const ApprovalDecision = z.object({
  approvalId: z.string(),
  decision: z.enum(['approve', 'reject']),
  remember: z.boolean().optional(), // 写入项目审批记忆（sudo/提权强制忽略）
  sessionRemember: z.boolean().optional(), // 本次会话内始终同意同类操作（sudo/提权强制忽略）
  feedback: z.string().max(4000).optional(),
  password: z.string().min(1).max(1024).optional(), // 仅 sudo 审批内存使用，绝不落事件/日志
  scope: z.enum(['temporary', 'permanent']).optional(), // 仅提权审批使用
  targetMode: PermissionMode.optional(), // 仅提权审批：用户可在弹窗调整后选中的目标模式
})
export const PlanModeRequest = z.object({ enabled: z.boolean() })
export const PlanDecision = z.object({
  planId: z.string(),
  decision: z.enum(['approve', 'reject']),
  feedback: z.string().max(4000).optional(),
})
export const QuestionDecision = z.object({
  questionId: z.string(),
  outcome: z.enum(['answered', 'dismissed']),
  answers: z.record(z.string(), z.string()).optional(),
})
export const CtxEditRequest = z.object({
  sessionId: z.string(),
  op: z.enum(['remove', 'insert', 'truncate', 'reorder']),
  anchorSeq: z.number(),
  position: z.enum(['before', 'after']).optional(),
  inclusive: z.boolean().optional(),
  message: z.any().optional(),
  order: z.array(z.number()).optional(),
})