// 设置页插件表单的纯函数：文本 ↔ PluginManifest 互转、校验（便于 bun test）
export interface PluginFormRow {
  id: string
  command: string
  argsText: string
  envText: string
  cwd: string
  autoStart: boolean
}

/** 把 shell 风格的参数文本切成 argv：空白分隔，支持单/双引号与反斜杠转义 */
export function splitArgs(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | '' = ''
  let has = false
  for (let i = 0; i < String(text ?? '').length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) { quote = ''; continue }
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { cur += text[++i]; continue }
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue }
    if (ch === '\\' && i + 1 < text.length) { cur += text[++i]; has = true; continue }
    if (/\s/.test(ch)) {
      if (has || cur) { out.push(cur); cur = ''; has = false }
      continue
    }
    cur += ch
    has = true
  }
  if (has || cur) out.push(cur)
  return out
}

/** argv → 可编辑文本（含空白或引号的参数加双引号并转义） */
export function formatArgs(args: string[] | undefined): string {
  return (args ?? []).map((a) => {
    const s = String(a)
    if (!s) return '""'
    if (/[\s"']/.test(s)) return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    return s
  }).join(' ')
}

/** 解析 KEY=VALUE 行：忽略空行与 # 注释；返回错误列表（不抛异常） */
export function parseEnvText(text: string): { env: Record<string, string>; errors: string[] } {
  const env: Record<string, string> = {}
  const errors: string[] = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) { errors.push(`环境变量第 ${i + 1} 行缺少 KEY=VALUE 格式`); continue }
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) { errors.push(`环境变量第 ${i + 1} 行键名非法：${key}`); continue }
    env[key] = line.slice(eq + 1).trim()
  }
  return { env, errors }
}

export function formatEnvText(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')
}

export function normPlugin(p: any): PluginFormRow {
  return {
    id: String(p?.id ?? ''),
    command: String(p?.command ?? ''),
    argsText: formatArgs(Array.isArray(p?.args) ? p.args : []),
    envText: formatEnvText(p?.env && typeof p.env === 'object' ? p.env : {}),
    cwd: String(p?.cwd ?? ''),
    autoStart: p?.autoStart === true,
  }
}

export interface SerializeResult {
  plugins: Array<{ id: string; command: string; args: string[]; env: Record<string, string>; cwd?: string; autoStart: boolean }>
  errors: string[]
}

/** 校验并序列化插件表单；errors 非空则不能保存 */
export function serializePlugins(rows: PluginFormRow[]): SerializeResult {
  const errors: string[] = []
  const plugins: SerializeResult['plugins'] = []
  const ids = new Set<string>()
  rows.forEach((r, i) => {
    const tag = `插件 #${i + 1}（${r.id.trim() || '未命名'}）`
    const id = r.id.trim()
    if (!id) errors.push(`${tag}：插件标识不能为空`)
    else if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) errors.push(`${tag}：插件标识只能包含字母、数字、下划线和连字符`)
    else if (ids.has(id)) errors.push(`${tag}：插件标识重复`)
    ids.add(id)
    const command = r.command.trim()
    if (!command) errors.push(`${tag}：启动命令不能为空`)
    const envParsed = parseEnvText(r.envText)
    for (const e of envParsed.errors) errors.push(`${tag}：${e}`)
    const args = splitArgs(r.argsText)
    const cwd = r.cwd.trim()
    plugins.push({
      id, command, args, env: envParsed.env,
      ...(cwd ? { cwd } : {}),
      autoStart: r.autoStart === true,
    })
  })
  return { plugins, errors }
}


/** 运行时插件对象 → 配置字段（去掉 status/restarts/tools 等运行时信息） */
export function pluginConfig(p: any): SerializeResult['plugins'][number] {
  const cwd = String(p?.cwd ?? '').trim()
  return {
    id: String(p?.id ?? '').trim(),
    command: String(p?.command ?? ''),
    args: Array.isArray(p?.args) ? p.args.map(String) : [],
    env: p?.env && typeof p.env === 'object' ? { ...p.env } : {},
    ...(cwd ? { cwd } : {}),
    autoStart: p?.autoStart === true,
  }
}

/** 从插件列表移除指定 id，返回可直接 PUT 的配置列表 */
export function withoutPlugin(plugins: any[] | undefined, id: string): SerializeResult['plugins'] {
  return (plugins ?? []).filter((p) => String(p?.id ?? '') !== id).map(pluginConfig)
}

/** 插件列表 → Host 实际暴露的工具名（<pluginId>_<tool>，与 host.buildToolList 命名规则一致） */
export function pluginToolNames(plugins: Array<{ id?: string; tools?: string[] }> | undefined): string[] {
  const out: string[] = []
  for (const p of plugins ?? []) {
    const pluginId = String(p?.id ?? '').trim()
    if (!pluginId) continue
    for (const tool of p?.tools ?? []) {
      if (!tool) continue
      const name = `${pluginId}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
      if (!out.includes(name)) out.push(name)
    }
  }
  return out
}
