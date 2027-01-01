// ApprovalGate：人工审批挂起与结算。无任何审批超时、无 3 秒倒计时、切权限不自动批准。
// 只有在用户明确决策、运行中止（signal abort / interrupt）或宿主关闭时结算；审批超时配置即使存在也不读取。
import { PermissionMode, type PlanItem } from '@aganto/schema'
import { rememberPlan, planMemoryRules, type MemoryRule } from './gate.js'
import type { Host, ActiveRun, ApprovalDecisionInternal } from './host.js'

export interface ApprovalDecisionOpts {
  sessionRemember?: boolean
  sudoPassword?: string // 仅内存传给执行器，绝不写入 approval.decided
  targetMode?: PermissionMode
  scope?: 'temporary' | 'permanent'
}
export interface WaitApprovalOpts {
  kind?: 'tool' | 'sudo' | 'escalate'
  targetMode?: PermissionMode
  signal?: AbortSignal
}

interface ApprovalMeta { kind: 'tool' | 'sudo' | 'escalate'; targetMode?: PermissionMode; items: PlanItem[] }

export class ApprovalGate {
  private meta = new Map<string, ApprovalMeta>()

  constructor(private host: Host) {}

  kindOf(approvalId: string): 'tool' | 'sudo' | 'escalate' | undefined { return this.meta.get(approvalId)?.kind }
  metaOf(approvalId: string): ApprovalMeta | undefined { return this.meta.get(approvalId) }
  hasWaiter(approvalId: string): boolean {
    for (const rt of this.host.runtimes.values()) if (rt.approvalWaiters.has(approvalId)) return true
    return false
  }

  waitApproval(sessionId: string, approvalId: string, items: PlanItem[], reasons: string[], active: ActiveRun, opts: WaitApprovalOpts = {}): Promise<ApprovalDecisionInternal> {
    const host = this.host
    const rt = host.runtime(sessionId)
    const kind = opts.kind ?? 'tool'
    this.meta.set(approvalId, { kind, ...(opts.targetMode ? { targetMode: opts.targetMode } : {}), items })
    return new Promise((resolve) => {
      let settled = false
      const signal = opts.signal ?? active.abort.signal
      const finish = (d: ApprovalDecisionInternal) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        this.meta.delete(approvalId)
        rt.approvalWaiters.delete(approvalId)
        // 结算时一次性落盘 approval.decided（唯一负责方），绝不含密码等敏感内存字段
        host.commit([{
          t: 'approval.decided', projectId: rt.header.projectId, sessionId, runId: active.runId,
          payload: {
            approvalId, decision: d.decision, by: d.by,
            ...(d.decision === 'approve' && d.modifiedPlan ? { modifiedPlan: d.modifiedPlan } : {}),
            ...(d.feedback ? { feedback: d.feedback } : {}),
          },
        }])
        if (!active.abort.signal.aborted && !active.soft && rt.approvalWaiters.size === 0 && rt.planWaiters.size === 0 && rt.questionWaiters.size === 0) {
          active.status = 'running'
          host.broadcastRun(sessionId, active.runId, 'running')
        }
        host.broadcastPendingApprovals()
        resolve(d)
      }
      const onAbort = () => finish({ decision: 'reject', by: 'user', feedback: '运行已中止' })
      rt.approvalWaiters.set(approvalId, finish)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) { onAbort(); return }
      host.broadcastPendingApprovals()
    })
  }

  /** 决策入口：解析 waiter（由 waiter 内部的 finish 负责落 decided 与清理 map）。 */
  decideApproval(
    approvalId: string,
    decision: 'approve' | 'reject',
    modifiedPlan?: PlanItem[],
    remember = false,
    by: ApprovalDecisionInternal['by'] = 'user',
    feedback?: string,
    opts: ApprovalDecisionOpts = {},
  ): { ok: boolean; error?: string } {
    const host = this.host
    const fb = feedback?.trim() || undefined
    for (const [sessionId, rt] of [...host.runtimes]) {
      const waiter = rt.approvalWaiters.get(approvalId)
      if (!waiter) continue
      const meta = this.meta.get(approvalId)
      const kind = meta?.kind ?? 'tool'
      const items = meta?.items ?? []

      if (kind === 'sudo') {
        // sudo 不记忆、不 sessionRemember；批准必须携带已验证密码（由 server 先异步校验后传入）
        if (decision === 'approve' && !opts.sudoPassword) return { ok: false, error: 'sudo 授权缺少系统密码' }
        waiter({
          decision, by,
          ...(fb ? { feedback: fb } : {}),
          ...(decision === 'approve' && opts.sudoPassword ? { sudoPassword: opts.sudoPassword } : {}),
        })
        return { ok: true }
      }

      if (kind === 'escalate') {
        if (decision === 'reject') {
          waiter({ decision: 'reject', by, ...(fb ? { feedback: fb } : {}) })
          return { ok: true }
        }
        const tm = opts.targetMode ?? meta?.targetMode
        const parsed = PermissionMode.safeParse(tm)
        if (!parsed.success) return { ok: false, error: '提权目标模式非法' }
        const scope: 'temporary' | 'permanent' = opts.scope === 'permanent' ? 'permanent' : 'temporary'
        try {
          host.applyApprovedEscalation(sessionId, parsed.data, scope)
        } catch (e: any) {
          return { ok: false, error: String(e?.message ?? e) }
        }
        waiter({ decision: 'approve', by, escalation: { mode: parsed.data, scope }, ...(fb ? { feedback: fb } : {}) })
        return { ok: true }
      }

      if (decision === 'reject') {
        waiter({ decision: 'reject', by, ...(fb ? { feedback: fb } : {}) })
        return { ok: true }
      }

      if (remember) {
        const s = host.config.settings.approvalMemory
        rememberPlan(host.store, rt.header.projectId, items, s.ttlSec, s.maxUses)
      }
      if (opts.sessionRemember) {
        const next = planMemoryRules(items)
        if (next.length) {
          const list = host.sessionApprovalRules.get(sessionId) ?? []
          const seen = new Set(list.map((r: MemoryRule) => `${r.tool}\u0000${r.prefix}`))
          for (const r of next) {
            const k = `${r.tool}\u0000${r.prefix}`
            if (!seen.has(k)) { seen.add(k); list.push(r) }
          }
          host.sessionApprovalRules.set(sessionId, list)
        }
      }
      waiter({ decision: 'approve', ...(modifiedPlan ? { modifiedPlan } : {}), by, ...(fb ? { feedback: fb } : {}) })
      return { ok: true }
    }
    return { ok: false, error: '无此待审或审批已失效' }
  }
}
