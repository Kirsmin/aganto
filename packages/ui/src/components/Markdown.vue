<script setup lang="ts">
import { computed } from 'vue'
import { toast } from '../store'

const props = defineProps<{ text: string }>()

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// 行内：先保护 code span，再处理粗体/斜体/删除线/链接
function inline(src: string): string {
  const codes: string[] = []
  let s = esc(src)
  s = s.replace(/`([^`]+)`/g, (_m, c) => {
    codes.push(`<code class="md-icode">${c}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i) => codes[Number(i)])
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

function render(src: string): string {
  const lines = String(src || '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let i = 0
  let para: string[] = []
  const flushPara = () => {
    if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = [] }
  }
  while (i < lines.length) {
    const l = lines[i]
    // 围栏代码块
    const fence = l.match(/^\s*```(\w*)\s*$/)
    if (fence) {
      flushPara()
      const buf: string[] = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { buf.push(lines[i]); i++ }
      i++ // 跳过收尾 ```（缺失也容忍）
      out.push(codeBlock(fence[1], buf.join('\n')))
      continue
    }
    // 标题
    const h = l.match(/^(#{1,6})\s+(.*)$/)
    if (h) { flushPara(); const n = h[1].length; out.push(`<h${n}>${inline(h[2])}</h${n}>`); i++; continue }
    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { flushPara(); out.push('<hr>'); i++; continue }
    // 引用
    if (/^\s*>\s?/.test(l)) {
      flushPara()
      const buf: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++ }
      out.push(`<blockquote>${render(buf.join('\n'))}</blockquote>`)
      continue
    }
    // 表格
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      flushPara()
      const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => inline(c.trim()))
      const head = cells(l)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(cells(lines[i])); i++ }
      out.push(`<div class="md-table-wrap"><table><thead><tr>${head.map(c => `<th>${c}</th>`).join('')}</tr></thead>` +
        `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`)
      continue
    }
    // 列表（无序/有序/任务）
    const ul = l.match(/^\s*([-*+])\s+(.*)$/)
    const ol = l.match(/^\s*(\d+)[.)]\s+(.*)$/)
    if (ul || ol) {
      flushPara()
      const ordered = !!ol
      const items: string[] = []
      while (i < lines.length) {
        const m = ordered ? lines[i].match(/^\s*(\d+)[.)]\s+(.*)$/) : lines[i].match(/^\s*([-*+])\s+(.*)$/)
        if (!m) break
        let content = m[2]
        const task = content.match(/^\[([ xX])\]\s+(.*)$/)
        if (task) {
          const done = task[1] !== ' '
          items.push(`<li class="md-task${done ? ' done' : ''}"><span class="md-task-box">${done ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}</span><span>${inline(task[2])}</span></li>`)
        } else {
          items.push(`<li>${inline(content)}</li>`)
        }
        i++
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`)
      continue
    }
    // 空行
    if (/^\s*$/.test(l)) { flushPara(); i++; continue }
    para.push(l.trim())
    i++
  }
  flushPara()
  return out.join('\n')
}

const html = computed(() => render(props.text))

async function onClick(e: MouseEvent) {
  const btn = (e.target as HTMLElement)?.closest?.('.md-copy') as HTMLElement | null
  if (!btn) return
  const code = btn.closest('.md-code')?.querySelector('code')
  if (!code) return
  try {
    await navigator.clipboard.writeText(code.textContent || '')
    toast('代码已复制')
  } catch { toast('复制失败', true) }
}
</script>

<template>
  <div class="md" v-html="html" @click="onClick" />
</template>