import { describe, test, expect, afterEach } from 'bun:test'
import { mkTmpDir } from './test-utils.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { mockProvider, waitFor } from './mock-provider.js'
import { fold } from '@aganto/core'
import { ToolParams, type TodoItem } from '@aganto/schema'
import { formatZodIssues } from './toolexecutor.js'
import { TODO_PROMPT, TODO_REMINDER_INTERVAL } from './runloop.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) { try { c() } catch {} }
})

async function setup(opts: { tools?: string[]; permission?: 'readonly' | 'workspace' | 'full' | 'managed'; handler?: (body: any) => any } = {}) {
  const dir = mkTmpDir('aganto-todo-test-')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  let handler: (body: any) => any = opts.handler ?? (() => ({ content: 'ok' }))
  const mock = mockProvider((body) => {
    if (body.stream === false) return { content: '自动标题' }
    return handler(body)
  })
  cleanups.push(() => mock.stop())
  const dataDir = path.join(dir, 'data')
  const host = new Host({ dataDir, retryDelays: [5, 5, 5, 5, 5] })
  cleanups.push(() => { try { host.close() } catch {} })
  host.config.saveProviders([{
    id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'm', thinking: 'off',
    reasoningPassback: 'always', supportsTools: true, cacheUsageFields: 'none',
    ignoredParams: [], vision: false, apiStyle: 'chat',
  }])
  host.config.saveProfiles([{
    id: 'default', name: '默认', systemPrompt: 'sys', tools: opts.tools ?? ['TodoWrite', 'Glob'],
    providerId: 'mock', injectAgentsMd: false, params: {},
  }])
  host.store.putProject({ id: 'p1', path: ws, name: 'ws', permission: opts.permission ?? 'full', createdAt: Date.now() })
  host.store.putSession({
    id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user',
    delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
  })
  const auth = new Auth(host.store)
  const token = auth.newBootstrapToken()
  const { app, websocket } = buildApp(host, { uiDist: path.join(dir, 'no-ui'), bind: '127.0.0.1', port: 0 })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
  cleanups.push(() => server.stop(true))
  const base = `http://127.0.0.1:${server.port}`
  const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' })
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  host.store.grant(host.store.deviceList()[0].id, 's1')
  const http = async (p: string) => {
    const r = await fetch(`${base}${p}`, { headers: { cookie } })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  const runFinished = () => {
    const p = host.projection('s1')
    return p.runs.length > 0 && p.runs[p.runs.length - 1].finishedSeq !== undefined
  }
  const setHandler = (fn: (body: any) => any) => { handler = fn }
  return { host, ws, http, runFinished, setHandler, mock }
}

function toolIdsIn(body: any): Set<string> {
  return new Set((body.messages as any[]).filter((m) => m.role === 'tool').map((m) => m.tool_call_id))
}

describe('Todo 工具全链路：四操作、投影一致性、中文校验与定期 system-reminder', () => {
  test('set/start/complete/revise 同轮串行生效，失败与参数校验不改列表且错误为中文', async () => {
    const { host, http, runFinished, setHandler } = await setup({ tools: ['TodoWrite', 'Read'] })
    let sawToolResults: Record<string, { content: string; error?: string }> = {}

    setHandler((body) => {
      const ids = toolIdsIn(body)
      for (const m of (body.messages as any[]).filter((m) => m.role === 'tool')) {
        sawToolResults[m.tool_call_id] = { content: String(m.content ?? '') }
      }
      if (!ids.has('t_set')) {
        return { toolCalls: [{ id: 't_set', name: 'TodoWrite', args: { action: 'set', todos: [{ content: '任务甲' }, { content: '任务乙' }, { content: '任务丙' }] } }] }
      }
      // 同一轮里连续 start(1) + start(2) + complete(1)：若并行读旧快照会丢状态，串行提交后应全部保留
      if (!ids.has('t_s1')) {
        return { toolCalls: [
          { id: 't_s1', name: 'TodoWrite', args: { action: 'start', index: 1 } },
          { id: 't_s2', name: 'TodoWrite', args: { action: 'start', index: 2 } },
          { id: 't_c1', name: 'TodoWrite', args: { action: 'complete', index: 1 } },
        ] }
      }
      if (!ids.has('t_bad')) {
        return { toolCalls: [
          { id: 't_bad', name: 'TodoWrite', args: { action: 'complete', index: 99 } },
          { id: 't_zod', name: 'TodoWrite', args: { action: 'unknown-action' } },
        ] }
      }
      if (!ids.has('t_rev')) {
        return { toolCalls: [
          { id: 't_rev', name: 'TodoWrite', args: { action: 'revise', edits: [{ index: 3, content: '任务丙-改' }], append: ['任务丁'] } },
          { id: 't_c2', name: 'TodoWrite', args: { action: 'complete', indices: [2, 4] } },
        ] }
      }
      return { content: 'TODO_FLOW_DONE' }
    })

    const sysFirst = host.systemPromptFor('s1', host.profileFor('s1'))
    expect(sysFirst).toContain(TODO_PROMPT)

    host.startRun('s1', '多步骤任务')
    await waitFor(runFinished, 15000)

    const expected: TodoItem[] = [
      { content: '任务甲', status: 'completed', activeForm: '' },
      { content: '任务乙', status: 'completed', activeForm: '' },
      { content: '任务丙-改', status: 'pending', activeForm: '' },
      { content: '任务丁', status: 'completed', activeForm: '' },
    ]
    const proj = host.projection('s1')
    expect(proj.todos).toEqual(expected)
    expect(proj.runs[0].finalText).toBe('TODO_FLOW_DONE')

    // 重放 fold 与增量投影一致；tool.finished 事件写入完整快照；失败调用不写快照
    const replay = fold(host.store.sessionEvents('s1'))
    expect(replay.todos).toEqual(expected)
    const finEv = (cid: string) => proj.events.find((e) => e.t === 'tool.finished' && e.payload.callId === cid) as any
    expect(finEv('t_s2').payload.todos.map((t: any) => t.status)).toEqual(['in_progress', 'in_progress', 'pending'])
    expect(finEv('t_rev').payload.todos.length).toBe(4)
    expect(finEv('t_bad').payload.todos).toBeUndefined()
    expect(finEv('t_zod').payload.todos).toBeUndefined()

    // 失败的序号越界返回中文错误并附当前列表；参数校验返回简洁中文而非英文 zod JSON
    expect(proj.toolCalls.get('t_bad')?.outcome).toBe('error')
    expect(proj.toolCalls.get('t_bad')?.error).toContain('99')
    expect(proj.toolCalls.get('t_bad')?.error).toContain('任务甲')
    expect(proj.toolCalls.get('t_zod')?.outcome).toBe('error')
    expect(proj.toolCalls.get('t_zod')?.error).toContain('参数校验失败')
    expect(proj.toolCalls.get('t_zod')?.error).not.toContain('invalid_enum_value')
    expect(proj.toolCalls.get('t_zod')?.error).not.toContain('"code":')

    const st = await http('/api/session/s1')
    expect(st.status).toBe(200)
    expect(st.body.todos).toEqual(expected)

    // 未启用 TodoWrite 的工作模式不注入 Todo 提示词
    const profileNoTodo = { ...host.profileFor('s1'), tools: ['Read'] }
    expect(host.systemPromptFor('s1', profileNoTodo)).not.toContain(TODO_PROMPT)
    expect(sawToolResults['t_set']?.content).not.toContain('Todos updated')
  }, 20000)

  test('定期按间隔以 system-reminder 提醒当前任务清单状态，TodoWrite 更新后重新计间隔', async () => {
    const { host, runFinished, setHandler } = await setup({ tools: ['TodoWrite', 'Glob'], permission: 'full' })
    let globRounds = 0
    let llmCalls = 0
    let reminderAtCall = -1

    setHandler((body: any) => {
      llmCalls += 1
      const ids = toolIdsIn(body)
      if (!ids.has('tw_init')) {
        return { toolCalls: [{ id: 'tw_init', name: 'TodoWrite', args: { action: 'set', todos: [{ content: '持续推进的任务X', status: 'in_progress' }, { content: '后续任务Y' }] } }] }
      }
      const msgs = body.messages as any[]
      const reminderMsg = msgs.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('<system-reminder>') && m.content.includes('持续推进的任务X'))
      if (reminderMsg) {
        if (reminderAtCall < 0) {
          reminderAtCall = llmCalls
          expect(String(reminderMsg.content)).toContain('2.')
          expect(String(reminderMsg.content)).toContain('后续任务Y')
        }
        return { content: 'SAW_TODO_REMINDER' }
      }
      globRounds += 1
      if (globRounds > TODO_REMINDER_INTERVAL + 5) throw new Error('提醒未按预期间隔触发')
      return { toolCalls: [{ id: `g_${globRounds}`, name: 'Glob', args: { pattern: `missing-${globRounds}-*` } }] }
    })

    host.startRun('s1', '长跑任务')
    await waitFor(runFinished, 15000)

    const proj = host.projection('s1')
    expect(proj.runs[0].finalText).toBe('SAW_TODO_REMINDER')
    expect(globRounds).toBe(TODO_REMINDER_INTERVAL)
    expect(reminderAtCall).toBe(TODO_REMINDER_INTERVAL + 2) // 1 次 TodoWrite 建表 + N 次工具轮，下一次模型请求收到提醒

    const reminderEvents = proj.events.filter((e) => e.t === 'user.msg' && e.payload.source === 'system-reminder')
    expect(reminderEvents.length).toBe(1)
    expect((reminderEvents[0] as any).payload.text).toContain('持续推进的任务X')
  }, 20000)

  test('formatZodIssues 将常见 zod 错误转为简洁中文', () => {
    const p1 = ToolParams.Write.safeParse({})
    expect(p1.success).toBe(false)
    if (!p1.success) {
      const s = formatZodIssues(p1.error)
      expect(s).toContain('file_path')
      expect(s).toContain('content')
      expect(s).not.toContain('"code"')
    }
    const p2 = ToolParams.TodoWrite.safeParse({ action: 'nope', todos: 'x' })
    expect(p2.success).toBe(false)
    if (!p2.success) {
      const s = formatZodIssues(p2.error)
      expect(s).toContain('action')
      expect(s).toContain('revise')
      expect(s).not.toContain('invalid_enum_value')
    }
  })
})
