// ApprovalGate：审批等待与决策（人/记忆/超时/审核模型 + 拒绝前 3 秒挽回倒计时 + 会话级授权记忆）。
import type { PlanItem, PermissionMode } from '@aganto/schema'
import { rememberPlan, modifiedPlanWithinBounds, planMemoryRules, sessionRulesCover, evaluatePlan } from './gate.js'
import type { Host, ActiveRun, ApprovalDecisionInternal } from './host.js'

interface GraceEntry {
  sessionId: string
  timer: ReturnType<typeof setTimeout>
  graceUntil: number
  by: ApprovalDecisionInternal['by']
  feedback?: string
}

export interface ApprovalDecisionOpts { sessionRemember?: boolean }
export interface WaitApprovalOpts { autoRejectMs?: number }

export class ApprovalGate {
  private graceTimers = new Map<string, GraceEntry>()

  constructor(private host: Host) {}

  waitApproval(sessionId: string, approvalId: string, items: PlanItem[], reasons: string[], active: ActiveRun, opts: WaitApprovalOpts = {}): Promise<ApprovalDecisionInternal> {
    const host = this.host
    const rt = host.runtime(sessionId)
    return new Promise((resolve) => {
      let settled = false
      let settingsTimer: ReturnType<typeof setTimeout> | null = null
      const finish = (d: ApprovalDecisionInternal) => {
        if (settled) return
        settled = true
        if (settingsTimer) clearTimeout(settingsTimer)
        this.clearGrace(approvalId)
        rt.approvalWaiters.delete(approvalId)
        active.abort.signal.removeEventListener('abort', onAbort)
        resolve(d)
      }
      const onAbort = () => finish({ decision: 'reject', by: 'user' })
      rt.approvalWaiters.set(approvalId, finish)
      active.abort.signal.addEventListener('abort', onAbort, { once: true })
      if (active.abort.signal.aborted) { onAbort(); return }

      if (opts.autoRejectMs && opts.autoRejectMs > 0) {
        this.armGrace(approvalId, sessionId, opts.autoRejectMs, 'timeout')
        return
      }

      const s = host.config.settings.approval
      if (s.timeoutSec > 0 && s.onTimeout !== 'wait') {
        settingsTimer = setTimeout(async () => {
          if (settled) return
          if (s.onTimeout === 'execute') {
            this.decideApproval(approvalId, 'approve', undefined, false, 'timeout')
          } else if (s.onTimeout === 'reviewer') {
            const fail = (msg: string) => {
              host.commit([{ t: 'approval.reviewer_failed', projectId: rt.header.projectId, sessionId, runId: rt.activeRun?.runId ?? null, payload: { approvalId, error: msg } }])
              host.broadcast({ type: 'events', events: [] })
            }
            if (!s.reviewerProviderId) {
              fail('已配置超时转审核模型，但未选择审核 Provider，继续等待人工确认')
              return
            }
            try {
              const prompt = `你是操作审核员。待审计划(JSON)：\n${JSON.stringify({ reasons, items }, null, 2)}\n只输出 JSON：{"decision":"approve"|"reject","modifiedPlan":可选（只允许同工具、同 callId，修改 argv；Host 会重算资源键并重新过权限门）}`
              const text = await host.reviewerFn(s.reviewerProviderId, prompt)
              if (settled) return
              const m = text.match(/\{[\s\S]*\}/)
              const j = m ? JSON.parse(m[0]) : null
              if (j?.decision === 'approve' || j?.decision === 'reject') {
                this.decideApproval(approvalId, j.decision, j.modifiedPlan, false, 'reviewer')
              } else {
                fail('审核模型返回无法解析的决策，继续等待人工确认')
              }
            } catch (e: any) {
              if (settled) return
              fail(`审核模型请求失败：${String(e?.message ?? e).slice(0, 300)}`)
            }
          }
        }, s.timeoutSec * 1000)
      }
    })
  }

  private armGrace(approvalId: string, sessionId: string, ms: number, by: ApprovalDecisionInternal['by'], feedback?: string) {
    this.clearGrace(approvalId)
    const graceUntil = Date.now() + ms
    const timer = setTimeout(() => this.expireGrace(approvalId), ms)
    this.graceTimers.set(approvalId, { sessionId, timer, graceUntil, by, ...(feedback ? { feedback } : {}) })
    this.host.broadcast({ type: 'approval-grace', sessionId, approvalId, graceUntil })
  }

  private expireGrace(approvalId: string) {
    const g = this.graceTimers.get(approvalId)
    if (!g) return
    clearTimeout(g.timer)
    this.graceTimers.delete(approvalId)
    this.host.broadcast({ type: 'approval-grace', sessionId: g.sessionId, approvalId, graceUntil: 0 })
    const rt = this.host.runtimes.get(g.sessionId)
    const waiter = rt?.approvalWaiters.get(approvalId)
    waiter?.({ decision: 'reject', by: g.by, ...(g.feedback ? { feedback: g.feedback } : {}) })
  }

  private clearGrace(approvalId: string) {
    const g = this.graceTimers.get(approvalId)
    if (!g) return
    clearTimeout(g.timer)
    this.graceTimers.delete(approvalId)
    this.host.broadcast({ type: 'approval-grace', sessionId: g.sessionId, approvalId, graceUntil: 0 })
  }

