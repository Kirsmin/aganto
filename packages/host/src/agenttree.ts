// AgentTree：子代理创建/结算/消息/退役。从 host.ts 拆出，行为不变。
import * as path from 'node:path'
import * as fs from 'node:fs'
import { newId, isUntitledSessionName, type SessionHeader, type NewEvent, type SessionWorktree } from '@aganto/schema'
import { seedEvents } from '@aganto/core'
import type { Host } from './host.js'
import { createWorktree } from './worktree.js'

export class AgentTree {
  constructor(private host: Host) {}

  treeSessions(rootId: string): SessionHeader[] {
    const host = this.host
    // 找树根
    let root = host.store.getSession(rootId)!
    while (root.parentSession) root = host.store.getSession(root.parentSession)!
    const all = host.store.listSessions(root.projectId)
    const out: SessionHeader[] = []
    const walk = (id: string) => {
      const s = all.find((x) => x.id === id)
      if (!s) return
      out.push(s)
      for (const c of all.filter((x) => x.parentSession === id)) walk(c.id)
    }
    walk(root.id)
    return out
  }

  async subagentCreate(parentId: string, req: {
    description: string; prompt: string; name?: string; mode: 'fork' | 'spawn'; background: boolean
    profileId?: string; providerId?: string; cwd?: string; isolation?: 'shared' | 'worktree'
  }): Promise<{ childId: string; name: string; isolation: 'shared' | 'worktree'; cwd: string; worktree?: SessionWorktree }> {
    const host = this.host
    const parent = host.runtime(parentId)
    const settings = host.config.settings.subagent
    const tree = this.treeSessions(parentId)
    // 容量 = 全局正在运行的子代理数（不是单棵树）
    const runningCount = [...host.runtimes.values()].filter((r) => r.header.parentSession && r.activeRun).length
    if (runningCount >= settings.maxActive) throw new Error(`并发子代理已达上限（${settings.maxActive} 个正在运行），请等待结算或改用后台模式`)
    const runtimeDepth = this.effectiveDepth(parentId)
    if (runtimeDepth + 1 > settings.maxDepth) throw new Error(`超过最大委派深度 ${settings.maxDepth}`)
    if (req.name === 'lead') throw new Error('lead 为根保留名')
    // 可选 profileId / providerId 覆盖（校验存在性，避免子会话启动后才发现配置错误）
    if (req.profileId && !host.config.profile(req.profileId)) throw new Error(`未知工作模式 ${req.profileId}`)
    if (req.providerId && !host.config.provider(req.providerId)) throw new Error(`未知模型服务 ${req.providerId}`)
    const siblings = tree.filter((s) => s.parentSession === parentId)
    let local = req.name
    if (!local) {
      let n = 1
      while (siblings.some((s) => s.name.endsWith(`/agent-${n}`) || s.name === `agent-${n}`)) n++
      local = `agent-${n}`
    }
    if (siblings.some((s) => s.name.split('/').pop() === local)) throw new Error(`同级重名 ${local}`)
    // 根会话尚未生成标题（空串/占位名）时，子会话只用局部名，避免出现 lead/ 或 / 前缀
    const parentName = isUntitledSessionName(parent.header.name) ? '' : parent.header.name.trim()
    const fullName = parentName ? `${parentName}/${local}` : local
    const childId = newId('s')
    const mode = req.mode
    // 可选 cwd：相对父会话 cwd 解析；必须存在且是目录
    let baseCwd = parent.header.cwd
    if (req.cwd) {
      const resolved = path.resolve(parent.header.cwd, req.cwd)
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new Error(`子代理工作目录不存在: ${resolved}`)
      baseCwd = resolved
    }
    // 文件隔离：未指定时 git 仓库默认 worktree；非 git 或显式 shared → 共享工作区（标注在 header/catalog/环境上下文）
    let isolation: 'shared' | 'worktree' = 'shared'
    let childCwd = baseCwd
    let worktree: SessionWorktree | undefined
    if (req.isolation !== 'shared') {
      const wt = createWorktree(host.dataDir, childId, baseCwd)
      if (wt.ok) {
        isolation = 'worktree'
        worktree = wt.worktree
        childCwd = wt.worktree.path
      } else if (req.isolation === 'worktree') {
        // 显式要求隔离但失败：明确报错而不是悄悄共享工作区
        throw new Error(`无法创建 worktree 隔离：${wt.error}`)
      }
      // 未指定且非 git / 无提交：默认降级 shared（catalog/环境上下文明确标注共享工作区）
    }
    const header: SessionHeader = {
      id: childId, projectId: parent.header.projectId, cwd: childCwd,
      parentSession: parentId, origin: mode, delegationDepth: runtimeDepth + 1,
      isSeeded: mode === 'fork', profileId: req.profileId ?? parent.header.profileId, name: fullName,
      branchId: 'main', createdAt: Date.now(), isolation,
      ...(worktree ? { worktree } : {}),
    }
    host.store.putSession(header)
    // 权限不写死：子会话跟随项目档位（人类可随时调整整棵树的确认方式，代理自身无权修改）
    // fork 种子：父日志截到最后一个已完成 Run
    if (mode === 'fork') {
      const seed = seedEvents(host.store.sessionEvents(parentId))
      if (seed.length) {
        host.commit(seed.map((e) => ({
          t: e.t, projectId: header.projectId, sessionId: childId, runId: e.runId,
          payload: e.payload, causationId: `seed:${e.seq}`,
        } as NewEvent)))
      }
    }
    host.commit([
      { t: 'subagent/catalog', projectId: header.projectId, sessionId: parentId, payload: { childId, mode, name: fullName, label: req.description, isolation, cwd: childCwd, ...(worktree ? { worktree } : {}) } },
      { t: 'subagent/descriptor', projectId: header.projectId, sessionId: parentId, payload: { childId, descriptor: { description: req.description, prompt: req.prompt, isolation, cwd: childCwd, ...(worktree ? { worktree } : {}) } } },
    ])
    // 子会话继承父 run 的 provider 选择（可用 providerId 显式覆盖）
    host.startRun(childId, req.prompt, { providerIdOverride: req.providerId ?? parent.activeRun?.providerId })
    return { childId, name: fullName, isolation, cwd: childCwd, ...(worktree ? { worktree } : {}) }
  }

