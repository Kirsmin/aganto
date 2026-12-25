import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { PluginSupervisor } from './plugins.js'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

// 示例插件：NDJSON JSON-RPC over stdio
const PLUGIN_SRC = `
const readline = require('readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n')
  if (msg.method === 'initialize') {
    reply({ tools: [
      { name: 'echo', description: 'echo text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, readonly: true },
      { name: 'hang', description: 'never replies', parameters: { type: 'object', properties: {} } },
      { name: 'die', description: 'crash mid-call', parameters: { type: 'object', properties: {} } },
    ] })
  } else if (msg.method === 'tools/call') {
    if (msg.params.name === 'echo') reply({ content: 'echo:' + msg.params.argv.text })
    else if (msg.params.name === 'die') process.exit(3)
    // hang: 不回复
  }
})
`

function makePlugin(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-plugin-'))
  const file = path.join(dir, 'plugin.cjs')
  fs.writeFileSync(file, PLUGIN_SRC)
  return { dir, file }
}

describe('插件监督者', () => {
  test('懒启动 + initialize + call + 热重载', async () => {
    const { file } = makePlugin()
    const sup = new PluginSupervisor(
      () => [{ id: 'demo', command: 'bun', args: [file], env: {}, autoStart: false }],
      { idleKillSec: 300, maxHeapMB: 512 },
    )
    cleanups.push(() => sup.killAll())
    expect(sup.list()[0].status).toBe('stopped') // 懒启动
    const tools = await sup.ensureStarted('demo')
    expect(tools.map((t) => t.name)).toContain('echo')
    const ctrl = new AbortController()
    const r = await sup.call('demo', 'echo', { text: 'hi' }, ctrl.signal, 5000)
    expect(r.content).toBe('echo:hi')
    // 热重载 = 杀进程重启
    const tools2 = await sup.reload('demo')
    expect(tools2.length).toBe(3)
    const r2 = await sup.call('demo', 'echo', { text: 'again' }, ctrl.signal, 5000)
    expect(r2.content).toBe('echo:again')
  })

  test('插件崩溃：pending 变 indeterminate，监督者标记 crashed，可重启', async () => {
    const { file } = makePlugin()
    let crashed = ''
    const sup = new PluginSupervisor(
      () => [{ id: 'demo', command: 'bun', args: [file], env: {}, autoStart: false }],
      { idleKillSec: 300, maxHeapMB: 512 },
    )
    sup.onCrash = (id, err) => { crashed = id }
    cleanups.push(() => sup.killAll())
    await sup.ensureStarted('demo')
    const ctrl = new AbortController()
    let err: any
    try { await sup.call('demo', 'die', {}, ctrl.signal, 5000) } catch (e) { err = e }
    expect(err?.indeterminate).toBe(true)
    await waitFor(() => crashed === 'demo')
    expect(sup.list()[0].status).toBe('crashed')
    expect(sup.list()[0].restarts).toBe(1)
    // 崩溃恢复 = 重启
    const r = await sup.call('demo', 'echo', { text: 'back' }, ctrl.signal, 5000)
    expect(r.content).toBe('echo:back')
  })

  test('挂起插件：deadline 到 → indeterminate，框架不卡死，run 继续', async () => {
    const { file } = makePlugin()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-plug-e2e-'))
    const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
    const mock = mockProvider((body) => {
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      return hasTool ? { content: '已恢复' } : { toolCalls: [{ id: 'p1', name: 'demo_hang', args: {} }] }
    })
    cleanups.push(() => mock.stop())
    const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
    cleanups.push(() => host.close())
    host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' }])
    host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Read', 'demo_hang'], providerId: 'mock', injectAgentsMd: true, params: {} }])
    host.config.savePlugins([{ id: 'demo', command: 'bun', args: [file], env: {}, autoStart: true }])
    const s = host.config.settings
    s.tool.deadlineSec = 1
    host.config.saveSettings(s)
    host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'full', createdAt: Date.now() })
    host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now() })
    await host.supervisor.warmAutoStart()
    host.startRun('s1', '用插件')
    await waitFor(() => {
      const p = host.projection('s1')
      return p.runs.length > 0 && p.runs[0].finishedSeq !== undefined
    }, 15000)
    const proj = host.projection('s1')
    const tc = proj.toolCalls.get('p1')!
    expect(tc.outcome).toBe('indeterminate')
    expect(proj.runs[0].finalText).toBe('已恢复')
  }, 20000)
})

