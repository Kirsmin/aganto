import { z } from 'zod'

export const THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max'] as const
export const ThinkingLevel = z.enum(['off', 'low', 'medium', 'high', 'max'])
export type ThinkingLevel = z.infer<typeof ThinkingLevel>
export const ThinkingLevelsMap = z.record(z.string(), z.record(z.string(), z.any()))

// 权限模式：只读 / 工作区 / 完全权限 / 托管权限
// 旧值 manual/auto 只由 store 的一次性数据迁移模块转换为新值，schema 本身不再兼容旧枚举。
export const PermissionMode = z.enum(['readonly', 'workspace', 'full', 'managed'])
export type PermissionMode = z.infer<typeof PermissionMode>
export const ReviewMode = z.enum(['rule', 'model'])
export type ReviewMode = z.infer<typeof ReviewMode>

// 同一 Provider 下的单个模型配置：未填字段继承 Provider 级默认
export const ModelEntry = z.object({
  model: z.string(),
  label: z.string().optional(),
  thinking: ThinkingLevel.optional(),
  thinkingLevels: ThinkingLevelsMap.optional(),
  reasoningPassback: z.enum(['always', 'when-tools', 'never']).optional(),
  supportsTools: z.boolean().optional(),
  vision: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  defaultMaxTokens: z.number().int().positive().optional(),
  maxTokensParam: z.string().optional(),
  extraBody: z.record(z.string(), z.any()).optional(),
})
export type ModelEntry = z.infer<typeof ModelEntry>

// ---------- Provider capability profile ----------
export const ProviderProfile = z.object({
  id: z.string(),
  baseURL: z.string(),
  apiKey: z.string(),
  // 默认模型名（保持与 model 字段兼容；models 非空时通常为首个模型）
  model: z.string(),
  // 同一 Provider 下管理的模型列表（缺省回退单个 model 字段）
  models: z.array(ModelEntry).optional(),
  // thinking 档位：作为用户自定义映射的开关与档位名（不内置厂商预设/方言判断）
  thinking: ThinkingLevel.default('off'),
  // 各思考档位独立的请求体附加字段（key: off/low/medium/high/max），优先于 thinkingOn/thinkingOff
  thinkingLevels: ThinkingLevelsMap.optional(),
  reasoningPassback: z.enum(['always', 'when-tools', 'never']).default('always'),
  supportsTools: z.boolean().default(true),
  // 视觉能力：true 时工具返回的图片以多模态 content parts 发送；false 降级为文本占位
  vision: z.boolean().default(false),
  // 缓存用量统计统一走默认自动识别；保留旧枚举值仅作读取兼容，不再区分 deepseek/openai
  cacheUsageFields: z.enum(['default', 'deepseek', 'openai', 'none']).default('default'),
  ignoredParams: z.array(z.string()).default([]),
  // API 方言：chat = OpenAI Chat Completions；responses = OpenAI Responses API
  apiStyle: z.enum(['chat', 'responses']).default('chat'),
  // 企业网关可选：自定义请求头 / URL query（如 api-version）
  headers: z.record(z.string(), z.string()).optional(),
  query: z.record(z.string(), z.string()).optional(),
  // 用户自定义请求体字段（完全由用户按服务商文档填写；不内置厂商方言预设）：
  //  - extraBody 始终合并；档位映射按 thinkingLevels[level] → 旧 thinkingOn/thinkingOff 顺序回退
  extraBody: z.record(z.string(), z.any()).optional(),
  thinkingOn: z.record(z.string(), z.any()).optional(),
  thinkingOff: z.record(z.string(), z.any()).optional(),
  // 输出上限字段名（聊天默认 max_tokens；Responses 默认 max_output_tokens）
  maxTokensParam: z.string().optional(),
  // 用户自定义模型档位（兼容保留；新配置请直接使用 models 列表）
  tiers: z.array(z.object({
    name: z.string(),
    model: z.string(),
    thinking: ThinkingLevel.optional(),
    maxTokens: z.number().int().positive().optional(),
  })).optional(),
  // 上下文窗口（token），用于 UI 占用提示与自动压缩预算
  contextWindow: z.number().int().positive().optional(),
  // 未显式配置 maxTokens 时的默认输出上限（避免长 tool_call 被截断）
  defaultMaxTokens: z.number().int().positive().optional(),
})
export type ProviderProfile = z.infer<typeof ProviderProfile>

