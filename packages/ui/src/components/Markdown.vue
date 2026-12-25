<script setup lang="ts">
import { ref, watch, onUnmounted } from 'vue'
import { toast } from '../store'
import { renderMarkdown } from '../markdown'
import { copyTextSafe } from '../clipboard'

const props = defineProps<{ text: string }>()

// 流式渲染节流：最多每 ~50ms 重算一次 HTML，末尾文本一定会补渲染（不会丢最后一次更新）
const THROTTLE_MS = 50
const html = ref('')
let pending: string | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let lastPaint = 0

function paint(src: string) {
  if (timer) { clearTimeout(timer); timer = null }
  pending = null
  lastPaint = Date.now()
  html.value = renderMarkdown(src)
}
function schedule(src: string) {
  if (!timer && Date.now() - lastPaint >= THROTTLE_MS) { paint(src); return }
  pending = src
  if (!timer) {
    timer = setTimeout(() => {
      timer = null
      if (pending !== null) paint(pending)
    }, Math.max(0, THROTTLE_MS - (Date.now() - lastPaint)))
  }
}

watch(() => props.text, (v) => schedule(String(v ?? '')), { immediate: true })
onUnmounted(() => { if (timer) clearTimeout(timer) })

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
  <div class="md" v-html="html" @click="onClick" />
</template>
