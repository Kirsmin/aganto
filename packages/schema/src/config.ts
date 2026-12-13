import { z } from 'zod'

// ---------- Provider capability profile ----------
export const ProviderProfile = z.object({
  id: z.string(),
  baseURL: z.string(),
  apiKey: z.string(),
  model: z.string(),
  thinking: z.enum(['off', 'low', 'high', 'max']).default('off'),
  reasoningPassback: z.enum(['always', 'when-tools', 'never']).default('always'),
  supportsTools: z.boolean().default(true),
  cacheUsageFields: z.enum(['deepseek', 'openai', 'none']).default('none'),
  ignoredParams: z.array(z.string()).default([]),
  toolChoiceRestricted: z.boolean().default(false),
  // 计价（¥/1M token），用于费用估算
  price: z.object({
    input: z.number().default(0),
    output: z.number().default(0),
    cacheHit: z.number().default(0),
  }).optional(),
})
export type ProviderProfile = z.infer<typeof ProviderProfile>

export const PROVIDER_PRESETS: Record<string, Partial<ProviderProfile>> = {
  deepseek: {
    baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
    cacheUsageFields: 'deepseek', reasoningPassback: 'always',
    price: { input: 2, output: 8, cacheHit: 0.5 },
  },
  openai: {
    baseURL: 'https://api.openai.com/v1', model: 'gpt-4o',
    cacheUsageFields: 'openai', reasoningPassback: 'always',
  },
  kimi: {
    baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-latest',
    cacheUsageFields: 'none', reasoningPassback: 'always',
  },
  qwen: {
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-max',
    cacheUsageFields: 'openai', reasoningPassback: 'always',
  },
}

// ---------- Profile / 工作模式 ----------
export const WorkProfile = z.object({
  id: z.string(),
  name: z.string(),
  systemPrompt: z.string(),
  tools: z.array(z.string()), // 工具名列表
  providerId: z.string(),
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
- 工具报错时读错误信息修正，不要重复同样的调用。
- 不确定就问，不要猜路径或 API。`

export const BUILTIN_TOOL_NAMES = [
  'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'git', 'Delete', 'Move',
  'TodoWrite', 'expand', 'subagent', 'send_message', 'list_agents',
] as const

export const DEFAULT_PROFILE: WorkProfile = {
  id: 'default',
  name: '默认',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  tools: [...BUILTIN_TOOL_NAMES],
  providerId: '',
  params: {},
}

// ---------- 敏感清单（op 级判定，可编辑） ----------
export const SensitiveRule = z.object({
  id: z.string(),
  kind: z.enum(['path-outside-workspace', 'path-glob', 'exec-bit', 'undo-none', 'network']),
  pattern: z.string().optional(), // path-glob 用
  enabled: z.boolean().default(true),
})
export type SensitiveRule = z.infer<typeof SensitiveRule>

export const DEFAULT_SENSITIVE_RULES: SensitiveRule[] = [
  { id: 'outside', kind: 'path-outside-workspace', enabled: true },
  { id: 'ssh', kind: 'path-glob', pattern: '**/.ssh/**', enabled: true },
  { id: 'shellrc', kind: 'path-glob', pattern: '**/{.bashrc,.zshrc,.profile,.bash_profile,.zprofile}', enabled: true },
  { id: 'hooks', kind: 'path-glob', pattern: '**/.git/hooks/**', enabled: true },
  { id: 'ci', kind: 'path-glob', pattern: '**/{.github/workflows,.gitlab-ci.yml,.circleci}/**', enabled: true },
  { id: 'deps', kind: 'path-glob', pattern: '**/{package.json,pnpm-lock.yaml,package-lock.json,yarn.lock,Cargo.toml,Cargo.lock,requirements.txt,pyproject.toml,go.mod,go.sum,bun.lockb}', enabled: true },
  { id: 'execbit', kind: 'exec-bit', enabled: true },
  { id: 'undonone', kind: 'undo-none', enabled: true },
  { id: 'network', kind: 'network', enabled: true },
]

// ---------- 设置 ----------
export const Settings = z.object({
  bind: z.string().default('127.0.0.1'),
  port: z.number().default(7887),
  permission: z.object({ mode: z.enum(['manual', 'auto', 'full']).default('auto') }),
  approval: z.object({
    timeoutSec: z.number().default(0),
    onTimeout: z.enum(['wait', 'execute', 'reviewer']).default('wait'),
    reviewerProviderId: z.string().optional(),
  }),
  approvalMemory: z.object({ ttlSec: z.number().default(1800), maxUses: z.number().default(20) }),
  subagent: z.object({ maxDepth: z.number().default(1), maxActive: z.number().default(8) }),
  journal: z.object({ retainPerPath: z.number().default(20), ttlDays: z.number().default(7) }),
  plugin: z.object({ idleKillSec: z.number().default(300), maxHeapMB: z.number().default(512) }),
  tool: z.object({ deadlineSec: z.number().default(120) }),
  messaging: z.object({
    defaultMode: z.enum(['queue', 'insert', 'abort-insert']).default('queue'),
  }).default({ defaultMode: 'queue' }),
  sensitiveRules: z.array(SensitiveRule).default(DEFAULT_SENSITIVE_RULES),
})
export type Settings = z.infer<typeof Settings>
export const DEFAULT_SETTINGS: Settings = Settings.parse({ permission: {}, approval: {}, approvalMemory: {}, subagent: {}, journal: {}, plugin: {}, tool: {}, messaging: {} })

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
