<script setup lang="ts">
import { ref, onUnmounted } from 'vue'
import Icon from './Icon.vue'
import { exportSessionById, type SessionExportFormat } from '../sessionExport'

const props = withDefaults(defineProps<{
  sessionId: string
  /** 二级菜单弹出方向：left 向左弹出（右侧菜单用），right 向右弹出 */
  side?: 'left' | 'right'
  label?: string
}>(), { side: 'right', label: '复制/下载会话数据' })

const emit = defineEmits<{ done: [] }>()

const open = ref(false)
const busy = ref(false)
let pinned = false
let closeTimer: any = null

function onEnter() {
  clearTimeout(closeTimer)
  if (!open.value) { open.value = true; pinned = false }
}
function onLeave() {
  clearTimeout(closeTimer)
  closeTimer = setTimeout(() => { if (!pinned) open.value = false }, 180)
}
function toggle(e: MouseEvent) {
  e.stopPropagation()
  clearTimeout(closeTimer)
  if (open.value && pinned) { open.value = false; pinned = false }
  else { open.value = true; pinned = true }
}
async function run(format: SessionExportFormat) {
  if (busy.value || !props.sessionId) return
  busy.value = true
  try {
    await exportSessionById(props.sessionId, format, { download: false })
  } finally {
    busy.value = false
    open.value = false
    pinned = false
    emit('done')
  }
}

onUnmounted(() => clearTimeout(closeTimer))
</script>

<template>
  <div class="submenu-wrap" @mouseenter="onEnter" @mouseleave="onLeave">
    <button type="button" class="menu-item sub-trigger" :class="{ sel: open }" aria-haspopup="menu" :aria-expanded="open" @click.stop="toggle">
      <Icon class="mi-icon" name="copy" size="sm" />
      <span class="mi-grow">{{ label }}</span>
      <Icon class="sub-car" :class="{ flip: side === 'left' }" name="chevron-right" size="xs" />
    </button>
    <div
      v-if="open"
      class="menu sub-menu"
      :class="side === 'left' ? 'sub-left' : 'sub-right'"
      role="menu"
      aria-label="会话数据格式"
      @click.stop
    >
      <div class="menu-title">复制，超出剪贴板自动下载</div>
      <button type="button" class="menu-item sub-opt" role="menuitem" :disabled="busy" @click="run('json')">
        <Icon class="mi-icon" name="file-text" size="sm" />JSON
      </button>
      <button type="button" class="menu-item sub-opt" role="menuitem" :disabled="busy" @click="run('markdown')">
        <Icon class="mi-icon" name="file-text" size="sm" />Markdown
      </button>
      <button type="button" class="menu-item sub-opt" role="menuitem" :disabled="busy" data-testid="export-jsonl" @click="run('jsonl')">
        <Icon class="mi-icon" name="file-text" size="sm" />JSONL（逐行完整事件，适合长会话）
      </button>
    </div>
  </div>
</template>

<style scoped>
.submenu-wrap { position: relative; }
.mi-grow { flex: 1; min-width: 0; }
.sub-car { color: var(--color-text-faint); }
.sub-car.flip { transform: rotate(180deg); }
.sub-menu { min-width: 200px; width: 200px; z-index: calc(var(--z-dropdown) + 2); }
.sub-menu .menu-title { white-space: nowrap; }
.sub-right { left: calc(100% + 6px); top: -6px; }
.sub-left { right: calc(100% + 6px); top: -6px; }
.sub-menu::before {
  content: ''; position: absolute; top: 0; bottom: 0; width: 8px;
}
.sub-right::before { left: -8px; }
.sub-left::before { right: -8px; }
</style>
