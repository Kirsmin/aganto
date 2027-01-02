<script setup lang="ts">
import { ref, computed, nextTick, onBeforeUnmount } from 'vue'
import { sessionUsage } from '../../store'
import { contextTipLines } from '../../contextMeter'

const props = withDefaults(defineProps<{
  tokens: number
  windowTokens: number
  placement?: 'top' | 'bottom'
}>(), { placement: 'bottom' })

const shown = ref(false)
const pos = ref({ left: 0, top: 0 })
const anchorEl = ref<HTMLElement | null>(null)
const popEl = ref<HTMLElement | null>(null)
let closeTimer: ReturnType<typeof setTimeout> | null = null

const lines = computed(() => {
  const u = sessionUsage.value
  return contextTipLines({
    tokens: props.tokens, windowTokens: props.windowTokens,
    inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheHitTokens: u.cacheHitTokens,
  })
})

async function place() {
  await nextTick()
  const a = anchorEl.value?.getBoundingClientRect()
  const p = popEl.value
  if (!a || !p) return
  const w = p.offsetWidth
  const h = p.offsetHeight
  let left = a.left + a.width / 2 - w / 2
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8))
  let top = props.placement === 'top' ? a.top - h - 8 : a.bottom + 8
  if (top < 8) top = Math.min(window.innerHeight - h - 8, a.bottom + 8)
  pos.value = { left: Math.round(left), top: Math.round(top) }
}

function onEnter() {
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  shown.value = true
  void place()
}
function onLeave() {
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => { shown.value = false }, 60)
}
function closeNow() { shown.value = false }
onBeforeUnmount(() => { if (closeTimer) clearTimeout(closeTimer) })
</script>

<template>
  <span ref="anchorEl" class="ctx-tip-anchor" @mouseenter="onEnter" @mouseleave="onLeave" @focusin="onEnter" @focusout="onLeave" @click="closeNow">
    <slot />
  </span>
  <Teleport to="body">
    <div v-if="shown" ref="popEl" class="ctx-tip-pop" role="tooltip" :style="{ left: pos.left + 'px', top: pos.top + 'px' }">
      <div class="ctp-line">{{ lines[0] }}</div>
      <div class="ctp-line">{{ lines[1] }}</div>
    </div>
  </Teleport>
</template>

<style scoped>
.ctx-tip-anchor { display: inline-flex; align-items: center; max-width: 100%; }
.ctx-tip-pop {
  position: fixed; z-index: var(--z-tooltip);
  padding: 5px 9px; border-radius: var(--radius-md);
  background: var(--color-surface-raised); border: var(--p-hairline) solid var(--color-line);
  box-shadow: var(--shadow-md); pointer-events: none;
  display: flex; flex-direction: column; gap: 1px;
  font-size: var(--text-xs); line-height: 1.45; color: var(--color-text);
}
.ctp-line { white-space: nowrap; font-variant-numeric: tabular-nums; }
</style>
