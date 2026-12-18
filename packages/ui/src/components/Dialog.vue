<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'

const props = withDefaults(defineProps<{
  title: string
  desc?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}>(), { confirmText: '确认', cancelText: '取消' })

const emit = defineEmits<{ confirm: []; cancel: [] }>()

const card = ref<HTMLElement | null>(null)

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); emit('cancel') }
  else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); emit('confirm') }
}

onMounted(() => {
  window.addEventListener('keydown', onKey, true)
  card.value?.focus()
})
onUnmounted(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <Teleport to="body">
    <div class="ui-dialog__overlay" @click.self="emit('cancel')">
      <div class="ui-dialog ui-dialog--sm" role="dialog" aria-modal="true" :aria-label="props.title" tabindex="-1" ref="card">
        <div class="ui-dialog__head">
          <div class="ui-dialog__title">{{ props.title }}</div>
          <div v-if="props.desc" class="ui-dialog__desc">{{ props.desc }}</div>
        </div>
        <div class="ui-dialog__foot">
          <button class="btn sec" @click="emit('cancel')">{{ props.cancelText }}</button>
          <button class="btn pri" :class="{ danger: props.danger }" @click="emit('confirm')">{{ props.confirmText }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
