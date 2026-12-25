// 回合级操作纯函数：分叉边界与失败重试的用户消息定位（避免用全 session 最后一条用户文本）
export interface TurnUserMessage {
  seq: number
  text: string
  attachments: any[]
}

function isUserMessage(e: any): boolean {
  return e?.t === 'user.msg' && (e?.payload?.source ?? 'user') === 'user'
}

function toUserMessage(e: any): TurnUserMessage {
  const p = e?.payload || {}
  return {
    seq: e.seq,
    text: typeof p.text === 'string' ? p.text : '',
    attachments: Array.isArray(p.attachments) ? p.attachments : [],
  }
}

/** 从该用户消息处分支：返回「该消息之前」的事件 seq（分支会话不包含本条消息；UI 预填原文） */
export function forkSeqBeforeUser(events: any[], userSeq: number): number {
  let prev = 0
  for (const e of events) {
    const seq = Number(e?.seq ?? 0)
    if (seq < userSeq && seq > prev) prev = seq
  }
  return prev
}

/**
 * 找到失败回合对应的用户消息：优先按 runId 精确匹配（user.msg 与 run 同 runId 落盘），
 * 回退到该回合最后事件之前最近的一条用户消息。
 */
export function userMessageForTurn(events: any[], turn: { runId?: string | null; lastSeq?: number }): TurnUserMessage | null {
  if (turn.runId) {
    const match = events.find((e) => isUserMessage(e) && e.runId === turn.runId)
    if (match) return toUserMessage(match)
  }
  const before = events.filter((e) => isUserMessage(e) && (turn.lastSeq == null || Number(e.seq) < Number(turn.lastSeq)))
  const last = before[before.length - 1]
  return last ? toUserMessage(last) : null
}
