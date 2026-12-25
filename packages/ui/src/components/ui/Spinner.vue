<script setup lang="ts">
withDefaults(defineProps<{ size?: 'xs' | 'sm' | 'md' | 'lg' }>(), { size: 'md' })
</script>

<template>
  <span class="ui-spinner" :class="`ui-spinner--${size}`" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none">
      <circle class="ui-spinner__track" cx="12" cy="12" r="9" />
      <circle class="ui-spinner__arc" cx="12" cy="12" r="9" />
    </svg>
  </span>
</template>

<style scoped>
.ui-spinner { display: inline-flex; flex: none; color: var(--color-accent); vertical-align: middle; }
.ui-spinner svg { width: 100%; height: 100%; animation: ui-spin var(--duration-spin) linear infinite; }
.ui-spinner--xs { width: 12px; height: 12px; }
.ui-spinner--sm { width: 14px; height: 14px; }
.ui-spinner--md { width: 18px; height: 18px; }
.ui-spinner--lg { width: 28px; height: 28px; }
.ui-spinner__track { fill: none; stroke: var(--color-line); stroke-width: 2.2; }
.ui-spinner__arc { fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-dasharray: 56 56; stroke-dashoffset: 38; }
@keyframes ui-spin { to { transform: rotate(360deg); } }
</style>
