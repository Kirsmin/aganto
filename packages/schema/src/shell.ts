// 纯 shell 词法/命令位置解析（无 node 依赖，host 与浏览器共用）
interface LexWord { kind: 'word'; value: string; nestedSudo: boolean }
interface LexOp { kind: 'op'; value: string }
type Tok = LexWord | LexOp

const CONTROL_OPS = new Set(['&&', '||', ';', '|', '&', '\n', '(', ')', '{', '}'])

function extractBalanced(cmd: string, start: number, open: string, close: string): { inner: string; next: number } {
  let depth = 1
  let i = start
  for (; i < cmd.length; i++) {
    const ch = cmd[i]
    if (ch === '\\') { i++; continue }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      i = end === -1 ? cmd.length - 1 : end
      continue
    }
    if (ch === open) depth++
    else if (ch === close) { depth--; if (depth === 0) return { inner: cmd.slice(start, i), next: i + 1 } }
  }
  return { inner: cmd.slice(start), next: cmd.length }
}

function lexShell(cmd: string, depth = 0): { toks: Tok[]; hasSudoNested: boolean } {
  if (depth > 8) return { toks: [], hasSudoNested: false }
  const toks: Tok[] = []
  let hasSudoNested = false
  let cur = ''
  let inWord = false
  let nested = false
  const flush = () => {
    if (inWord) toks.push({ kind: 'word', value: cur, nestedSudo: nested })
    cur = ''; inWord = false; nested = false
  }

  let i = 0
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === ' ' || ch === '\t' || ch === '\r') { flush(); i++; continue }
    if (ch === '\n') { flush(); toks.push({ kind: 'op', value: '\n' }); i++; continue }
    if (ch === '\\') {
      if (i + 1 < cmd.length) { cur += cmd[i + 1]; inWord = true; i += 2 } else i++
      continue
    }
    if (ch === '#' && !inWord) {
      while (i < cmd.length && cmd[i] !== '\n') i++
      continue
    }
    if (ch === "'") {
      inWord = true
      const end = cmd.indexOf("'", i + 1)
      if (end === -1) { cur += cmd.slice(i + 1); i = cmd.length; break }
      cur += cmd.slice(i + 1, end); i = end + 1; continue
    }
    if (ch === '"') {
      inWord = true
      i++
      while (i < cmd.length && cmd[i] !== '"') {
        const c = cmd[i]
        if (c === '\\' && i + 1 < cmd.length) {
          const n = cmd[i + 1]
          if (n === '$' || n === '`' || n === '"' || n === '\\') { cur += n; i += 2; continue }
          cur += c + n; i += 2; continue
        }
        if (c === '$' && cmd[i + 1] === '(') {
          const ex = extractBalanced(cmd, i + 2, '(', ')')
          if (containsSudoInner(ex.inner, depth + 1)) { nested = true; hasSudoNested = true }
          i = ex.next; continue
        }
        if (c === '`') {
          const end = cmd.indexOf('`', i + 1)
          const inner = end === -1 ? cmd.slice(i + 1) : cmd.slice(i + 1, end)
          if (containsSudoInner(inner, depth + 1)) { nested = true; hasSudoNested = true }
          i = end === -1 ? cmd.length : end + 1; continue
        }
        cur += c; i++
      }
      i++
      continue
    }
    if (ch === '`') {
      inWord = true
      const end = cmd.indexOf('`', i + 1)
      const inner = end === -1 ? cmd.slice(i + 1) : cmd.slice(i + 1, end)
      if (containsSudoInner(inner, depth + 1)) { nested = true; hasSudoNested = true }
      i = end === -1 ? cmd.length : end + 1; continue
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      inWord = true
      const ex = extractBalanced(cmd, i + 2, '(', ')')
      if (containsSudoInner(ex.inner, depth + 1)) { nested = true; hasSudoNested = true }
      i = ex.next; continue
    }
    if (ch === '(' || ch === ')') {
      flush()
      toks.push({ kind: 'op', value: ch }); i++; continue
    }
    if (ch === '&') {
      flush()
      if (cmd[i + 1] === '&') { toks.push({ kind: 'op', value: '&&' }); i += 2 }
      else { toks.push({ kind: 'op', value: '&' }); i++ }
      continue
    }
    if (ch === '|') {
      flush()
      if (cmd[i + 1] === '|') { toks.push({ kind: 'op', value: '||' }); i += 2 }
      else { toks.push({ kind: 'op', value: '|' }); i++ }
      continue
    }
    if (ch === ';') { flush(); toks.push({ kind: 'op', value: ';' }); i++; continue }
    if (ch === '<' || ch === '>') {
      if (inWord && /^\d+$/.test(cur)) { cur = ''; inWord = false } else flush()
      if (ch === '>' && cmd[i + 1] === '&') i += 2
      else if (cmd[i + 1] === ch) i += 2
      else i++
      while (i < cmd.length && (cmd[i] === ' ' || cmd[i] === '\t')) i++
      if (i < cmd.length && cmd[i] !== '\n') {
        let guard = 0
        while (i < cmd.length && !' \t\n;&|<>'.includes(cmd[i]) && guard++ < 4096) {
          if (cmd[i] === '\\') { i += 2; continue }
          if (cmd[i] === "'" || cmd[i] === '"') {
            const q = cmd[i]; const end = cmd.indexOf(q, i + 1)
            i = end === -1 ? cmd.length : end + 1; continue
          }
          i++
        }
      }
      continue
    }
    if (ch === '{' || ch === '}') { flush(); toks.push({ kind: 'op', value: ch }); i++; continue }
    cur += ch; inWord = true; i++
  }
  flush()
  return { toks, hasSudoNested }
}

