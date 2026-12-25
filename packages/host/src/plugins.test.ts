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
