import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { IMAGE_PLACEHOLDER } from '@aganto/core'
import type { Project, SessionHeader, UserAttachment } from '@aganto/schema'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const DOC_TEXT = '# 附件文档\n这是文档正文内容'

function lastUserContent(body: any): any {
  const users = body.messages.filter((m: any) => m.role === 'user')
  return users[users.length - 1]?.content
}
function lastUserText(body: any): string {
  const c = lastUserContent(body)
  if (typeof c === 'string') return c
  return (c || []).map((p: any) => p?.type === 'text' ? p.text : '').join('')
}

function setup(vision: boolean, handler?: (body: any) => any) {
  const dir = mkTmpDir('aganto-att-e2e-')
  const workspace = path.join(dir, 'ws')
  fs.mkdirSync(workspace)
  const mock = mockProvider(handler ?? (() => ({ content: '收到' })))
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(dir, 'data'), retryDelays: [5, 5, 5] })
  cleanups.push(() => host.close())
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
    thinking: 'off', reasoningPassback: 'always', supportsTools: true, vision,
    cacheUsageFields: 'none', ignoredParams: [], apiStyle: 'chat',
  } as any])
  host.config.saveProfiles([{
    id: 'default', name: '默认', systemPrompt: '你是测试助手',
    tools: [], providerId: 'mock', injectAgentsMd: true, params: {},
  }])
  const project: Project = { id: 'p1', path: workspace, name: 'ws', permission: 'managed', createdAt: Date.now() }
  host.store.putProject(project)
  const session: SessionHeader = {
    id: 's1', projectId: 'p1', cwd: workspace, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: 'lead', branchId: 'main', createdAt: Date.now(),
  }
  host.store.putSession(session)
  return { host, mock }
}

function mkAttachments(host: Host): { image: UserAttachment; doc: UserAttachment } {
  const imgRef = host.store.blobPut(PNG)
  const docBytes = new TextEncoder().encode(DOC_TEXT)
  const docRef = host.store.blobPut(docBytes)
  return {
    image: { blobRef: imgRef, name: 'shot.png', mediaType: 'image/png', size: PNG.length, kind: 'image' },
    doc: { blobRef: docRef, name: 'note.md', mediaType: 'text/markdown', size: docBytes.length, kind: 'document' },
  }
}

const finished = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

describe('e2e：输入框附件（图片 + 文档）', () => {
  test('vision provider：图片以 data URL 发送，文档文本内联；事件只存 blob 引用', async () => {
    const { host, mock } = setup(true)
    const atts = mkAttachments(host)
    host.startRun('s1', '请看附件', { attachments: [atts.image, atts.doc] })
    await waitFor(() => finished(host))
    const content = lastUserContent(mock.requests[0])
    expect(Array.isArray(content)).toBe(true)
    const text = content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n')
    expect(text).toContain('请看附件')
    expect(text).toContain('[文档附件：note.md]')
    expect(text).toContain(DOC_TEXT)
    const imgPart = content.find((p: any) => p.type === 'image_url')
    expect(imgPart.image_url.url).toBe('data:image/png;base64,' + Buffer.from(PNG).toString('base64'))
    // 日志里的 user.msg：文档文本已由 host 从 blob 抽取补齐；图片不带 text
    const um = host.store.sessionEvents('s1').find((e) => e.t === 'user.msg')!
    const stored = (um.payload as any).attachments as UserAttachment[]
    expect(stored.find(a => a.kind === 'document')!.text).toContain(DOC_TEXT)
    expect(stored.find(a => a.kind === 'image')!.text).toBeUndefined()
    expect(JSON.stringify(stored)).not.toContain('base64')
  })

  test('非 vision provider：图片降级为文本占位，文档文本保留，不发送图片 parts', async () => {
    const { host, mock } = setup(false)
    const atts = mkAttachments(host)
    host.startRun('s1', '请看附件', { attachments: [atts.image, atts.doc] })
    await waitFor(() => finished(host))
    const content = lastUserContent(mock.requests[0])
    expect(typeof content).toBe('string')
    expect(content).toContain(IMAGE_PLACEHOLDER)
    expect(content).toContain(DOC_TEXT)
    expect(JSON.stringify(mock.requests[0])).not.toContain('base64')
  })

  test('运行中排队发送的附件随队列项保留，推进后进入上下文', async () => {
    const { host, mock } = setup(true, (body) => {
      if (lastUserText(body).includes('第一条')) return { content: 'ok', delayMs: 80 }
      return { content: 'ok' }
    })
    const atts = mkAttachments(host)
    host.startRun('s1', '第一条')
    const r = host.enqueueOrStart('s1', '第二条', 'queue', undefined, [atts.doc])
    expect(r.queued?.attachments?.[0].name).toBe('note.md')
    await waitFor(() => {
      const p = host.projection('s1')
      return p.runs.length >= 2 && p.runs[1].finishedSeq !== undefined
    })
    const second = mock.requests.find((b: any) => lastUserText(b).includes('第二条'))
    expect(second).toBeTruthy()
    expect(lastUserText(second)).toContain(DOC_TEXT)
  })

  test('附件 blob 不存在时拒绝发送；不落 user.msg', async () => {
    const { host } = setup(true)
    expect(() => host.startRun('s1', '坏了', {
      attachments: [{ blobRef: 'f'.repeat(64), name: 'x.txt', mediaType: 'text/plain', size: 1, kind: 'document' }],
    })).toThrow('附件不存在')
    expect(host.store.sessionEvents('s1').length).toBe(0)
  })
})
