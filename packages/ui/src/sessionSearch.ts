import { sessionTitle } from './utils'

/** 多关键词（空格分隔）AND 匹配：命中会话标题、项目名或项目路径 */
export function matchSessionQuery(query: string, fields: Array<string | null | undefined>): boolean {
  const tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return true
  const hay = fields.map(f => String(f ?? '').toLowerCase()).join('\n')
  return tokens.every(t => hay.includes(t))
}

export function matchSessionSearch(query: string, s: { name?: string | null }, project?: { name?: string; path?: string } | null): boolean {
  return matchSessionQuery(query, [sessionTitle(s.name), project?.name, project?.path])
}

export type ArchiveSort = 'archived-desc' | 'created-desc' | 'name-asc'

export interface ArchiveFilterOptions {
  query: string
  projectId?: string // 'all' 或空 = 全部项目
  sort: ArchiveSort
  /** true = 归档列表也包含子会话（默认只看根会话，保持列表干净） */
  includeChildren?: boolean
}

export function filterArchivedSessions<T extends { id: string; name: string; projectId: string; createdAt: number; retiredAt?: number | null; parentSession?: string | null }>(
  sessions: T[],
  opts: ArchiveFilterOptions,
  projectLookup?: (projectId: string) => { name?: string; path?: string } | undefined,
): T[] {
  const rootsOnly = sessions.filter(s => !!s.retiredAt && (opts.includeChildren ? true : !s.parentSession))
  const scoped = opts.projectId && opts.projectId !== 'all' ? rootsOnly.filter(s => s.projectId === opts.projectId) : rootsOnly
  const q = String(opts.query || '').trim()
  const filtered = q ? scoped.filter(s => matchSessionQuery(q, [sessionTitle(s.name), projectLookup?.(s.projectId)?.name, projectLookup?.(s.projectId)?.path])) : scoped
  return [...filtered].sort((a, b) => {
    if (opts.sort === 'created-desc') return b.createdAt - a.createdAt
    if (opts.sort === 'name-asc') return sessionTitle(a.name).localeCompare(sessionTitle(b.name), 'zh')
    return (b.retiredAt || b.createdAt) - (a.retiredAt || a.createdAt)
  })
}

export function groupByProject<T extends { projectId: string }>(
  items: T[],
  projects: Array<{ id: string; name: string; path: string }>,
): Array<{ projectId: string; name: string; path: string; items: T[] }> {
  const order = new Map(projects.map((p, i) => [p.id, i]))
  const map = new Map<string, { projectId: string; name: string; path: string; items: T[] }>()
  for (const item of items) {
    let g = map.get(item.projectId)
    if (!g) {
      const p = projects.find(x => x.id === item.projectId)
      g = { projectId: item.projectId, name: p?.name || '未知项目', path: p?.path || '', items: [] }
      map.set(item.projectId, g)
    }
    g.items.push(item)
  }
  return [...map.values()].sort((a, b) => (order.get(a.projectId) ?? 999) - (order.get(b.projectId) ?? 999))
}
