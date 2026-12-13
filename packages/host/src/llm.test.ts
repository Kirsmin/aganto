import { describe, test, expect } from 'bun:test'
import { buildRequestBody, parseUsage, streamChat } from './llm.js'
import { mockProvider } from './mock-provider.js'
import type { ProviderProfile } from '@aganto/schema'

const base: ProviderProfile = {
  id: 'x', baseURL: 'http://localhost', apiKey: 'k', model: 'm',
  thinking: 'off', reasoningPassback: 'always', supportsTools: true,
  cacheUsageFields: 'none', ignoredParams: [], toolChoiceRestricted: false,
}

describe('capability 硬规则', () => {
  test('thinking 下采样参数静默失效；tool_choice 不用 required', () => {
    const body = buildRequestBody({ ...base, thinking: 'high' }, [], [{ type: 'function', function: { name: 't', description: '', parameters: {} } }], { temperature: 0.7 }, true)
    expect(body.temperature).toBeUndefined()
    expect(body.presence_penalty).toBeUndefined()
    expect(body.frequency_penalty).toBeUndefined()
    expect(body.tool_choice).toBe('auto')
  })
  test('非 thinking 保留 temperature；ignoredParams 剔除', () => {
    const body = buildRequestBody({ ...base, ignoredParams: ['stream_options'] }, [], undefined, { temperature: 0.3 }, true)
    expect(body.temperature).toBe(0.3)
    expect(body.stream_options).toBeUndefined()
  })
  test('usage 解析 deepseek/openai 缓存字段 + 计价', () => {
    const ds = parseUsage({ ...base, cacheUsageFields: 'deepseek', price: { input: 2, output: 8, cacheHit: 0.5 } },
      { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 600 })
    expect(ds.cacheHitTokens).toBe(600)
    expect(ds.cacheMissTokens).toBe(400)
    expect(ds.cost).toBeCloseTo((400 * 2 + 600 * 0.5 + 100 * 8) / 1e6)
    const oa = parseUsage({ ...base, cacheUsageFields: 'openai' },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } })
    expect(oa.cacheHitTokens).toBe(40)
  })
})

describe('SSE 流式', () => {
  test('partial tool_call 分片合并 + reasoning + usage', async () => {
    const mock = mockProvider(() => ({
      reasoning: '想一想',
      toolCalls: [{ id: 'c1', name: 'Read', args: { file_path: '/a/b.txt' } }],
    }))
    const ctrl = new AbortController()
    const deltas: string[] = []
    const r = await streamChat({ ...base, baseURL: mock.url }, { model: 'm', messages: [], stream: true }, ctrl.signal, {
      onDelta: (kind, text) => deltas.push(kind),
    }, [1, 1, 1, 1, 1])
    mock.stop()
    expect(r.message.reasoning_content).toBe('想一想')
    expect(r.message.tool_calls?.[0].function.arguments).toBe('{"file_path":"/a/b.txt"}')
    expect(r.stopReason).toBe('tool_calls')
    expect(r.usage.inputTokens).toBe(100)
    expect(deltas).toContain('reasoning')
    expect(deltas).toContain('tool-args')
  })

  test('5xx 重试后成功；4xx 不重试', async () => {
    let n = 0
    const mock = mockProvider(() => {
      n++
      return n <= 2 ? { httpError: 503 } : { content: 'ok' }
    })
    const r = await streamChat({ ...base, baseURL: mock.url }, { model: 'm', messages: [], stream: true }, new AbortController().signal, {}, [1, 1, 1, 1, 1])
    mock.stop()
    expect(r.message.content).toBe('ok')
    expect(n).toBe(3)
    let m = 0
    const mock2 = mockProvider(() => { m++; return { httpError: 401 } })
    await expect(streamChat({ ...base, baseURL: mock2.url }, { model: 'm', messages: [], stream: true }, new AbortController().signal, {}, [1, 1, 1, 1, 1])).rejects.toThrow('401')
    mock2.stop()
    expect(m).toBe(1)
  })

  test('abort 立即终止不重试', async () => {
    const mock = mockProvider(() => ({ content: 'x'.repeat(200), chunks: 20, chunkDelayMs: 20 }))
    const ctrl = new AbortController()
    const p = streamChat({ ...base, baseURL: mock.url }, { model: 'm', messages: [], stream: true }, ctrl.signal, {}, [1, 1, 1, 1, 1])
    setTimeout(() => ctrl.abort(), 50)
    await expect(p).rejects.toThrow()
    mock.stop()
  })
})
