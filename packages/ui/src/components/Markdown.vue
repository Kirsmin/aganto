<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { toast, livePaintTick } from '../store'
import { renderMarkdown } from '../markdown'
import { copyTextSafe } from '../clipboard'

const props = withDefaults(defineProps<{ text: string; live?: boolean }>(), { live: false })
const rootEl = ref<HTMLElement | null>(null)

let rafId: number | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let pendingText: string | null = null

function reconcileChildren(parent: HTMLElement, nextNodes: Node[]) {
  const cur = Array.from(parent.childNodes)
  let pre = 0
  while (pre < cur.length && pre < nextNodes.length && cur[pre].isEqualNode(nextNodes[pre])) pre++
  let suf = 0
  const maxSuf = Math.min(cur.length - pre, nextNodes.length - pre)
  while (suf < maxSuf && cur[cur.length - 1 - suf].isEqualNode(nextNodes[nextNodes.length - 1 - suf])) suf++

  for (const n of cur.slice(pre, cur.length - suf)) { if (n.parentNode === parent) parent.removeChild(n) }
  const anchor = suf > 0 ? cur[cur.length - suf] : null
  for (const n of nextNodes.slice(pre, nextNodes.length - suf)) parent.insertBefore(n, anchor)
}

function paint(src: string) {
  const el = rootEl.value
  if (!el) return
  const tpl = document.createElement('template')
  tpl.innerHTML = renderMarkdown(src)
  reconcileChildren(el, Array.from(tpl.content.childNodes))
  Promise.resolve().then(() => { livePaintTick.value++ })
}

function cancelPending() {
  if (rafId !== null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    clearTimeout(rafId as unknown as ReturnType<typeof setTimeout>)
    rafId = null
  }
  if (timer) { clearTimeout(timer); timer = null }
}

function schedule(src: string) {
  pendingText = src
  if (rafId !== null || timer !== null) return
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      rafId = null
      if (pendingText !== null) { const s = pendingText; pendingText = null; paint(s) }
    })
  } else {
    timer = setTimeout(() => {
      timer = null
      if (pendingText !== null) { const s = pendingText; pendingText = null; paint(s) }
    }, 16)
  }
}

onMounted(() => { paint(String(props.text ?? '')) })

watch(() => props.text, (v) => {
  const s = String(v ?? '')
  if (!props.live) { cancelPending(); paint(s); return }
  schedule(s)
})

onBeforeUnmount(cancelPending)

async function onClick(e: MouseEvent) {
  const btn = (e.target as HTMLElement)?.closest?.('.md-copy') as HTMLElement | null
  if (!btn) return
  const code = btn.closest('.md-code')?.querySelector('code')
  if (!code) return
  const ok = await copyTextSafe(code.textContent || '')
  toast(ok ? '代码已复制' : '复制失败', !ok)
}
</script>

<template>
  <div ref="rootEl" class="md" @click="onClick" />
</template>
