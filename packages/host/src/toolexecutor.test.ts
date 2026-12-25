import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { batchItems, ToolExecutor } from './toolexecutor.js'
import { RunLoop } from './runloop.js'
import { ApprovalGate } from './approvalgate.js'
import { AgentTree } from './agenttree.js'
import { Host } from './host.js'
import type { PlanItem } from '@aganto/schema'

const item = (callId: string, over: Partial<PlanItem> = {}): PlanItem => ({
  callId, tool: 'Write', argv: {}, resourceKeys: [`/ws/${callId}`],
  readonly: false, destructive: false,
  intent: { kind: 'write-file', resourceKeys: [`/ws/${callId}`], summary: '' },
  ...over,
})

describe('batchItems 贪心分批', () => {
  const always = () => true
  const never = () => false
  test('全部安全 → 按 cap 装箱', () => {
    const items = [1, 2, 3, 4, 5]
    expect(batchItems(items, 2, always)).toEqual([[1, 2], [3, 4], [5]])
    expect(batchItems(items, 8, always)).toEqual([[1, 2, 3, 4, 5]])
  })
  test('全部互斥 → 每项一批', () => {
    expect(batchItems([1, 2, 3], 8, never)).toEqual([[1], [2], [3]])
  })
  test('贪心：与批内任一成员冲突即开新批（不回溯重排）', () => {
    // a,b 安全；c 与 b 冲突 → c 开新批；d 与 c 安全 → 并入第二批
    const safe = (x: string, y: string) => !(x === 'b' && y === 'c')
    expect(batchItems(['a', 'b', 'c', 'd'], 4, safe)).toEqual([['a', 'b'], ['c', 'd']])
  })
  test('空输入 → 空批次', () => {
    expect(batchItems([], 4, always)).toEqual([])
  })
})

describe('Host 模块拆分', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })
  function makeHost(): Host {
    const dir = mkTmpDir('aganto-split-')
    const host = new Host({ dataDir: dir })
    cleanups.push(() => host.close())
    return host
  }

  test('四个模块就位，公开方法委托到模块', () => {
    const host = makeHost()
    expect(host.runLoop).toBeInstanceOf(RunLoop)
    expect(host.toolExecutor).toBeInstanceOf(ToolExecutor)
    expect(host.approvalGate).toBeInstanceOf(ApprovalGate)
    expect(host.agentTree).toBeInstanceOf(AgentTree)
    // 委托不改变行为：无待审时 decideApproval 仍报「无此待审」
    expect(host.decideApproval('ap_none', 'approve')).toEqual({ ok: false, error: '无此待审' })
  })

  test('parallelSafe 契约不变：只读并行 / 写键不相交并行 / Bash 与 unknown 独占', () => {
    const host = makeHost()
    const ex = host.toolExecutor
    const r1 = item('a', { tool: 'Read', readonly: true })
    const r2 = item('b', { tool: 'Grep', readonly: true })
    expect(ex.parallelSafe(r1, r2)).toBe(true)
    const w1 = item('w1', { resourceKeys: ['/ws/x'] })
    const w2 = item('w2', { resourceKeys: ['/ws/y'] })
    const w3 = item('w3', { resourceKeys: ['/ws/x'] })
    expect(ex.parallelSafe(w1, w2)).toBe(true)
    expect(ex.parallelSafe(w1, w3)).toBe(false)
    const bash = item('sh', { tool: 'Bash', resourceKeys: ['cmd:ls'] })
    expect(ex.parallelSafe(bash, r1)).toBe(false)
    const unknown = item('u', { tool: 'plugin_x', resourceKeys: ['unknown'] })
    expect(ex.parallelSafe(unknown, w2)).toBe(false)
    // 只读 + 写（键不相交）：写侧非独占即可并行
    expect(ex.parallelSafe(r1, w2)).toBe(true)
  })
})