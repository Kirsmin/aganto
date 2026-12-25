<script setup lang="ts">
import Dialog from './Dialog.vue'

withDefaults(defineProps<{
  title: string
  desc?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}>(), { confirmText: '确认', cancelText: '取消', danger: false })

const emit = defineEmits<{ confirm: []; cancel: [] }>()
</script>

<template>
  <Dialog :title="title" :desc="desc" size="sm" @close="emit('cancel')">
    <div class="confirm-spacer"></div>
    <template #footer>
      <button class="btn sec" type="button" @click="emit('cancel')">{{ cancelText }}</button>
      <button class="btn pri" :class="{ danger }" type="button" @click="emit('confirm')">{{ confirmText }}</button>
    </template>
  </Dialog>
</template>

<style scoped>
.confirm-spacer { height: 4px; }
</style>
