import * as os from 'node:os'
import * as path from 'node:path'

export interface BashReadOnlyResult {
  readOnly: boolean
  paths: string[]
  reason?: string
}

interface Token { value: string }

function fail(reason: string): BashReadOnlyResult {
  return { readOnly: false, paths: [], reason }
}

function hasUnsafeCodepoints(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd.charCodeAt(i)
    if (c === 0 || (c < 32 && c !== 10 && c !== 9) || c === 127) return true
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f) return true
  }
  return false
}

/** 保守 shell 词法：只产出 word / 安全分隔 op；任何扩展、子shell、后台符、写文件重定向直接报错 */
function lex(cmd: string): { tokens?: Array<{ kind: 'word' | 'op'; value: string }>; error?: string } {
  const tokens: Array<{ kind: 'word' | 'op'; value: string }> = []
  let cur = ''
  let curQuoted = false
  let inWord = false
  const flush = () => {
    if (inWord) tokens.push({ kind: 'word', value: cur })
    cur = ''; curQuoted = false; inWord = false
  }

  let i = 0
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === ' ' || ch === '\t') { flush(); i++; continue }
    if (ch === '\n') { flush(); tokens.push({ kind: 'op', value: '\n' }); i++; continue }
    if (ch === '\\') {
      const next = cmd[i + 1]
      if (next === undefined) return { error: 'trailing_escape' }
      if (next === '\n') { i += 2; continue }
      cur += next; curQuoted = true; inWord = true; i += 2; continue
    }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      if (end === -1) return { error: 'unclosed_quote' }
      cur += cmd.slice(i + 1, end); curQuoted = true; inWord = true; i = end + 1; continue
    }
    if (ch === '"') {
      i++; inWord = true; curQuoted = true
      let closed = false
      while (i < cmd.length) {
        const c = cmd[i]
        if (c === '"') { closed = true; i++; break }
        if (c === '\\') {
          const n = cmd[i + 1]
          if (n === undefined) return { error: 'trailing_escape' }
          if (n === '\n') { i += 2; continue }
          if (n === '$' || n === '`') return { error: 'expansion' }
          if (n === '"' || n === '\\') { cur += n; i += 2; continue }
          cur += '\\' + n; i += 2; continue
        }
        if (c === '$' || c === '`') return { error: 'expansion' }
        cur += c; i++
      }
      if (!closed) return { error: 'unclosed_quote' }
      continue
    }
    if (ch === '`' || ch === '$') return { error: 'expansion' }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return { error: 'subshell_or_group' }
    if (ch === '~' && !inWord) {
      const next = cmd[i + 1]
      if (next !== undefined && next !== ' ' && next !== '\t' && next !== '\n' && next !== '/') return { error: 'tilde_user' }
      cur += '~'; inWord = true; i++; continue
    }
    if (ch === '&') {
      flush()
      if (cmd[i + 1] === '&') { tokens.push({ kind: 'op', value: '&&' }); i += 2; continue }
      return { error: 'background_amp' }
    }
    if (ch === '|') {
      flush()
      if (cmd[i + 1] === '|') { tokens.push({ kind: 'op', value: '||' }); i += 2 }
      else if (cmd[i + 1] === '&') { tokens.push({ kind: 'op', value: '|' }); i += 2 }
      else { tokens.push({ kind: 'op', value: '|' }); i++ }
      continue
    }
    if (ch === ';') {
      flush()
      if (cmd[i + 1] === ';' || cmd[i + 1] === '&') return { error: 'case_syntax' }
      tokens.push({ kind: 'op', value: ';' }); i++; continue
    }
    if (ch === '<') return { error: 'input_redirect' }
    if (ch === '>') {
      if (!curQuoted && inWord && /^\d+$/.test(cur)) { cur = ''; curQuoted = false; inWord = false }
      else flush()
      const next = cmd[i + 1]
      if (next === '&') {
        i += 2 // 消费 >&，后面直接跟 fd 数字或 -（无空格）
        if (cmd[i] === '-') { i++; continue }
        const s = i
        while (i < cmd.length && cmd[i] >= '0' && cmd[i] <= '9') i++
        if (i === s) return { error: 'bad_fd_dup' }
        continue
      }
      if (next === '>' || next === '|') return { error: 'redirect_write' }
      i++
      while (i < cmd.length && (cmd[i] === ' ' || cmd[i] === '\t')) i++
      if (i >= cmd.length) return { error: 'redirect_missing_target' }
      let target = ''
      if (cmd[i] === "'" || cmd[i] === '"') {
        const q = cmd[i]
        const end = cmd.indexOf(q, i + 1)
        if (end === -1) return { error: 'unclosed_quote' }
        target = cmd.slice(i + 1, end)
        i = end + 1
      } else {
        while (i < cmd.length && !' \t\n;&|<>'.includes(cmd[i])) {
          if (cmd[i] === '\\' && i + 1 < cmd.length) { target += cmd[i + 1]; i += 2 }
          else { target += cmd[i]; i++ }
        }
      }
      if (target !== '/dev/null') return { error: 'redirect_write' }
      continue
    }
    cur += ch; inWord = true; i++
  }
  flush()
  return { tokens }
}

