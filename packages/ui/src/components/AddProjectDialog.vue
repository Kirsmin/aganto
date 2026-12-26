<script setup lang="ts">
import { ref } from 'vue'
import Dialog from './ui/Dialog.vue'
import FolderPicker from './FolderPicker.vue'
import { createProjects } from '../actions'

const emit = defineEmits<{ close: [] }>()
const submitting = ref(false)
const pickerCreating = ref(false)

async function onSelect(paths: string[]) {
  if (submitting.value) return
  submitting.value = true
  try {
    const ok = await createProjects(paths)
    if (ok) emit('close')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Dialog
    title="添加项目目录"
    desc="浏览主机上的文件夹并选择，也可直接输入绝对路径或输入目录名搜索。"
    size="lg"
    :close-on-esc="!pickerCreating"
    :close-on-overlay="!pickerCreating"
    @close="emit('close')"
  >
    <FolderPicker
      multiple
      @select="onSelect"
      @cancel="emit('close')"
      @creating-change="pickerCreating = $event"
    />
  </Dialog>
</template>
