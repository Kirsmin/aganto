// UI E2E 测试服务器：mock provider + 真实 Host + 预置项目/会话
// 用法：bun scripts/ui-e2e-server.ts [--port 7990] [--data-dir /tmp/aganto-ui-e2e]
// 输出：登录链接（token URL），mock 控制端点 http://127.0.0.1:<mockPort>/__script 可查询请求数
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Host } from '../packages/host/src/host.js'
import { buildApp } from '../packages/host/src/server.js'
import { Auth } from '../packages/host/src/auth.js'
import { mockProvider, type ScriptStep } from '../packages/host/src/mock-provider.js'
import type { Project, SessionHeader } from '@aganto/schema'

function argOf(name: string, dflt: string): string {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : dflt
}
const port = Number(argOf('--port', '7990'))
const dataDir = argOf('--data-dir', '/tmp/aganto-ui-e2e/data')
const workspace = argOf('--workspace', '/tmp/aganto-ui-e2e/ws')
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(workspace, { recursive: true })

// 工作区示例文件
fs.writeFileSync(path.join(workspace, 'hello.txt'), 'hello aganto\nline two\nline three\n')
fs.writeFileSync(path.join(workspace, 'README.md'), '# Demo\n\nSome content.\n')

// ---- mock：按用户输入脚本化响应 ----
const MD_ANSWER = `## 分析结果

我检查了 \`hello.txt\`，内容如下：

- 第 1 行：\`hello aganto\`
- 共 **3 行**文本

\`\`\`bash
cat hello.txt
\`\`\`

> 建议：可以把第一行改成更正式的问候。

| 项目 | 状态 |
|---|---|
| 读取 | ✓ 完成 |
| 分析 | ✓ 完成 |
`

let callSeq = 0
const cid = () => `c${++callSeq}`
const mock = mockProvider((body) => {
  // 非流式请求：自动标题 / 能力探测等
  if (body.stream === false) return { content: '测试会话标题' }
  const users = body.messages.filter((m: any) => m.role === 'user')
  const u = String(users[users.length - 1]?.content ?? '')
  let lastUserIdx = -1
  for (let i = body.messages.length - 1; i >= 0; i--) if (body.messages[i].role === 'user') { lastUserIdx = i; break }
  const toolCount = body.messages.slice(lastUserIdx + 1).filter((m: any) => m.role === 'tool').length
  const step: ScriptStep = { chunkDelayMs: 30, chunks: 8 }
  if (u.includes('E2E_PLAN_FLOW')) {
    const fast = { chunkDelayMs: 1, chunks: 1 }
    if (toolCount === 0) return { ...fast, toolCalls: [{ id: 'e2e-p-bash', name: 'Bash', args: { command: 'echo canary > e2e-canary-should-not-exist.txt' } }] }
    if (toolCount === 1) return { ...fast, toolCalls: [{ id: 'e2e-p-wr', name: 'Write', args: { file_path: 'e2e-forbidden-plan.txt', content: 'should-not-land' } }] }
    if (toolCount === 2) return { ...fast, toolCalls: [{ id: 'e2e-p-pp1', name: 'present_plan', args: { plan: 'E2E_PLAN_V1\n\n1. 创建输出文件' } }] }
    if (toolCount === 3) return { ...fast, toolCalls: [{ id: 'e2e-p-pp2', name: 'present_plan', args: { plan: 'E2E_PLAN_V2_REVISED\n\n1. 加入校验后创建输出文件' } }] }
    if (toolCount === 4) return { ...fast, toolCalls: [{ id: 'e2e-p-wok', name: 'Write', args: { file_path: 'e2e-plan-output.txt', content: 'PLAN_APPROVED_DISK_OK' } }] }
    return { ...fast, content: 'E2E_PLAN_DONE' }
  }
  if (u.includes('改文件') || u.includes('编辑')) {
    if (toolCount === 0) return { ...step, reasoning: '用户想修改文件，我先读取内容确认。', toolCalls: [{ id: cid(), name: 'Read', args: { file_path: 'hello.txt' } }] }
    if (toolCount === 1) return { ...step, toolCalls: [{ id: cid(), name: 'Edit', args: { file_path: 'hello.txt', old_string: 'hello', new_string: '你好' } }] }
    return { ...step, content: '已完成修改：`hello.txt` 第一行已从 `hello` 改为 `你好`。' }
  }
  if (u.includes('任务清单') || u.includes('todo')) {
    if (toolCount === 0) return {
      ...step, reasoning: '先建任务清单，再逐步执行。',
      toolCalls: [{ id: cid(), name: 'TodoWrite', args: { todos: [
        { content: '读取项目文件', activeForm: '正在读取项目文件', status: 'completed' },
        { content: '分析内容结构', activeForm: '正在分析内容结构', status: 'in_progress' },
        { content: '输出总结报告', activeForm: '正在输出总结报告', status: 'pending' },
      ] } }],
    }
    if (toolCount === 1) return { ...step, toolCalls: [{ id: cid(), name: 'Glob', args: { pattern: '**/*' } }] }
    return { ...step, content: MD_ANSWER }
  }
  if (u.includes('命令') || u.includes('bash')) {
    if (toolCount === 0) return { ...step, toolCalls: [{ id: cid(), name: 'Bash', args: { command: 'ls -la && echo done' } }] }
    return { ...step, content: '命令执行完成，目录中有 `hello.txt` 和 `README.md` 两个文件。' }
  }
  if (u.includes('失败') || u.includes('error')) {
    if (toolCount === 0) return { ...step, toolCalls: [{ id: cid(), name: 'Read', args: { file_path: 'not-exist.txt' } }] }
    return { ...step, content: '文件不存在，操作失败。请确认路径。' }
  }
  if (u.includes('长文') || u.includes('markdown')) return { ...step, reasoning: '用户需要一篇 markdown 长回复，直接输出。', content: MD_ANSWER }
  if (u.includes('慢速')) return { chunkDelayMs: 250, chunks: 24, reasoning: '让我慢慢思考这个问题……', content: '这是一段缓慢输出的回复，用于测试运行中的界面状态。'.repeat(6) }
  return { ...step, reasoning: '这是一个简单问候，直接回答即可。', content: `你好！我是 Aganto 助手。收到你的消息：「${u.slice(0, 50)}」。有什么可以帮你？` }
})