interface ScanSpec {
  denyLong?: string[]
  denyShort?: string
  valueLong?: string[]
  valueShort?: string
}

interface ScanOut {
  denied?: string
  operands: string[]
  has: (flag: string) => boolean
  vals: (flag: string) => string[]
}

function runScan(args: string[], spec: ScanSpec = {}): ScanOut {
  const denyLong = new Set(spec.denyLong ?? [])
  const denyShort = spec.denyShort ?? ''
  const valueLong = new Set(spec.valueLong ?? [])
  const valueShort = spec.valueShort ?? ''
  const operands: string[] = []
  const seen = new Set<string>()
  const valMap = new Map<string, string[]>()

  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (t === '--') { for (let j = i + 1; j < args.length; j++) operands.push(args[j]); break }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      const name = eq === -1 ? t.slice(2) : t.slice(2, eq)
      const inline = eq === -1 ? undefined : t.slice(eq + 1)
      if (denyLong.has(name)) return { denied: `--${name}`, operands, has: () => false, vals: () => [] }
      seen.add(name)
      if (valueLong.has(name)) {
        let val = inline
        if (val === undefined) { i++; val = args[i] }
        if (val === undefined) return { denied: `--${name}`, operands, has: () => false, vals: () => [] }
        const arr = valMap.get(name) ?? []; arr.push(val); valMap.set(name, arr)
      }
      continue
    }
    if (t.startsWith('-') && t !== '-') {
      const cluster = t.slice(1)
      for (let k = 0; k < cluster.length; k++) {
        const ch = cluster[k]
        if (denyShort.includes(ch)) return { denied: `-${ch}`, operands, has: () => false, vals: () => [] }
        seen.add(ch)
        if (valueShort.includes(ch)) {
          let val = cluster.slice(k + 1)
          if (val.startsWith('=')) val = val.slice(1)
          if (!val) { i++; val = args[i] }
          if (val === undefined) return { denied: `-${ch}`, operands, has: () => false, vals: () => [] }
          const arr = valMap.get(ch) ?? []; arr.push(val); valMap.set(ch, arr)
          break
        }
      }
      continue
    }
    operands.push(t)
  }
  return {
    operands,
    has: (flag) => seen.has(flag),
    vals: (flag) => valMap.get(flag) ?? [],
  }
}

interface RuleOut { ok: boolean; why?: string; files?: string[] }

