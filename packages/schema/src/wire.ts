import { z } from 'zod'
import { Event, QueueItem, UserAttachment } from './events.js'
import { ThinkingLevel } from './config.js'

// ---------- WebSocket 协议 ----------
// client → server
export const WsClient = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), cursor: z.number(), sessionIds: z.array(z.string()) }),
  z.object({ type: z.literal('ping') }),
])
export type WsClient = z.infer<typeof WsClient>

// server → client
export const WsServer = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), time: z.number() }),
  z.object({ type: z.literal('events'), events: z.array(Event) }),
  z.object({
    type: z.literal('delta'), sessionId: z.string(), runId: z.string(),
    kind: z.enum(['text', 'reasoning', 'tool-args']), callId: z.string().optional(), text: z.string(),
  }),
  z.object({
    type: z.literal('run'), sessionId: z.string(), runId: z.string().nullable(),
    status: z.enum(['running', 'idle', 'waiting-approval']),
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
  z.object({ type: z.literal('permission'), projectId: z.string(), mode: z.enum(['manual', 'auto', 'full']) }),
  z.object({ type: z.literal('approval-grace'), sessionId: z.string(), approvalId: z.string(), graceUntil: z.number() }),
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
  remember: z.boolean().optional(), // 写入项目审批记忆
  sessionRemember: z.boolean().optional(), // 本次会话内始终同意同类操作
  feedback: z.string().max(4000).optional(),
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