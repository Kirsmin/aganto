import { z } from 'zod'
import { Event, QueueItem } from './events.js'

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
    status: z.enum(['running', 'idle', 'waiting-approval', 'paused']),
  }),
  z.object({ type: z.literal('queue'), projectId: z.string(), items: z.array(QueueItem) }),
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
})
export const InterruptRequest = z.object({
  sessionId: z.string(),
  level: z.enum(['soft', 'hard', 'rewind']),
  text: z.string().optional(),
})
export const ApprovalDecision = z.object({
  approvalId: z.string(),
  decision: z.enum(['approve', 'reject']),
  modifiedPlan: z.array(z.any()).optional(),
  remember: z.boolean().optional(), // 写入审批记忆
})
export const UndoRequest = z.object({
  sessionId: z.string(),
  callIds: z.array(z.string()).optional(),
  lastN: z.number().optional(),
  confirmCompensate: z.boolean().optional(),
})
export const CtxEditRequest = z.object({
  sessionId: z.string(),
  op: z.enum(['remove', 'insert', 'truncate', 'reorder']),
  anchorSeq: z.number(),
  position: z.enum(['before', 'after']).optional(),
  message: z.any().optional(),
  order: z.array(z.number()).optional(),
})