function mkSimple(spec: ScanSpec, fileMode: 'operands' | 'none' | 'grep'): (args: string[]) => RuleOut {
  return (args) => {
    const r = runScan(args, spec)
    if (r.denied) return { ok: false, why: `flag ${r.denied}` }
    let files: string[] = []
    if (fileMode === 'operands') files = r.operands
    else if (fileMode === 'grep') {
      const patternFiles = [...r.vals('f'), ...r.vals('file')]
      files = (r.vals('e').length || r.vals('regexp').length || patternFiles.length) ? r.operands : r.operands.slice(1)
      files.push(...patternFiles)
    }
    return { ok: true, files }
  }
}

const GREP_VALUE_LONG = ['regexp', 'file', 'max-count', 'context', 'before-context', 'after-context', 'directories', 'devices', 'include', 'exclude', 'exclude-dir']
const RG_VALUE_LONG = [
  'regexp', 'file', 'glob', 'iglob', 'type', 'type-not', 'type-add', 'max-count', 'max-columns', 'context', 'before-context', 'after-context',
  'encoding', 'replace', 'max-depth', 'color', 'colors', 'sort', 'sortr', 'path-separator', 'engine', 'ignore-file',
]
const GIT_DIFF_VALUE_LONG = ['unified', 'inter-hunk-context', 'diff-algorithm', 'submodule', 'ignore-submodules', 'src-prefix', 'dst-prefix', 'line-prefix', 'relative']

function rgRule(args: string[]): RuleOut {
  const spec = { denyLong: ['pre', 'pre-glob', 'hostname-bin'], valueLong: RG_VALUE_LONG, valueShort: 'egtTmCABErdfM' }
  const scan = runScan(args, spec)
  if (scan.denied) return { ok: false, why: `rg flag ${scan.denied}` }
  if (scan.has('files')) return { ok: true, files: scan.operands }
  const hasExplicitPattern = scan.vals('e').length > 0 || scan.vals('regexp').length > 0 || scan.vals('f').length > 0 || scan.vals('file').length > 0
  const files = hasExplicitPattern ? scan.operands : scan.operands.slice(1)
  return { ok: true, files: [...files, ...scan.vals('f'), ...scan.vals('file')] }
}

