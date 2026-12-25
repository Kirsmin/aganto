// ApprovalGate：审批等待与决策（人/记忆/超时/审核模型）。从 host.ts 拆出，行为不变。
import type { PlanItem } from '@aganto/schema'
import { rememberPlan, modifiedPlanWithinBounds } from './gate.js'
import type { Host, ActiveRun, ApprovalDecisionInternal } from './host.js'

export class ApprovalGate {
  constructor(private host: Host) {}

  waitApproval(sessionId: string, approvalId: string, items: PlanItem[], reasons: string[], active: ActiveRun): Promise<ApprovalDecisionInternal> {
    const host = this.host
    const rt = host.runtime(sessionId)
    return new Promise((resolve) => {
      let settled = false
      const finish = (d: ApprovalDecisionInternal) => {
        if (settled) return
        settled = true
        rt.approvalWaiters.delete(approvalId)
        resolve(d)
      }
      rt.approvalWaiters.set(approvalId, finish)
      active.abort.signal.addEventListener('abort', () => finish({ decision: 'reject', by: 'user' }), { once: true })
      const s = host.config.settings.approval
      if (s.timeoutSec > 0 && s.onTimeout !== 'wait') {
        setTimeout(async () => {
          if (settled) return
          if (s.onTimeout === 'execute') {
            this.decideApproval(approvalId, 'approve', undefined, false, 'timeout')
          } else if (s.onTimeout === 'reviewer' && s.reviewerProviderId) {
            try {
              const prompt = `你是操作审核员。待审计划(JSON)：\n${JSON.stringify({ reasons, items }, null, 2)}\n只输出 JSON：{"decision":"approve"|"reject","modifiedPlan":可选，资源键集合不得扩大}`
              const text = await host.reviewerFn(s.reviewerProviderId, prompt)
              const m = text.match(/\{[\s\S]*\}/)
              const j = m ? JSON.parse(m[0]) : null
              if (j?.decision === 'approve' || j?.decision === 'reject') {
                this.decideApproval(approvalId, j.decision, j.modifiedPlan, false, 'reviewer')
              }
            } catch { /* 审核失败 → 继续等人审 */ }
          }
        }, s.timeoutSec * 1000)
      }
    })
  }

  /** API 入口：人/记忆/超时/审核 决策。先落盘再 resolve。 */
  decideApproval(approvalId: string, decision: 'approve' | 'reject', modifiedPlan?: PlanItem[], remember = false, by: ApprovalDecisionInternal['by'] = 'user'): { ok: boolean; error?: string } {
    const host = this.host
    // 找到拥有该待审的 session
    for (const [sessionId, rt] of host.runtimes) {
      const proj = host.projection(sessionId)
      const pa = proj.pendingApprovals.find((a) => a.approvalId === approvalId)
      if (!pa) continue
      if (modifiedPlan && by === 'reviewer' && !modifiedPlanWithinBounds(pa.items, modifiedPlan)) {
        // 扩权 → 不执行决策，保持待审转人审（由调用方处理）
        return { ok: false, error: 'modifiedPlan 扩大资源键集合' }
      }
      const waiter = rt.approvalWaiters.get(approvalId)
      if (!waiter) {
        // 恢复态：待审回待审，决策仅记录，绝不自动执行
        host.commit([{ t: 'approval.decided', projectId: rt.header.projectId, sessionId, payload: { approvalId, decision, modifiedPlan, by } }])
        return { ok: true }
      }
      // 有 waiter：decided 事件与 tool.started 同事务由 execItems 提交；此处先 resolve
      if (remember && decision === 'approve') {
        const s = host.config.settings.approvalMemory
        rememberPlan(host.store, rt.header.projectId, pa.items, s.ttlSec, s.maxUses)
      }
      waiter({ decision, modifiedPlan, by })
      return { ok: true }
    }
    return { ok: false, error: '无此待审' }
  }
}