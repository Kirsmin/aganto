import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { McpManager } from './mcp.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { mkTmpDir } from './test-utils.js'
import type { McpServerConfig } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

const STDIO_SRC = `
const readline = require('readline')
const fs = require('fs')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n')
  if (msg.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })
  else if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') { /* ignore */ }
  else if (msg.method === 'tools/list') reply({ tools: [
    { name: 'echo', description: 'echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: true } },
    { name: 'write', description: 'write file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } }, annotations: { destructiveHint: true } },
    { name: 'die', description: 'crash mid-call', inputSchema: { type: 'object', properties: {} } },
  ] })
  else if (msg.method === 'tools/call') {
    const name = msg.params.name
    const args = msg.params.arguments || {}
    if (name === 'echo') reply({ content: [{ type: 'text', text: 'echo:' + args.text }] })
    else if (name === 'write') { fs.writeFileSync(args.path, args.content); reply({ content: [{ type: 'text', text: 'wrote ' + args.path }] }) }
    else if (name === 'die') process.exit(7)
  }
})
`

function makeStdioServer(): string {
  const dir = mkTmpDir('aganto-mcp-srv-')
  const file = path.join(dir, 'server.cjs')
  fs.writeFileSync(file, STDIO_SRC)
  return file
}

function cfg(over: Partial<McpServerConfig>): McpServerConfig {
  return {
    id: 'demo', transport: 'stdio', command: 'bun', args: [], env: {}, headers: {}, enabled: true, timeoutSec: 5, ...over,
  } as McpServerConfig
}

describe('MCP 客户端（stdio）', () => {
  test('initialize/tools/list/tools/call；崩溃后下次调用自动重启', async () => {
    const file = makeStdioServer()
    const mgr = new McpManager(() => [cfg({ args: [file] })])
    cleanups.push(() => mgr.killAll())
    await mgr.warmAutoStart()
    expect(mgr.list()[0]).toMatchObject({ id: 'demo', status: 'ready' })
    expect(mgr.list()[0].tools.sort()).toEqual(['die', 'echo', 'write'])
    const ctrl = new AbortController()
    const r = await mgr.call('demo', 'echo', { text: 'hi' }, ctrl.signal, 5000)
    expect(r).toEqual({ content: 'echo:hi', isError: false })
    // 崩溃：调用 reject；下次 ensureStarted 重启进程继续工作
    await expect(mgr.call('demo', 'die', {}, ctrl.signal, 5000)).rejects.toThrow()
    await waitFor(() => mgr.list()[0].status === 'crashed', 5000)
    const r2 = await mgr.call('demo', 'echo', { text: 'back' }, ctrl.signal, 5000)
    expect(r2.content).toBe('echo:back')
    expect(mgr.list()[0].status).toBe('ready')
  }, 15000)
})

describe('MCP 工具映射与审批', () => {
  test('HostTool 映射 mcp_<server>_<tool>，readonly/destructive 来自 annotations', async () => {
    const file = makeStdioServer()
    const dir = mkTmpDir('aganto-mcp-host-')
    const host = new Host({ dataDir: path.join(dir, 'data') })
    cleanups.push(() => { try { host.close() } catch {} })
    const s = host.config.settings
    s.mcpServers = [cfg({ args: [file] })]
    host.config.saveSettings(s)
    await host.mcp.warmAutoStart()
    host.config.saveProfiles([{
      id: 'default', name: 'd', systemPrompt: 's',
      tools: ['mcp_demo_echo', 'mcp_demo_write', 'mcp_demo_die'], providerId: 'mock', injectAgentsMd: false, params: {},
    } as any])
    host.store.putProject({ id: 'p1', path: dir, name: 'ws', permission: 'full', createdAt: Date.now() })
    host.store.putSession({ id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's1', branchId: 'main', createdAt: Date.now() })
    const tools = host.buildToolList('s1')
    const echo = tools.find((t) => t.name === 'mcp_demo_echo')!
    const write = tools.find((t) => t.name === 'mcp_demo_write')!
    expect(echo.readonly).toBe(true)
    expect(echo.mcp).toEqual({ serverId: 'demo', tool: 'echo', destructive: false })
    expect(write.readonly).toBe(false)
    expect(write.mcp?.destructive).toBe(true)
    // 未在白名单的 MCP 工具不暴露
    expect(tools.some((t) => t.name === 'mcp_demo_other')).toBe(false)
  }, 15000)

  test('resourceKeys 未知 → 即使 readonly 也走审批；批准后执行成功', async () => {
    const file = makeStdioServer()
    const dir = mkTmpDir('aganto-mcp-gate-')
    const mock = mockProvider((body) => {
      if (body.stream === false) return { content: '标题' }
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'm1', name: 'mcp_demo_echo', args: { text: 'hello-mcp' } }] }
      return { content: 'MCP 完成' }
    })
    cleanups.push(() => mock.stop())
    const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
    cleanups.push(() => { try { host.close() } catch {} })
    host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
    const s = host.config.settings
    s.mcpServers = [cfg({ args: [file] })]
    host.config.saveSettings(s)
    host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['mcp_demo_echo'], providerId: 'mock', injectAgentsMd: false, params: {} } as any])
    host.store.putProject({ id: 'p1', path: dir, name: 'ws', permission: 'managed', createdAt: Date.now() })
    host.store.putSession({ id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's1', branchId: 'main', createdAt: Date.now() })
    await host.mcp.warmAutoStart()
    host.startRun('s1', '调用 MCP')
    await waitFor(() => host.projection('s1').pendingApprovals.length > 0, 15000)
    const pa = host.projection('s1').pendingApprovals[0]
    expect(pa.reasons.length).toBeGreaterThan(0)
    host.decideApproval(pa.approvalId, 'approve')
    await waitFor(() => {
      const p = host.projection('s1')
      return p.runs.length > 0 && p.runs[0].finishedSeq !== undefined
    }, 15000)
    const tc = host.projection('s1').toolCalls.get('m1')!
    expect(tc.outcome).toBe('ok')
    expect(String(tc.result)).toBe('echo:hello-mcp')
    expect(host.projection('s1').runs[0].finalText).toBe('MCP 完成')
  }, 20000)
})

