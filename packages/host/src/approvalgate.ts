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
          } else if (s.onTimeout === 'reviewer') {
            const fail = (msg: string) => {
              host.commit([{ t: 'approval.reviewer_failed', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null, payload: { approvalId, error: msg } }])
              host.broadcast({ type: 'events', events: [] }) // 触发前端刷新由 commit 广播处理；此处保持等待人审
            }
            if (!s.reviewerProviderId) {
              fail('已配置超时转审核模型，但未选择审核 Provider，继续等待人工确认')
              return
            }
            try {
              const prompt = `你是操作审核员。待审计划(JSON)：\n${JSON.stringify({ reasons, items }, null, 2)}\n只输出 JSON：{"decision":"approve"|"reject","modifiedPlan":可选（只允许同工具、同 callId，修改 argv；Host 会重算资源键并重新过权限门）}`
              const text = await host.reviewerFn(s.reviewerProviderId, prompt)
              const m = text.match(/\{[\s\S]*\}/)
              const j = m ? JSON.parse(m[0]) : null
              if (j?.decision === 'approve' || j?.decision === 'reject') {
                this.decideApproval(approvalId, j.decision, j.modifiedPlan, false, 'reviewer')
              } else {
                fail('审核模型返回无法解析的决策，继续等待人工确认')
              }
            } catch (e: any) {
              // 审核失败必须显式落事件并通知 UI，不再静默继续等人
              fail(`审核模型请求失败：${String(e?.message ?? e).slice(0, 300)}`)
            }
          }
        }, s.timeoutSec * 1000)
      }
    })
  }

  /** API 入口：人/记忆/超时/审核 决策。 */
  decideApproval(approvalId: string, decision: 'approve' | 'reject', modifiedPlan?: PlanItem[], remember = false, by: ApprovalDecisionInternal['by'] = 'user', feedback?: string): { ok: boolean; error?: string } {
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
        // 无等待中的运行（如崩溃恢复后的残留）→ 明确失效，绝不假装已生效
        host.commit([{ t: 'approval.decided', projectId: rt.header.projectId, sessionId, payload: { approvalId, decision: 'reject', by } }])
        return { ok: false, error: '该审批已失效（没有等待中的运行），未执行；请重新发起操作' }
      }
      // 有 waiter：decided 事件与 tool.started 同事务由 execItems 提交；此处先 resolve
      if (remember && decision === 'approve') {
        const s = host.config.settings.approvalMemory
        rememberPlan(host.store, rt.header.projectId, pa.items, s.ttlSec, s.maxUses)
      }
      waiter({ decision, modifiedPlan, by, ...(feedback?.trim() ? { feedback: feedback.trim() } : {}) })
      return { ok: true }
    }
    return { ok: false, error: '无此待审' }
  }
}