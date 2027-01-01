import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { Store } from '@aganto/store'
import { mockProvider } from './mock-provider.js'
import { mkTmpDir } from './test-utils.js'
import { DEFAULT_SETTINGS } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

const root = path.resolve(import.meta.dir, '../../..')
const mainPath = path.join(root, 'packages/host/src/main.ts')

function setup(handler: (body: any) => any, opts: { tools?: string[] } = {}) {
  const dir = mkTmpDir('aganto-cli-')
  const dataDir = path.join(dir, 'data')
  const ws = path.join(dir, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const store = new Store(dataDir)
  store.kvSet('providers', [{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'off', reasoningPassback: 'always', supportsTools: true,
    cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  store.kvSet('profiles', [{
    id: 'default', name: 'default', systemPrompt: '你是 CLI 测试助手', tools: opts.tools ?? [],
    providerId: 'mock', injectAgentsMd: false, params: {},
  }])
  store.close()
  return { dir, dataDir, ws, mock }
}

async function spawnCli(args: string[], stdinText?: string) {
  const proc = Bun.spawn(['bun', mainPath, ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe', stdin: stdinText !== undefined ? 'pipe' : 'ignore' })
  if (stdinText !== undefined) {
    try { (proc.stdin as any).write(stdinText); (proc.stdin as any).end() } catch { /* ignore */ }
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe('Headless CLI（aganto run）', () => {
  test('进程内 Host 运行一次任务并输出 --json 结果（exit 0）', async () => {
    const { dataDir, ws } = setup((body) => body.stream === false ? { content: '标题' } : { content: 'CLI 回答' })
    const r = await spawnCli(['run', '--data-dir', dataDir, '--project', ws, '-p', '你好', '--json'])
    expect(r.exitCode).toBe(0)
    const j = JSON.parse(r.stdout.trim())
    expect(j).toMatchObject({ ok: true, stopReason: 'stop', finalText: 'CLI 回答', steps: 1 })
    expect(j.sessionId).toBeTruthy()
    // 不启 HTTP：数据目录只有 db/blobs，会话已写入 store
    const h = new Host({ dataDir })
    try {
      const s = h.store.getSession(j.sessionId)!
      expect(s.projectId).toBe(j.projectId)
      expect(h.projection(j.sessionId).runs[0].finalText).toBe('CLI 回答')
    } finally { h.close() }
  }, 20000)

  test('无 -p 时从 stdin 读取任务文本', async () => {
    const { dataDir, ws } = setup((body) => {
      if (body.stream === false) return { content: '标题' }
      const users = body.messages.filter((m: any) => m.role === 'user')
      return { content: `echo:${users[users.length - 1]?.content}` }
    })
    const r = await spawnCli(['run', '--data-dir', dataDir, '--project', ws, '--json'], '来自 stdin 的任务')
    expect(r.exitCode).toBe(0)
    const j = JSON.parse(r.stdout.trim())
    expect(j.finalText).toContain('来自 stdin 的任务')
  }, 20000)

  test('非交互审批默认拒绝：需审批的 Write 不执行，原因进入模型可见 tool 消息', async () => {
    const { dataDir, ws, mock } = setup((body) => {
      if (body.stream === false) return { content: '标题' }
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'hack.txt', content: 'x' } }] }
      return { content: '已收到拒绝' }
    }, { tools: ['Write'] })
    // 预置命中 hack.txt 的敏感规则，使其进入托管模式的人审队列；无头 CLI 轮询拒绝该待审
    const seed = new Store(dataDir)
    seed.kvSet('settings', { ...DEFAULT_SETTINGS, sensitiveRules: [{ id: 'hack', kind: 'path-glob', pattern: '**/hack.txt', enabled: true }] })
    seed.close()
    const r = await spawnCli(['run', '--data-dir', dataDir, '--project', ws, '--permission', 'managed', '-p', '写文件', '--json'])
    expect(r.exitCode).toBe(0)
    const j = JSON.parse(r.stdout.trim())
    expect(j.finalText).toBe('已收到拒绝')
    expect(fs.existsSync(path.join(ws, 'hack.txt'))).toBe(false)
    const last = mock.requests.filter((b: any) => b.stream !== false).pop()
    const toolMsg = last.messages.find((m: any) => m.role === 'tool')
    expect(String(toolMsg.content)).toContain('拒绝')
  }, 20000)

  test('--max-steps 超限：自动硬停，exit 3 并在 JSON 中给出错误', async () => {
    const { dataDir, ws } = setup((body) => {
      if (body.stream === false) return { content: '标题' }
      return { toolCalls: [{ id: 't1', name: 'TodoWrite', args: { todos: [{ content: 'x', status: 'pending', activeForm: 'x' }] } }] }
    }, { tools: ['TodoWrite'] })
    const r = await spawnCli(['run', '--data-dir', dataDir, '--project', ws, '--max-steps', '2', '-p', '循环', '--json'])
    expect(r.exitCode).toBe(3)
    const j = JSON.parse(r.stdout.trim())
    expect(j.ok).toBe(false)
    expect(String(j.error ?? '').length).toBeGreaterThan(0)
    expect(j.steps).toBeGreaterThanOrEqual(2)
  }, 20000)

  test('参数错误 / 未配置模型 exit 2；run --help exit 0', async () => {
    const { dataDir, ws } = setup(() => ({ content: 'ok' }))
    const bad = await spawnCli(['run', '--permission', 'nope', '-p', 'x'])
    expect(bad.exitCode).toBe(2)
    const help = await spawnCli(['run', '--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain('--max-steps')
    // 缺少 prompt
    const empty = await spawnCli(['run', '--data-dir', dataDir, '--project', ws])
    expect(empty.exitCode).toBe(2)
    // 未配置 provider
    const dir2 = mkTmpDir('aganto-cli-noprov-')
    const s = new Store(path.join(dir2, 'data'))
    s.kvSet('profiles', [{ id: 'default', name: 'd', systemPrompt: 's', tools: [], providerId: 'missing', injectAgentsMd: false, params: {} }])
    s.close()
    const ws2 = path.join(dir2, 'ws'); fs.mkdirSync(ws2)
    const nop = await spawnCli(['run', '--data-dir', path.join(dir2, 'data'), '--project', ws2, '-p', 'x', '--json'])
    expect(nop.exitCode).toBe(2)
    expect((nop.stdout + nop.stderr).trim().length).toBeGreaterThan(0)
  }, 20000)
})
