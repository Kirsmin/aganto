<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import Icon from '../Icon.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolLine from './ToolLine.vue'
import { summarizeRun, type ActivityItem } from '../../turns'

const props = withDefaults(defineProps<{ items: ActivityItem[]; live?: boolean; turnLive?: boolean }>(), { live: false, turnLive: undefined })

const open = ref(props.live)
const userToggled = ref(false)
const everOpen = ref(props.live)
const settledSpanMs = ref<number | undefined>(undefined)
const nowMs = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

function firstTs(): number | null {
  for (const it of props.items) {
    if (it.kind === 'tool' && (it.tool.started?.ts || it.tool.finished?.ts)) return it.tool.started?.ts || it.tool.finished?.ts
  }
  return null
}
function lastTs(): number | null {
  for (let i = props.items.length - 1; i >= 0; i--) {
    const it = props.items[i]
    if (it.kind === 'tool' && (it.tool.finished?.ts || it.tool.started?.ts)) return it.tool.finished?.ts || it.tool.started?.ts
  }
  return null
}

function startTimer() {
  stopTimer()
  nowMs.value = Date.now()
  timer = setInterval(() => { nowMs.value = Date.now() }, 1000)
}
function stopTimer() {
  if (timer) { clearInterval(timer); timer = null }
}

watch(() => props.live, (now, prev) => {
  if (now) {
    if (!userToggled.value) open.value = true
    everOpen.value = true
    startTimer()
  } else if (prev) {
    stopTimer()
    const a = firstTs(); const b = lastTs()
    if (a && b && b >= a) settledSpanMs.value = b - a
  }
}, { immediate: true })

onUnmounted(stopTimer)

const durationMs = computed(() => {
  if (props.live) {
    const a = firstTs()
    return a ? Math.max(0, nowMs.value - a) : undefined
  }
  if (settledSpanMs.value !== undefined) return settledSpanMs.value
  const a = firstTs(); const b = lastTs()
  return a && b && b > a ? b - a : undefined
})

const fragments = computed(() => summarizeRun(props.items, { live: props.live, durationMs: durationMs.value }))
const plainTitle = computed(() => fragments.value.map(f => f.text).join(''))

function toggle() {
  userToggled.value = true
  open.value = !open.value
  if (open.value) everOpen.value = true
}
function fragCls(tone: string) {
  if (tone === 'faint') return 'ar-faint'
  if (tone === 'error') return 'ar-err'
  if (tone === 'live') return 'ar-live'
  return 'ar-norm'
}
</script>

<template>
  <div class="activity-run" :class="{ open }">
    <button class="ar-head disclosure-head" type="button" :aria-expanded="open" :title="plainTitle" @click="toggle">
      <span class="ar-sum">
        <span v-for="(f, i) in fragments" :key="i" :class="fragCls(f.tone)">{{ f.text }}</span>
      </span>
      <Icon class="ar-car" name="chevron-right" size="sm" aria-hidden="true" />
    </button>
    <div v-if="everOpen" class="ar-body" :class="{ open }" :inert="!open">
      <div class="ar-body-inner">
        <template v-for="(it, i) in items" :key="it.key">
          <ThinkingBlock v-if="it.kind === 'thinking'" :text="it.text" :streaming="(turnLive ?? live) && i === items.length - 1" :duration-ms="it.durationMs" />
          <ToolLine v-else :tool="it.tool" />
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.activity-run { display: flex; flex-direction: column; min-width: 0; animation: card-in var(--duration-base) var(--ease-out); }
.disclosure-head {
  display: flex; align-items: center; gap: var(--space-1); width: 100%; min-width: 0;
  min-height: 20px; padding: 0; border: none; border-radius: var(--radius-sm);
  background: transparent; font-size: var(--text-base); line-height: 20px; text-align: left;
  cursor: pointer; user-select: none; color: var(--color-text-muted);
  transition: color var(--duration-base) var(--ease-out);
}
.disclosure-head:hover { color: var(--color-text); }
.disclosure-head:focus-visible { outline: none; box-shadow: inset 0 0 0 2px var(--color-accent-soft); }
.ar-sum { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--weight-regular); }
.ar-norm { color: inherit; }
.ar-faint { color: var(--color-text-faint); }
.ar-err { color: var(--color-danger); }
.ar-live { color: var(--color-text); animation: ui-breathe 1.6s var(--ease-in-out) infinite; }
.ar-car { color: var(--color-text-faint); flex: none; width: 12px; height: 12px; transition: transform var(--duration-base) var(--ease-out); margin-left: 2px; }
.activity-run.open .ar-car { transform: rotate(90deg); }

.ar-body { display: grid; grid-template-rows: minmax(0, 0fr); overflow: hidden; transition: grid-template-rows var(--duration-base) var(--ease-out); }
.ar-body.open { grid-template-rows: minmax(0, 1fr); }
.ar-body-inner { min-height: 0; overflow: hidden; display: flex; flex-direction: column; gap: var(--space-1); padding-top: 6px; }
.ar-body-inner > :deep(.tool-line.open + *) { margin-top: 4px; }
</style>
