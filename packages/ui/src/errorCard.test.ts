import { describe, test, expect } from 'bun:test'
import { classifyError } from '@aganto/schema'
import { turnHasProgress, errorCardPresentation, turnErrorInfo } from './errorCard'

describe('错误卡片动作与进度判定（行为层，不断言文案）', () => {
  test('turnHasProgress 依据模型响应、工具或文本块判断回合是否已有产出', () => {
    expect(turnHasProgress({ blocks: [] })).toBe(false)
    expect(turnHasProgress({ sawResponse: true, blocks: [] })).toBe(true)
    expect(turnHasProgress({ tools: [{ callId: '1' }], blocks: [] })).toBe(true)
    expect(turnHasProgress({ blocks: [{ kind: 'text', text: '已生成一段文字' }] })).toBe(true)
  })

  test('可恢复类恒为 continue；仅无产出的 invalid-request 为 retry', () => {
    const q = classifyError('provider 429: {"error":{"message":"5-hour usage limit reached"}}')
    const pQ = errorCardPresentation(q, { hadProgress: false })
    expect(pQ.action).toBe('continue')
    expect(pQ.tone).toBe('warn')
    expect(pQ.secondaryAction).toBeNull()

    const n = classifyError(new Error('fetch failed'))
    expect(errorCardPresentation(n, { hadProgress: true }).action).toBe('continue')

    const bad = classifyError({ status: 400, message: 'invalid parameter', code: 'invalid_request_error' })
    expect(errorCardPresentation(bad, { hadProgress: false }).action).toBe('retry')
    expect(errorCardPresentation(bad, { hadProgress: true }).action).toBe('continue')

    const ctx = classifyError('context_length_exceeded')
    expect(errorCardPresentation(ctx, { hadProgress: true }).action).toBe('compact')
    expect(errorCardPresentation(ctx, { hadProgress: true }).secondaryAction).toBe('continue')

    const auth = classifyError({ status: 401, message: 'invalid_api_key' })
    expect(errorCardPresentation(auth, { hadProgress: false }).action).toBe('settings')
    expect(errorCardPresentation(auth, { hadProgress: false }).secondaryAction).toBe('retry')
    expect(errorCardPresentation(auth, { hadProgress: true }).secondaryAction).toBe('continue')

    const cf = classifyError('content_filter triggered')
    expect(errorCardPresentation(cf, { hadProgress: false }).action).toBe('none')
  })

  test('老事件缺少 errorInfo 时回退用 error 字符串即时分类', () => {
    const info = turnErrorInfo({ error: 'provider 429: {"error":{"message":"5-hour usage limit"}}' })
    expect(info?.kind).toBe('quota-window')
    expect(turnErrorInfo({ error: '' })).toBeNull()
  })
})
