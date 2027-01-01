import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup() {
  const dir = mkTmpDir('aganto-recovery-')
  const host = new Host({ dataDir: path.join(dir, 'data') })
  cleanups.push(() => { try { host.close() } catch {} })
  host.store.putProject({ id: 'p1', path: dir, name: 'ws', permission: 'managed', createdAt: Date.now() })
  const mk = (id: string, extra: any = {}) => host.store.putSession({
    id, projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0,
    isSeeded: false, profileId: 'default', name: id, branchId: 'main', createdAt: Date.now(), ...extra,
  })
  return { host, dir, mk }
}

describe('recoverOnStartup SQL 定向恢复', () => {
  test('只为未完成 run / 待审的会话建立 runtime（已完成会话不再全量投影）', () => {
    const { host, mk } = setup()
    mk('done'); mk('unfinished'); mk('pending')
    // 已完成会话
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 'done', runId: 'r0', payload: { text: 'hi', source: 'user' } },
      { t: 'run.started', projectId: 'p1', sessionId: 'done', runId: 'r0', payload: { profileId: 'default', model: 'm', providerId: '' } },
      { t: 'run.finished', projectId: 'p1', sessionId: 'done', runId: 'r0', payload: { stopReason: 'stop', finalText: 'ok' } },
    ])
    // 未完成 run
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 'unfinished', runId: 'r1', payload: { text: 'do', source: 'user' } },
      { t: 'run.started', projectId: 'p1', sessionId: 'unfinished', runId: 'r1', payload: { profileId: 'default', model: 'm', providerId: '' } },
    ])
    // 未决审批（含未完成工具）
    const item = { callId: 'c1', tool: 'Bash', argv: { command: 'rm -rf x' }, resourceKeys: [], readonly: false, destructive: true, intent: { kind: 'bash', resourceKeys: [], summary: 'x' } }
    host.commit([
      { t: 'user.msg', projectId: 'p1', sessionId: 'pending', runId: 'r2', payload: { text: 'x', source: 'user' } },
      { t: 'run.started', projectId: 'p1', sessionId: 'pending', runId: 'r2', payload: { profileId: 'default', model: 'm', providerId: '' } },
      { t: 'plan.proposed', projectId: 'p1', sessionId: 'pending', runId: 'r2', payload: { planId: 'pl1', items: [item] } },
      { t: 'approval.requested', projectId: 'p1', sessionId: 'pending', runId: 'r2', payload: { approvalId: 'a1', planId: 'pl1', reasons: ['不可逆'], callIds: ['c1'] } },
    ])
    host.recoverOnStartup()
    // 只有需要恢复的会话被投影（runtime 建立）
    expect(host.runtimes.has('done')).toBe(false)
    expect(host.runtimes.has('unfinished')).toBe(true)
    expect(host.runtimes.has('pending')).toBe(true)
    // 未完成 run 补 run.finished(error)
    const up = host.projection('unfinished')
    expect(up.runs[up.runs.length - 1].stopReason).toBe('error')
    expect(String(up.runs[up.runs.length - 1].error ?? '').length).toBeGreaterThan(0)
    // 待审终止 + 工具补 aborted 终态
    const pp = host.projection('pending')
    expect(pp.pendingApprovals.length).toBe(0)
    expect(pp.toolCalls.get('c1')?.outcome).toBe('aborted')
  })

  test('inbox 未消费消息与子代理结算通知经 SQL 恢复（不 fold 历史）', () => {
    const { host, mk } = setup()
    mk('parent'); mk('child', { parentSession: 'parent', name: 'parent/agent-1' })
    host.commit([
      { t: 'message.accepted', projectId: 'p1', sessionId: 'parent', payload: { messageId: 'm1', from: 'user', to: 'parent', text: '待投递' } },
      { t: 'message.accepted', projectId: 'p1', sessionId: 'parent', payload: { messageId: 'm2', from: 'user', to: 'parent', text: '已消费' } },
      { t: 'user.msg', projectId: 'p1', sessionId: 'parent', runId: 'r0', causationId: 'm2', payload: { text: '已消费', source: 'agent-message' } },
      { t: 'run.finished', projectId: 'p1', sessionId: 'child', runId: 'rc1', payload: { stopReason: 'stop', finalText: '子代理结果' } },
    ])
    host.recoverOnStartup()
    const inj = host.runtime('parent').injections
    expect(inj.some((i) => i.source === 'agent-message' && i.causationId === 'm1' && i.text === '待投递')).toBe(true)
    expect(inj.some((i) => i.causationId === 'm2')).toBe(false)
    expect(inj.some((i) => i.source === 'subagent-settled' && i.from === 'parent/agent-1' && i.text.includes('子代理结果'))).toBe(true)

    // 已消费的结算（settledConsumed）不再重复通知
    host.store.kvSet('settledConsumed:child:rc1', true)
    host.runtime('parent').injections.length = 0
    host.recoverOnStartup()
    expect(host.runtime('parent').injections.some((i) => i.source === 'subagent-settled')).toBe(false)
  })
})
