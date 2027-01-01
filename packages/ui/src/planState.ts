export function planToggleDisabled(opts: { retired?: boolean; locked?: boolean }): boolean {
  return !!(opts.retired || opts.locked)
}

export interface PendingPlanItem { planId: string; callId: string; plan: string; seq?: number }
export interface PendingQuestionItem { questionId: string; callId: string; questions: any[]; seq?: number }

export interface PlanStateBase {
  planMode: boolean
  pendingPlan: PendingPlanItem | null
  baseSeq: number
}

/** 以服务端全量投影快照 (planMode/pendingPlan @ baseSeq) 为基准，续算 baseSeq 之后的增量事件 */
export function derivePlanState(
  events: any[],
  base: PlanStateBase,
): { planMode: boolean; pendingPlan: PendingPlanItem | null } {
  let planMode = !!base.planMode
  let pendingPlan = base.pendingPlan ? { ...base.pendingPlan } : null
  const baseSeq = base.baseSeq || 0
  const list = Array.isArray(events) ? events : []
  let start = list.length
  while (start > 0 && (list[start - 1]?.seq ?? 0) > baseSeq) start--
  for (let i = start; i < list.length; i++) {
    const ev = list[i]
    const seq = typeof ev?.seq === 'number' ? ev.seq : 0
    if (seq <= baseSeq) continue
    const p = ev?.payload || {}
    if (ev.t === 'session.plan_mode') planMode = !!p.enabled
    else if (ev.t === 'plan.presented') pendingPlan = { planId: p.planId, callId: p.callId, plan: p.plan, seq }
    else if (ev.t === 'plan.decided') {
      if (pendingPlan?.planId === p.planId) pendingPlan = null
    } else if (ev.t === 'tool.finished') {
      if (pendingPlan?.callId === p.callId) pendingPlan = null
    }
  }
  return { planMode, pendingPlan }
}

export function derivePendingQuestion(
  events: any[],
  base: { pendingQuestion: PendingQuestionItem | null; baseSeq: number },
): PendingQuestionItem | null {
  let cur = base.pendingQuestion ? { ...base.pendingQuestion } : null
  const baseSeq = base.baseSeq || 0
  const list = Array.isArray(events) ? events : []
  let start = list.length
  while (start > 0 && (list[start - 1]?.seq ?? 0) > baseSeq) start--
  for (let i = start; i < list.length; i++) {
    const ev = list[i]
    const seq = typeof ev?.seq === 'number' ? ev.seq : 0
    if (seq <= baseSeq) continue
    const p = ev?.payload || {}
    if (ev.t === 'question.presented') cur = { questionId: p.questionId, callId: p.callId, questions: p.questions, seq }
    else if (ev.t === 'question.decided') {
      if (cur?.questionId === p.questionId) cur = null
    } else if (ev.t === 'tool.finished') {
      if (cur?.callId === p.callId) cur = null
    }
  }
  return cur
}
