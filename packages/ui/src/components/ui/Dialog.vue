<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'

const props = withDefaults(defineProps<{
  title?: string
  desc?: string
  size?: 'sm' | 'md' | 'lg' | 'xl'
  width?: string
  height?: string
  headless?: boolean
  closeOnEsc?: boolean
  closeOnOverlay?: boolean
  ariaLabel?: string
}>(), {
  size: 'md', headless: false, closeOnEsc: true, closeOnOverlay: true,
})

const emit = defineEmits<{ close: [] }>()

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.closeOnEsc) {
    e.preventDefault()
    e.stopPropagation()
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <Teleport to="body">
    <div class="ui-dialog__overlay" @click.self="props.closeOnOverlay && emit('close')">
      <div
        class="ui-dialog"
        :class="[`ui-dialog--${size}`, { 'ui-dialog--fixed-sheet': !!props.height }]"
        :style="{ ...(width ? { width } : {}), ...(height ? { height, maxHeight: height } : {}) }"
        role="dialog" aria-modal="true" :aria-label="ariaLabel || title"
      >
        <template v-if="!headless">
          <div v-if="title || desc || $slots.head" class="ui-dialog__head">
            <slot name="head">
              <div class="ui-dialog__title">{{ title }}</div>
              <div v-if="desc" class="ui-dialog__desc">{{ desc }}</div>
            </slot>
          </div>
          <div class="ui-dialog__body"><slot /></div>
          <div v-if="$slots.footer" class="ui-dialog__foot"><slot name="footer" /></div>
        </template>
        <slot v-else />
      </div>
    </div>
  </Teleport>
</template>
