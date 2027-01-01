import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { WorkProfile, type Project, type SessionHeader } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup() {
  const dir = mkTmpDir('aganto-agentsmd-')
  const workspace = path.join(dir, 'ws')
  fs.mkdirSync(workspace, { recursive: true })
  const marker = 'AGENTS_MD_UNIQUE_MARKER_98765'
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), `# 项目约定\n\n${marker}\n请始终遵守本约定。\n`)

  const mock = mockProvider(() => ({ content: '好的', chunkDelayMs: 1 }))
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'off', reasoningPassback: 'always', supportsTools: true,
    cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  host.config.saveProfiles([{
    id: 'default', name: '默认', systemPrompt: '系统提示词',
    tools: ['Read'], providerId: 'mock', injectAgentsMd: true, params: {},
  }])
  host.store.putProject({ id: 'p1', path: workspace, name: 'ws', permission: 'managed', createdAt: Date.now() } as Project)
  const mkSession = (id: string): SessionHeader => ({
    id, projectId: 'p1', cwd: workspace, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
  })
  host.store.putSession(mkSession('s1'))
  host.store.putSession(mkSession('s2'))
  return { host, mock, marker, mkSession }
}

function systemPromptOf(body: any): string {
  const sys = body.messages?.find((m: any) => m.role === 'system')
  return String(sys?.content ?? '')
}

describe('AGENTS.md 注入（按工作模式开关）', () => {
  test('默认开启时注入 AGENTS.md；关闭后不再注入但仍保留环境信息', async () => {
    const { host, mock, marker } = setup()
    host.startRun('s1', '第一条')
    await waitFor(() => host.projection('s1').runs.some((r) => r.finishedSeq !== undefined))
    const chatReq1 = mock.requests.find((b) => b.stream !== false)
    expect(systemPromptOf(chatReq1)).toContain(marker)
    expect(systemPromptOf(chatReq1)).toContain('项目约定')

    // 关闭当前工作模式的 AGENTS.md 注入
    const p = host.config.profiles[0]
    expect(p.injectAgentsMd).toBe(true)
    host.config.saveProfiles([{ ...p, injectAgentsMd: false }])

    host.startRun('s2', '第二条')
    await waitFor(() => host.projection('s2').runs.some((r) => r.finishedSeq !== undefined))
    const chatReqs = mock.requests.filter((b) => b.stream !== false)
    const lastSys = systemPromptOf(chatReqs[chatReqs.length - 1])
    expect(lastSys).not.toContain(marker)
    expect(lastSys).not.toContain('项目约定')
    expect(lastSys).toContain('工作目录')
  })

  test('WorkProfile 未填 injectAgentsMd 时默认 true（兼容旧配置）', () => {
    const parsed = WorkProfile.parse({ id: 'x', name: 'x', systemPrompt: '', tools: [], providerId: 'p' })
    expect(parsed.injectAgentsMd).toBe(true)
  })

  test('cacheUsageFields=none 时 runloop 仍统计缓存命中 tokens', async () => {
    const { host } = setup()
    const mock2 = mockProvider((body) => {
      const tools = (body.messages || []).filter((m: any) => m.role === 'tool').length
      if (tools === 0) return { toolCalls: [{ id: 'tc1', name: 'TodoWrite', args: { todos: [{ content: 'a', activeForm: 'a', status: 'in_progress' }] } }], chunkDelayMs: 1 }
      return { content: 'done', chunkDelayMs: 1 }
    })
    cleanups.push(() => mock2.stop())
    host.config.saveProviders([{
      id: 'mock2', baseURL: mock2.url, apiKey: 'k', model: 'mock-model',
      thinking: 'off', reasoningPassback: 'never', supportsTools: true,
      cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
    }])
    host.config.saveProfiles([{
      id: 'p2', name: 'p2', systemPrompt: 's', tools: ['TodoWrite'], providerId: 'mock2', injectAgentsMd: false, params: {},
    }])
    const s3: SessionHeader = { id: 's3', projectId: 'p1', cwd: host.store.getSession('s1')!.cwd, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'p2', name: '', branchId: 'main', createdAt: Date.now() }
    host.store.putSession(s3)
    host.startRun('s3', '更新任务', { providerIdOverride: 'mock2' })
    await waitFor(() => host.projection('s3').runs.some((r) => r.finishedSeq !== undefined))
    const usage = host.projection('s3').usage
    expect(mock2.requests.filter((b) => b.stream !== false).length).toBe(2)
    expect(usage.inputTokens).toBeGreaterThan(0)
    expect(usage.cacheHitTokens).toBeGreaterThan(0)
    expect(usage.cacheMissTokens + usage.cacheHitTokens).toBeLessThanOrEqual(usage.inputTokens + 2000)
  })
})
