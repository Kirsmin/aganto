import * as fs from 'node:fs'
import * as path from 'node:path'
import { hashBytes } from './fsjournal.js'

export const AGENTS_MD_MAX_CHARS = 16_000

export interface AgentsMdFile {
  path: string
  text: string
  hash: string
}

export function isInsideDir(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 项目根 → 目标目录链路上的目录列表（targetDir 在 projectRoot 之外时返回空） */
export function chainDirs(projectRoot: string, targetDir: string): string[] {
  const rootAbs = path.resolve(projectRoot)
  let cur = path.resolve(targetDir)
  if (!isInsideDir(rootAbs, cur)) return []
  const out: string[] = []
  while (true) {
    out.unshift(cur)
    if (cur === rootAbs || path.dirname(cur) === cur) break
    cur = path.dirname(cur)
  }
  return out
}

export function findChainAgentsMd(projectRoot: string, cwd: string, includeGlobalHome = false): string[] {
  const home = process.env.HOME
  const globalFile = includeGlobalHome && home ? [path.join(home, '.aganto', 'AGENTS.md')] : []
  const chain = chainDirs(projectRoot, cwd)
  const rootAbs = path.resolve(projectRoot)
  const dirs = chain.length ? chain : [rootAbs]
  const files = [...globalFile, ...dirs.map((d) => path.join(d, 'AGENTS.md'))]
  return [...new Set(files)]
}

export function readAgentsMdFile(p: string): AgentsMdFile | null {
  try {
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null
    let raw = fs.readFileSync(p, 'utf8')
    if (!raw.trim()) return null
    const hash = hashBytes(raw)
    if (raw.length > AGENTS_MD_MAX_CHARS) {
      raw = raw.slice(0, AGENTS_MD_MAX_CHARS) + '\n…[AGENTS.md 已截断：仅注入前 16000 字符，其余请用 Read 查看]'
    }
    return { path: p, text: raw, hash }
  } catch {
    return null
  }
}

export function formatAgentsMdBlock(file: AgentsMdFile, changed = false): string {
  return `项目约定（${file.path}${changed ? '，已更新' : ''}）：\n${file.text}`
}

export function isAgentsMdName(p: string): boolean {
  return path.basename(p) === 'AGENTS.md'
}