const GIT_RULES: Record<string, (subArgs: string[]) => RuleOut> = {
  status: mkSimple({ valueLong: ['untracked-files', 'porcelain', 'ignore-submodules'], valueShort: 'u' }, 'operands'),
  diff: mkSimple({ denyLong: ['output', 'ext-diff', 'textconv'], valueLong: GIT_DIFF_VALUE_LONG, valueShort: 'U' }, 'operands'),
  log: mkSimple({ denyLong: ['output', 'ext-diff', 'textconv'], valueLong: ['max-count', 'skip', 'format', 'pretty', 'author', 'committer', 'grep', 'since', 'after', 'until', 'before', 'encoding'], valueShort: 'n' }, 'operands'),
  show: mkSimple({ denyLong: ['output', 'ext-diff', 'textconv'], valueLong: ['format', 'pretty', 'unified'], valueShort: 'U' }, 'operands'),
  'rev-parse': mkSimple({}, 'none'),
  'ls-files': mkSimple({ valueLong: ['exclude', 'exclude-from'], valueShort: 'X' }, 'operands'),
  'ls-tree': mkSimple({}, 'operands'),
  blame: mkSimple({ valueLong: ['lines'], valueShort: 'L' }, 'operands'),
  annotate: mkSimple({ valueLong: ['lines'], valueShort: 'L' }, 'operands'),
  shortlog: mkSimple({ valueLong: ['author', 'committer', 'group', 'format'] }, 'operands'),
  describe: mkSimple({ valueLong: ['match', 'exclude', 'abbrev', 'candidates'] }, 'none'),
  branch(subArgs) {
    const r = runScan(subArgs, {
      denyLong: ['delete', 'move', 'copy', 'force', 'edit-description', 'set-upstream-to', 'unset-upstream', 'track', 'create-reflog'],
      denyShort: 'dDmMcCtEu',
      valueLong: ['contains', 'no-contains', 'merged', 'no-merged', 'sort', 'format', 'column'],
      valueShort: '',
    })
    if (r.denied) return { ok: false, why: `git branch flag ${r.denied}` }
    if (r.operands.length > 0 && !(r.has('l') || r.has('list'))) return { ok: false, why: 'git branch creation without -l/--list' }
    return { ok: true, files: [] }
  },
  tag(subArgs) {
    const r = runScan(subArgs, {
      denyLong: ['delete', 'verify', 'sign', 'annotate', 'message', 'file', 'cleanup', 'create-reflog', 'edit'],
      denyShort: 'dvasamfeu',
      valueLong: ['sort'],
      valueShort: '',
    })
    if (r.denied) return { ok: false, why: `git tag flag ${r.denied}` }
    if (r.operands.length > 0 && !(r.has('l') || r.has('list'))) return { ok: false, why: 'git tag creation without -l/--list' }
    return { ok: true, files: [] }
  },
  stash(subArgs) {
    const s = subArgs[0]
    if (s !== 'list' && s !== 'show') return { ok: false, why: 'git stash mutating subcommand' }
    if (s === 'list') return { ok: true, files: [] }
    const r = runScan(subArgs.slice(1), { valueLong: ['unified'], valueShort: 'U' })
    return r.denied ? { ok: false, why: `stash flag ${r.denied}` } : { ok: true, files: r.operands }
  },
  remote(subArgs) {
    if (subArgs.length === 0 || (subArgs.length === 1 && subArgs[0] === '-v')) return { ok: true, files: [] }
    if (subArgs[0] !== 'get-url') return { ok: false, why: 'git remote mutating or network subcommand' }
    for (const a of subArgs.slice(1)) {
      if (a.startsWith('-') && a !== '--push' && a !== '--all') return { ok: false, why: 'git remote get-url flag' }
    }
    return { ok: true, files: [] }
  },
}

function gitRule(args: string[]): RuleOut {
  let i = 0
  const extraPaths: string[] = []
  while (i < args.length) {
    const a = args[i]
    if (a === '--no-pager') { i++; continue }
    if (a === '-C') {
      if (!args[i + 1]) return { ok: false, why: 'git -C missing dir' }
      extraPaths.push(args[i + 1]); i += 2; continue
    }
    if (a.startsWith('-')) return { ok: false, why: `git global flag ${a}` }
    break
  }
  const sub = args[i]
  if (!sub) return { ok: false, why: 'missing git subcommand' }
  const fn = GIT_RULES[sub]
  if (!fn) return { ok: false, why: `git subcommand not read-only: ${sub}` }
  const r = fn(args.slice(i + 1))
  return r.ok ? { ...r, files: [...(r.files ?? []), ...extraPaths] } : r
}

function findRule(args: string[]): RuleOut {
  let i = 0
  const files: string[] = []
  while (i < args.length) {
    const a = args[i]
    if (a.startsWith('-') || a === '!' || a === ',') break
    files.push(a); i++
  }
  const valueExpr = new Set([
    '-name', '-iname', '-path', '-wholename', '-iwholename', '-lname', '-ilname', '-regex', '-iregex', '-type',
    '-maxdepth', '-mindepth', '-size', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-user', '-group', '-uid', '-gid',
    '-perm', '-links', '-newer', '-anewer', '-cnewer', '-samefile', '-inum', '-fstype', '-printf',
  ])
  const boolExpr = new Set([
    '-empty', '-true', '-false', '-xdev', '-mount', '-daystart', '-depth', '-noleaf', '-readable', '-writable', '-executable',
    '-a', '-o', '-and', '-or', '!', ',',
  ])
  for (; i < args.length; i++) {
    const a = args[i]
    if (valueExpr.has(a)) {
      if (i + 1 >= args.length) return { ok: false, why: `find missing value for ${a}` }
      i++; continue
    }
    if (boolExpr.has(a)) continue
    return { ok: false, why: `find unsupported or mutating expression token ${a}` }
  }
  return { ok: true, files }
}

