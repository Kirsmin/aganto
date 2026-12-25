// Agent Skills：工作区/用户目录 SKILL.md 发现与文本解析（索引注入 + 按需加载）
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export interface Skill {
  name: string
  description: string
  path: string
  content: string
}

/** 解析 SKILL.md：可选 YAML frontmatter（name/description），否则用一级标题/目录名与首段 */
export function parseSkillMd(content: string, fallbackName: string): { name: string; description: string } {
  const text = String(content ?? '').replace(/\r\n?/g, '\n')
  let name = ''
  let description = ''
  let body = text
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4)
    if (end >= 0) {
      const fm = text.slice(4, end)
      body = text.slice(end + 4).replace(/^\n+/, '')
      for (const line of fm.split('\n')) {
        const m = line.match(/^\s*([A-Za-z_-]+)\s*:\s*(.+?)\s*$/)
        if (!m) continue
        const key = m[1].toLowerCase()
        const val = m[2].replace(/^["']|["']$/g, '')
        if (key === 'name') name = val
        else if (key === 'description') description = val
      }
    }
  }
  if (!name) {
    const h = body.match(/^#\s+(.+)$/m)
    name = h ? h[1].trim() : fallbackName
  }
  if (!description) {
    const lines = body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('```'))
    description = (lines[0] ?? '').slice(0, 200)
  }
  return { name: name.trim().slice(0, 64), description: description.trim().slice(0, 300) }
}

function readSkillsDir(dir: string): Skill[] {
  const out: Skill[] = []
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    let file = ''
    if (e.isDirectory()) {
      const c = path.join(dir, e.name, 'SKILL.md')
      if (fs.existsSync(c)) file = c
    } else if (e.isFile() && /^skill\.md$/i.test(e.name)) {
      file = path.join(dir, e.name)
    }
    if (!file) continue
    try {
      const content = fs.readFileSync(file, 'utf8')
      const meta = parseSkillMd(content, e.isDirectory() ? e.name : path.basename(e.name, path.extname(e.name)))
      out.push({ name: meta.name, description: meta.description, path: file, content })
    } catch { /* 跳过不可读 */ }
  }
  return out
}

/** 发现技能：从 cwd 向上到 projectRoot 的 .aganto/skills + 用户目录 ~/.aganto/skills（同名以工作区优先） */
export function discoverSkills(opts: { cwd: string; projectRoot?: string; homeDir?: string }): Skill[] {
  const dirs: string[] = []
  const root = path.resolve(opts.projectRoot || opts.cwd)
  let cur = path.resolve(opts.cwd || root)
  const visited = new Set<string>()
  while (!visited.has(cur)) {
    visited.add(cur)
    if (cur === root || cur.startsWith(root + path.sep)) dirs.push(path.join(cur, '.aganto', 'skills'))
    if (cur === root || path.dirname(cur) === cur) break
    cur = path.dirname(cur)
  }
  const home = opts.homeDir ?? process.env.HOME ?? os.homedir()
  if (home) dirs.push(path.join(home, '.aganto', 'skills'))
  const out: Skill[] = []
  const seen = new Set<string>()
  for (const d of dirs) {
    for (const s of readSkillsDir(d)) {
      if (seen.has(s.name)) continue
      seen.add(s.name)
      out.push(s)
    }
  }
  return out
}

export function findSkill(name: string, opts: { cwd: string; projectRoot?: string; homeDir?: string }): Skill | null {
  const want = String(name ?? '').trim().toLowerCase()
  if (!want) return null
  return discoverSkills(opts).find((s) => s.name.toLowerCase() === want) ?? null
}

/** 系统提示词中的技能索引（名称 + 描述 + 路径；按需用 skill 工具加载正文） */
export function formatSkillsIndex(skills: Skill[]): string | null {
  if (!skills.length) return null
  const lines = ['[技能索引] 以下技能可用；需要时调用 skill 工具（name）加载完整说明：']
  for (const s of skills) lines.push(`- ${s.name}: ${s.description || '（无描述）'}（${s.path}）`)
  return lines.join('\n')
}
