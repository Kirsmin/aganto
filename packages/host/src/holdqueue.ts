// 通用挂起授权队列：把需要人工确认的条目按组排队挂起，复用 ApprovalGate.waitApproval 负责
// approval.decided 落盘、pendingApprovals 广播、状态恢复、中断/宿主关闭结算。
// 处置语义：
// - 批准 → 调用 handlers.execute 执行该组（后续接由调用方保证仍在对应沙箱/权限边界内）；
// - 拒绝 → 仅拒绝该组（携带命中规则与用户反馈），继续处理队列后续组，不整批中止；
// - 非交互环境（无审批界面）→ 不无限挂起，按精确原因拒绝当前组并继续队列后续组；
// - 运行中止 / 宿主关闭 → 为所有未处理条目补齐拒绝结果并停止队列。
// 保证：每个入队 item 在返回前恰好收到一次执行或一次 handlers.reject 结果。
import { newId, type PlanItem } from '@aganto/schema'
import type { Host, ActiveRun } from './host.js'

export interface HoldEntry {
  item: PlanItem
  reasons: string[]
  /** 相邻且 groupKey 相同的条目合并进同一张审批卡；groupKey 不同的分批顺序处理 */
  groupKey?: string
}

export interface HoldQueueHandlers {
  planId?: string
  /** 执行已批准的一组条目；返回 'stop' 表示执行后运行已中止，队列将清理剩余项并结束 */
  execute: (items: PlanItem[]) => Promise<'continue' | 'stop'>
  /** 为未执行条目写入拒绝/中止结果（每条消息须精确到该条原因与处置类型） */
  reject: (entries: Array<{ item: PlanItem; message: string }>) => void
}

export class HoldQueue {
  private queue: HoldEntry[] = []

  constructor(private host: Host) {}

  get size(): number { return this.queue.length }

  enqueue(entry: HoldEntry): void {
    this.queue.push({ ...entry, reasons: [...entry.reasons] })
  }

  private takeNextGroup(): HoldEntry[] {
    const first = this.queue.shift()!
    const key = first.groupKey ?? `__single__:${first.item.callId}`
    const group = [first]
    while (this.queue.length && (this.queue[0].groupKey ?? `__single__:${this.queue[0].item.callId}`) === key) {
      group.push(this.queue.shift()!)
    }
    return group
  }

  private formatReject(h: HoldEntry, d: { by?: string; feedback?: string }): string {
    const detail = [...new Set(h.reasons)].join('；') || '命中需授权规则'
    const fb = d.feedback ? `\n用户反馈：${d.feedback}` : ''
    return `挂起授权被拒绝（处置类型：拒绝，未执行该调用；同批其余工具不受影响）。命中规则与目标：${detail}${fb}\n请根据上述原因调整调研/执行方式，不要原样重试被拒绝的调用。`
  }

  private rejectAllRemaining(handlers: HoldQueueHandlers, message: string): void {
    const rest = this.queue.splice(0)
    if (rest.length) handlers.reject(rest.map((h) => ({ item: h.item, message })))
  }

  async run(sessionId: string, active: ActiveRun, handlers: HoldQueueHandlers): Promise<'done' | 'stopped'> {
    const host = this.host
    const isHalted = () => host.closed || active.soft || active.abort.signal.aborted

    while (this.queue.length) {
      if (isHalted()) {
        this.rejectAllRemaining(handlers, '运行已中止：挂起授权项未执行（处置类型：中止）')
        return 'stopped'
      }

      if (!host.interactive) {
        const group = this.takeNextGroup()
        handlers.reject(group.map((h) => ({
          item: h.item,
          message: `挂起授权无法完成：当前为非交互运行环境，无用户审批界面（处置类型：环境不支持审批，未执行）。命中规则与目标：${[...new Set(h.reasons)].join('；')}`,
        })))
        continue
      }

      const group = this.takeNextGroup()
      const items = group.map((g) => g.item)
      const reasons = [...new Set(group.flatMap((g) => g.reasons))]
      const rt = host.runtime(sessionId)
      const approvalId = newId('ap')

      host.commit([{
        t: 'approval.requested',
        projectId: rt.header.projectId, sessionId, runId: active.runId,
        payload: {
          approvalId, planId: handlers.planId ?? '', reasons,
          callIds: items.map((i) => i.callId), kind: 'tool',
        },
      }])
      active.status = 'waiting-approval'
      host.broadcastRun(sessionId, active.runId, 'waiting-approval')

      const d = await host.waitApproval(sessionId, approvalId, items, reasons, active, { kind: 'tool' })

      if (isHalted()) {
        handlers.reject(group.map((g) => ({ item: g.item, message: d.feedback ? `挂起授权因运行中止结束（处置类型：中止，未执行）：${d.feedback}` : '运行已中止，挂起授权项未执行（处置类型：中止）' })))
        this.rejectAllRemaining(handlers, '运行已中止：挂起授权项未执行（处置类型：中止）')
        return 'stopped'
      }

      if (d.decision !== 'approve') {
        handlers.reject(group.map((g) => ({ item: g.item, message: this.formatReject(g, d) })))
        continue
      }

      const st = await handlers.execute(items)
      if (st === 'stop' || isHalted()) {
        this.rejectAllRemaining(handlers, '运行已中止：后续挂起授权项未执行（处置类型：中止）')
        return 'stopped'
      }
    }
    return 'done'
  }
}
