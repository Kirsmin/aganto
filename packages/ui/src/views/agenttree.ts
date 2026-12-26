// 侧栏会话树纯逻辑：根会话定位、子树行构建、展开/折叠状态（便于 bun test）
import { resolveAgentStatus } from '../agentStatus'
import { sessionTitle } from '../utils'

export interface TreeSessionLike {
  id: string
  parentSession?: string | null
  name?: string | null
  createdAt?: number
  retiredAt?: number | null
}

export interface AgentCatalogLike {
  id?: string
  childId?: string
  name?: string
  status?: string
  retired?: boolean
}

export interface TreeChildRow {
  id: string
  name: string
  depth: number
  retired: boolean
  status: string
}

/** 沿 parentSession 链向上找到根会话 id（带环保护；父记录缺失时返回最顶层已知祖先） */
export function rootSessionIdOf(id: string, sessions: TreeSessionLike[]): string {
  if (!id) return ''
  const byId = new Map(sessions.map(s => [s.id, s]))
  let cur = id
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const p = byId.get(cur)?.parentSession
    if (!p) break
    cur = p
  }
  return cur || id
}

/** 根会话下全部后代（DFS、按创建时间排序）；名称优先取子代理目录名，状态以实时 sessionRuns 为准 */
export function childRowsForRoot(
  rootId: string,
  sessions: TreeSessionLike[],
  agents: AgentCatalogLike[],
  sessionRuns: Record<string, { status?: string } | undefined>,
): TreeChildRow[] {
  if (!rootId) return []
  const childrenOf = new Map<string, TreeSessionLike[]>()
  for (const s of sessions) {
    if (!s.parentSession) continue
    const arr = childrenOf.get(s.parentSession) || []
    arr.push(s)
    childrenOf.set(s.parentSession, arr)
  }
  for (const arr of childrenOf.values()) arr.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const catalogById = new Map<string, AgentCatalogLike>()
  for (const a of agents || []) {
    const id = a.id || a.childId
    if (id && !catalogById.has(id)) catalogById.set(id, a)
  }
  const out: TreeChildRow[] = []
  const seen = new Set<string>([rootId])
  const walk = (pid: string, depth: number) => {
    for (const s of childrenOf.get(pid) || []) {
      if (seen.has(s.id)) continue
      seen.add(s.id)
      const cat = catalogById.get(s.id)
      const retired = !!s.retiredAt || cat?.status === 'retired' || !!cat?.retired
      out.push({
        id: s.id,
        name: sessionTitle(cat?.name || s.name),
        depth,
        retired,
        status: resolveAgentStatus(sessionRuns[s.id]?.status, cat?.status, { retired }),
      })
      walk(s.id, depth + 1)
    }
  }
  walk(rootId, 1)
  return out
}

/** 展开状态：显式切换过以显式值为准；否则当前会话所在的根会话默认展开 */
export function isTreeExpanded(explicit: Record<string, boolean>, rootId: string, anchorRootId: string): boolean {
  if (rootId in explicit) return explicit[rootId]
  return !!rootId && rootId === anchorRootId
}

/** 点击主会话名称：在展开/折叠之间切换，返回切换后的状态 */
export function toggleTree(explicit: Record<string, boolean>, rootId: string, anchorRootId: string): boolean {
  const next = !isTreeExpanded(explicit, rootId, anchorRootId)
  explicit[rootId] = next
  return next
}
