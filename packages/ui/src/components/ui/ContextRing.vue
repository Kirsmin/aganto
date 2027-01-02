<script setup lang="ts">
import { computed } from 'vue'
import { ringTone } from '../../contextMeter'

const props = withDefaults(defineProps<{
  pct: number
  size?: number
  stroke?: number
  indeterminate?: boolean
  thresholdPct?: number | null
}>(), { size: 16, stroke: 2.5, indeterminate: false, thresholdPct: null })

const r = 7
const circumference = computed(() => 2 * Math.PI * r)
const dashArray = computed(() => props.indeterminate
  ? `${circumference.value * 0.25} ${circumference.value}`
  : `${circumference.value}`)
const dashOffset = computed(() => props.indeterminate
  ? 0
  : circumference.value * (1 - Math.min(100, Math.max(0, props.pct || 0)) / 100))
const fillColor = computed(() => {
  const t = ringTone(props.pct, props.thresholdPct)
  return t === 'danger' ? 'var(--color-danger)' : t === 'warn' ? 'var(--color-warning-stroke)' : 'var(--color-accent)'
})
</script>

<template>
  <svg class="ctx-ring" :class="{ 'ctx-ring--indeterminate': indeterminate }" viewBox="0 0 20 20" :style="{ width: size + 'px', height: size + 'px' }" aria-hidden="true">
    <circle class="ctx-ring-track" cx="10" cy="10" :r="r" fill="none" :stroke-width="stroke" />
    <circle class="ctx-ring-fill" cx="10" cy="10" :r="r" fill="none" :stroke-width="stroke" stroke-linecap="round"
            :style="{ stroke: fillColor }" :stroke-dasharray="dashArray" :stroke-dashoffset="`${dashOffset}`" />
  </svg>
</template>

<style scoped>
.ctx-ring { flex: none; transform: rotate(-90deg); }
.ctx-ring-track { stroke: var(--color-line); }
.ctx-ring-fill { transition: stroke-dashoffset 0.3s ease, stroke 0.3s ease; }
.ctx-ring--indeterminate .ctx-ring-fill {
  transform-box: view-box; transform-origin: center;
  animation: ctx-ring-spin 1.2s linear infinite;
}
@keyframes ctx-ring-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .ctx-ring--indeterminate .ctx-ring-fill { animation: none; }
}
</style>