  effectiveDepth(sessionId: string): number {
    const header = this.host.store.getSession(sessionId)!
    let runtimeDepth = 0
    let cur: SessionHeader | null = header
    while (cur?.parentSession) { runtimeDepth++; cur = this.host.store.getSession(cur.parentSession) }
    return Math.max(header.delegationDepth, runtimeDepth)
  }

  awaitSettled(childId: string, signal: AbortSignal): Promise<{ stopReason: string; finalText: string }> {
    const host = this.host
    const proj = host.projection(childId)
    const lastRun = proj.runs[proj.runs.length - 1]
    const childRunId = host.runtime(childId).activeRun?.runId ?? lastRun?.runId ?? ''
    if (lastRun?.finishedSeq !== undefined && lastRun.runId === childRunId && host.runtime(childId).activeRun === null) {
      // 已结束：立即返回；消费标记由调用方结果返回时记录（此处对应实际投递）
      host.store.kvSet(`settledConsumed:${childId}:${lastRun.runId}`, true)
      return Promise.resolve({ stopReason: lastRun.stopReason ?? 'stop', finalText: lastRun.finalText ?? lastRun.error ?? '' })
    }
    return new Promise((resolve, reject) => {
      const list = host.settleWaiters.get(childId) ?? []
      const onAbort = () => {
        // 父工具超时/中断：终止子代理，避免遗留后台运行
        try { host.interrupt(childId, 'hard') } catch {}
        reject(new DOMException('aborted', 'AbortError'))
      }
      const fn = (r: { runId: string; stopReason: string; finalText: string }) => {
        if (r.runId !== childRunId && r.runId !== '') return
        signal.removeEventListener('abort', onAbort)
        // 前台委派结果即将经 tool result 返回 → 标记该 run 已消费，父级不再收到重复结算通知
        host.store.kvSet(`settledConsumed:${childId}:${r.runId}`, true)
        resolve({ stopReason: r.stopReason, finalText: r.finalText })
      }
      list.push(fn)
      host.settleWaiters.set(childId, list)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  onRunSettled(sessionId: string, runId: string, stopReason: string, finalText: string) {
    const host = this.host
    // awaitSettled 唤醒（按 runId 精确匹配）
    const waiters = host.settleWaiters.get(sessionId)
    if (waiters?.length) {
      host.settleWaiters.delete(sessionId)
      for (const w of waiters) w({ runId, stopReason, finalText })
    }
    // 子 Session 结算：通知父级（前台已按 runId 消费过的跳过）
    const header = host.store.getSession(sessionId)
    if (!header) return
    const consumedKey = `settledConsumed:${sessionId}:${runId}`
    if (header.parentSession && !header.retiredAt && !host.store.kvGet(consumedKey, false)) {
      const parent = host.store.getSession(header.parentSession)
      if (parent && !parent.retiredAt) {
        const text = `agent ${header.name} 已结算 (${stopReason}):\n${finalText}`
        host.deliver(parent.id, text, 'subagent-settled', header.name)
      }
    }
  }

  resolveAgent(fromSessionId: string, nameOrId: string): SessionHeader | null {
    const from = this.host.store.getSession(fromSessionId)!
    const tree = this.treeSessions(fromSessionId)
    // 根别名：lead 始终指向树根（子代理上下文里无需知道父级显示名）
    if (nameOrId === 'lead' || nameOrId === 'root') return tree[0] ?? null
    // 相邻血缘：父或子
    const adjacent = tree.filter((s) => s.id === from.parentSession || s.parentSession === fromSessionId)
    const short = nameOrId.split('/').pop()!
    return adjacent.find((s) => s.id === nameOrId || s.name === nameOrId || s.name.split('/').pop() === short) ?? null
  }

  async agentSend(fromSessionId: string, toNameOrId: string, text: string): Promise<{ messageId: string }> {
    const host = this.host
    const target = this.resolveAgent(fromSessionId, toNameOrId)
    if (!target) throw new Error(`相邻血缘中无 ${toNameOrId}（只能父↔子）`)
    if (target.retiredAt) throw new Error(`${target.name} 已退役`)
    const from = host.store.getSession(fromSessionId)!
    const messageId = newId('msg')
    // inbox 即日志：先落盘再返回 messageId（from 用稳定 id，渲染时带来源）
    host.commit([{
      t: 'message.accepted', projectId: target.projectId, sessionId: target.id,
      payload: { messageId, from: from.name, to: target.id, text },
    }])
    host.deliver(target.id, text, 'agent-message', from.name, messageId)
    return { messageId }
  }

  agentList(sessionId: string, scope: 'children' | 'descendants'): { id: string; name: string; label: string; status: 'running' | 'idle' | 'retired'; mode: string }[] {
    const host = this.host
    const tree = this.treeSessions(sessionId)
    const rows = scope === 'children'
      ? tree.filter((s) => s.parentSession === sessionId)
      : tree.filter((s) => s.id !== sessionId && this.isDescendant(s, sessionId))
    return rows.map((s) => {
      const rt = host.runtimes.get(s.id)
      // 孙代理的 catalog 写在它父会话里：先查当前会话，再查其父会话
      const catalog = host.projection(sessionId).agents.get(s.id)
        ?? (s.parentSession ? host.projection(s.parentSession).agents.get(s.id) : undefined)
      return {
        id: s.id, name: s.name, label: catalog?.label ?? '',
        status: s.retiredAt ? 'retired' : (rt?.activeRun ? 'running' : 'idle'),
        mode: s.origin ?? 'spawn',
      }
    })
  }

  isDescendant(s: SessionHeader, ancestorId: string): boolean {
    let cur: SessionHeader | null = s
    while (cur?.parentSession) {
      if (cur.parentSession === ancestorId) return true
      cur = this.host.store.getSession(cur.parentSession)
    }
    return false
  }

  retire(sessionId: string, reason: string) {
    const host = this.host
    const header = host.store.getSession(sessionId)
    if (!header) throw new Error('未知 session')
    // 清理策略：归档（retire）保留 worktree 目录与分支（会话可恢复、用户可检查），
    // 永久删除（Host.deleteSession）才移除 worktree 目录并保留分支 aganto/<id>。
    // 级联归档所有后代（子代理不留在后台继续跑）
    const all = host.store.listSessions(header.projectId)
    const ids = [sessionId]
    const walk = (id: string) => { for (const s of all) if (s.parentSession === id && !ids.includes(s.id)) { ids.push(s.id); walk(s.id) } }
    walk(sessionId)
    for (const id of ids) {
      const h = id === sessionId ? header : host.store.getSession(id)
      if (!h) continue
      h.retiredAt = Date.now()
      host.store.putSession(h)
      const rt = host.runtimes.get(id)
      if (rt) {
        rt.header = h
        rt.pendingInsert = null
        rt.injections = []
        rt.queueHold = true
      }
      for (const q of host.store.queueList(h.projectId)) {
        if (q.sessionId === id) host.store.queueRemove(q.id)
      }
      host.interrupt(id, 'hard', { tree: false })
      if (h.parentSession) {
        host.commit([{ t: 'subagent/retired', projectId: h.projectId, sessionId: h.parentSession, payload: { childId: id, reason } }])
      }
      host.broadcast({ type: 'session', sessionId: id, name: h.name, retiredAt: h.retiredAt })
    }
    host.broadcastQueue(header.projectId)
  }
}
