<script setup lang="ts">
import { onMounted, onBeforeUnmount, nextTick, ref } from 'vue'
import { dialogOpened, dialogClosed, setBackgroundInert, releaseBackgroundInert } from '../../dialogStack'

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
  trapFocus?: boolean
}>(), {
  size: 'md', headless: false, closeOnEsc: true, closeOnOverlay: true, trapFocus: true,
})

const emit = defineEmits<{ close: [] }>()

const overlayEl = ref<HTMLElement | null>(null)
const panelEl = ref<HTMLElement | null>(null)
let restoreEl: HTMLElement | null = null
let inerted = false

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable="true"],summary'

function focusables(): HTMLElement[] {
  const root = panelEl.value || overlayEl.value
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter(el => el.getClientRects().length > 0 || el === document.activeElement)
}

function contains(el: Element | null): boolean {
  const root = overlayEl.value
  return !!el && !!root && root.contains(el)
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (props.closeOnEsc && !e.defaultPrevented) {
      e.preventDefault()
      e.stopPropagation()
      emit('close')
    }
    return
  }
  if (e.key !== 'Tab' || !props.trapFocus || e.defaultPrevented) return
  // 焦点陷阱：Tab 不允许逃出对话框（层叠的确认框自己处理自己）
  const list = focusables()
  if (!list.length) { e.preventDefault(); panelEl.value?.focus(); return }
  const first = list[0]
  const last = list[list.length - 1]
  const active = document.activeElement as HTMLElement | null
  if (!contains(active)) {
    e.preventDefault()
    ;(e.shiftKey ? last : first).focus()
    return
  }
  if (e.shiftKey && (active === first || !active || !list.includes(active))) { e.preventDefault(); last.focus() }
  else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
}

onMounted(async () => {
  restoreEl = (document.activeElement as HTMLElement | null) ?? null
  dialogOpened()
  await nextTick()
  inerted = setBackgroundInert(overlayEl.value)
  const root = panelEl.value
  if (root && !root.contains(document.activeElement)) {
    const auto = root.querySelector<HTMLElement>('[autofocus]') || focusables()[0]
    if (auto) auto.focus({ preventScroll: true })
    else { root.tabIndex = -1; root.focus({ preventScroll: true }) }
  }
  window.addEventListener('keydown', onKeydown, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  dialogClosed()
  if (inerted) { releaseBackgroundInert(); inerted = false }
  // 关闭后把焦点还给打开对话框之前的元素
  const el = restoreEl
  restoreEl = null
  if (el && document.contains(el) && typeof el.focus === 'function') {
    try { el.focus({ preventScroll: true }) } catch { /* ignore */ }
  }
})
</script>

<template>
  <Teleport to="body">
    <div ref="overlayEl" class="ui-dialog__overlay" data-aganto-inert-source="1" @click.self="props.closeOnOverlay && emit('close')">
      <div
        ref="panelEl"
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