function sedRule(args: string[]): RuleOut {
  if (args[0] !== '-n') return { ok: false, why: 'only sed -n script is allowed' }
  const script = args[1]
  if (!script) return { ok: false, why: 'missing sed script' }
  const parts = script.split(/[;\n]/).map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return { ok: false, why: 'empty sed script' }
  for (const p of parts) {
    const numeric = /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(p)
    const regexAddr = /^\/[^/\\]+\/(?:,(?:\/[^/\\]+\/|\d+))?p$/.test(p)
    if (!numeric && !regexAddr) return { ok: false, why: `sed statement not print-only: ${p}` }
  }
  const files = args.slice(2).filter((a) => a !== '--')
  return { ok: true, files }
}

const COMMAND_RULES: Record<string, (args: string[]) => RuleOut> = {
  pwd: (a) => a.length === 0 ? { ok: true, files: [] } : { ok: false, why: 'pwd operands' },
  ls: mkSimple({ valueLong: ['color', 'quoting-style', 'time-style', 'format', 'indicator-style', 'ignore'], valueShort: 'wTI' }, 'operands'),
  stat: mkSimple({ valueLong: ['format', 'printf'], valueShort: 'c' }, 'operands'),
  file: mkSimple({ denyShort: 'C', denyLong: ['compile'], valueLong: ['magic-file', 'parameters'], valueShort: 'm' }, 'operands'),
  readlink: mkSimple({}, 'operands'),
  realpath: mkSimple({ valueLong: ['relative-to', 'relative-base'] }, 'operands'),
  basename: mkSimple({}, 'none'),
  dirname: mkSimple({}, 'none'),
  cat: mkSimple({}, 'operands'),
  head: mkSimple({ valueLong: ['lines', 'bytes'], valueShort: 'nc' }, 'operands'),
  tail: mkSimple({ denyLong: ['follow', 'pid'], denyShort: 'fF', valueLong: ['lines', 'bytes'], valueShort: 'nc' }, 'operands'),
  wc: mkSimple({}, 'operands'),
  nl: mkSimple({ valueLong: ['body-numbering', 'number-format', 'number-separator', 'number-width', 'join-blank-lines', 'section-delimiter'], valueShort: 'bfnvsl' }, 'operands'),
  sort: mkSimple({ denyLong: ['output', 'temporary-directory', 'compress-program'], denyShort: 'oT', valueLong: ['key', 'field-separator', 'parallel'], valueShort: 'kt' }, 'operands'),
  uniq: (args) => {
    const r = runScan(args, { valueShort: 'fsw' })
    if (r.denied) return { ok: false, why: `uniq flag ${r.denied}` }
    if (r.operands.length > 1) return { ok: false, why: 'uniq output file operand disallowed' }
    return { ok: true, files: r.operands }
  },
  cut: mkSimple({ valueLong: ['fields', 'characters', 'bytes', 'delimiter', 'output-delimiter'], valueShort: 'fdbc' }, 'operands'),
  tr: mkSimple({}, 'none'),
  paste: mkSimple({ valueLong: ['delimiters'], valueShort: 'd' }, 'operands'),
  tree: mkSimple({ denyShort: 'o', denyLong: ['output'], valueLong: ['level', 'filelimit', 'sort', 'timefmt'], valueShort: 'L' }, 'operands'),
  echo: mkSimple({}, 'none'),
  printf: mkSimple({}, 'none'),
  which: mkSimple({}, 'none'),
  uname: mkSimple({}, 'none'),
  arch: mkSimple({}, 'none'),
  free: mkSimple({ valueLong: ['count'], valueShort: 'c' }, 'none'),
  id: mkSimple({}, 'none'),
  whoami: mkSimple({}, 'none'),
  df: mkSimple({ valueLong: ['type', 'exclude-type'], valueShort: 'tx' }, 'operands'),
  ps: mkSimple({ valueLong: ['format', 'sort'], valueShort: 'o' }, 'none'),
  date: (args) => {
    const r = runScan(args, { denyShort: 's', denyLong: ['set'], valueLong: ['date'], valueShort: 'd' })
    if (r.denied) return { ok: false, why: `date flag ${r.denied}` }
    if (!r.operands.every((o) => o.startsWith('+'))) return { ok: false, why: 'date positional set operand' }
    return { ok: true, files: [] }
  },
  du: mkSimple({ valueLong: ['max-depth', 'exclude'], valueShort: 'dX' }, 'operands'),
  grep: mkSimple({ valueLong: GREP_VALUE_LONG, valueShort: 'efABCmdD' }, 'grep'),
  egrep: mkSimple({ valueLong: GREP_VALUE_LONG, valueShort: 'efABCmdD' }, 'grep'),
  fgrep: mkSimple({ valueLong: GREP_VALUE_LONG, valueShort: 'efABCmdD' }, 'grep'),
  rg: rgRule,
  find: findRule,
  sed: sedRule,
  git: gitRule,
}

