// 会话恢复选择（纯函数，便于 bun test）
// 规则：
//  - localStorage 存的 '' 表示用户显式新建草稿 → 保持草稿，不跳回上一会话
//  - localStorage 存的会话仍存在（含子会话）→ 恢复到它
//  - 否则回退到该项目最近的根会话

export interface RestorableSession {
  id: string
  projectId: string
  createdAt: number
  retiredAt?: number | null
  parentSession?: string | null
  eventCount?: number
}

export function pickRestorableSessionId(
  sessions: RestorableSession[],
  projectId: string,
  savedId: string | null,
): string {
  if (savedId === '') return '' // 显式草稿
  const byId = new Map(sessions.map(s => [s.id, s]))
  if (savedId) {
    const saved = byId.get(savedId)
    // 子会话也允许恢复（只要还属于该项目且未归档）
    if (saved && saved.projectId === projectId && !saved.retiredAt) return saved.id
  }
  const candidates = sessions
    .filter(s => s.projectId === projectId && !s.parentSession && !s.retiredAt && (s.eventCount ?? 0) > 0)
    .sort((a, b) => b.createdAt - a.createdAt)
  return candidates[0]?.id || ''
}
