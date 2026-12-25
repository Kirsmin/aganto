import { describe, test, expect, afterEach } from 'bun:test'
import { streamChat, probeProvider, buildRequestBody } from './llm.js'
import type { ProviderProfile } from '@aganto/schema'

const servers: Array<() => void> = []
afterEach(() => { for (const f of servers.splice(0)) { try { f() } catch {} } })

const base: ProviderProfile = {
  id: 'x', baseURL: 'http://localhost', apiKey: 'secret-key', model: 'm',
  thinking: 'off', reasoningPassback: 'always', supportsTools: true,
  cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
}

describe('provider 自定义 headers / query（端到端请求）', () => {
  test('streamChat / probe 走同一 providerEndpoint + providerHeaders', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json()
        seen.push({ url: req.url, headers: Object.fromEntries(req.headers.entries()), body })
        if (body.stream === false) {
          return Response.json({ model: 'm', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
        }
        const enc = new TextEncoder()
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n'))
            c.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'))
            c.enqueue(enc.encode('data: [DONE]\n\n'))
            c.close()
          },
        })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    servers.push(() => server.stop(true))
    const profile: ProviderProfile = {
      ...base,
      baseURL: `http://127.0.0.1:${server.port}/v1/chat/completions`, // 完整 endpoint：不得重复拼路径
      headers: { 'X-Custom': 'abc', 'X-Tenant': 't1' },
      query: { 'api-version': '2024-06-01', 'x-q': '1' },
    }
    const r = await streamChat(profile, buildRequestBody(profile, [{ role: 'user', content: 'hi' }], undefined, {}, true), new AbortController().signal)
    expect(r.message.content).toBe('hi')
    const probe = await probeProvider(profile)
    expect(probe.ok).toBe(true)
    expect(seen.length).toBe(2)
    for (const req of seen) {
      const u = new URL(req.url)
      expect(u.pathname).toBe('/v1/chat/completions') // 没有 /v1/chat/completions/chat/completions
      expect(u.searchParams.get('api-version')).toBe('2024-06-01')
      expect(u.searchParams.get('x-q')).toBe('1')
      expect(req.headers['x-custom']).toBe('abc')
      expect(req.headers['x-tenant']).toBe('t1')
      expect(req.headers['authorization']).toBe('Bearer secret-key')
    }
  })
})
