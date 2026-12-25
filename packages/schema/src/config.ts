import { z } from 'zod'

// ---------- Provider capability profile ----------
export const ProviderProfile = z.object({
  id: z.string(),
  baseURL: z.string(),
  apiKey: z.string(),
  model: z.string(),
  // thinking 档位 → reasoning_effort（low/medium/high；max 映射为 high）
  thinking: z.enum(['off', 'low', 'medium', 'high', 'max']).default('off'),
  reasoningPassback: z.enum(['always', 'when-tools', 'never']).default('always'),
  supportsTools: z.boolean().default(true),
  // 视觉能力：true 时工具返回的图片以多模态 content parts 发送；false 降级为文本占位
  vision: z.boolean().default(false),
  cacheUsageFields: z.enum(['deepseek', 'openai', 'none']).default('none'),
  ignoredParams: z.array(z.string()).default([]),
  // API 方言：chat = OpenAI Chat Completions；responses = OpenAI Responses API
  apiStyle: z.enum(['chat', 'responses']).default('chat'),
  // 企业网关可选：自定义请求头 / URL query（如 api-version）
  headers: z.record(z.string(), z.string()).optional(),
  query: z.record(z.string(), z.string()).optional(),
  // 上下文窗口（token），用于 UI 占用提示（自动 compact 暂未实现）
  contextWindow: z.number().int().positive().optional(),
  // 未显式配置 maxTokens 时的默认输出上限（避免长 tool_call 被截断）
  defaultMaxTokens: z.number().int().positive().optional(),
})
export type ProviderProfile = z.infer<typeof ProviderProfile>

export const PROVIDER_PRESETS: Record<string, Partial<ProviderProfile>> = {
  deepseek: {
    baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
    cacheUsageFields: 'deepseek', reasoningPassback: 'never',
    defaultMaxTokens: 8192, contextWindow: 128_000,
  },
  openai: {
    baseURL: 'https://api.openai.com/v1', model: 'gpt-4o',
    cacheUsageFields: 'openai', reasoningPassback: 'when-tools', vision: true,
    defaultMaxTokens: 16_384, contextWindow: 128_000,
  },
  kimi: {
    baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-latest',
    cacheUsageFields: 'openai', reasoningPassback: 'never', vision: true,
    defaultMaxTokens: 4096, contextWindow: 128_000,
  },
  qwen: {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-max',
    cacheUsageFields: 'openai', reasoningPassback: 'never',
    defaultMaxTokens: 8192, contextWindow: 32_768,
  },
}

// ---------- Profile / 工作模式 ----------
export const WorkProfile = z.object({
  id: z.string(),
  name: z.string(),
  systemPrompt: z.string(),
  tools: z.array(z.string()), // 工具名列表
  providerId: z.string(),
  // 是否注入 AGENTS.md 项目约定文件到系统环境上下文（默认开启，向后兼容）
  injectAgentsMd: z.boolean().default(true),
  params: z.object({
    temperature: z.number().optional(),
    maxTokens: z.number().optional(),
  }).default({}),
})
export type WorkProfile = z.infer<typeof WorkProfile>

export const DEFAULT_SYSTEM_PROMPT = `你是一个高效的编程助手。简洁、直接地完成用户交代的任务。

- 修改文件前先 Read 确认当前内容。
- 操作 git 用 git 工具，不要用命令行 git；仅当需要工具未覆盖的 CLI 特性时才用 Bash。
- 一次做一件事，做完验证再继续。
- 只读工具（Read/Glob/Grep 等）可以在同一轮里并行调用，提高效率。
- 工具报错时读错误信息修正，不要重复同样的调用。
- 不确定就问，不要猜路径或 API。`

export const BUILTIN_TOOL_NAMES = [
  'Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep', 'Bash', 'git', 'Delete', 'Move',
  'TodoWrite', 'expand', 'subagent', 'send_message', 'list_agents',
  'job_output', 'job_kill', 'web_fetch',
] as const

export const DEFAULT_PROFILE: WorkProfile = {
  id: 'default',
  name: '默认',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  tools: [...BUILTIN_TOOL_NAMES],
  providerId: '',
  injectAgentsMd: true,
  params: {},
}

