<script setup lang="ts">
withDefaults(defineProps<{ modelValue: boolean; disabled?: boolean; label?: string }>(), { disabled: false })
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
</script>

<template>
  <button
    class="ui-switch" :class="{ 'is-on': modelValue }" type="button" role="switch"
    :aria-checked="modelValue" :aria-label="label" :disabled="disabled"
    @click.stop="emit('update:modelValue', !modelValue)"
  >
    <span class="ui-switch__thumb" />
  </button>
</template>

<style scoped>
.ui-switch {
  --ui-switch-thumb: 14px; --ui-switch-hover-thumb: 12px; --ui-switch-inset: 2px;
  position: relative; display: inline-block; width: 32px; height: 18px; flex: none;
  padding: 0; border: none; border-radius: var(--radius-full);
  background: var(--color-fill-3); cursor: pointer;
  transition: background var(--duration-slow) var(--ease-in-out);
}
.ui-switch.is-on { background: var(--color-text); }
.ui-switch:disabled { opacity: 0.4; cursor: not-allowed; }
.ui-switch__thumb {
  position: absolute; top: 50%; left: var(--ui-switch-inset);
  width: var(--ui-switch-thumb); height: var(--ui-switch-thumb);
  border-radius: var(--radius-full); background: var(--color-text-on-accent); box-shadow: var(--shadow-xs);
  transform: translateY(-50%);
  transition: left var(--duration-slow) var(--ease-in-out), width var(--duration-slow) var(--ease-in-out), height var(--duration-slow) var(--ease-in-out);
}
.ui-switch.is-on .ui-switch__thumb { left: calc(100% - var(--ui-switch-thumb) - var(--ui-switch-inset)); }
button.ui-switch:not(:disabled):hover .ui-switch__thumb { width: var(--ui-switch-hover-thumb); height: var(--ui-switch-hover-thumb); }
button.ui-switch.is-on:not(:disabled):hover .ui-switch__thumb { left: calc(100% - var(--ui-switch-hover-thumb) - var(--ui-switch-inset)); }
</style>
