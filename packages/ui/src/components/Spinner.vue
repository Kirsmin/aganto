<script setup lang="ts">
import { computed } from 'vue'
const props = withDefaults(defineProps<{ size?: 'xs' | 'sm' | 'md' }>(), { size: 'sm' })
const px = computed(() => ({ xs: 12, sm: 16, md: 20 }[props.size]))
</script>

<template>
  <svg class="ui-spinner" :width="px" :height="px" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle class="ui-spinner__track" cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.5" opacity="0.2" />
    <path class="ui-spinner__arc" d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
  </svg>
</template>

<style scoped>
.ui-spinner { flex: none; animation: ui-spin var(--duration-spin, 700ms) linear infinite; }
@keyframes ui-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .ui-spinner { animation-duration: 1.6s; } }
</style>