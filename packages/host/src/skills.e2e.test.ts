import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { mkTmpDir } from './test-utils.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

describe('Skills 端到端（索引注入 + 按需加载）', () => {
  test('工作区/用户 SKILL.md 索引进系统提示；模型调用 skill 工具加载正文', async () => {
    const root = mkTmpDir('aganto-skills-')
    const ws = path.join(root, 'ws'); fs.mkdirSync(ws)
    const home = path.join(root, 'home')
    fs.mkdirSync(path.join(ws, '.aganto', 'skills', 'review'), { recursive: true })
    fs.writeFileSync(path.join(ws, '.aganto', 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: 代码审查流程\n---\n\n# Review\n\n审查清单正文：先读 diff 再检查测试。')
    fs.mkdirSync(path.join(home, '.aganto', 'skills', 'deploy'), { recursive: true })
    fs.writeFileSync(path.join(home, '.aganto', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: 部署步骤\n---\n部署正文')
    const oldHome = process.env.HOME
    process.env.HOME = home
    try {
      const mock = mockProvider((body) => {
        if (body.stream === false) return { content: '标题' }
        const hasTool = body.messages.some((m: any) => m.role === 'tool')
        if (!hasTool) return { toolCalls: [{ id: 'sk1', name: 'skill', args: { name: 'review' } }] }
        return { content: '按技能完成' }
      })
      cleanups.push(() => mock.stop())
      const host = new Host({ dataDir: path.join(root, 'data'), retryDelays: [5, 5, 5, 5, 5] })
      cleanups.push(() => { try { host.close() } catch {} })
      host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
      host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['skill'], providerId: 'mock', injectAgentsMd: false, params: {} } as any])
      host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
      host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's1', branchId: 'main', createdAt: Date.now() })
      host.startRun('s1', '帮我审查代码')
      await waitFor(() => {
        const p = host.projection('s1')
        return p.runs.length > 0 && p.runs[0].finishedSeq !== undefined
      }, 15000)
      const proj = host.projection('s1')
      expect(proj.runs[0].finalText).toBe('按技能完成')
      const tc = proj.toolCalls.get('sk1')!
      expect(tc.outcome).toBe('ok')
      expect(String(tc.result)).toContain('审查清单正文')
      // 首个模型请求的系统提示包含技能索引（工作区 + 用户目录）
      const first = mock.requests.find((b: any) => b.stream !== false)!
      const sys = String(first.messages[0].content)
      expect(sys).toContain('[技能索引]')
      expect(sys).toContain('review: 代码审查流程')
      expect(sys).toContain('deploy: 部署步骤')
      expect(host.systemPromptFor('s1', host.profileFor('s1'))).toContain('review')
    } finally {
      if (oldHome === undefined) delete process.env.HOME
      else process.env.HOME = oldHome
    }
  }, 20000)
})
