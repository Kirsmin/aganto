// 极简 Markdown 渲染（纯函数，便于 bun test）
// 修正点：围栏语言支持 c++/tsx/jsx/vue 等；链接先于强调处理（URL 里的 * 不会被吃成 em）；
// 表格分隔忽略行内 code 里的 |；嵌套列表按缩进生成嵌套 ul/ol。

export function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const CODE_MARK = '\u0000'
const SLOT_MARK = '\u0001'

function safeUrl(u: string): string | null {
  const s = String(u || '').trim()
  if (/^(https?:|mailto:)/i.test(s)) return s
  if (/^[/#.]/.test(s)) return s
  if (/^[\w.-]+[/#]/.test(s)) return s
  return null
}

/** 行内：先保护 code span，再处理链接（早于强调），最后粗体/斜体/删除线 */
export function inline(src: string): string {
  const codes: string[] = []
  const slots: string[] = []
  const stash = (html: string): string => { slots.push(html); return `${SLOT_MARK}${slots.length - 1}${SLOT_MARK}` }

  let s = esc(src)
  s = s.replace(/`([^`\n]+)`/g, (_m, c) => { codes.push(`<code class="md-icode">${c}</code>`); return `${CODE_MARK}${codes.length - 1}${CODE_MARK}` })
  // 图片（仅安全 URL）
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
    const u = safeUrl(url)
    return u ? stash(`<img src="${u}" alt="${alt}" loading="lazy" />`) : m
  })
  // 链接必须早于强调处理，否则 https://x/a*b*c 里的 * 会被当成 em
  s = s.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (m, text, url) => {
    const u = safeUrl(url)
    return u ? stash(`<a href="${u}" target="_blank" rel="noopener noreferrer">${text}</a>`) : m
  })
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/(^|[^*\\])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  s = s.replace(new RegExp(`${CODE_MARK}(\\d+)${CODE_MARK}`, 'g'), (_m, i) => codes[Number(i)] ?? '')
  s = s.replace(new RegExp(`${SLOT_MARK}(\\d+)${SLOT_MARK}`, 'g'), (_m, i) => slots[Number(i)] ?? '')
  return s
}

function codeBlock(lang: string, code: string): string {
  const label = lang || 'text'
  let body: string
  if (label === 'diff') {
    body = code.split('\n').map(l => {
      const c = l.startsWith('+') && !l.startsWith('+++') ? 'md-diff-add'
        : l.startsWith('-') && !l.startsWith('---') ? 'md-diff-del'
        : l.startsWith('@@') ? 'md-diff-hh' : ''
      return `<span class="${c}">${esc(l) || ' '}</span>`
    }).join('\n')
  } else {
    body = esc(code)
  }
  return `<div class="md-code"><div class="md-code-head"><span class="md-code-lang">${esc(label)}</span>` +
    `<button type="button" class="md-copy" title="复制代码"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>复制</span></button></div>` +
    `<pre><code>${body}</code></pre></div>`
}

/** 表格行拆列：忽略行内 code span 里的 | */
export function splitTableRow(row: string): string[] {
  const s = row.trim().replace(/^\|/, '').replace(/\|$/, '')
  const out: string[] = []
  let cur = ''
  let inCode = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '`') {
      let n = 0
      while (s[i + n] === '`') n++
      inCode = !inCode
      cur += '`'.repeat(n)
      i += n - 1
      continue
    }
    if (ch === '|' && !inCode) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  out.push(cur)
  return out.map(c => c.trim())
}

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const TASK_RE = /^\[([ xX])\]\s+(.*)$/
const EMPTY_RE = /^\s*$/

function bulletTag(marker: string): 'ul' | 'ol' { return /\d/.test(marker) ? 'ol' : 'ul' }

function renderItemBody(raw: string): string {
  const task = raw.match(TASK_RE)
  if (task) {
    const done = task[1] !== ' '
    const box = done
      ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
      : ''
    return `<span class="md-task-box">${box}</span><span>${inline(task[2])}</span>`
  }
  return inline(raw)
}

/** 从 lines[i] 开始渲染一个（可能嵌套的）列表，返回 html 与下一个未消费行下标 */
function renderList(lines: string[], start: number): { html: string; next: number } {
  const first = lines[start].match(LIST_RE)!
  const baseIndent = first[1].length
  const tag = bulletTag(first[2])
  const items: Array<{ body: string; cls: string; kids: string }> = []
  let i = start
  while (i < lines.length) {
    const m = lines[i].match(LIST_RE)
    if (m) {
      const indent = m[1].length
      if (indent > baseIndent) {
        const sub = renderList(lines, i)
        const last = items[items.length - 1]
        if (last) last.kids += sub.html
        i = sub.next
        continue
      }
      if (indent < baseIndent) break
      const tk = m[3].match(TASK_RE)
      items.push({ body: renderItemBody(m[3]), cls: tk ? `md-task${tk[1] !== ' ' ? ' done' : ''}` : '', kids: '' })
      i++
      continue
    }
    // 列表项的续行（更深缩进的普通文本）
    const cur = items[items.length - 1]
    if (cur && !EMPTY_RE.test(lines[i]) && /^\s{2,}/.test(lines[i])) {
      cur.body += ' ' + inline(lines[i].trim())
      i++
      continue
    }
    break
  }
  const html = items.map(it => `<li${it.cls ? ` class="${it.cls}"` : ''}>${it.body}${it.kids}</li>`).join('')
  return { html: `<${tag}>${html}</${tag}>`, next: i }
}

export function renderMarkdown(src: string): string {
  const lines = String(src || '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let para: string[] = []
  let i = 0
  const flushPara = () => {
    if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = [] }
  }
  while (i < lines.length) {
    const l = lines[i]
    const fence = l.match(FENCE_RE)
    if (fence) {
      flushPara()
      const closeRe = new RegExp(`^\\s*${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}\\s*$`)
      const buf: string[] = []
      i++
      while (i < lines.length && !closeRe.test(lines[i])) { buf.push(lines[i]); i++ }
      i++ // 跳过收尾围栏（缺失也容忍）
      out.push(codeBlock(fence[2] || '', buf.join('\n')))
      continue
    }
    const h = l.match(/^(#{1,6})\s+(.*)$/)
    if (h) { flushPara(); const n = h[1].length; out.push(`<h${n}>${inline(h[2])}</h${n}>`); i++; continue }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { flushPara(); out.push('<hr>'); i++; continue }
    if (/^\s*>\s?/.test(l)) {
      flushPara()
      const buf: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++ }
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`)
      continue
    }
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      flushPara()
      const head = splitTableRow(l).map(c => inline(c))
      const aligns = splitTableRow(lines[i + 1]).map(c => {
        const t = c.trim()
        const l = t.startsWith(':')
        const r = t.endsWith(':')
        return l && r ? 'center' : r ? 'right' : l ? 'left' : ''
      })
      i += 2
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(splitTableRow(lines[i]).map(c => inline(c))); i++ }
      const cell = (c: string, tag: string, k: number) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${c}</${tag}>`
      out.push(`<div class="md-table-wrap"><table><thead><tr>${head.map((c, k) => cell(c, 'th', k)).join('')}</tr></thead>` +
        `<tbody>${rows.map(r => `<tr>${r.map((c, k) => cell(c, 'td', k)).join('')}</tr>`).join('')}</tbody></table></div>`)
      continue
    }
    if (LIST_RE.test(l)) {
      flushPara()
      const r = renderList(lines, i)
      out.push(r.html)
      i = r.next > i ? r.next : i + 1
      continue
    }
    if (EMPTY_RE.test(l)) { flushPara(); i++; continue }
    para.push(l.trim())
    i++
  }
  flushPara()
  return out.join('\n')
}
