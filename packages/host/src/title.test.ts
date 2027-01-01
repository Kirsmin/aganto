import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { cleanTitle, fallbackTitle, titleInput, TITLE_MAX_CHARS, TITLE_MAX_TOKENS } from './title.js'
import { Store } from '@aganto/store'
import type { Project, SessionHeader } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function mkSession(name: string): SessionHeader {
  return {
    id: 's1', projectId: 'p1', cwd: '/tmp', parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name, branchId: 'main', createdAt: Date.now(),
  }
}

function setup(name: string, handler: (body: any) => any) {
  const dir = mkTmpDir('aganto-title-')
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'off', reasoningPassback: 'always', supportsTools: true,
    cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
  } as any])
  host.config.saveProfiles([{
    id: 'default', name: '默认', systemPrompt: '你是测试助手',
    tools: [], providerId: 'mock', injectAgentsMd: true, params: {},
  }])
  const project: Project = { id: 'p1', path: dir, name: 'ws', permission: 'managed', createdAt: Date.now() }
  host.store.putProject(project)
  host.store.putSession(mkSession(name))
  return { host, mock, dir }
}

describe('标题清洗与兜底', () => {
  test('cleanTitle：去前缀、引号、尾标点、换行、斜杠并限长', () => {
    expect(cleanTitle('标题：“修复登录超时”。\n解释')).toBe('修复登录超时')
    expect(cleanTitle('  ### 修复/输入框问题  ')).toBe('修复 输入框问题')
    expect(cleanTitle('title: hello world')).toBe('hello world')
    expect(cleanTitle('')).toBe('')
    const long = cleanTitle('一'.repeat(100))
    expect(long.length).toBeLessThanOrEqual(TITLE_MAX_CHARS + 1)
    expect(long.endsWith('…')).toBe(true)
  })

  test('fallbackTitle / titleInput：空正文时用附件名兜底', () => {
    expect(fallbackTitle('  帮我  修 bug  ')).toBe('帮我 修 bug')
    expect(fallbackTitle('')).toBe('新会话')
    const att = { blobRef: 'a'.repeat(64), name: 'a.png', mediaType: 'image/png', size: 1, kind: 'image' as const }
    expect(titleInput('', [att])).toBe('附件：a.png')
    expect(titleInput('看图', [att])).toBe('看图\n附件：a.png')
  })
})

describe('自动生成标题', () => {
  test('首条消息发送后：先落兜底标题，模型返回后替换为生成标题', async () => {
    const { host } = setup('', (body) => {
      if (body.stream === false) return { content: '“修复登录超时”' }
      return { content: '好的' }
    })
    host.startRun('s1', '帮我修复登录页面超时的问题')
    // 兜底标题在首条消息提交后立即可见
    await waitFor(() => (host.store.getSession('s1')?.name || '') !== '')
    expect(host.store.getSession('s1')?.name).toBe('帮我修复登录页面超时的问题')
    // 模型返回后替换为更简洁的标题
    await waitFor(() => host.store.getSession('s1')?.name === '修复登录超时')
    expect(host.store.getSession('s1')?.name).toBe('修复登录超时')
  })

  test('标题生成强制关闭 thinking + 低预算：不发送 thinkingOn 字段，应用 thinkingOff', async () => {
    const { host, mock } = setup('', (body) => body.stream === false ? { content: '标题' } : { content: 'ok' })
    host.config.saveProviders([{
      id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'reasoning-model',
      thinking: 'high', reasoningPassback: 'always', supportsTools: true,
      cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat',
      defaultMaxTokens: 8000,
      thinkingOn: { reasoning_effort: 'high', enable_thinking: true },
      thinkingOff: { enable_thinking: false },
      extraBody: { custom_flag: 1 },
    } as any])
    const t = await host.titleGen.generate('mock', '用户消息')
    expect(t).toBe('标题')
    const req = mock.requests.find((r: any) => r.stream === false)!
    expect(req.reasoning_effort).toBeUndefined() // thinkingOn 不生效
    expect(req.enable_thinking).toBe(false) // thinkingOff 生效
    expect(req.custom_flag).toBe(1)
    expect(req.max_tokens).toBe(TITLE_MAX_TOKENS)
    expect(req.temperature).toBeUndefined()
  })

  test('未配置可用模型时保留兜底标题，不会停留在空名', async () => {
    const { host } = setup('', () => ({ content: 'unused' }))
    host.config.saveProviders([])
    host.titleGen.maybeGenerate('s1', '写一个很长的任务描述'.repeat(4))
    expect(host.store.getSession('s1')?.name).toBe(fallbackTitle('写一个很长的任务描述'.repeat(4)))
  })

  test('标题模型跟随会话当前模型选择而非工作模式 providerId', async () => {
    const { host, mock } = setup('', (body) => body.stream === false ? { content: '会话模型标题' } : { content: 'ok' })
    host.config.saveProviders([
      { id: 'p0', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'unused-first', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'default', ignoredParams: [], vision: false, apiStyle: 'chat' },
      { id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'default', ignoredParams: [], vision: false, apiStyle: 'chat' },
    ])
    host.setSessionModelSelection('s1', 'mock', 'mock-model')
    host.titleGen.maybeGenerate('s1', '写一个很长的任务描述'.repeat(4))
    await waitFor(() => mock.requests.some((r: any) => r.stream === false))
    expect(mock.requests.find((r: any) => r.stream === false).model).toBe('mock-model')
  })

  test('已有标题的会话不覆盖；父会话改名不影响子会话命名', async () => {
    const { host } = setup('已有标题', () => ({ content: '新标题' }))
    host.titleGen.maybeGenerate('s1', '随便说点什么')
    expect(host.store.getSession('s1')?.name).toBe('已有标题')
  })

  test('Host 启动迁移历史占位名（lead）为空串', () => {
    const dir = mkTmpDir('aganto-title-migrate-')
    const dataDir = path.join(dir, 'data')
    const s = new Store(dataDir)
    s.putProject({ id: 'p1', path: dir, name: 'ws', permission: 'managed', createdAt: Date.now() })
    s.putSession(mkSession('lead'))
    s.putSession({ ...mkSession('lead/agent-1'), id: 's2', parentSession: 's1', origin: 'spawn', delegationDepth: 1 })
    s.close()
    const host = new Host({ dataDir })
    cleanups.push(() => host.close())
    expect(host.store.getSession('s1')?.name).toBe('')
    // 子会话名不动
    expect(host.store.getSession('s2')?.name).toBe('lead/agent-1')
  })
})