/** 读取 Provider 的模型列表；旧配置只有单个 model 字段时回退为单元素列表 */
export function providerModels(p: { model?: string; models?: ModelEntry[] | null }): ModelEntry[] {
  if (Array.isArray(p.models) && p.models.length) {
    const list = p.models.filter((m) => m && typeof m.model === 'string' && m.model.trim().length > 0)
      .map((m) => ({ ...m, model: m.model.trim() }))
    if (list.length) return list
  }
  const single = String(p.model ?? '').trim()
  return single ? [{ model: single }] : []
}

/** 将单个模型的覆盖配置合并到 Provider 配置，生成实际请求使用的 ProviderProfile */
export function applyModelEntry(base: ProviderProfile, entry?: Partial<ModelEntry> | null): ProviderProfile {
  if (!entry) return { ...base, model: String(base.model ?? '').trim() }
  const thinkingLevels = { ...(base.thinkingLevels ?? {}), ...(entry.thinkingLevels ?? {}) }
  const extraBody = { ...(base.extraBody ?? {}), ...(entry.extraBody ?? {}) }
  return {
    ...base,
    model: entry.model?.trim() || base.model,
    thinking: entry.thinking ?? base.thinking,
    ...(Object.keys(thinkingLevels).length ? { thinkingLevels } : {}),
    reasoningPassback: entry.reasoningPassback ?? base.reasoningPassback,
    supportsTools: entry.supportsTools ?? base.supportsTools,
    vision: entry.vision ?? base.vision,
    contextWindow: entry.contextWindow ?? base.contextWindow,
    defaultMaxTokens: entry.defaultMaxTokens ?? base.defaultMaxTokens,
    maxTokensParam: entry.maxTokensParam ?? base.maxTokensParam,
    ...(Object.keys(extraBody).length ? { extraBody } : {}),
  }
}

/** 解析 Provider 下指定模型（未指定时取模型列表首个/兼容 model 字段；显式 modelName 不在列表也允许按 Provider 默认参数使用） */
export function resolveProviderModel(provider: ProviderProfile, modelName?: string | null): ProviderProfile {
  const models = providerModels(provider)
  const wanted = String(modelName ?? '').trim() || models[0]?.model || String(provider.model ?? '').trim()
  const entry = models.find((m) => m.model === wanted) ?? (wanted ? { model: wanted } : undefined)
  return applyModelEntry(provider, entry)
}

// ---------- Profile / 工作模式（仅提示词 / 工具 / 环境注入，不携带模型配置；旧字段仅作读取兼容） ----------
export const WorkProfile = z.object({
  id: z.string(),
  name: z.string(),
  systemPrompt: z.string(),
  tools: z.array(z.string()), // 工具名列表
  providerId: z.string().optional(),
  tier: z.string().optional(),
  // 是否注入 AGENTS.md 项目约定文件到系统环境上下文（默认开启，向后兼容）
  injectAgentsMd: z.boolean().default(true),
  params: z.object({
    temperature: z.number().optional(),
    maxTokens: z.number().optional(),
  }).default({}),
})
export type WorkProfile = z.infer<typeof WorkProfile>

/** 旧版默认提示词：仅用于存量配置一次性迁移比对（不覆盖用户自定义文案） */
export const LEGACY_DEFAULT_SYSTEM_PROMPT = `你是一个高效的编程助手。简洁、直接地完成用户交代的任务。

- 修改文件前先 Read 确认当前内容。
- 操作 git 用 git 工具，不要用命令行 git；仅当需要工具未覆盖的 CLI 特性时才用 Bash。
- 一次做一件事，做完验证再继续。
- 只读工具（Read/Glob/Grep 等）可以在同一轮里并行调用，提高效率。
- 工具报错时读错误信息修正，不要重复同样的调用。
- 不确定就问，不要猜路径或 API。`

export const DEFAULT_SYSTEM_PROMPT = `你是一个高效的编程助手，简洁、直接地完成用户的任务。
- 修改文件前先 Read 确认，改完做必要验证；一次做一件事。
- git 操作用 git 工具（未覆盖的 CLI 特性才用 Bash）；只读工具可同轮并行调用。
- 工具报错先读错误信息修正，不盲目重试；不确定就问，不猜路径或 API。`

export const BUILTIN_TOOL_NAMES = [
  'Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep', 'Bash', 'git', 'Delete', 'Move',
  'TodoWrite', 'expand', 'subagent', 'send_message', 'list_agents', 'agent_output', 'agent_control',
  'job_output', 'job_kill', 'web_fetch', 'skill', 'ask_user_question',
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

export const EXECUTOR_PROFILE: WorkProfile = {
  id: 'executor',
  name: '执行器',
  systemPrompt: '你是一个高效的助手，简洁直接完成任务。',
  tools: ['Bash', 'Read', 'Edit', 'git'],
  providerId: '',
  injectAgentsMd: false,
  params: {},
}

export const BUILTIN_PROFILES: WorkProfile[] = [DEFAULT_PROFILE, EXECUTOR_PROFILE]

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
]

