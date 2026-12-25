<script setup lang="ts">
withDefaults(defineProps<{ status?: string; size?: 'sm' | 'md' | 'lg' }>(), { status: 'idle', size: 'md' })
</script>

<template>
  <span class="kw-dot" :class="[`kw-dot--${size}`, `kw-dot--${status}`]" aria-hidden="true"></span>
</template>

<style scoped>
.kw-dot { --dot-c: var(--color-text-quaternary); position: relative; width: 7px; height: 7px; border-radius: var(--radius-full); background: var(--dot-c); flex: none; display: inline-block; }
.kw-dot--sm { width: 6px; height: 6px; }
.kw-dot--lg { width: 8px; height: 8px; }
.kw-dot--ok { --dot-c: var(--color-success); }
.kw-dot--error { --dot-c: var(--color-danger); }
.kw-dot--bad { --dot-c: var(--color-danger); }
.kw-dot--suspended, .kw-dot--warn, .kw-dot--warning { --dot-c: var(--color-warning); }
.kw-dot--unread, .kw-dot--running, .kw-dot--run { --dot-c: var(--color-accent); }
.kw-dot--running::after, .kw-dot--run::after {
  content: ''; position: absolute; inset: 0; border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--dot-c) 40%, transparent);
  animation: kw-dot-pulse 1.4s var(--ease-out) infinite;
}
</style>
