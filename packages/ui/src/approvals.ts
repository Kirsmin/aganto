// 审批派生（纯函数，便于 bun test）
import type { PermissionMode, PendingApprovalWire } from '@aganto/schema'

export interface ApprovalView {
  approvalId: string
  planId: string
  reasons: string[]
  items: any[]
  seq: number
  kind: 'tool' | 'sudo' | 'escalate'
  targetMode?: PermissionMode
  sessionId?: string
}

/** 全局弹窗队列：sudo 与提权始终弹；其他会话的普通审批也弹；当前会话的普通审批留在底部 ApprovalCard */
export function selectGlobalModalApprovals(list: PendingApprovalWire[] | null | undefined, currentSessionId: string): PendingApprovalWire[] {
  return (Array.isArray(list) ? list : [])
    .filter((it) => it.kind === 'sudo' || it.kind === 'escalate' || (it.sessionId && it.sessionId !== currentSessionId))
    .slice()
    .sort((a, b) => (a.seq - b.seq) || a.approvalId.localeCompare(b.approvalId))
}

/** 审核失败（后端新增 approval.reviewer_failed，payload {approvalId,error}；schema 在别的包里，这里按 any 处理） */
export function isReviewerFailedEvent(t: string): boolean {
  return t === 'approval.reviewer_failed' || t === 'approval.reviewer-failed'
}

function itemsForPlan(plans: Map<string, any[]>, planId: string, callIds?: unknown): any[] {
  const all = plans.get(planId) || []
  if (!Array.isArray(callIds) || !callIds.length) return all
  const set = new Set(callIds.map(String))
  return all.filter((i: any) => set.has(String(i?.callId)))
}

/**
 * 待审队列（按事件顺序）。
 * serverFallback：无事件可见（例如事件窗口被裁切、旧客户端）时的兜底。
 */
export function derivePendingApprovals(events: any[], serverFallback?: any | null): ApprovalView[] {
  const plans = new Map<string, any[]>()
  const queue: ApprovalView[] = []
  const byId = new Map<string, ApprovalView>()
  const decided = new Set<string>()
  let sawApproval = false

  for (const ev of events || []) {
    const p = ev?.payload || {}
    if (ev?.t === 'plan.proposed') {
      if (p.planId) plans.set(p.planId, Array.isArray(p.items) ? p.items : [])
      continue
    }
    if (ev?.t === 'approval.requested') {
      sawApproval = true
      if (!p.approvalId) continue
      const view: ApprovalView = {
        approvalId: p.approvalId,
        planId: p.planId || '',
        reasons: Array.isArray(p.reasons) ? p.reasons : [],
        items: itemsForPlan(plans, p.planId, p.callIds),
        seq: typeof ev.seq === 'number' ? ev.seq : 0,
        kind: p.kind === 'sudo' || p.kind === 'escalate' ? p.kind : 'tool',
        ...(p.targetMode ? { targetMode: p.targetMode } : {}),
        sessionId: ev.sessionId,
      }
      queue.push(view)
      byId.set(view.approvalId, view)
      continue
    }
    if (ev?.t === 'approval.decided') {
      sawApproval = true
      if (!p.approvalId) continue
      decided.add(p.approvalId)
      // 审批通过后可能带修订过的 plan：同步 plan 与已入队（尚未消失）的审批展示
      if (Array.isArray(p.modifiedPlan) && p.modifiedPlan.length) {
        const view = byId.get(p.approvalId)
        const planId = view?.planId
        if (planId) {
          plans.set(planId, p.modifiedPlan)
          for (const v of queue) {
            if (v.planId === planId) v.items = itemsForPlan(plans, planId, undefined)
          }
        }
      }
      continue
    }
    // approval.reviewer_failed 不是决策事件，只用于顶部提示（见 deriveReviewerFailures）
  }

  const pending = queue.filter(v => !decided.has(v.approvalId))
  if (pending.length) return pending

  const fb = serverFallback
  if (fb?.approvalId && !decided.has(fb.approvalId) && !byId.has(fb.approvalId)) {
    return [{
      approvalId: fb.approvalId,
      planId: fb.planId || '',
      reasons: Array.isArray(fb.reasons) ? fb.reasons : [],
      items: Array.isArray(fb.items) ? fb.items : [],
      seq: typeof fb.seq === 'number' ? fb.seq : 0,
      kind: fb.kind === 'sudo' || fb.kind === 'escalate' ? fb.kind : 'tool',
      ...(fb.targetMode ? { targetMode: fb.targetMode } : {}),
      ...(fb.sessionId ? { sessionId: fb.sessionId } : {}),
    }]
  }
  // 事件里出现过审批（且都已决策）时不要拿服务端兜底再显示一次
  if (sawApproval) return []
  return []
}

/** approvalId → 审核失败原因 */
export function deriveReviewerFailures(events: any[]): Map<string, string> {
  const out = new Map<string, string>()
  let lastApprovalId = ''
  for (const ev of events || []) {
    const p = ev?.payload || {}
    if (ev?.t === 'approval.requested' && p.approvalId) lastApprovalId = p.approvalId
    if (isReviewerFailedEvent(ev?.t)) {
      const id = p.approvalId || lastApprovalId
      if (id) out.set(id, String(p.error || p.message || '辅助审核未完成'))
    }
  }
  return out
}
