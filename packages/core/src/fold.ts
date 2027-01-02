import {
  normalizeTodoItems,
  type Event, type PlanItem, type PermissionMode, type Usage, type ToolResult, type ToolIntent, type QuestionItem, type TodoItem, type ApprovalInsight,
} from '@aganto/schema'

export interface ToolCallView {
  callId: string
  tool: string
  toolVersion: string
  argv: any
  resourceKeys: string[]
  readonly: boolean
  destructive: boolean
  intent: ToolIntent
  startedSeq: number
  finishedSeq?: number
  outcome?: 'ok' | 'error' | 'aborted' | 'indeterminate'
  result?: ToolResult
  error?: string
  durationMs?: number
}

export interface StepView {
  requestSeq: number
  responseSeq?: number
  model: string
  ctxHash: string
  usage?: Usage
  stopReason?: string
  callIds: string[]
}

export interface RunView {
  runId: string
  userSeq?: number
  startedSeq: number
  finishedSeq?: number
  stopReason?: string
  finalText?: string
  error?: string
  steps: StepView[]
}

export interface AgentRow {
  childId: string
  name: string
  label: string
  mode: 'fork' | 'spawn'
  retired?: string
}

export interface PendingApproval {
  approvalId: string
  planId: string
  items: PlanItem[]
  reasons: string[]
  seq: number
  kind: 'tool' | 'sudo' | 'escalate'
  targetMode?: PermissionMode
  insight?: ApprovalInsight
}

export interface InboxItem { messageId: string; from: string; text: string; seq: number }

export interface PendingPlanView { planId: string; callId: string; plan: string; seq: number }
export interface PendingQuestionView { questionId: string; callId: string; questions: QuestionItem[]; seq: number }

export interface SessionProjection {
  events: Event[]
  runs: RunView[]
  steps: StepView[]
  toolCalls: Map<string, ToolCallView>
  todos: TodoItem[]
  agents: Map<string, AgentRow>
  plans: Map<string, PlanItem[]>
  pendingApprovals: PendingApproval[]
  planMode: boolean
  pendingPlan: PendingPlanView | null
  pendingQuestion: PendingQuestionView | null
  permission: PermissionMode | null
  inboxPending: InboxItem[]
  ctxEdits: Extract<Event, { t: 'ctx.edit' }>[]
  compactions: Extract<Event, { t: 'ctx.compact' }>[]
  lastCompletedRunSeq: number // 种子截断点：最后一个已完成 Run 的 run.finished seq
  reads: Set<string>          // Edit 前置 Read 记录（崩溃恢复可重建）
  usage: { inputTokens: number; outputTokens: number; cacheHitTokens: number; cacheMissTokens: number }
  paused: boolean
  forks: { fromSeq: number; newBranchId: string; fromSessionId: string; seq: number }[]
}

export function emptyProjection(): SessionProjection {
  return {
    events: [], runs: [], steps: [], toolCalls: new Map(), todos: [], agents: new Map(),
    plans: new Map(), pendingApprovals: [], planMode: false, pendingPlan: null, pendingQuestion: null,
    permission: null, inboxPending: [], ctxEdits: [], compactions: [],
    lastCompletedRunSeq: 0, reads: new Set(),
    usage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
    paused: false, forks: [],
  }
}

/**
 * 增量投影器：push(newEvents) 续算，避免每次 commit 后全量重 fold。
 * fold(events) 等价于 new Folder().push(events)。幂等性由事件 seq 单调保证。
 */
export class Folder {
  readonly projection: SessionProjection = emptyProjection()
  private runById = new Map<string, RunView>()
  private decided = new Set<string>()
  private consumedMsgs = new Set<string>()

