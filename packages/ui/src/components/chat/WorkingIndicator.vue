<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import { store } from '../../store'
import Spinner from '../ui/Spinner.vue'

const nowMs = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

function stopTimer() { if (timer) { clearInterval(timer); timer = null } }
watch(() => !!store.llmRetry, (on) => {
  stopTimer()
  if (on) {
    nowMs.value = Date.now()
    timer = setInterval(() => { nowMs.value = Date.now() }, 500)
  }
}, { immediate: true })
onUnmounted(stopTimer)

const visible = computed(() => {
  if (store.run?.status !== 'running') return false
  // 流式工具行已在 LiveTools 实时展示时，不再重复显示底部「正在调用工具…」
  if (!store.llmRetry && store.delta.toolCalls.length) return false
  return !store.delta.text || !!store.llmRetry
})
const retryLeftSec = computed(() => {
  const r = store.llmRetry
  if (!r) return 0
  return Math.max(0, Math.ceil((r.delayMs - (nowMs.value - r.at)) / 1000))
})
// 粗粒度阶段文案：computed 结果不变时不会触发组件重渲染，避免每个 token 重绘指示器
const phaseLabel = computed(() => {
  if (store.delta.text) return '正在生成…'
  if (store.delta.toolCalls.length) return '正在调用工具…'
  return store.delta.reasoning ? '正在思考…' : '正在工作…'
})
</script>

<template>
  <div v-if="visible" class="working-indicator" role="status">
    <Spinner v-if="!store.llmRetry" size="sm" />
    <span v-if="store.llmRetry" class="wi-retry">
      请求失败，{{ retryLeftSec }}s 后重试（{{ store.llmRetry.attempt }}/{{ store.llmRetry.maxAttempts }}）
      <span class="wi-sub" :title="store.llmRetry.error">· {{ store.llmRetry.error.slice(0, 80) }}</span>
    </span>
    <span v-else class="wi-label">{{ phaseLabel }}</span>
  </div>
</template>

<style scoped>
.working-indicator {
  display: inline-flex; align-items: center; flex-wrap: wrap; gap: var(--space-2);
  align-self: flex-start; margin-top: var(--space-3);
  font-size: var(--content-font-size); line-height: 22px; color: var(--color-text-muted); user-select: none;
}
.wi-label { animation: ui-breathe 1.6s var(--ease-in-out) infinite; }
.wi-retry { color: var(--color-warning); font-size: var(--text-sm); }
.wi-sub { color: var(--color-text-faint); font-size: var(--text-xs); }
</style>
