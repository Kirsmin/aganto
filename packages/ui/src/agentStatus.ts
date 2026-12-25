// 子代理运行状态推导（纯函数，便于 bun test）
// store.sessionRuns 由 ws run 事件与持久化 run.started / run.finished 事件驱动，是「实时」来源；
// store.agents（subagent/catalog 快照）里的 status 只在 spawn 时写入，之后不会更新，
// 直接用 `a.status === 'running' || live === 'running'` 会让状态永久粘在「运行中」。

export function resolveAgentStatus(
  live: string | undefined | null,
  catalog: string | undefined | null,
  opts: { retired?: boolean } = {},
): string {
  if (opts.retired) return 'retired'
  const l = live || ''
  if (l === 'running' || l === 'waiting-approval' || l === 'paused') return l
  if (l === 'idle') return 'idle' // 明确收到过结束信号，优先于 catalog 的旧值
  const c = catalog || ''
  if (c === 'waiting-approval' || c === 'paused') return c
  if (c === 'retired') return 'retired'
  return c === 'running' ? 'running' : (c || 'idle')
}

export function isAgentBusy(status: string | undefined | null): boolean {
  const s = status || ''
  return s === 'running' || s === 'waiting-approval' || s === 'paused'
}
