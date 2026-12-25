import { describe, test, expect } from 'bun:test'
import { forkSeqBeforeUser, userMessageForTurn } from './turnActions'

const events = [
  { seq: 1, t: 'user.msg', runId: 'r1', payload: { text: '第一问', source: 'user' } },
  { seq: 2, t: 'run.started', runId: 'r1', payload: {} },
  { seq: 3, t: 'llm.response', runId: 'r1', payload: {} },
  { seq: 4, t: 'run.finished', runId: 'r1', payload: { stopReason: 'error', error: 'boom' } },
  { seq: 5, t: 'user.msg', runId: 'r2', payload: { text: '第二问', source: 'user', attachments: [{ blobRef: 'a', name: 'f.png', mediaType: 'image/png', size: 1, kind: 'image' }] } },
  { seq: 6, t: 'run.started', runId: 'r2', payload: {} },
  { seq: 7, t: 'llm.response', runId: 'r2', payload: {} },
  { seq: 9, t: 'user.msg', runId: 'r3', payload: { text: '代理注入', source: 'agent-message', from: 'a' } },
]

describe('回合级分叉与重试定位', () => {
  test('forkSeqBeforeUser 返回该用户消息之前的 seq（不含该消息本身）', () => {
    expect(forkSeqBeforeUser(events, 1)).toBe(0)
    expect(forkSeqBeforeUser(events, 5)).toBe(4)
    expect(forkSeqBeforeUser(events, 9)).toBe(7)
  })

  test('userMessageForTurn 按 runId 精确匹配该回合的用户消息（含附件）', () => {
    const m1 = userMessageForTurn(events, { runId: 'r1', lastSeq: 4 })
    expect(m1).toEqual({ seq: 1, text: '第一问', attachments: [] })
    // 重试较早的失败回合，不应拿到全 session 最后一条用户文本
    const m2 = userMessageForTurn(events, { runId: 'r1', lastSeq: 4 })
    expect(m2!.text).toBe('第一问')
    const m3 = userMessageForTurn(events, { runId: 'r2', lastSeq: 7 })
    expect(m3!.text).toBe('第二问')
    expect(m3!.attachments.length).toBe(1)
  })

  test('无 runId 时回退到该回合之前最近一条用户消息；忽略非用户注入', () => {
    const fallback = userMessageForTurn(events, { lastSeq: 8 })
    expect(fallback!.text).toBe('第二问')
    expect(userMessageForTurn([events[7]], { lastSeq: 9 })).toBeNull()
  })
})
