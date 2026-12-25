import { describe, test, expect, afterEach } from 'bun:test'
import { streamChat, probeProvider, buildRequestBody } from './llm.js'
import { Host } from './host.js'
import { Config } from './settings.js'
import { Store } from '@aganto/store'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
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


describe('provider 统一 helper（标题 / 审核 / 档位）', () => {
  test('title.ts 走 providerEndpoint/providerHeaders，完整 endpoint 不重复拼路径', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json()
        seen.push({ url: req.url, headers: Object.fromEntries(req.headers.entries()), body })
        return Response.json({ model: 'm', choices: [{ message: { content: '生成的标题' } }], usage: {} })
      },
    })
    servers.push(() => server.stop(true))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-title-http-'))
    const host = new Host({ dataDir: path.join(dir, 'data') })
    try {
      host.config.saveProviders([{
        ...base,
        baseURL: `http://127.0.0.1:${server.port}/v1/chat/completions`,
        headers: { 'X-Title-Tenant': 't1' }, query: { 'api-version': '2024-06-01' },
        model: 'reasoning-model', thinking: 'high',
        thinkingOn: { reasoning_effort: 'high' }, thinkingOff: { enable_thinking: false },
      } as any])
      host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: [], providerId: 'x', injectAgentsMd: true, params: {} } as any])
      const title = await host.titleGen.generate('x', '你好')
      expect(title).toBe('生成的标题')
      expect(seen.length).toBe(1)
      const u = new URL(seen[0].url)
      expect(u.pathname).toBe('/v1/chat/completions')
      expect(u.searchParams.get('api-version')).toBe('2024-06-01')
      expect(seen[0].headers['x-title-tenant']).toBe('t1')
      expect(seen[0].body.reasoning_effort).toBeUndefined()
      expect(seen[0].body.enable_thinking).toBe(false)
      expect(seen[0].body.max_tokens).toBe(64)
    } finally { host.close() }
  })

  test('Host.reviewerFn 走同一 providerEndpoint/providerHeaders', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json()
        seen.push({ url: req.url, headers: Object.fromEntries(req.headers.entries()), body })
        return Response.json({ choices: [{ message: { content: '{"decision":"approve"}' } }] })
      },
    })
    servers.push(() => server.stop(true))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-reviewer-http-'))
    const host = new Host({ dataDir: path.join(dir, 'data') })
    try {
      host.config.saveProviders([{
        ...base, id: 'rv', baseURL: `http://127.0.0.1:${server.port}/v1/chat/completions`,
        headers: { 'X-Review': '1' }, query: { 'api-version': 'v2' },
      } as any])
      const text = await host.reviewerFn('rv', '审核这个操作')
      expect(text).toContain('approve')
      expect(seen.length).toBe(1)
      const u = new URL(seen[0].url)
      expect(u.pathname).toBe('/v1/chat/completions')
      expect(u.searchParams.get('api-version')).toBe('v2')
      expect(seen[0].headers['x-review']).toBe('1')
      expect(seen[0].body.stream).toBe(false)
    } finally { host.close() }
  })

  test('Config.providerForProfile 应用用户自定义档位', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-tier-'))
    const store = new Store(dir)
    try {
      const config = new Config(store)
      config.saveProviders([{
        ...base, id: 'x', model: 'base', thinking: 'off', defaultMaxTokens: 1000,
        tiers: [{ name: 'deep', model: 'big', thinking: 'high', maxTokens: 4096 }],
      } as any])
      config.saveProfiles([{ id: 'p', name: 'p', systemPrompt: 's', tools: [], providerId: 'x', tier: 'deep', injectAgentsMd: true, params: {} } as any])
      const resolved = config.providerForProfile(config.profile('p')!)!
      expect(resolved.model).toBe('big')
      expect(resolved.thinking).toBe('high')
      expect(resolved.defaultMaxTokens).toBe(4096)
      const plain = config.providerForProfile({ ...config.profile('p')!, tier: undefined } as any)!
      expect(plain.model).toBe('base')
    } finally { store.close() }
  })
})
