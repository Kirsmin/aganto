import { describe, test, expect } from 'bun:test'
import { buildRequestBody, chatToResponsesInput, parseRetryAfterMs, parseUsage, sleepAbortable, streamChat, applyProviderTier } from './llm.js'
import { mockProvider } from './mock-provider.js'
import type { ProviderProfile } from '@aganto/schema'

const base: ProviderProfile = {
  id: 'x', baseURL: 'http://localhost', apiKey: 'k', model: 'm',
  thinking: 'off', reasoningPassback: 'always', supportsTools: true,
  cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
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
  test('usage 三计数：deepseek/openai 缓存字段；none 自动识别常见缓存字段，无缓存字段 miss=input', () => {
    const ds = parseUsage({ ...base, cacheUsageFields: 'deepseek' },
      { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 400 })
    expect(ds.cacheHitTokens).toBe(600)
    expect(ds.cacheMissTokens).toBe(400)
    expect(ds.outputTokens).toBe(100)
    const oa = parseUsage({ ...base, cacheUsageFields: 'openai' },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } })
    expect(oa.cacheHitTokens).toBe(40)
    expect(oa.cacheMissTokens).toBe(60)
    const none = parseUsage({ ...base, cacheUsageFields: 'none' }, { prompt_tokens: 50, completion_tokens: 5 })
    expect(none.cacheHitTokens).toBe(0)
    expect(none.cacheMissTokens).toBe(50)
    // none（未配置）也能识别 Moonshot 顶层 cached_tokens / OpenAI details / Anthropic cache_read_input_tokens
    expect(parseUsage({ ...base, cacheUsageFields: 'none' }, { prompt_tokens: 200, completion_tokens: 5, cached_tokens: 128 }).cacheHitTokens).toBe(128)
    expect(parseUsage({ ...base, cacheUsageFields: 'none' }, { prompt_tokens: 200, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 96 } }).cacheHitTokens).toBe(96)
    expect(parseUsage({ ...base, cacheUsageFields: 'none' }, { prompt_tokens: 200, completion_tokens: 5, cache_read_input_tokens: 64 }).cacheHitTokens).toBe(64)
  })

  test('thinking 映射完全由用户配置决定（无厂商预设/按模型名硬编码）', () => {
    const configured: ProviderProfile = {
      ...base, model: 'any-model', thinking: 'high', defaultMaxTokens: 9000,
      maxTokensParam: 'max_completion_tokens',
      thinkingOn: { reasoning_effort: 'high', enable_thinking: true },
      thinkingOff: { enable_thinking: false },
      extraBody: { custom_field: 42 },
    }
    const on = buildRequestBody(configured, [], undefined, {}, true)
    expect(on.reasoning_effort).toBe('high')
    expect(on.enable_thinking).toBe(true)
    expect(on.custom_field).toBe(42)
    expect(on.max_completion_tokens).toBe(9000)
    expect(on.max_tokens).toBeUndefined()
    expect(on.temperature).toBeUndefined()
    const off = buildRequestBody({ ...configured, thinking: 'off' }, [], undefined, { temperature: 0.2 }, true)
    expect(off.enable_thinking).toBe(false)
    expect(off.reasoning_effort).toBeUndefined()
    expect(off.custom_field).toBe(42)
    expect(off.temperature).toBe(0.2)
    // 未配置时绝不按模型名自动塞 reasoning_effort / max_completion_tokens（gpt-5 也只是普通模型）
    const plain = buildRequestBody({ ...base, model: 'gpt-5', thinking: 'high', defaultMaxTokens: 100 }, [], undefined, {}, true)
    expect(plain.reasoning_effort).toBeUndefined()
    expect(plain.max_tokens).toBe(100)
    expect(plain.max_completion_tokens).toBeUndefined()
    // ignoredParams 最后生效（可剔除用户额外字段）
    const ign = buildRequestBody({ ...configured, ignoredParams: ['reasoning_effort'] }, [], undefined, {}, true)
    expect(ign.reasoning_effort).toBeUndefined()
    // reasoningPassback=never 才剔除历史 reasoning_content；其余保留由用户/ provider 决定
    const msgs = [{ role: 'assistant', content: '', reasoning_content: 'r', _seq: 1 }]
    expect(buildRequestBody({ ...base, reasoningPassback: 'never' }, msgs, undefined, {}, true).messages[0].reasoning_content).toBeUndefined()
    expect(buildRequestBody({ ...base, reasoningPassback: 'always' }, msgs, undefined, {}, true).messages[0].reasoning_content).toBe('r')
  })

  test('用户自定义模型档位：覆盖 model / thinking / maxTokens（未知档位不生效）', () => {
    const p: ProviderProfile = {
      ...base, model: 'base-model', thinking: 'off', defaultMaxTokens: 1000,
      tiers: [
        { name: 'fast', model: 'small-model', thinking: 'off', maxTokens: 512 },
        { name: 'deep', model: 'big-model', thinking: 'high' },
      ],
    }
    const fast = applyProviderTier(p, 'fast')
    expect(fast.model).toBe('small-model')
    expect(fast.thinking).toBe('off')
    expect(fast.defaultMaxTokens).toBe(512)
    const deep = applyProviderTier(p, 'deep')
    expect(deep.model).toBe('big-model')
    expect(deep.thinking).toBe('high')
    expect(deep.defaultMaxTokens).toBe(1000)
    expect(applyProviderTier(p, 'missing')).toBe(p)
    expect(applyProviderTier(p, undefined)).toBe(p)
    const body = buildRequestBody({ ...deep, thinkingOn: { reasoning_effort: 'high' } }, [], undefined, {}, true)
    expect(body.model).toBe('big-model')
    expect(body.reasoning_effort).toBe('high')
  })

  test('Responses API：input 转换 + 用户配置 thinkingOn 映射 + 工具形状', () => {
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }], responses_items: [{ type: 'reasoning', id: 'rs1', encrypted_content: 'x' }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ]
    const body = buildRequestBody({
      ...base, apiStyle: 'responses', model: 'any-model', thinking: 'high',
      thinkingOn: { reasoning: { effort: 'high' }, include: ['reasoning.encrypted_content'] },
      thinkingOff: { reasoning: { effort: 'none' } },
    }, msgs, [{ type: 'function', function: { name: 'Read', description: 'd', parameters: {} } }], {}, true)
    expect(body.store).toBe(false)
    expect(body.reasoning).toEqual({ effort: 'high' })
    expect(body.include).toContain('reasoning.encrypted_content')
    expect(body.input.some((i: any) => i.type === 'reasoning' && i.id === 'rs1')).toBe(true)
    expect(body.input.some((i: any) => i.type === 'function_call' && i.call_id === 'c1')).toBe(true)
    expect(body.input.some((i: any) => i.type === 'function_call_output' && i.call_id === 'c1')).toBe(true)
    expect(body.tools[0]).toEqual({ type: 'function', name: 'Read', description: 'd', parameters: {}, strict: false })
    // 未配置 thinkingOn 时不自动生成 reasoning/include（无厂商硬编码）
    const plain = buildRequestBody({ ...base, apiStyle: 'responses', model: 'gpt-5', thinking: 'high' }, [{ role: 'user', content: 'hi' }], undefined, {}, true)
    expect(plain.reasoning).toBeUndefined()
    expect(plain.include).toBeUndefined()
    const off = buildRequestBody({ ...base, apiStyle: 'responses', thinking: 'off', thinkingOff: { reasoning: { effort: 'none' } } }, [{ role: 'user', content: 'hi' }], undefined, {}, true)
    expect(off.reasoning).toEqual({ effort: 'none' })
    expect(buildRequestBody({ ...base, apiStyle: 'responses', defaultMaxTokens: 500 }, [], undefined, {}, false).max_output_tokens).toBe(500)
  })

  test('重试可视化：onRetry 收到 attempt/delay/error', async () => {
    let n = 0
    const mock = mockProvider(() => { n++; return n <= 1 ? { httpError: 503 } : { content: 'ok' } })
    const retries: any[] = []
    const r = await streamChat({ ...base, baseURL: mock.url }, { model: 'm', messages: [], stream: true }, new AbortController().signal,
      { onRetry: (info) => retries.push(info) }, [1, 1, 1, 1, 1])
    mock.stop()
    expect(r.message.content).toBe('ok')
    expect(retries.length).toBe(1)
    expect(retries[0].attempt).toBe(1)
    expect(retries[0].error).toContain('503')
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

describe('Responses API 流式', () => {
  test('output_text/function_call/reasoning items 组装 + usage 三计数', async () => {
    const { mockResponsesProvider } = await import('./mock-provider.js')
    const mock = mockResponsesProvider(() => ({
      reasoning: '想一下',
      toolCalls: [{ id: 'c1', name: 'Read', args: { file_path: '/a.txt' } }],
    }))
    const profile = { ...base, baseURL: mock.url, apiStyle: 'responses' as const, model: 'gpt-5', thinking: 'high' as const }
    const body = buildRequestBody(profile, [{ role: 'user', content: 'hi' }], undefined, {}, true)
    const deltas: string[] = []
    const r = await streamChat(profile, body, new AbortController().signal, { onDelta: (kind) => deltas.push(kind) }, [1, 1, 1, 1, 1])
    mock.stop()
    expect(r.message.tool_calls?.[0].id).toBe('c1')
    expect(r.message.tool_calls?.[0].function.arguments).toBe('{"file_path":"/a.txt"}')
    expect(r.message.responses_items?.some((i: any) => i.type === 'reasoning')).toBe(true)
    expect(r.stopReason).toBe('tool_calls')
    expect(r.usage.inputTokens).toBe(100)
    expect(r.usage.cacheHitTokens).toBe(40)
    expect(r.usage.cacheMissTokens).toBe(60)
    expect(deltas).toContain('reasoning')
    expect(deltas).toContain('tool-args')
  })
})

describe('图片多模态发送', () => {
  test('chat：user 消息 content parts 原样保留（sanitize 白名单不吞数组）', () => {
    const parts = [
      { type: 'text', text: '[工具返回的图片]' },
      { type: 'image_url', image_url: { url: 'aganto-blob:' + 'a'.repeat(64) + ':image/png' } },
    ]
    const body = buildRequestBody({ ...base, vision: true } as any, [
      { role: 'user', content: 'hi' },
      { role: 'user', content: parts },
    ], undefined, {}, true)
    expect(Array.isArray(body.messages[1].content)).toBe(true)
    expect(body.messages[1].content[1].image_url.url).toContain('aganto-blob:')
  })

  test('responses：user 图片 parts → input_text / input_image；tool 输出仍为文本', async () => {
    const { chatToResponsesInput } = await import('./llm.js')
    const input = chatToResponsesInput([
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '[image] a.png' },
      { role: 'user', content: [
        { type: 'text', text: '[工具返回的图片]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] },
    ])
    expect(input[0].type).toBe('function_call')
    expect(input[1]).toEqual({ type: 'function_call_output', call_id: 'c1', output: '[image] a.png' })
    expect(input[2].content[0]).toEqual({ type: 'input_text', text: '[工具返回的图片]' })
    expect(input[2].content[1]).toEqual({ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' })
  })

  test('inlineBlobImages：占位 URL → data URL；非占位字符串不动；原对象不被改写', async () => {
    const { inlineBlobImages } = await import('./llm.js')
    const ref = 'a'.repeat(64)
    const body = { messages: [
      { role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: `aganto-blob:${ref}:image/png` } },
      ] },
      { role: 'user', content: 'https://example.com/a.png' },
    ] }
    const bytes = new Uint8Array([1, 2, 3])
    const out = inlineBlobImages(body, (r) => { expect(r).toBe(ref); return bytes })
    expect((out.messages[0].content as any)[1].image_url.url).toBe('data:image/png;base64,' + Buffer.from(bytes).toString('base64'))
    expect(out.messages[1].content).toBe('https://example.com/a.png')
    expect((body.messages[0].content as any)[1].image_url.url).toBe(`aganto-blob:${ref}:image/png`)
  })
})

describe('协议与流式回归', () => {
  test('parseRetryAfterMs：秒数与 HTTP 日期', () => {
    expect(parseRetryAfterMs('5')).toBe(5000)
    const now = Date.parse('2024-01-01T00:00:00Z')
    expect(parseRetryAfterMs('Mon, 01 Jan 2024 00:00:10 GMT', now)).toBe(10000)
    expect(parseRetryAfterMs('garbage')).toBeUndefined()
  })
  test('Responses 回放保留 responses_items 原始交错顺序', () => {
    const input = chatToResponsesInput([{
      role: 'assistant', content: 'hi',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
      responses_items: [
        { type: 'reasoning', id: 'r1' },
        { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
        { type: 'reasoning', id: 'r2' },
      ],
    }])
    expect(input.slice(0, 3).map((x: any) => x.type ?? x.role)).toEqual(['reasoning', 'function_call', 'reasoning'])
    expect(input[input.length - 1].role).toBe('assistant')
  })
  test('sleepAbortable 在 abort 时立即拒绝', async () => {
    const ac = new AbortController()
    const p = sleepAbortable(5000, ac.signal)
    ac.abort()
    await expect(p).rejects.toThrow()
  })
})
