import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { hookMatches, parsePreHookDecision, type HookResult } from './hooks.js'
import { mkTmpDir } from './test-utils.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

const res = (over: Partial<HookResult> = {}): HookResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, ...over })

describe('Hooks 纯函数', () => {
  test('hookMatches：空/* 全匹配、逗号、通配符', () => {
    expect(hookMatches(undefined, 'Write')).toBe(true)
    expect(hookMatches('', 'Write')).toBe(true)
    expect(hookMatches('*', 'Bash')).toBe(true)
    expect(hookMatches('Write,Edit', 'Edit')).toBe(true)
    expect(hookMatches('Write,Edit', 'Bash')).toBe(false)
    expect(hookMatches('Multi*', 'MultiEdit')).toBe(true)
    expect(hookMatches('Read?', 'Read1')).toBe(true)
    expect(hookMatches('Edit', 'MultiEdit')).toBe(false)
  })

  test('parsePreHookDecision：exit 2 / JSON deny / allow / 超时', () => {
    expect(parsePreHookDecision(res())).toEqual({ allow: true })
    expect(parsePreHookDecision(res({ code: 2, stderr: '禁止操作' }))).toEqual({ allow: false, reason: '禁止操作' })
    expect(parsePreHookDecision(res({ stdout: '{"decision":"deny","reason":"策略禁止"}' }))).toEqual({ allow: false, reason: '策略禁止' })
    expect(parsePreHookDecision(res({ stdout: '{"allow":false,"reason":"no"}' }))).toEqual({ allow: false, reason: 'no' })
    expect(parsePreHookDecision(res({ stdout: '{"decision":"allow"}' }))).toEqual({ allow: true })
    expect(parsePreHookDecision(res({ timedOut: true }))).toEqual({ allow: false, reason: 'hook 超时' })
    expect(parsePreHookDecision(res({ code: 1, stderr: '一些警告' }))).toEqual({ allow: true })
  })
})

function setup(handler: (body: any) => any) {
  const root = mkTmpDir('aganto-hooks-')
  const ws = path.join(root, 'ws'); fs.mkdirSync(ws)
  const mock = mockProvider(handler)
  cleanups.push(() => mock.stop())
  const host = new Host({ dataDir: path.join(root, 'data'), retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{ id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off', reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none', ignoredParams: [], vision: false, apiStyle: 'chat' } as any])
  host.config.saveProfiles([{ id: 'default', name: 'd', systemPrompt: 's', tools: ['Write', 'Edit'], providerId: 'mock', injectAgentsMd: false, params: {} } as any])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: 'full', createdAt: Date.now() })
  host.store.putSession({ id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0, isSeeded: false, profileId: 'default', name: 's1', branchId: 'main', createdAt: Date.now() })
  return { host, ws, root, mock }
}

const finished = (host: Host) => {
  const p = host.projection('s1')
  return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
}

describe('Hooks 端到端（sessionStart / preToolUse / postToolUse / stop）', () => {
  test('PreToolUse 拒绝：工具不执行、原因进入模型可见 tool 消息；sessionStart/stop hook 触发', async () => {
    const { host, ws, root } = setup((body) => {
      if (body.stream === false) return { content: '标题' }
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'w1', name: 'Write', args: { file_path: 'blocked.txt', content: 'x' } }] }
      return { content: '已看到拒绝原因' }
    })
    const sessionFile = path.join(root, 'session.json')
    const stopFile = path.join(root, 'stop.json')
    const postFile = path.join(root, 'post.json')
    const s = host.config.settings
    s.hooks = {
      sessionStart: [{ command: `cat > ${sessionFile}`, timeoutSec: 5 }],
      preToolUse: [{ matcher: 'Write', command: `input=$(cat); if echo "$input" | grep -q '"tool":"Write"'; then echo '{"decision":"deny","reason":"禁止写入测试"}'; fi`, timeoutSec: 5 }],
      postToolUse: [{ matcher: 'Write', command: `cat > ${postFile}`, timeoutSec: 5 }],
      stop: [{ command: `cat > ${stopFile}`, timeoutSec: 5 }],
    }
    host.config.saveSettings(s)
    host.startRun('s1', '尝试写入')
    await waitFor(() => finished(host), 10000)
    await waitFor(() => fs.existsSync(sessionFile) && fs.existsSync(stopFile), 5000)
    expect(fs.existsSync(path.join(ws, 'blocked.txt'))).toBe(false)
    const tc = host.projection('s1').toolCalls.get('w1')!
    expect(tc.outcome).toBe('aborted')
    expect(tc.error).toContain('禁止写入测试')
    const stop = JSON.parse(fs.readFileSync(stopFile, 'utf8'))
    expect(stop.hook).toBe('stop')
    expect(stop.stopReason).toBe('stop')
    expect(stop.sessionId).toBe('s1')
    const sess = JSON.parse(fs.readFileSync(sessionFile, 'utf8'))
    expect(sess.hook).toBe('sessionStart')
    expect(sess.cwd).toBe(ws)
    // pre 拒绝后不执行 postToolUse
    expect(fs.existsSync(postFile)).toBe(false)
    // 拒绝原因进入模型下一轮可见的 tool 消息
    const lastReq = [...host.projection('s1').events].reverse().find((e) => e.t === 'llm.request')
    expect(lastReq).toBeTruthy()
    // 通过 /api/context 渲染路径验证（llm.request raw 默认不 hydrate）
    const { renderContext } = await import('@aganto/core')
    const events = host.store.sessionEvents('s1')
    const rendered = renderContext(events as any, { systemPrompt: 's', capability: { thinking: false, reasoningPassback: 'never', supportsTools: true }, toolVersions: {}, modelParams: {} })
    expect(rendered.messages.some((m: any) => m.role === 'tool' && String(m.content).includes('禁止写入测试'))).toBe(true)
  }, 15000)

  test('PostToolUse 示例 formatter：Write 成功后格式化文件；post/stop 收到完整 JSON 事件', async () => {
    const { host, ws, root } = setup((body) => {
      if (body.stream === false) return { content: '标题' }
      const hasTool = body.messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 'w2', name: 'Write', args: { file_path: 'note.txt', content: 'line one   \nline two\t\n' } }] }
      return { content: '写完了' }
    })
    const exampleHook = path.resolve(import.meta.dir, '../../../examples/hooks/format-after-edit.cjs')
    const postFile = path.join(root, 'post2.json')
    const s = host.config.settings
    s.hooks = {
      preToolUse: [], sessionStart: [],
      postToolUse: [
        { matcher: 'Write', command: `node ${exampleHook}`, timeoutSec: 10 },
        { matcher: 'Write', command: `cat > ${postFile}`, timeoutSec: 5 },
      ],
      stop: [],
    }
    host.config.saveSettings(s)
    host.startRun('s1', '写文件')
    await waitFor(() => finished(host), 10000)
    await waitFor(() => fs.existsSync(postFile), 5000)
    // 示例 formatter 去掉行尾空白并保证末尾换行
    expect(fs.readFileSync(path.join(ws, 'note.txt'), 'utf8')).toBe('line one\nline two\n')
    const post = JSON.parse(fs.readFileSync(postFile, 'utf8'))
    expect(post.hook).toBe('postToolUse')
    expect(post.tool).toBe('Write')
    expect(post.outcome).toBe('ok')
    expect(post.argv.file_path).toBe('note.txt')
    expect(post.callId).toBe('w2')
  }, 15000)
})