function addStaticPath(out: Set<string>, raw: string, cwd: string) {
  if (!raw || raw === '-' || raw.startsWith('-')) return
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return
  let s = raw
  if (s === '~') s = os.homedir()
  else if (s.startsWith('~/')) s = path.join(os.homedir(), s.slice(2))
  const globIdx = s.search(/[*?[]/)
  if (globIdx >= 0) {
    const prefix = s.slice(0, globIdx)
    if (!prefix) return
    s = prefix.endsWith('/') ? prefix : path.dirname(prefix)
  }
  out.add(path.resolve(cwd, s))
}

export function analyzeBashReadOnly(command: string, cwd = process.cwd()): BashReadOnlyResult {
  if (!command.trim()) return fail('empty')
  if (hasUnsafeCodepoints(command)) return fail('unsafe_control_chars')
  const lx = lex(command)
  if (lx.error || !lx.tokens) return fail(lx.error ?? 'lex_error')

  const segments: Array<{ words: string[]; }> = []
  let cur: string[] = []
  let lastWasOp = true
  for (const t of lx.tokens) {
    if (t.kind === 'op') {
      if (t.value !== '\n' && !['&&', '||', ';', '|'].includes(t.value)) return fail(`unsupported_op ${t.value}`)
      if (lastWasOp) return fail('empty_command_segment')
      segments.push({ words: cur })
      cur = []
      lastWasOp = true
    } else {
      cur.push(t.value)
      lastWasOp = false
    }
  }
  if (lastWasOp && segments.length) return fail('trailing_operator')
  if (cur.length) segments.push({ words: cur })
  if (!segments.length) return fail('empty')

  const baseCwd = path.resolve(cwd)
  const pathSet = new Set<string>([baseCwd])
  for (const seg of segments) {
    const words = [...seg.words]
    while (words[0] === '!') words.shift()
    if (!words.length) return fail('empty_segment')
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return fail('env_assignment')
    const rawName = words[0]
    if (rawName.includes('/') && !(rawName.startsWith('/usr/bin/') || rawName.startsWith('/bin/'))) {
      return fail(`untrusted_command_path ${rawName}`)
    }
    const cmdName = rawName.includes('/') ? path.basename(rawName) : rawName
    const rule = COMMAND_RULES[cmdName]
    if (!rule) return fail(`command_not_readonly ${cmdName}`)
    const out = rule(words.slice(1))
    if (!out.ok) return fail(out.why ?? 'rule_rejected')
    for (const p of out.files ?? []) addStaticPath(pathSet, p, baseCwd)
  }
  return { readOnly: true, paths: [...pathSet] }
}
