<script setup lang="ts">
import { ref, watch } from 'vue'
import Icon from '../Icon.vue'
import { formatWorkDuration } from '../../turns'

const props = withDefaults(defineProps<{ text: string; streaming?: boolean; durationMs?: number }>(), { streaming: false, durationMs: undefined })
const open = ref(props.streaming)
const userToggled = ref(false)
function toggleOpen() { userToggled.value = true; open.value = !open.value }
watch(() => props.streaming, (now, prev) => {
  if (userToggled.value) return
  if (now && !prev) open.value = true
  if (prev && !now) open.value = false
})
</script>

<template>
  <div class="think" :class="{ open, streaming }">
    <button class="think-head" type="button" :aria-expanded="open" @click="toggleOpen">
      <span class="think-ic" aria-hidden="true"><Icon name="thinking" size="md" /></span>
      <span class="think-title">{{ streaming ? '思考中…' : '思考过程' }}</span>
      <span v-if="!streaming && durationMs && durationMs >= 1000" class="think-time">· {{ formatWorkDuration(durationMs) }}</span>
      <Icon class="think-car" name="chevron-right" size="sm" />
    </button>
    <div class="think-body" :class="{ open }" :inert="!open">
      <div class="think-body-inner"><pre class="think-text">{{ text }}</pre></div>
    </div>
  </div>
</template>

<style scoped>
.think { --think-gutter: 20px; --think-gap: var(--space-2); width: 100%; min-width: 0; }
.think-head {
  display: flex; align-items: center; gap: var(--think-gap); width: 100%; min-height: var(--think-gutter);
  padding: 0; border: none; background: transparent; color: var(--color-text-muted);
  font-family: var(--font-ui); font-size: var(--text-base); line-height: var(--think-gutter);
  text-align: left; cursor: pointer; user-select: none;
  transition: color var(--duration-base) var(--ease-out);
}
.think-head:hover { color: var(--color-text); }
.think-ic { width: var(--think-gutter); height: var(--think-gutter); display: inline-flex; align-items: center; justify-content: center; color: var(--color-text-faint); flex: none; }
.think-ic :deep(.kw-icon) { width: 18px; height: 18px; }
.think-title { font-weight: var(--weight-regular); flex: none; }
.think-time { color: var(--color-text-faint); font-size: var(--text-xs); flex: none; }
.think.streaming .think-title { animation: ui-breathe 1.6s var(--ease-in-out) infinite; }
.think-car { color: var(--color-text-faint); width: 12px; height: 12px; flex: none; transition: transform var(--duration-base) var(--ease-out); }
.think.open .think-car { transform: rotate(90deg); }

.think-body { display: grid; grid-template-rows: minmax(0, 0fr); overflow: hidden; transition: grid-template-rows var(--duration-base) var(--ease-out); }
.think-body.open { grid-template-rows: minmax(0, 1fr); }
.think-body-inner { min-height: 0; overflow: hidden; padding-left: calc(var(--think-gutter) + var(--think-gap)); position: relative; }
.think-body-inner::before {
  content: ''; position: absolute; top: 0; bottom: 0; left: calc((var(--think-gutter) - var(--p-hairline)) / 2); width: var(--p-hairline);
  background-image: repeating-linear-gradient(to bottom, var(--color-line) 0 2px, transparent 2px 4px);
}
.think-text {
  font-family: var(--font-ui); font-size: var(--text-sm); line-height: var(--leading-normal); color: var(--color-text-muted);
  white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 6px 0 var(--space-1);
}
</style>