// ---------- 敏感清单（op 级判定，可编辑） ----------
// 旧 kind 'undo-none' 迁移为 'destructive'（不可逆操作）
export const SensitiveRule = z.preprocess((r: any) => {
  if (r && typeof r === 'object' && r.kind === 'undo-none') return { ...r, kind: 'destructive', id: r.id === 'undonone' ? 'destructive' : r.id }
  return r
}, z.object({
  id: z.string(),
  kind: z.enum(['path-outside-workspace', 'path-glob', 'exec-bit', 'destructive', 'network']),
  pattern: z.string().optional(), // path-glob 用
  enabled: z.boolean().default(true),
}))
export type SensitiveRule = z.infer<typeof SensitiveRule>

export const DEFAULT_SENSITIVE_RULES: SensitiveRule[] = [
  { id: 'outside', kind: 'path-outside-workspace', enabled: true },
  { id: 'ssh', kind: 'path-glob', pattern: '**/.ssh/**', enabled: true },
  { id: 'shellrc', kind: 'path-glob', pattern: '**/{.bashrc,.zshrc,.profile,.bash_profile,.zprofile}', enabled: true },
  { id: 'hooks', kind: 'path-glob', pattern: '**/.git/hooks/**', enabled: true },
  { id: 'ci', kind: 'path-glob', pattern: '**/.github/workflows/**', enabled: true },
  { id: 'ci-gitlab', kind: 'path-glob', pattern: '**/.gitlab-ci.yml', enabled: true },
  { id: 'ci-circle', kind: 'path-glob', pattern: '**/.circleci/**', enabled: true },
  { id: 'deps', kind: 'path-glob', pattern: '**/{package.json,pnpm-lock.yaml,package-lock.json,yarn.lock,Cargo.toml,Cargo.lock,requirements.txt,pyproject.toml,go.mod,go.sum,bun.lockb}', enabled: true },
  { id: 'destructive', kind: 'destructive', enabled: true },
  { id: 'network', kind: 'network', enabled: true },
]

// ---------- 设置 ----------
export const Settings = z.object({
  bind: z.string().default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(7887),
  permission: z.object({ mode: z.enum(['manual', 'auto', 'full']).default('auto') }),
  approval: z.object({
    timeoutSec: z.number().min(0).default(0),
    onTimeout: z.enum(['wait', 'execute', 'reviewer']).default('wait'),
    reviewerProviderId: z.string().optional(),
  }),
  approvalMemory: z.object({ ttlSec: z.number().min(0).default(1800), maxUses: z.number().int().min(1).default(20) }),
  subagent: z.object({ maxDepth: z.number().int().min(0).default(1), maxActive: z.number().int().min(1).default(8) }),
  journal: z.object({ retainPerPath: z.number().int().min(1).default(20), ttlDays: z.number().min(0).default(7) }),
  plugin: z.object({ idleKillSec: z.number().min(0).default(300), maxHeapMB: z.number().int().min(64).default(512) }),
  tool: z.object({ deadlineSec: z.number().positive().default(120), parallel: z.number().int().min(1).default(8) }),
  messaging: z.object({
    defaultMode: z.enum(['queue', 'insert', 'abort-insert']).default('queue'),
  }).default({ defaultMode: 'queue' }),
  // 重启恢复：默认不自动续跑队列/收件箱（避免无人值守发起 LLM run）
  recovery: z.object({ autoResume: z.boolean().default(false) }).default({ autoResume: false }),
  sensitiveRules: z.array(SensitiveRule).default(DEFAULT_SENSITIVE_RULES),
})
export type Settings = z.infer<typeof Settings>
export const DEFAULT_SETTINGS: Settings = Settings.parse({ permission: {}, approval: {}, approvalMemory: {}, subagent: {}, journal: {}, plugin: {}, tool: {}, messaging: {}, recovery: {} })

// ---------- 插件清单 ----------
export const PluginManifest = z.object({
  id: z.string(),
  command: z.string(), // node/bun/deno/二进制
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
  cwd: z.string().optional(),
  autoStart: z.boolean().default(false),
})
export type PluginManifest = z.infer<typeof PluginManifest>

// ---------- 审批记忆 ----------
export const ApprovalMemory = z.object({
  projectId: z.string(),
  tool: z.string(),
  resourcePrefix: z.string(),
  expiresAt: z.number(),
  usesLeft: z.number(),
})
export type ApprovalMemory = z.infer<typeof ApprovalMemory>

export const DeviceInfo = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.number(),
  lastSeen: z.number(),
  fingerprint: z.string().optional(), // 仅设备标签/异常信号，不作凭证
})
export type DeviceInfo = z.infer<typeof DeviceInfo>