  clearAllGraces() {
    for (const g of this.graceTimers.values()) clearTimeout(g.timer)
    this.graceTimers.clear()
  }

  graceMapForSession(sessionId: string): Record<string, number> {
    const out: Record<string, number> = {}
    const rt = this.host.runtimes.get(sessionId)
    if (!rt) return out
    const now = Date.now()
    for (const [approvalId, g] of this.graceTimers) {
      if (g.sessionId === sessionId && g.graceUntil > now && rt.approvalWaiters.has(approvalId)) out[approvalId] = g.graceUntil
    }
    return out
  }

  /** 权限档位切换后唤醒已在等待的审批（不触碰提问/计划卡 waiter）。 */
  onPermissionModeChanged(projectId: string, mode: PermissionMode) {
    const host = this.host
    for (const [sessionId, rt] of host.runtimes) {
      if (rt.header.projectId !== projectId || !rt.approvalWaiters.size) continue
      const roots = host.workspaceRootsFor(sessionId)
      const rules = host.config.settings.sensitiveRules
      const sessionRules = host.sessionApprovalRules.get(sessionId) ?? []
      for (const approvalId of [...rt.approvalWaiters.keys()]) {
        const proj = host.projection(sessionId)
        const pa = proj.pendingApprovals.find((a) => a.approvalId === approvalId)
        if (!pa) continue
        const rescueItems = host.toolExecutor.policyRescuePending.get(approvalId)
        if (rescueItems) {
          const policyOk = rescueItems.every((it) => host.toolExecutor.policyFor(sessionId, it).kind === 'exec')
          const gate = evaluatePlan({ items: rescueItems, mode, rules, projectPath: roots[0], workspaceRoots: roots.slice(1) })
          if (policyOk && gate.blocked.length === 0) this.decideApproval(approvalId, 'approve', undefined, false, 'user')
          continue
        }
        if (mode === 'full') {
          this.decideApproval(approvalId, 'approve', undefined, false, 'user')
        } else if (mode === 'auto') {
          const gate = evaluatePlan({ items: pa.items, mode: 'auto', rules, projectPath: roots[0], workspaceRoots: roots.slice(1) })
          const uncovered = gate.blocked.filter((b) => !sessionRulesCover(sessionRules, [b]))
          if (!uncovered.length) this.decideApproval(approvalId, 'approve', undefined, false, 'user')
        }
      }
    }
  }

  /** API 入口：人/记忆/超时/审核 决策。reject 在交互主会话先进入拒绝倒计时（再次 reject 立即生效）。 */
  decideApproval(approvalId: string, decision: 'approve' | 'reject', modifiedPlan?: PlanItem[], remember = false, by: ApprovalDecisionInternal['by'] = 'user', feedback?: string, opts: ApprovalDecisionOpts = {}): { ok: boolean; error?: string } {
    const host = this.host
    const fb = feedback?.trim() || undefined
    for (const [sessionId, rt] of host.runtimes) {
      const proj = host.projection(sessionId)
      const pa = proj.pendingApprovals.find((a) => a.approvalId === approvalId)
      if (!pa) continue
      if (modifiedPlan && by === 'reviewer' && !modifiedPlanWithinBounds(pa.items, modifiedPlan)) {
        return { ok: false, error: 'modifiedPlan 扩大资源键集合' }
      }
      const waiter = rt.approvalWaiters.get(approvalId)
      if (!waiter) {
        host.commit([{ t: 'approval.decided', projectId: rt.header.projectId, sessionId, payload: { approvalId, decision: 'reject', by } }])
        return { ok: false, error: '该审批已失效（没有等待中的运行），未执行；请重新发起操作' }
      }

      if (decision === 'reject') {
        if (this.graceTimers.has(approvalId)) {
          this.clearGrace(approvalId)
          waiter({ decision: 'reject', by, ...(fb ? { feedback: fb } : {}) })
          return { ok: true }
        }
        const canGrace = host.interactive && !rt.header.parentSession && host.rejectGraceMs > 0
          && !rt.activeRun?.abort.signal.aborted && !rt.activeRun?.soft
        if (canGrace) {
          this.armGrace(approvalId, sessionId, host.rejectGraceMs, by, fb)
          return { ok: true }
        }
        waiter({ decision: 'reject', by, ...(fb ? { feedback: fb } : {}) })
        return { ok: true }
      }

      this.clearGrace(approvalId)
      if (remember) {
        const s = host.config.settings.approvalMemory
        rememberPlan(host.store, rt.header.projectId, pa.items, s.ttlSec, s.maxUses)
      }
      if (opts.sessionRemember) {
        const next = planMemoryRules(pa.items)
        if (next.length) {
          const list = host.sessionApprovalRules.get(sessionId) ?? []
          const seen = new Set(list.map((r) => `${r.tool}\u0000${r.prefix}`))
          for (const r of next) {
            const k = `${r.tool}\u0000${r.prefix}`
            if (!seen.has(k)) { seen.add(k); list.push(r) }
          }
          host.sessionApprovalRules.set(sessionId, list)
        }
      }
      waiter({ decision, modifiedPlan, by, ...(fb ? { feedback: fb } : {}) })
      return { ok: true }
    }
    return { ok: false, error: '无此待审' }
  }
}
