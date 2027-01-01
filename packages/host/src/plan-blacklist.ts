// 计划模式保护路径黑名单：纯匹配逻辑（默认空规则，由用户自己配置秘密文件/目录）。
// 定位：仅作为「触发挂起审批」的提示层；真正的本地只读边界由 systemd 只读沙箱强制。
import * as os from 'node:os'
import * as path from 'node:path'
import { resolveRealPath } from './gate.js'

export interface PlanBlacklistHit {
  /** 命中的用户配置规则原文 */
  rule: string
  /** 命中的目标绝对路径 */
  target: string
  kind: 'path' | 'glob'
}

const GLOB_MAGIC = /[*?[{]/

function expandHome(s: string): string {
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return s
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 在命令原文里匹配规则路径（前后带边界，避免 /etc 误中 /etcetera，同时兜住引号/代码内嵌路径） */
function commandMentionRule(command: string, absRulePath: string): string | null {
  if (!absRulePath || absRulePath === '/') return null
  const re = new RegExp(`(?:^|[\\s"'\`(=,:>])(${escapeRegExp(absRulePath)})(?=$|[/\\s"'\`)\\];:,&|<>])`)
  const m = re.exec(command)
  if (!m) return null
  const start = m.index + m[0].length - m[1].length
  const tail = command.slice(start).match(/^[^\s"'`\\|;&<>()]+/)
  return tail ? tail[0] : m[1]
}

export interface PlanBlacklistQuery {
  /** 已提取的候选绝对路径（如 item.resourceKeys 中去掉 cmd: 键后的路径与 cwd） */
  paths: string[]
  /** 原始 Bash 命令（用于兜住脚本字符串/参数里内嵌的路径） */
  command: string
  cwd: string
}

export function matchPlanRegionBlacklist(query: PlanBlacklistQuery, rules: string[]): PlanBlacklistHit[] {
  const cleanRules = (rules ?? []).map((r) => String(r ?? '').trim()).filter(Boolean)
  if (!cleanRules.length) return []

  const basePaths = new Set<string>()
  for (const p of query.paths) {
    if (typeof p === 'string' && path.isAbsolute(p)) basePaths.add(resolveRealPath(p))
  }
  // 从命令中补充绝对路径样 token（前导非字母数字/点：避免把 ./keys 或 URL 里的 /keys 误当根目录 /keys）
  for (const m of query.command.match(/(?<![\w.])~?\/[^\s"'`\\|;&<>()]+/g) ?? []) {
    if (!m || m.startsWith('//')) continue
    basePaths.add(resolveRealPath(path.resolve(query.cwd, expandHome(m))))
  }

  const out: PlanBlacklistHit[] = []
  const seen = new Set<string>()
  const pushHit = (rule: string, target: string, kind: PlanBlacklistHit['kind']) => {
    const key = `${rule}\u0000${target}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ rule, target, kind })
  }

  for (const rule of cleanRules) {
    const expanded = expandHome(rule)
    if (GLOB_MAGIC.test(expanded)) {
      const pats = path.isAbsolute(expanded) ? [expanded] : [expanded, path.resolve(query.cwd, expanded)]
      const globs: Array<InstanceType<typeof Bun.Glob>> = []
      for (const p of pats) {
        try { globs.push(new Bun.Glob(p)) } catch { /* 非法 glob 忽略，不作为拒绝理由 */ }
      }
      if (!globs.length) continue
      for (const c of basePaths) {
        const rel = path.relative(query.cwd, c)
        const targets = [c, c.replace(/^\/+/, ''), ...(rel && !rel.startsWith('..') ? [rel] : [])]
        if (globs.some((g) => targets.some((t) => g.match(t)))) pushHit(rule, c, 'glob')
      }
      continue
    }

    const absNoReal = path.resolve(query.cwd, expanded)
    const target = resolveRealPath(absNoReal)
    for (const c of basePaths) {
      if (c === target || isWithin(target, c)) pushHit(rule, c, 'path')
    }
    const mentioned = commandMentionRule(query.command, target) ?? (absNoReal !== target ? commandMentionRule(query.command, absNoReal) : null)
    if (mentioned) pushHit(rule, mentioned, 'path')
  }
  return out
}
