import { describe, test, expect } from 'bun:test'
import { buildRequestBody, chatToResponsesInput, parseRetryAfterMs, parseUsage, sleepAbortable, streamChat, applyProviderTier, fetchProviderModels, modelsEndpoint } from './llm.js'
import { mockProvider } from './mock-provider.js'
import { resolveProviderModel, providerModels, ToolParams, type ProviderProfile } from '@aganto/schema'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { createBuiltinTools } from '@aganto/tools'

function providerModelsLegacy(): string {
  return providerModels({ model: 'legacy-m' })[0]?.model ?? ''
}

const base: ProviderProfile = {
  id: 'x', baseURL: 'http://localhost', apiKey: 'k', model: 'm',
  thinking: 'off', reasoningPassback: 'always', supportsTools: true,
  cacheUsageFields: 'default', ignoredParams: [], vision: false, apiStyle: 'chat',
}

describe('capability 硬规则', () => {
  test('thinking 下不发送温度等采样参数；tool_choice 不用 required', () => {
    const body = buildRequestBody({ ...base, thinking: 'high' }, [], [{ type: 'function', function: { name: 't', description: '', parameters: {} } }], { maxTokens: 64 }, true)
    expect(body.temperature).toBeUndefined()
    expect(body.presence_penalty).toBeUndefined()
    expect(body.frequency_penalty).toBeUndefined()
    expect(body.max_tokens).toBe(64)
    expect(body.tool_choice).toBe('auto')
  })
  test('温度不进入请求体；ignoredParams 剔除', () => {
    const body = buildRequestBody({ ...base, ignoredParams: ['stream_options'] }, [], undefined, {}, true)
    expect('temperature' in body).toBe(false)
    expect(body.stream_options).toBeUndefined()
  })
  test('usage 缓存统一默认模式：自动识别各常见缓存字段；旧 deepseek/openai/none 配置结果一致（兼容）', () => {
    for (const mode of ['default', 'deepseek', 'openai', 'none'] as const) {
      const p = { ...base, cacheUsageFields: mode }
      const ds = parseUsage(p, { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 400 })
      expect(ds).toEqual({ inputTokens: 1000, outputTokens: 100, cacheHitTokens: 600, cacheMissTokens: 400 })
      // deepseek 旧值配置下也识别 OpenAI details；openai 旧值配置下也识别 deepseek 字段
      expect(parseUsage(p, { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } }).cacheHitTokens).toBe(40)
      expect(parseUsage(p, { prompt_tokens: 200, completion_tokens: 5, cached_tokens: 128 }).cacheHitTokens).toBe(128)
      expect(parseUsage(p, { prompt_tokens: 200, completion_tokens: 5, cache_read_input_tokens: 64 }).cacheHitTokens).toBe(64)
      expect(parseUsage(p, { prompt_tokens: 50, completion_tokens: 5 }).cacheMissTokens).toBe(50)
    }
  })

  test('thinkingLevels 各档位独立映射：覆盖同名字段并回退到 thinkingOn/thinkingOff', () => {
    const p: ProviderProfile = {
      ...base, thinking: 'low',
      thinkingOn: { reasoning_effort: 'medium', enable_thinking: true, shared_flag: 1 },
      thinkingOff: { enable_thinking: false },
      thinkingLevels: {
        off: { thinking: { type: 'disabled' } },
        low: { reasoning_effort: 'low', thinking: { type: 'enabled' } },
        max: { reasoning_effort: 'max' },
      },
    }
    const low = buildRequestBody(p, [], undefined, {}, true)
    expect(low.reasoning_effort).toBe('low')
    expect(low.enable_thinking).toBe(true)
    expect(low.shared_flag).toBe(1)
    expect(low.thinking).toEqual({ type: 'enabled' })
    const max = buildRequestBody({ ...p, thinking: 'max' }, [], undefined, {}, true)
    expect(max.reasoning_effort).toBe('max')
    // max 未单独写 thinking 字段，不串 low 的 thinking 配置
    expect(max.thinking).toBeUndefined()
    const off = buildRequestBody({ ...p, thinking: 'off' }, [], undefined, {}, true)
    expect(off.enable_thinking).toBe(false)
    expect(off.thinking).toEqual({ type: 'disabled' })
    // 未配置档位映射时兼容旧 thinkingOn
    const mid = buildRequestBody({ ...p, thinking: 'medium' }, [], undefined, {}, true)
    expect(mid.reasoning_effort).toBe('medium')
  })

  test('resolveProviderModel 合并模型列表条目覆盖（思考/窗口/上限/图片/思考映射）', () => {
    const p: ProviderProfile = {
      ...base, model: 'm1', thinking: 'off', defaultMaxTokens: 1000, contextWindow: 32000,
      thinkingLevels: { high: { reasoning_effort: 'high' } },
      models: [
        { model: 'm1' },
        { model: 'm2', thinking: 'high', contextWindow: 200000, defaultMaxTokens: 8192, vision: true, thinkingLevels: { high: { reasoning_effort: 'high', extra_m: 1 } } },
      ],
    }
    const m2 = resolveProviderModel(p, 'm2')
    expect(m2.model).toBe('m2')
    expect(m2.thinking).toBe('high')
    expect(m2.contextWindow).toBe(200000)
    expect(m2.defaultMaxTokens).toBe(8192)
    expect(m2.vision).toBe(true)
    expect(buildRequestBody(m2, [], undefined, {}, true).reasoning_effort).toBe('high')
    // 未指定模型名取列表首个
    expect(resolveProviderModel(p).model).toBe('m1')
    // 旧配置无 models 时回退 model 字段
    expect(providerModelsLegacy()).toBe('legacy-m')
  })

  test('fetchProviderModels：自动获取 /models，去除多余 chat/completions 后缀，带认证与自定义头/query', async () => {
    const mock = mockProvider(() => ({ content: 'ok' }), { models: ['gpt-a', 'gpt-b', 'gpt-a', 'deepseek-chat'] })
    try {
      expect(modelsEndpoint({ baseURL: mock.url + '/chat/completions', query: { api_version: '2024' } })).toBe(`${mock.url}/models?api_version=2024`)
      const r = await fetchProviderModels({ baseURL: mock.url + '/chat/completions', apiKey: 'sk-test', headers: { 'X-Org': 'o1' }, query: { api_version: '2024' } })
      expect(r.ok).toBe(true)
      expect(r.models).toEqual(['gpt-a', 'gpt-b', 'deepseek-chat'])
      expect(mock.modelRequests[0].authorization).toBe('Bearer sk-test')
      expect(mock.modelRequests[0].headers['x-org']).toBe('o1')
      const bad = await fetchProviderModels({ baseURL: mock.url.replace('/v1', '/other'), apiKey: 'k' })
      expect(bad.ok).toBe(false)
      expect(bad.models).toEqual([])
      const deniedMock = mockProvider(() => ({ content: 'ok' }), { modelsStatus: 401 })
      try {
        const d = await fetchProviderModels({ baseURL: deniedMock.url, apiKey: 'bad' })
        expect(d.ok).toBe(false)
        expect(d.error).toContain('401')
      } finally { deniedMock.stop() }
    } finally { mock.stop() }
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
    const off = buildRequestBody({ ...configured, thinking: 'off' }, [], undefined, {}, true)
    expect(off.enable_thinking).toBe(false)
    expect(off.reasoning_effort).toBeUndefined()
    expect(off.custom_field).toBe(42)
    expect(off.temperature).toBeUndefined()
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

describe('工具 JSON Schema 请求体兼容', () => {
  const toolsOf = (defs: { name: string; description: string; params: any }[]) =>
    defs.map((d) => ({ type: 'function' as const, function: { name: d.name, description: d.description, parameters: zodToJsonSchema(d.params, { target: 'openApi3' }) } }))

  test('openApi3 布尔 exclusiveMinimum/Maximum 在 chat 与 responses 请求体中转为数值且不修改原对象', () => {
    const schema = z.object({
      n: z.number().int().positive().optional(),
      m: z.number().lt(10).optional(),
      arr: z.array(z.number().gt(-5)),
    })
    const tools = [{ type: 'function' as const, function: { name: 'bounds', description: '', parameters: zodToJsonSchema(schema, { target: 'openApi3' }) as any } }]
    expect(tools[0].function.parameters.properties.n.exclusiveMinimum).toBe(true)

    const chat = buildRequestBody(base, [], tools, {}, true)
    const cp = chat.tools[0].function.parameters
    expect(cp.properties.n).toEqual({ type: 'integer', exclusiveMinimum: 0 })
    expect(cp.properties.m).toEqual({ type: 'number', exclusiveMaximum: 10 })
    expect(cp.properties.arr.items).toEqual({ type: 'number', exclusiveMinimum: -5 })

    const resp = buildRequestBody({ ...base, apiStyle: 'responses' }, [], tools, {}, true)
    expect(resp.tools[0].parameters.properties.n).toEqual({ type: 'integer', exclusiveMinimum: 0 })

    expect(tools[0].function.parameters.properties.n.exclusiveMinimum).toBe(true)
  })

  test('全部内置工具（含计划模式 present_plan）出站请求体不含布尔 exclusive 边界，Bash timeout 为整数 minimum:1', () => {
    const defs = createBuiltinTools().filter((d) => d.name !== 'present_plan')
    const tools = toolsOf([...defs, { name: 'present_plan', description: '', params: ToolParams.present_plan }])
    for (const style of ['chat', 'responses'] as const) {
      const body = buildRequestBody({ ...base, apiStyle: style }, [], tools, {}, true)
      const raw = JSON.stringify(body.tools)
      expect(raw).not.toContain('"exclusiveMinimum":true')
      expect(raw).not.toContain('"exclusiveMinimum":false')
      expect(raw).not.toContain('"exclusiveMaximum":true')
      expect(raw).not.toContain('"exclusiveMaximum":false')
      const bash = body.tools.find((t: any) => (t.function?.name ?? t.name) === 'Bash')
      const params = bash.function?.parameters ?? bash.parameters
      expect(params.properties.timeout).toEqual({ type: 'integer', minimum: 1 })
    }
    expect(ToolParams.Bash.safeParse({ command: 'ls', timeout: 1000 }).success).toBe(true)
    expect(ToolParams.Bash.safeParse({ command: 'ls', timeout: 0 }).success).toBe(false)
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

describe('tool_call id 标准化与流式分片健壮性', () => {
  const sseServer = (frames: any[]) => Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch() {
      const body = frames.map((f) => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n'
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    },
  })

  test('缺少 index 的并行工具分片：续片归入当前调用、新 id 开新调用，不串参数也不拼错名称', async () => {
    const srv = sseServer([
      { choices: [{ index: 0, delta: { tool_calls: [{ id: 'Grep:162', type: 'function', function: { name: 'Grep', arguments: '' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '{"pattern":"a"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ id: 'Grep:163', type: 'function', function: { name: 'Grep', arguments: '' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '{"pattern":"b"}' } }] }, finish_reason: 'tool_calls' }] },
    ])
    try {
      const r = await streamChat({ ...base, baseURL: `http://127.0.0.1:${srv.port}/v1` }, { model: 'm', messages: [], stream: true }, new AbortController().signal, {}, [1])
      expect(r.message.tool_calls?.length).toBe(2)
      expect(r.message.tool_calls?.[0].function).toEqual({ name: 'Grep', arguments: '{"pattern":"a"}' })
      expect(r.message.tool_calls?.[1].function).toEqual({ name: 'Grep', arguments: '{"pattern":"b"}' })
      expect(r.message.tool_calls?.map((t) => t.id)).toEqual(['Grep_162', 'Grep_163'])
    } finally { srv.stop(true) }
  })

  test('复用同一 index=0 推送不同 id 的新工具调用：不覆盖前一个调用 id/参数', async () => {
    const srv = sseServer([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'Read', arguments: '{"x":1}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_b', function: { name: 'Read', arguments: '{"x":2}' } }] }, finish_reason: 'tool_calls' }] },
    ])
    try {
      const r = await streamChat({ ...base, baseURL: `http://127.0.0.1:${srv.port}/v1` }, { model: 'm', messages: [], stream: true }, new AbortController().signal, {}, [1])
      expect(r.message.tool_calls?.map((t) => [t.id, t.function.arguments])).toEqual([['call_a', '{"x":1}'], ['call_b', '{"x":2}']])
    } finally { srv.stop(true) }
  })

  test('工具名先于参数下发（带 toolIndex/toolName），累积/重复全名不拼接错乱，无名续片归入同槽', async () => {
    const srv = sseServer([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'cA', type: 'function', function: { name: 'Mul', arguments: '' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'tiEdit' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'MultiEdit' } }] }, finish_reason: null }] }, // 重复全名
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"file_path":"src/a.ts",' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"edits":[]}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'cB', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] }, finish_reason: 'tool_calls' }] },
    ])
    const seen: Array<{ text: string; callId?: string; toolIndex?: number; toolName?: string }> = []
    try {
      const r = await streamChat({ ...base, baseURL: `http://127.0.0.1:${srv.port}/v1` }, { model: 'm', messages: [], stream: true }, new AbortController().signal, {
        onDelta: (kind, text, callId, meta) => { if (kind === 'tool-args') seen.push({ text, callId, toolIndex: meta?.toolIndex, toolName: meta?.toolName }) },
      }, [1])
      expect(r.message.tool_calls?.map((t) => t.function.name)).toEqual(['MultiEdit', 'Bash'])
      expect(r.message.tool_calls?.[0].function.arguments).toBe('{"file_path":"src/a.ts","edits":[]}')

      const firstArgIdx = seen.findIndex((d) => d.toolIndex === 0 && d.text.length > 0)
      const firstNameIdx = seen.findIndex((d) => d.toolIndex === 0 && d.toolName === 'Mul')
      expect(firstNameIdx).toBeGreaterThanOrEqual(0)
      expect(firstNameIdx).toBeLessThan(firstArgIdx) // 工具名在第一个参数片之前就广播了
      // slot 0 名字广播序列：Mul → MultiEdit（重复的 MultiEdit 不重复发）
      const namesEmitted = seen.filter((d) => d.toolIndex === 0 && d.text === '').map((d) => d.toolName)
      expect(namesEmitted).toEqual(['Mul', 'MultiEdit'])
      // 无 id 的参数续片也带稳定 toolIndex=0 与当前名称
      const argEvents = seen.filter((d) => d.toolIndex === 0 && d.text.length > 0)
      expect(argEvents.every((d) => d.toolName === 'MultiEdit')).toBe(true)
      expect(argEvents.map((d) => d.text).join('')).toBe('{"file_path":"src/a.ts","edits":[]}')
      // 第二个并行工具 toolIndex=1
      expect(seen.filter((d) => d.toolIndex === 1).every((d) => d.toolName === 'Bash')).toBe(true)
    } finally { srv.stop(true) }
  })

  test('Responses：工具名在 output_item.added 即广播；toolIndex 不受 reasoning output_index 偏移；done 补齐差额且不重复组装', async () => {
    const srv = sseServer([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'e', summary: [] } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r1', name: 'MultiEdit', arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"file_path":"src/r.ts"' },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: ',"edits":' }, // 仅 output_index 无 item_id 也归同槽
      { type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_1', arguments: '{"file_path":"src/r.ts","edits":[]}' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r1', name: 'MultiEdit', arguments: '{"file_path":"src/r.ts","edits":[]}' } },
      { type: 'response.output_item.added', output_index: 3, item: { type: 'function_call', id: 'fc_2', call_id: 'call_r2', name: 'Edit', arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 3, item_id: 'fc_2', delta: '{"file_path":"b.ts","old_string":"a","new_string":"b"}' },
      { type: 'response.output_item.done', output_index: 3, item: { type: 'function_call', id: 'fc_2', call_id: 'call_r2', name: 'Edit', arguments: '{"file_path":"b.ts","old_string":"a","new_string":"b"}' } },
      { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 20 } } },
    ])
    const seen: Array<{ text: string; toolIndex?: number; toolName?: string }> = []
    try {
      const r = await streamChat({ ...base, apiStyle: 'responses' as const, baseURL: `http://127.0.0.1:${srv.port}/v1` }, { model: 'm', input: [], stream: true }, new AbortController().signal, {
        onDelta: (kind, text, _callId, meta) => { if (kind === 'tool-args') seen.push({ text, toolIndex: meta?.toolIndex, toolName: meta?.toolName }) },
      }, [1])
      expect(r.message.tool_calls?.map((t) => [t.id, t.function.name, t.function.arguments])).toEqual([
        ['call_r1', 'MultiEdit', '{"file_path":"src/r.ts","edits":[]}'],
        ['call_r2', 'Edit', '{"file_path":"b.ts","old_string":"a","new_string":"b"}'],
      ])
      expect(r.message.responses_items?.filter((i: any) => i.type === 'function_call').length).toBe(2)

      const idxName0 = seen.findIndex((d) => d.toolIndex === 0 && d.toolName === 'MultiEdit' && d.text === '')
      const idxArg0 = seen.findIndex((d) => d.toolIndex === 0 && d.text.length > 0)
      expect(idxName0).toBeGreaterThanOrEqual(0)
      expect(idxName0).toBeLessThan(idxArg0)
      // toolIndex 是密集函数序号：output_index=3 的第二个函数对应 toolIndex=1
      expect(seen.filter((d) => d.toolIndex === 1 && d.text).map((d) => d.text).join('')).toBe('{"file_path":"b.ts","old_string":"a","new_string":"b"}')
      expect(seen.some((d) => (d.toolIndex as number) > 1)).toBe(false)
      expect(seen.filter((d) => d.toolIndex === 0 && d.text).map((d) => d.text).join('')).toBe('{"file_path":"src/r.ts","edits":[]}')
    } finally { srv.stop(true) }
  })

  test('buildRequestBody / buildResponsesBody wire 出口兜底：脏输入也满足安全唯一 ID 与 1:1 配对', () => {
    const messy: any[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'Grep:162', function: { name: 'Grep', arguments: { pattern: 'x' } } }, { id: 'Grep:162', function: { name: 'Grep', arguments: '' } }] },
      { role: 'user', content: '打断' },
      { role: 'tool', tool_call_id: 'Grep:162', content: 'r1' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'Grep:162', function: { name: 'Grep', arguments: '{}' } }], responses_items: [
        { type: 'reasoning', id: 'rs1' },
        { type: 'function_call', call_id: 'Grep:162', name: 'Grep', arguments: '{}' },
        { type: 'function_call', call_id: 'extra_unmatched', name: 'Bash', arguments: '{}' },
      ] },
    ]
    const chat = buildRequestBody(base, messy, undefined, {}, true).messages
    const seen = new Set<string>()
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i]
      if (m.role === 'assistant' && m.tool_calls?.length) {
        for (let k = 0; k < m.tool_calls.length; k++) {
          const id = m.tool_calls[k].id
          expect(/^[a-zA-Z0-9_-]{1,64}$/.test(id)).toBe(true)
          expect(seen.has(id)).toBe(false)
          seen.add(id)
          expect(chat[i + 1 + k].role).toBe('tool')
          expect(chat[i + 1 + k].tool_call_id).toBe(id)
        }
        i += m.tool_calls.length
      } else expect(m.role).not.toBe('tool')
    }
    expect(chat.find((m: any) => m.tool_calls)?.tool_calls[0].function.arguments).toBe('{"pattern":"x"}')

    const resp = buildRequestBody({ ...base, apiStyle: 'responses' }, messy, undefined, {}, true).input
    const calls = resp.filter((i: any) => i.type === 'function_call')
    const outs = resp.filter((i: any) => i.type === 'function_call_output')
    expect(calls.length).toBe(3)
    expect(outs.length).toBe(3)
    expect(new Set(calls.map((c: any) => c.call_id)).size).toBe(3)
    for (const c of calls) expect(outs.filter((o: any) => o.call_id === c.call_id).length).toBe(1)
  })
})