  push(events: Event[]): SessionProjection {
    const p = this.projection
    for (const e of events) {
      p.events.push(e)
      const runId = e.runId ?? ''
      let run = this.runById.get(runId)
      const ensureRun = (): RunView => {
        if (!run) {
          run = { runId, startedSeq: e.seq, steps: [] }
          this.runById.set(runId, run)
          p.runs.push(run)
        }
        return run
      }
      switch (e.t) {
        case 'user.msg': {
          const r = ensureRun()
          r.userSeq = e.seq
          if (e.causationId) this.consumedMsgs.add(e.causationId)
          break
        }
        case 'run.started': ensureRun().startedSeq = e.seq; break
        case 'run.finished': {
          const r = ensureRun()
          r.finishedSeq = e.seq
          r.stopReason = e.payload.stopReason
          r.finalText = e.payload.finalText
          r.error = e.payload.error
          p.lastCompletedRunSeq = e.seq
          break
        }
        case 'llm.request': {
          const r = ensureRun()
          const s: StepView = { requestSeq: e.seq, model: e.payload.model, ctxHash: e.payload.ctxHash, callIds: [] }
          r.steps.push(s)
          p.steps.push(s)
          break
        }
        case 'llm.response': {
          const r = ensureRun()
          const s = r.steps[r.steps.length - 1]
          if (s && s.responseSeq === undefined) {
            s.responseSeq = e.seq
            s.usage = e.payload.usage
            s.stopReason = e.payload.stopReason
            const tcs = e.payload.raw?.tool_calls
            if (Array.isArray(tcs)) s.callIds = tcs.map((tc: any) => tc.id)
          }
          const u = e.payload.usage
          p.usage.inputTokens += u.inputTokens ?? 0
          p.usage.outputTokens += u.outputTokens ?? 0
          p.usage.cacheHitTokens += u.cacheHitTokens ?? 0
          p.usage.cacheMissTokens += u.cacheMissTokens ?? 0
          break
        }
        case 'ctx.edit': p.ctxEdits.push(e); break
        case 'ctx.compact': p.compactions.push(e); break
        case 'plan.proposed': p.plans.set(e.payload.planId, e.payload.items); break
        case 'approval.requested': {
          const all = p.plans.get(e.payload.planId) ?? []
          const subset = e.payload.callIds
          p.pendingApprovals.push({
            approvalId: e.payload.approvalId, planId: e.payload.planId,
            items: subset ? all.filter((i) => subset.includes(i.callId)) : all,
            reasons: e.payload.reasons, seq: e.seq,
            kind: e.payload.kind ?? 'tool',
            ...(e.payload.targetMode ? { targetMode: e.payload.targetMode } : {}),
          })
          break
        }
        case 'approval.decided':
          this.decided.add(e.payload.approvalId)
          if (e.payload.modifiedPlan) {
            const pa = p.pendingApprovals.find((a) => a.approvalId === e.payload.approvalId)
            if (pa) pa.items = e.payload.modifiedPlan
          }
          break
        case 'approval.explained': {
          const pa = p.pendingApprovals.find((a) => a.approvalId === e.payload.approvalId)
          if (pa) pa.insight = e.payload.insight
          break
        }
        case 'permission.change': p.permission = e.payload.to; break
        case 'session.plan_mode': p.planMode = e.payload.enabled; break
        case 'plan.presented':
          p.pendingPlan = { planId: e.payload.planId, callId: e.payload.callId, plan: e.payload.plan, seq: e.seq }
          break
        case 'plan.decided':
          if (p.pendingPlan?.planId === e.payload.planId) p.pendingPlan = null
          break
        case 'question.presented':
          p.pendingQuestion = { questionId: e.payload.questionId, callId: e.payload.callId, questions: e.payload.questions, seq: e.seq }
          break
        case 'question.decided':
          if (p.pendingQuestion?.questionId === e.payload.questionId) p.pendingQuestion = null
          break
        case 'tool.started': {
          ensureRun()
          const tc: ToolCallView = {
            callId: e.payload.callId, tool: e.payload.tool, toolVersion: e.payload.toolVersion,
            argv: e.payload.argv, resourceKeys: e.payload.resourceKeys,
            readonly: e.payload.readonly ?? false, destructive: e.payload.destructive ?? false,
            intent: e.payload.intent, startedSeq: e.seq,
          }
          p.toolCalls.set(tc.callId, tc)
          const s = run!.steps[run!.steps.length - 1]
          if (s && !s.callIds.includes(tc.callId)) s.callIds.push(tc.callId)
          break
        }
        case 'tool.finished': {
          const tc = p.toolCalls.get(e.payload.callId)
          if (tc) {
            tc.finishedSeq = e.seq
            tc.outcome = e.payload.outcome
            tc.result = e.payload.result
            tc.error = e.payload.error
            tc.durationMs = e.payload.durationMs
            if (tc.tool === 'Read' && e.payload.outcome === 'ok' && tc.argv?.file_path) p.reads.add(tc.argv.file_path)
            if (tc.tool === 'TodoWrite' && e.payload.outcome === 'ok') {
              if (Array.isArray(e.payload.todos)) p.todos = normalizeTodoItems(e.payload.todos)
              else if (Array.isArray(tc.argv?.todos)) p.todos = normalizeTodoItems(tc.argv.todos) // 兼容旧事件（无快照时取 set 参数）
            }
          }
          break
        }
        case 'subagent/catalog':
          p.agents.set(e.payload.childId, {
            childId: e.payload.childId, name: e.payload.name, label: e.payload.label, mode: e.payload.mode,
          })
          break
        case 'subagent/retired': {
          const a = p.agents.get(e.payload.childId)
          if (a) a.retired = e.payload.reason
          break
        }
        case 'message.accepted':
          if (e.payload.to === e.sessionId) {
            p.inboxPending.push({ messageId: e.payload.messageId, from: e.payload.from, text: e.payload.text, seq: e.seq })
          }
          break
        case 'run.pause': p.paused = true; break
        case 'run.resume': p.paused = false; break
        case 'session.fork':
          p.forks.push({ ...e.payload, seq: e.seq })
          break
        default: break // descriptor/plugin.crash/legacy undo 不影响投影主体
      }
    }
    p.pendingApprovals = p.pendingApprovals.filter((a) => !this.decided.has(a.approvalId))
    p.inboxPending = p.inboxPending.filter((m) => !this.consumedMsgs.has(m.messageId))
    if (p.pendingPlan && p.toolCalls.get(p.pendingPlan.callId)?.finishedSeq !== undefined) p.pendingPlan = null
    if (p.pendingQuestion && p.toolCalls.get(p.pendingQuestion.callId)?.finishedSeq !== undefined) p.pendingQuestion = null
    return p
  }
}

/** 纯函数投影。幂等：fold(events) 两次结果深相等。events 须已按 seq 升序。 */
export function fold(events: Event[]): SessionProjection {
  return new Folder().push(events)
}

/** 种子：截到最后一个已完成 Run，绝不截半截。 */
export function seedEvents(events: Event[]): Event[] {
  const p = fold(events)
  if (!p.lastCompletedRunSeq) return []
  return events.filter((e) => e.seq <= p.lastCompletedRunSeq)
}