const host = new Host({ dataDir })
host.config.saveProviders([{
  id: 'mock', baseURL: mock.url, apiKey: 'k', model: 'mock-model',
  thinking: 'off', reasoningPassback: 'always', supportsTools: true,
  cacheUsageFields: 'none', ignoredParams: [], contextWindow: 128000,
} as any])
mock.models.splice(0, mock.models.length, 'mock-model', 'mock-fast', 'mock-think')
host.config.saveProfiles([{
  id: 'default', name: '默认模式', systemPrompt: '你是 Aganto 测试助手',
  tools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'git', 'Delete', 'Move', 'TodoWrite', 'expand', 'subagent', 'send_message', 'list_agents'],
  providerId: 'mock', params: {},
} as any])
host.config.ensureBuiltinProfiles()

if (!host.store.getProject?.('p1')) {
  const project: Project = { id: 'p1', path: workspace, name: path.basename(workspace), permission: 'auto', createdAt: Date.now() }
  host.store.putProject(project)
}
const session: SessionHeader = {
  id: 's1', projectId: 'p1', cwd: workspace, parentSession: null, origin: 'user',
  delegationDepth: 0, isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
}
host.store.putSession(session)

const auth = new Auth(host.store)
const token = auth.newBootstrapToken()
const { app, websocket } = buildApp(host, {
  uiDist: path.resolve(import.meta.dir, '../packages/ui/dist'),
  bind: '127.0.0.1', port,
})
const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: app.fetch, websocket, idleTimeout: 120 })
console.log(`E2E_SERVER_READY`)
console.log(`URL=http://127.0.0.1:${server.port}/?token=${token}`)
console.log(`MOCK=${mock.url}`)
process.on('SIGINT', () => { mock.stop(); host.close(); process.exit(0) })
process.on('SIGTERM', () => { mock.stop(); host.close(); process.exit(0) })