// ---------- MCP 服务（stdio / streamable HTTP） ----------
export const McpServerConfig = z.object({
  id: z.string(),
  description: z.string().optional(), // 用户填写的补充描述，注入到该服务工具的描述中
  transport: z.enum(['stdio', 'http']).default('stdio'),
  command: z.string().optional(), // stdio
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  url: z.string().optional(), // http（streamable HTTP endpoint）
  headers: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean().default(true),
  timeoutSec: z.number().positive().default(30),
})
export type McpServerConfig = z.infer<typeof McpServerConfig>

// ---------- Hooks（外部命令 + JSON stdin；可拒绝/返回原因） ----------
export const HookDef = z.object({
  command: z.string(),
  // 工具名通配符（逗号分隔，支持 * / ?）；空或 * = 全部（仅 preToolUse/postToolUse 使用）
  matcher: z.string().optional(),
  timeoutSec: z.number().positive().default(10),
})
export type HookDef = z.infer<typeof HookDef>

export const HooksSettings = z.object({
  sessionStart: z.array(HookDef).default([]),
  preToolUse: z.array(HookDef).default([]),
  postToolUse: z.array(HookDef).default([]),
  stop: z.array(HookDef).default([]),
})
export type HooksSettings = z.infer<typeof HooksSettings>

// ---------- 设置 ----------
export const Settings = z.object({
  bind: z.string().default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(7887),
  permission: z.object({ mode: PermissionMode.default('managed') }).default({ mode: 'managed' }),
  approval: z.object({
    // timeoutSec/onTimeout 仅为旧配置对象形状保留，运行时恒不使用；迁移与保存均归一为 0/wait
    timeoutSec: z.number().min(0).default(0),
    onTimeout: z.enum(['wait', 'execute', 'reviewer']).default('wait'),
    reviewerProviderId: z.string().optional(),
    reviewMode: ReviewMode.default('rule'),
  }).default({ timeoutSec: 0, onTimeout: 'wait', reviewMode: 'rule' }),
  approvalMemory: z.object({ ttlSec: z.number().min(0).default(1800), maxUses: z.number().int().min(1).default(20) }),
  subagent: z.object({
    maxDepth: z.number().int().min(0).default(1),
    maxActive: z.number().int().min(1).default(8),
    // 子代理独立默认模型：providerId/model 均为空时使用主会话当前模型
    providerId: z.string().default(''),
    model: z.string().default(''),
  }),
  journal: z.object({ retainPerPath: z.number().int().min(1).default(20), ttlDays: z.number().min(0).default(7) }),
  plugin: z.object({ idleKillSec: z.number().min(0).default(300), maxHeapMB: z.number().int().min(64).default(512) }),
  tool: z.object({ deadlineSec: z.number().positive().default(120), parallel: z.number().int().min(1).default(8) }),
  messaging: z.object({
    defaultMode: z.enum(['queue', 'insert', 'abort-insert']).default('queue'),
  }).default({ defaultMode: 'queue' }),
  // 重启恢复：默认不自动续跑队列/收件箱（避免无人值守发起 LLM run）
  recovery: z.object({ autoResume: z.boolean().default(false) }).default({ autoResume: false }),
  sensitiveRules: z.preprocess(
    (arr) => Array.isArray(arr) ? arr.filter((r: any) => r?.kind !== 'network') : arr,
    z.array(SensitiveRule).default(DEFAULT_SENSITIVE_RULES),
  ),
  // 计划模式保护路径黑名单：默认空（不注入规则），用户自己写秘密文件/目录路径或 glob。
  // 命中后 Bash 访问挂起等待人工授权；计划模式 Bash 本身始终在只读沙箱执行、不限制网络。
  planRegionBlacklist: z.array(z.string()).default([]),
  hooks: HooksSettings.default({}),
  mcpServers: z.array(McpServerConfig).default([]),
})
export type Settings = z.infer<typeof Settings>
export const DEFAULT_SETTINGS: Settings = Settings.parse({ permission: {}, approval: {}, approvalMemory: {}, subagent: {}, journal: {}, plugin: {}, tool: {}, messaging: {}, recovery: {}, hooks: {}, mcpServers: [] })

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
  isCurrent: z.boolean().optional(), // API 响应标记：是否为请求方当前设备（不落库）
})
export type DeviceInfo = z.infer<typeof DeviceInfo>