describe('MCP 服务补充描述注入工具描述', () => {
  test('配置 description 的服务：发给 LLM 的工具描述包含该文本（stdio 与 http）；未配置则保持原描述', async () => {
    const file = makeStdioServer()
    const dir = mkTmpDir('aganto-mcp-desc-')
    const httpServer = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json()
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'initialize') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-demo', version: '1' } } })
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', description: 'http echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } }] } })
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } })
      },
    })
    cleanups.push(() => httpServer.stop(true))
    const httpUrl = `http://127.0.0.1:${httpServer.port}/mcp`
    const mock = mockProvider(() => ({ content: '完成' }))
    cleanups.push(() => mock.stop())
    const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5] })
    cleanups.push(() => { try { host.close() } catch {} })
    host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
    host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['mcp_demo_echo', 'mcp_remote_echo'], providerId: 'mock', injectAgentsMd: false, params: {} } as any])
    const s = host.config.settings
    s.mcpServers = [
      cfg({ args: [file], description: '本地演示服务补充说明 STDIO_SVC_DESC' }),
      cfg({ id: 'remote', transport: 'http', command: undefined, url: httpUrl, description: '远程服务补充说明 HTTP_SVC_DESC' }),
    ]
    host.config.saveSettings(s)
    host.store.putProject({ id: 'p1', path: dir, name: 'ws', permission: 'full', createdAt: Date.now() })
    host.store.putSession({ id: 's1', projectId: 'p1', cwd: dir, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's1', branchId: 'main', createdAt: Date.now() })
    await host.mcp.warmAutoStart()
    host.startRun('s1', 'hi')
    await waitFor(() => host.projection('s1').runs.length > 0 && host.projection('s1').runs[0].finishedSeq !== undefined, 15000)
    const body = mock.requests.find((b) => b.stream === true && Array.isArray(b.tools) && b.tools.some((t: any) => t.function?.name === 'mcp_demo_echo'))!
    const stdioTool = body.tools.find((t: any) => t.function.name === 'mcp_demo_echo').function
    const httpTool = body.tools.find((t: any) => t.function.name === 'mcp_remote_echo').function
    expect(stdioTool.description).toContain('STDIO_SVC_DESC')
    expect(stdioTool.description).toContain('echo text') // 原工具描述保留
    expect(httpTool.description).toContain('HTTP_SVC_DESC')
    expect(httpTool.description).toContain('http echo')
    // 未配置 description：描述保持原样（无服务级前缀）
    const s2 = host.config.settings
    s2.mcpServers = s2.mcpServers.map((x) => ({ ...x, description: undefined }))
    host.config.saveSettings(s2)
    const after = host.buildToolList('s1')
    expect(after.find((t) => t.name === 'mcp_demo_echo')!.description).toBe('echo text')
    expect(after.find((t) => t.name === 'mcp_remote_echo')!.description).toBe('http echo')
  }, 20000)
})

describe('MCP streamable HTTP', () => {
  test('initialize（mcp-session-id）+ tools/list + tools/call（SSE 响应）', async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json()
        seen.push({ url: req.url, headers: Object.fromEntries(req.headers.entries()), body })
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'initialize') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-demo', version: '1' } } }, { headers: { 'mcp-session-id': 'sess-1' } })
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', description: 'http echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } }] } })
        }
        if (body.method === 'tools/call') {
          // 以 SSE 帧返回（streamable HTTP 支持 text/event-stream）
          const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'http-echo:' + body.params.arguments.text }] } })
          return new Response(`event: message\ndata: ${payload}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } })
      },
    })
    cleanups.push(() => server.stop(true))
    const url = `http://127.0.0.1:${server.port}/mcp`
    const mgr = new McpManager(() => [cfg({ id: 'remote', transport: 'http', command: undefined, url, headers: { 'X-MCP-Token': 'tok' } })])
    cleanups.push(() => mgr.killAll())
    await mgr.warmAutoStart()
    expect(mgr.list()[0]).toMatchObject({ id: 'remote', status: 'ready', tools: ['echo'] })
    const r = await mgr.call('remote', 'echo', { text: 'hi' }, new AbortController().signal, 5000)
    expect(r).toEqual({ content: 'http-echo:hi', isError: false })
    // 第二次起带 mcp-session-id 与自定义 header
    const callReq = seen.find((x) => x.body.method === 'tools/call')!
    expect(callReq.headers['mcp-session-id']).toBe('sess-1')
    expect(callReq.headers['x-mcp-token']).toBe('tok')
  }, 15000)
})