function baseName(w: string): string {
  const parts = w.split('/')
  return parts[parts.length - 1] || w
}

const SHELL_BINS = new Set(['bash', 'sh', 'dash', 'zsh', 'ash', 'ksh'])
const SIMPLE_WRAPPERS = new Set(['command', 'builtin', 'nohup', 'setsid', 'time'])

function isAssignment(w: string): boolean { return /^[A-Za-z_][A-Za-z0-9_]*(\+)?=/.test(w) }

function containsSudoInner(cmd: string, depth: number): boolean {
  if (!cmd || !cmd.trim()) return false
  const { toks } = lexShell(cmd, depth)
  let expectCmd = true
  let wrap: string | null = null
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (t.kind === 'op') {
      if (CONTROL_OPS.has(t.value)) { expectCmd = true; wrap = null }
      continue
    }
    if (t.nestedSudo) return true
    const w = t.value
    if (!w) continue
    if (expectCmd) {
      if (isAssignment(w)) continue
      if (wrap && w.startsWith('-')) {
        if (wrap === 'env' && (w === '-u' || w === '--unset' || w === '-C' || w === '--chdir')) i++
        else if (wrap === 'nice' && w === '-n') i++
        else if (wrap === 'stdbuf' && (w === '-i' || w === '-o' || w === '-e')) i++
        continue
      }
      const bn = baseName(w)
      if (bn === 'sudo') return true
      if (SIMPLE_WRAPPERS.has(bn)) { wrap = bn; continue }
      if (bn === 'env' || bn === 'nice' || bn === 'stdbuf') { wrap = bn; continue }
      if (bn === 'xargs') {
        let j = i + 1
        while (j < toks.length) {
          const x = toks[j]
          if (x.kind === 'op') { if (CONTROL_OPS.has(x.value)) break; j++; continue }
          const xv = x.value
          if (xv === '--') { j++; break }
          if (xv.startsWith('-')) {
            if (['-I', '-n', '-P', '-L', '-s', '-d', '-E', '--max-args', '--max-procs', '--replace'].includes(xv)) j += 2
            else j++
            continue
          }
          if (isAssignment(xv)) { j++; continue }
          break
        }
        const nx = toks[j]
        if (nx && nx.kind === 'word' && baseName(nx.value) === 'sudo') return true
        expectCmd = false
        continue
      }
      if (SHELL_BINS.has(bn)) {
        for (let j = i + 1; j < toks.length; j++) {
          const a = toks[j]
          if (a.kind === 'op') break
          if (a.value === '--') continue
          if (a.value.startsWith('-')) {
            if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a.value) || a.value === '-c') {
              const sc = toks[j + 1]
              if (sc && sc.kind === 'word' && containsSudoInner(sc.value, depth + 1)) return true
              break
            }
            continue
          }
          break
        }
      }
      expectCmd = false
    }
  }
  return false
}

