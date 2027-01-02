<script setup lang="ts">
import { ref, computed } from 'vue'
import type { ErrorAction, ErrorInfo } from '@aganto/schema'
import { errorCardPresentation } from '../../errorCard'
import Icon from '../Icon.vue'
import Spinner from '../ui/Spinner.vue'

const props = withDefaults(defineProps<{
  info: ErrorInfo
  hadProgress: boolean
  superseded?: boolean
  busy?: boolean
}>(), { superseded: false, busy: false })

const emit = defineEmits<{ action: [action: ErrorAction] }>()
const showRaw = ref(false)

const view = computed(() => errorCardPresentation(props.info, { hadProgress: props.hadProgress }))
const iconName = computed(() => props.info.kind === 'network' ? 'globe' : props.info.kind === 'auth' || props.info.kind === 'quota-billing' ? 'settings' : 'alert-triangle')
</script>

<template>
  <div class="err-card" :class="`tone-${view.tone}`" role="alert" :data-kind="info.kind">
    <span class="ec-chip" aria-hidden="true"><Icon :name="iconName" size="sm" /></span>
    <div class="ec-main">
      <div class="ec-head-row">
        <span class="ec-title">{{ view.title }}</span>
        <span v-if="superseded" class="ec-done-tag">已继续</span>
      </div>
      <p v-if="!superseded" class="ec-msg">{{ view.message }}</p>
      <p v-if="!superseded && view.reason" class="ec-reason" :title="info.detail">{{ view.reason }}</p>
      <div class="ec-links">
        <button v-if="info.raw" class="ec-link" type="button" :aria-expanded="showRaw" @click="showRaw = !showRaw">
          {{ showRaw ? '收起原始报错' : '查看原始报错' }}
        </button>
        <span v-if="!superseded" class="ec-keep">进度与上下文已保留</span>
      </div>
      <pre v-if="showRaw" class="ec-raw mono">{{ info.raw }}</pre>
    </div>
    <div v-if="!superseded && view.action !== 'none'" class="ec-actions">
      <button
        class="btn sm" :class="view.action === 'settings' ? 'sec' : 'pri'"
        type="button" :disabled="busy" :data-action="'err-' + view.action"
        @click="emit('action', view.action)"
      >
        <Spinner v-if="busy" size="xs" />{{ view.primaryLabel }}
      </button>
      <button
        v-if="view.secondaryAction" class="btn sm outline"
        type="button" :disabled="busy" :data-action="'err-sec-' + view.secondaryAction"
        @click="emit('action', view.secondaryAction!)"
      >{{ view.secondaryLabel }}</button>
    </div>
  </div>
</template>

<style scoped>
.err-card {
  display: flex; align-items: flex-start; gap: var(--space-3);
  margin-top: var(--space-3); padding: 12px 14px;
  border: var(--p-hairline) solid var(--color-danger-bd); border-radius: var(--radius-lg);
  background: var(--color-danger-soft); box-shadow: var(--shadow-xs);
  animation: card-in var(--duration-slow) var(--ease-out);
}
.err-card.tone-warn { border-color: var(--color-warning-bd); background: var(--color-warning-soft); }
.err-card.tone-info { border-color: var(--color-accent-bd); background: var(--color-accent-soft); }
.ec-chip {
  width: 26px; height: 26px; border-radius: var(--radius-md); flex: none;
  background: var(--color-surface-raised); box-shadow: var(--shadow-xs); color: var(--color-danger);
  display: inline-flex; align-items: center; justify-content: center;
}
.tone-warn .ec-chip { color: var(--color-warning); }
.tone-info .ec-chip { color: var(--color-accent); }
.ec-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.ec-head-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ec-title { font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); line-height: var(--leading-normal); }
.ec-done-tag { font-size: var(--text-2xs); color: var(--color-text-faint); background: var(--color-fill-2); padding: 1px 6px; border-radius: var(--radius-full); }
.ec-msg { margin: 0; font-size: var(--text-xs); color: var(--color-text-muted); line-height: 1.55; overflow-wrap: anywhere; }
.ec-reason { margin: 0; font-size: var(--text-xs); color: var(--color-text); opacity: 0.8; line-height: 1.5; overflow-wrap: anywhere; }
.ec-links { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 2px; }
.ec-link { border: none; background: none; padding: 0; cursor: pointer; font-size: var(--text-2xs); color: var(--color-text-muted); text-decoration: underline; text-underline-offset: 2px; }
.ec-link:hover { color: var(--color-text); }
.ec-keep { font-size: var(--text-2xs); color: var(--color-text-faint); }
.ec-raw {
  margin: 6px 0 0; padding: 8px 10px; max-height: 180px; overflow: auto;
  border-radius: var(--radius-md); background: var(--color-surface-raised); border: var(--p-hairline) solid var(--color-line);
  font-size: var(--text-2xs); line-height: 1.5; color: var(--color-text-muted); white-space: pre-wrap; overflow-wrap: anywhere;
}
.ec-actions { display: flex; flex-direction: column; align-items: stretch; gap: 6px; flex: none; }
@media (max-width: 560px) {
  .err-card { flex-wrap: wrap; }
  .ec-actions { flex-direction: row; width: 100%; justify-content: flex-end; }
}
</style>