const PLUGIN_SRC_CANCEL = `
const readline = require('readline')
const rl = readline.createInterface({ input: process.stdin })
let lastCall = null
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    process.stdout.write('plain log line\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/log', params: { message: 'hello-log' } }) + '\\n')
    reply(msg.id, { tools: [
      { name: 'slow', description: 'waits for cancel', parameters: { type: 'object', properties: {} }, readonly: true },
      { name: 'echo', description: 'echo', parameters: { type: 'object', properties: { text: { type: 'string' } } }, readonly: true },
    ] })
  } else if (msg.method === 'tools/call') {
    if (msg.params.name === 'slow') lastCall = msg.id
    else if (msg.params.name === 'echo') reply(msg.id, { content: 'echo:' + msg.params.argv.text })
  } else if (msg.method === 'tools/cancel') {
    if (lastCall != null && msg.params.id === lastCall) {
      reply(lastCall, { content: 'cancelled-gracefully', isError: true })
      lastCall = null
    }
  }
})
`

describe('插件剩余项（取消 / 日志 / 崩溃归属）', () => {
  test('tools/cancel 协议：超时先发 cancel 宽限，插件响应则返回结果且进程不重启', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-plugin-cancel-'))
    const file = path.join(dir, 'plugin.cjs'); fs.writeFileSync(file, PLUGIN_SRC_CANCEL)
    const sup = new PluginSupervisor(
      () => [{ id: 'demo', command: 'bun', args: [file], env: {}, autoStart: false }],
      { idleKillSec: 300, maxHeapMB: 512 },
    )
    cleanups.push(() => sup.killAll())
    await sup.ensureStarted('demo')
    const r = await sup.call('demo', 'slow', {}, new AbortController().signal, 120)
    expect(r.isError).toBe(true)
    expect(r.content).toBe('cancelled-gracefully')
    expect(sup.list()[0].status).toBe('ready') // 未杀进程
    const r2 = await sup.call('demo', 'echo', { text: 'still-alive' }, new AbortController().signal, 3000)
    expect(r2.content).toBe('echo:still-alive')
  })

  test('stdout 非 JSON 行与 log 通知进入环形日志并触发 onLog', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-plugin-log-'))
    const file = path.join(dir, 'plugin.cjs'); fs.writeFileSync(file, PLUGIN_SRC_CANCEL)
    const logs: Array<{ id: string; line: string }> = []
    const sup = new PluginSupervisor(
      () => [{ id: 'demo', command: 'bun', args: [file], env: {}, autoStart: false }],
      { idleKillSec: 300, maxHeapMB: 512 },
    )
    sup.onLog = (id, line) => logs.push({ id, line })
    cleanups.push(() => sup.killAll())
    await sup.ensureStarted('demo')
    await waitFor(() => logs.some((l) => l.line.includes('hello-log')))
    expect(logs.some((l) => l.id === 'demo' && l.line.includes('plain log line'))).toBe(true)
    expect(sup.list()[0].logs.some((l) => l.includes('plain log line'))).toBe(true)
    expect(sup.list()[0].logs.some((l) => l.includes('hello-log'))).toBe(true)
  })

  test('plugin.crash 事件落到最近调用该插件的会话（而非第一个活跃会话）', async () => {
    const { file } = makePlugin()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-plugin-crash-'))
    const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
    const mock = mockProvider((body) => {
      const users = body.messages.filter((m: any) => m.role === 'user')
      const prompt = String(users[0]?.content ?? '')
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (prompt.includes('慢任务')) return { content: '慢慢完成', delayMs: 500 }
      if (!hasTool) return { toolCalls: [{ id: 'p1', name: 'demo_die', args: {} }] }
      return { content: 'ok' }
    })
    cleanups.push(() => mock.stop())
    const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
    cleanups.push(() => { try { host.close() } catch {} })
    host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' }])
    host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['demo_die'], providerId: 'mock', injectAgentsMd: true, params: {} }])
    host.config.savePlugins([{ id: 'demo', command: 'bun', args: [file], env: {}, autoStart: true }])
    host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'full', createdAt: Date.now() })
    for (const id of ['s1', 's2']) host.store.putSession({ id, projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: id, branchId: 'main', createdAt: Date.now() })
    await host.supervisor.warmAutoStart()
    host.startRun('s1', '慢任务') // s1 是第一个活跃 runtime
    host.startRun('s2', '触发插件崩溃')
    await waitFor(() => host.projection('s2').events.some((e: any) => e.t === 'plugin.crash'), 15000)
    const crashS2 = host.projection('s2').events.find((e: any) => e.t === 'plugin.crash') as any
    expect(crashS2.payload.pluginId).toBe('demo')
    expect(host.projection('s1').events.some((e: any) => e.t === 'plugin.crash')).toBe(false)
    await waitFor(() => {
      const p1 = host.projection('s1'); const p2 = host.projection('s2')
      return p1.runs.length > 0 && p1.runs[0].finishedSeq !== undefined && p2.runs.length > 0 && p2.runs[0].finishedSeq !== undefined
    }, 15000)
  }, 20000)
})