/** 检测 shell 命令是否会在命令位置执行 sudo（排除 echo "sudo" 等纯文本提及） */
export function containsSudoCommand(command: string): boolean {
  return containsSudoInner(String(command ?? ''), 0)
}

/** 按未加引号的控制分隔符拆分 shell 片段（heredoc 正文不参与切分与检测） */
function splitShellSegments(cmd: string): string[] {
  const segs: string[] = []
  let i = 0
  let segStart = 0
  const heredocs: Array<{ tag: string; stripTabs: boolean }> = []
  const emit = (end: number) => {
    const s = cmd.slice(segStart, end).trim()
    if (s) segs.push(s)
  }

  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      i = end === -1 ? cmd.length : end + 1
      continue
    }
    if (ch === '"') {
      i++
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\') { i += 2; continue }
        i++
      }
      i++
      continue
    }
    if (ch === '`') {
      i++
      while (i < cmd.length && cmd[i] !== '`') {
        if (cmd[i] === '\\') { i += 2; continue }
        i++
      }
      i++
      continue
    }
    if (ch === '#' && (i === segStart || /[\s;&|(){}]/.test(cmd[i - 1] || ''))) {
      while (i < cmd.length && cmd[i] !== '\n') i++
      continue
    }
    if (ch === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      let j = i + 2
      const stripTabs = cmd[j] === '-'
      if (stripTabs) j++
      while (cmd[j] === ' ' || cmd[j] === '\t') j++
      let tag = ''
      if (cmd[j] === "'" || cmd[j] === '"') {
        const q = cmd[j]
        j++
        while (j < cmd.length && cmd[j] !== q) { tag += cmd[j]; j++ }
        j++
      } else {
        while (j < cmd.length && !' \t\n;&|<>'.includes(cmd[j])) { tag += cmd[j]; j++ }
      }
      if (tag) heredocsPush(heredocs, { tag, stripTabs })
      i = j
      continue
    }
    if (ch === '\n') {
      emit(i)
      let after = i + 1
      if (heredocs.length) {
        let p = after
        const rest = heredocs.splice(0)
        while (rest.length && p <= cmd.length) {
          const nl = cmd.indexOf('\n', p)
          const lineEnd = nl === -1 ? cmd.length : nl
          let line = cmd.slice(p, lineEnd).replace(/\r$/, '')
          const cur = rest[0]
          if (cur.stripTabs) line = line.replace(/^\t+/, '')
          p = nl === -1 ? cmd.length : nl + 1
          if (line === cur.tag) rest.shift()
        }
        after = p
      }
      i = after
      segStart = i
      continue
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      emit(i)
      i += (cmd[i + 1] === '&' && ch === '&') || (cmd[i + 1] === '|' && ch === '|') ? 2 : 1
      segStart = i
      continue
    }
    i++
  }
  emit(cmd.length)
  return segs
}

function heredocsPush(list: Array<{ tag: string; stripTabs: boolean }>, item: { tag: string; stripTabs: boolean }) {
  list.push(item)
}

/** 从完整脚本中提取会以 root 权限执行的 sudo 片段（保留原始引号与参数，去重保序） */
export function extractSudoCommands(command: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const seg of splitShellSegments(String(command ?? ''))) {
    if (!containsSudoCommand(seg)) continue
    if (seen.has(seg)) continue
    seen.add(seg)
    out.push(seg)
  }
  return out
}
