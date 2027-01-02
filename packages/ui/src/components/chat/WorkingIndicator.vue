<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import { store } from '../../store'
import { computeWorkStatus, tokenMeter } from '../../statusBar'
import Spinner from '../ui/Spinner.vue'

const nowMs = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

const active = computed(() => store.run?.status === 'running' || store.run?.status === 'waiting-approval')

watch(active, (on) => {
  if (timer) { clearInterval(timer); timer = null }
  nowMs.value = Date.now()
  if (on) timer = setInterval(() => { nowMs.value = Date.now() }, 500)
}, { immediate: true })

onUnmounted(() => { if (timer) clearInterval(timer) })

const view = computed(() => computeWorkStatus({
  status: store.run?.status,
  runId: store.run?.runId ?? null,
  nowMs: nowMs.value,
  events: store.events,
  retry: store.llmRetry,
  speed: tokenMeter.snapshot(nowMs.value),
  hasReasoningDelta: !!store.delta.reasoning,
}))
</script>

<template>
  <div v-if="view.visible" class="working-indicator" role="status" data-testid="working-indicator" :data-mode="view.kind">
    <div class="wi-inner">
      <Spinner v-if="view.kind !== 'retry'" size="xs" class="wi-spin" />
      <span class="wi-label">{{ view.label }}</span>
      <span class="wi-metric mono" :class="{ 'is-urgent': view.kind === 'retry' }">{{ view.metric }}</span>
    </div>
  </div>
</template>

<style scoped>
.working-indicator {
  flex: none; padding: 3px var(--space-4);
  background: var(--color-bg); user-select: none;
}
.wi-inner {
  max-width: var(--p-content-max); margin: 0 auto;
  display: flex; align-items: center; gap: 8px;
  min-height: 22px; font-size: var(--text-sm); color: var(--color-text-muted); line-height: 22px;
}
.wi-spin { flex: none; color: var(--color-accent); }
.wi-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wi-metric { flex: none; white-space: nowrap; font-variant-numeric: tabular-nums; font-size: var(--text-xs); color: var(--color-text); }
.wi-metric.is-urgent { color: var(--color-warning); }
@media (max-width: 900px) {
  .working-indicator { padding: 2px var(--space-3); }
}
</style>
