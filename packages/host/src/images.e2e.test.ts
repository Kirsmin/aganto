import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { IMAGE_PLACEHOLDER } from '@aganto/core'
import type { Project, SessionHeader } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function setup(vision: boolean) {
  const dir = mkTmpDir('aganto-img-e2e-')
  const workspace = path.join(dir, 'ws')
  fs.mkdirSync(workspace)
  const mock = mockProvider((body) => {
    const hasTool = body.messages.some((m: any) => m.role === 'tool')
    if (!hasTool) return { toolCalls: [{ id: 'c1', name: 'Read', args: { file_path: 'a.png' } }] }
    return { content: '看到了' }
  })
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'off', reasoningPassback: 'always', supportsTools: true, vision,
    cacheUsageFields: 'none', ignoredParams: [], apiStyle: 'chat',
  } as any])
  host.config.saveProfiles([{
    id: 'default', name: '默认', systemPrompt: '你是测试助手',
    tools: ['Read'], providerId: 'mock', injectAgentsMd: true, params: {},
  }])
  const project: Project = { id: 'p1', path: workspace, name: 'ws', permission: 'managed', createdAt: Date.now() }
  host.store.putProject(project)
  const session: SessionHeader = {
    id: 's1', projectId: 'p1', cwd: workspace, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now(),
  }
  host.store.putSession(session)
  return { host, workspace, mock }
}

const finished = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

describe('e2e：Read 图片多模态', () => {
  test('vision provider：tool 结果图片以 user 消息 data URL 发送；日志只存 blob 占位', async () => {
    const { host, workspace, mock } = setup(true)
    fs.writeFileSync(path.join(workspace, 'a.png'), PNG)
    host.startRun('s1', '看图')
    await waitFor(() => finished(host))
    // 第二次请求：包含图片
    const body = mock.requests[1]
    const tool = body.messages.find((m: any) => m.role === 'tool')
    expect(typeof tool.content).toBe('string') // chat 方言 tool 消息不带图
    const imgMsg = body.messages.find((m: any) => Array.isArray(m.content))
    expect(imgMsg.role).toBe('user')
    const part = imgMsg.content.find((p: any) => p.type === 'image_url')
    expect(part.image_url.url).toBe('data:image/png;base64,' + Buffer.from(PNG).toString('base64'))
    // 事件日志：tool.finished 存图片引用；llm.request 存占位而非 base64
    const events = host.store.sessionEvents('s1', { requestRaw: true })
    const fin = events.find((e) => e.t === 'tool.finished')!
    expect((fin.payload as any).result.kind).toBe('image')
    const req = events.filter((e) => e.t === 'llm.request').pop()!
    const raw = JSON.stringify((req.payload as any).raw)
    expect(raw).toContain('aganto-blob:')
    expect(raw).not.toContain('base64')
    // blob 字节完整
    const ref = (fin.payload as any).result.blobRef
    expect(Buffer.from(host.store.blobGetBytes(ref))).toEqual(Buffer.from(PNG))
  })

  test('非 vision provider：降级为文本占位，不发送任何图片 parts', async () => {
    const { host, workspace, mock } = setup(false)
    fs.writeFileSync(path.join(workspace, 'a.png'), PNG)
    host.startRun('s1', '看图')
    await waitFor(() => finished(host))
    const body = mock.requests[1]
    expect(body.messages.some((m: any) => Array.isArray(m.content))).toBe(false)
    const tool = body.messages.find((m: any) => m.role === 'tool')
    expect(tool.content).toContain(IMAGE_PLACEHOLDER)
    expect(JSON.stringify(body)).not.toContain('base64')
  })
})