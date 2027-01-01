<script setup lang="ts">
import { ref, watch, nextTick, onUnmounted } from 'vue'
import { store, livePaintTick } from '../../store'
import ThinkingBlock from './ThinkingBlock.vue'
import Markdown from '../Markdown.vue'
import LiveTools from './LiveTools.vue'

withDefaults(defineProps<{ variant?: 'turn' | 'standalone' }>(), { variant: 'turn' })

// 组件内局部节流：把每个 token 的响应式重渲染收敛为最多 ~25 次/秒，与 Markdown 50ms 解析节流叠加不丢尾帧
const THROTTLE_MS = 40
const shownText = ref('')
const shownReasoning = ref('')
let timer: ReturnType<typeof setTimeout> | null = null
let lastFlush = 0

function flush() {
  if (timer) { clearTimeout(timer); timer = null }
  lastFlush = Date.now()
  shownText.value = store.delta.text
  shownReasoning.value = store.delta.reasoning
  void nextTick(() => { livePaintTick.value++ })
}

watch([() => store.delta.text, () => store.delta.reasoning], () => {
  const elapsed = Date.now() - lastFlush
  if (elapsed >= THROTTLE_MS && !timer) { flush(); return }
  if (!timer) {
    timer = setTimeout(() => { timer = null; flush() }, Math.max(0, THROTTLE_MS - elapsed))
  }
})

onUnmounted(() => { if (timer) clearTimeout(timer) })
</script>

<template>
  <template v-if="variant === 'turn'">
    <ThinkingBlock v-if="shownReasoning" :text="shownReasoning" :streaming="true" class="live-delta" />
    <div v-if="shownText" class="msg live-delta"><Markdown :text="shownText" /></div>
    <LiveTools />
  </template>
  <template v-else>
    <ThinkingBlock v-if="shownReasoning" :text="shownReasoning" :streaming="true" />
    <div v-if="shownText" class="msg-standalone"><Markdown :text="shownText" /></div>
    <LiveTools />
  </template>
</template>

<style scoped>
.live-delta { margin-top: 10px; }
.msg-standalone { font-size: var(--content-font-size); color: var(--color-text); }
</style>
