<script setup lang="ts">
import { ref, watch, onUnmounted } from 'vue'
import { store } from '../../store'
import { buildLiveToolView, type LiveToolView } from '../../toolStream'
import Icon from '../Icon.vue'
import StatusDot from '../ui/StatusDot.vue'

// 高频流式参数在 store.delta.toolCalls 中原地累积；这里用独立定时器 ~22fps 快照刷新，并仅在显示字段变化时替换数组
const FLUSH_MS = 45
const views = ref<LiveToolView[]>([])
let timer: ReturnType<typeof setInterval> | null = null
let lastSig = ''

function flush() {
  const slots = store.delta.toolCalls
  if (!slots.length) {
    if (views.value.length || lastSig) { views.value = []; lastSig = '' }
    return
  }
  const now = Date.now()
  const next = slots.map((s) => buildLiveToolView(s, now)).sort((a, b) => a.index - b.index)
  const sig = next.map((v) => [v.name, v.filePath, v.summary, v.speedText, v.added, v.removed, v.lines, v.editsCount].join(':')).join('|')
  if (sig !== lastSig) {
    lastSig = sig
    views.value = next
  }
}

function startTimer() {
  if (timer) return
  flush()
  timer = setInterval(flush, FLUSH_MS)
}
function stopTimer() {
  if (timer) { clearInterval(timer); timer = null }
}

watch(() => store.delta.toolCalls.length, (n) => {
  if (n > 0) startTimer()
  else { stopTimer(); views.value = []; lastSig = '' }
}, { immediate: true })

onUnmounted(stopTimer)
</script>

<template>
  <div v-if="views.length" class="live-tools" data-testid="live-tools">
    <div v-for="v in views" :key="v.key" class="live-tool-line" :data-tool="v.name" :data-testid="'live-tool-' + (v.name || 'unknown')">
      <span class="lt-ic" aria-hidden="true"><Icon :name="v.icon" :size="18" /></span>
      <span class="lt-main">
        <span class="lt-lead">
          <span class="lt-name">{{ v.label }}</span>
          <span v-if="v.fileName" class="lt-file" :title="v.filePath">{{ v.fileName }}</span>
          <span v-else-if="v.summary" class="lt-dim" :title="v.summary">{{ v.summary }}</span>
          <span v-if="v.speedText" class="lt-speed mono" data-testid="live-tool-speed">{{ v.speedText }}</span>
          <template v-if="v.isDiff || v.isWrite">
            <span v-if="v.added" class="lt-add mono">+{{ v.added }}</span>
            <span v-if="v.removed" class="lt-del mono">−{{ v.removed }}</span>
          </template>
          <span v-if="v.editsCount > 1" class="lt-faint mono">{{ v.editsCount }} 处</span>
        </span>
        <span class="lt-tail"><StatusDot status="running" /></span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.live-tools { display: flex; flex-direction: column; gap: 4px; width: 100%; min-width: 0; margin-top: var(--space-2); }
.live-tool-line { --lt-gutter: 20px; --lt-gap: var(--space-2); display: flex; align-items: center; gap: var(--lt-gap); width: 100%; min-height: 22px; color: var(--color-text-muted); font-family: var(--font-ui); font-size: var(--text-base); line-height: 22px; }
.lt-ic { display: inline-flex; align-items: center; justify-content: center; flex: none; width: var(--lt-gutter); height: 22px; color: var(--color-text-faint); }
.lt-main { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: var(--lt-gap); }
.lt-lead { display: flex; align-items: center; gap: var(--lt-gap); min-width: 0; flex: 0 1 auto; overflow: hidden; }
.lt-tail { display: flex; align-items: center; flex: none; margin-left: auto; }
.lt-name { font-weight: var(--weight-regular); color: var(--color-text-muted); flex: none; white-space: nowrap; }
.lt-file { color: var(--color-text); font-weight: var(--weight-regular); flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lt-dim { color: var(--color-text-muted); min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lt-speed { color: var(--color-text-faint); font-size: var(--text-xs); flex: none; font-variant-numeric: tabular-nums; }
.lt-add { color: var(--color-diff-add-fg); flex: none; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.lt-del { color: var(--color-diff-del-fg); flex: none; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.lt-faint { color: var(--color-text-faint); font-size: var(--text-sm); flex: none; white-space: nowrap; }
</style>
