// 测试用 OpenAI V1 兼容 mock：SSE 流式 + partial tool_call 分片 + usage
export interface ScriptStep {
  content?: string
  reasoning?: string
  toolCalls?: { id: string; name: string; args: any }[]
  delayMs?: number
  chunkDelayMs?: number
  chunks?: number
  httpError?: number
  holdMs?: number // 流中途挂起（abort 测试）
}

// 模拟真实 tokenizer：与 core 估算同形但系数略偏（ascii /3.5 而非 /4），供报价校准收敛测试
function promptTokens(body: any): number {
  const msgs = body?.messages
  if (!Array.isArray(msgs) || !msgs.length) return 100
  let n = 0
  for (const m of msgs) {
    n += 4
    for (const s of [m.content, m.reasoning_content]) {
      if (typeof s !== 'string') continue
      for (let i = 0; i < s.length; i++) n += s.charCodeAt(i) < 128 ? 1 / 3.5 : 1
    }
    if (m.tool_calls) for (const tc of m.tool_calls) n += (tc.function?.name?.length ?? 0) / 3.5 + (tc.function?.arguments?.length ?? 0) / 3.5
  }
  return Math.ceil(n)
}

export function mockProvider(handler: (body: any, index: number) => ScriptStep | Promise<ScriptStep>, opts: { models?: string[]; modelsStatus?: number } = {}) {
  const requests: any[] = []
  const modelRequests: Array<{ url: string; authorization: string | null; headers: Record<string, string> }> = []
  const modelIds = [...(opts.models ?? ['mock-model'])]
  let index = 0
  let lastPrompt = 0
  const usageOf = (body: any) => {
    const prompt = promptTokens(body)
    const cached = lastPrompt > 0 ? Math.min(prompt, Math.floor(lastPrompt * 0.7)) : 0
    lastPrompt = prompt
    return { prompt_tokens: prompt, completion_tokens: 20, prompt_tokens_details: { cached_tokens: cached }, cached_tokens: cached }
  }
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const u = new URL(req.url)
      if (req.method === 'GET') {
        if (u.pathname !== '/v1/models') return Response.json({ error: 'not found' }, { status: 404 })
        const headers: Record<string, string> = {}
        req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
        modelRequests.push({ url: req.url, authorization: req.headers.get('authorization'), headers })
        if (opts.modelsStatus && opts.modelsStatus !== 200) {
          return Response.json({ error: { message: 'models denied' } }, { status: opts.modelsStatus })
        }
        return Response.json({ object: 'list', data: modelIds.map((id) => ({ id, object: 'model' })) })
      }
      const body = await req.json()
      requests.push(body)
      const step = await handler(body, index++)
      if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs))
      if (step.httpError) return new Response(JSON.stringify({ error: 'mock' }), { status: step.httpError })
      if (body.stream === false) {
        // 非流式（probe / reviewer）
        const message: any = { role: 'assistant', content: step.content ?? '' }
        if (step.reasoning) message.reasoning_content = step.reasoning
        if (step.toolCalls) message.tool_calls = step.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }))
        return Response.json({
          model: body.model, choices: [{ index: 0, message, finish_reason: step.toolCalls?.length ? 'tool_calls' : 'stop' }],
          usage: usageOf(body),
        })
      }
      const enc = new TextEncoder()
      const stream = new ReadableStream({
        async start(ctrl) {
          const send = (obj: any) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`))
          const delta = (d: any, finish?: string) => send({ choices: [{ index: 0, delta: d, finish_reason: finish ?? null }] })
          const pause = async () => { if (step.chunkDelayMs) await new Promise((r) => setTimeout(r, step.chunkDelayMs)) }
          try {
            if (step.reasoning) { delta({ reasoning_content: step.reasoning }); await pause() }
            if (step.content) {
              const n = step.chunks ?? 3
              const size = Math.max(1, Math.ceil(step.content.length / n))
              for (let i = 0; i < step.content.length; i += size) {
                delta({ content: step.content.slice(i, i + size) })
                await pause()
                if (step.holdMs && i === 0) await new Promise((r) => setTimeout(r, step.holdMs))
              }
            }
            if (step.toolCalls) {
              for (const [i, tc] of step.toolCalls.entries()) {
                const args = JSON.stringify(tc.args)
                const mid = Math.ceil(args.length / 2)
                delta({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: args.slice(0, mid) } }] })
                await pause()
                delta({ tool_calls: [{ index: i, function: { arguments: args.slice(mid) } }] })
                await pause()
              }
            }
            delta({}, step.toolCalls?.length ? 'tool_calls' : 'stop')
            send({ choices: [], usage: usageOf(body) })
            ctrl.enqueue(enc.encode('data: [DONE]\n\n'))
            ctrl.close()
          } catch { try { ctrl.close() } catch {} }
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    models: modelIds,
    modelRequests,
    stop: () => server.stop(true),
  }
}

export async function waitFor(cond: () => boolean, timeoutMs = 15000, intervalMs = 20): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

// ---------- Responses API mock ----------
export function mockResponsesProvider(handler: (body: any, index: number) => ScriptStep | Promise<ScriptStep>) {
  const requests: any[] = []
  let index = 0
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json()
      requests.push(body)
      const step = await handler(body, index++)
      if (step.httpError) return new Response(JSON.stringify({ error: 'mock' }), { status: step.httpError })
      const inputTokens = 100
      if (body.stream === false) {
        const output: any[] = []
        if (step.reasoning) output.push({ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc', summary: [] })
        if (step.content) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: step.content }] })
        for (const tc of step.toolCalls ?? []) output.push({ type: 'function_call', id: `fc_${tc.id}`, call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args) })
        return Response.json({ model: body.model, output, usage: { input_tokens: inputTokens, output_tokens: 20, input_tokens_details: { cached_tokens: 40 } } })
      }
      const enc = new TextEncoder()
      const stream = new ReadableStream({
        async start(ctrl) {
          const send = (obj: any) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`))
          try {
            if (step.reasoning) {
              send({ type: 'response.reasoning_summary_text.delta', delta: step.reasoning })
              send({ type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc', summary: [] } })
            }
            if (step.content) {
              const n = step.chunks ?? 3
              const size = Math.max(1, Math.ceil(step.content.length / n))
              for (let i = 0; i < step.content.length; i += size) {
                send({ type: 'response.output_text.delta', delta: step.content.slice(i, i + size) })
              }
              send({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: step.content }] } })
            }
            for (const tc of step.toolCalls ?? []) {
              const args = JSON.stringify(tc.args)
              const mid = Math.ceil(args.length / 2)
              send({ type: 'response.function_call_arguments.delta', item_id: `fc_${tc.id}`, delta: args.slice(0, mid) })
              send({ type: 'response.function_call_arguments.delta', item_id: `fc_${tc.id}`, delta: args.slice(mid) })
              send({ type: 'response.output_item.done', item: { type: 'function_call', id: `fc_${tc.id}`, call_id: tc.id, name: tc.name, arguments: args } })
            }
            send({ type: 'response.completed', response: { usage: { input_tokens: inputTokens, output_tokens: 20, input_tokens_details: { cached_tokens: 40 } } } })
            ctrl.enqueue(enc.encode('data: [DONE]\n\n'))
            ctrl.close()
          } catch { try { ctrl.close() } catch {} }
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) }
}
