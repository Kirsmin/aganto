<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import Icon from '../Icon.vue'
import { toast } from '../../store'
import { copyTextSafe } from '../../clipboard'
import { RULE_KIND_OPTIONS } from '../../utils'
import { buildRulesAssistedPrompt, parseRulesAssistedInput, type AssistedRule } from '../../rulesAssisted'

const props = defineProps<{ rules: any[] }>()
const emit = defineEmits<{
  back: []
  apply: [payload: { rules: AssistedRule[]; autoSave: boolean }]
}>()

const promptText = computed(() => buildRulesAssistedPrompt(props.rules))
const promptOpen = ref(false)
const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null
onUnmounted(() => { if (copiedTimer) clearTimeout(copiedTimer) })

async function copyPrompt() {
  try {
    const ok = await copyTextSafe(promptText.value)
    if (!ok) { promptOpen.value = true; toast('复制失败，请手动复制', true); return }
    copied.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = false }, 2000)
    toast('提示词已复制')
  } catch { promptOpen.value = true; toast('复制失败，请手动复制', true) }
}

const jsonText = ref('')
const validation = ref<{ ok: boolean; errors: string[]; value: AssistedRule[] } | null>(null)
watch(jsonText, () => { validation.value = null })

function runValidate(silent = false): { ok: boolean; value: AssistedRule[] } {
  validation.value = parseRulesAssistedInput(jsonText.value)
  if (!silent && validation.value.ok) toast('校验通过')
  return { ok: validation.value.ok, value: validation.value.value }
}

function fillCurrent() {
  jsonText.value = JSON.stringify(props.rules || [], null, 2)
  runValidate(true)
}

function doApply(autoSave: boolean) {
  const r = runValidate(true)
  if (!r.ok) { toast('请先修正配置错误', true); return }
  emit('apply', { rules: r.value, autoSave })
}

function kindLabel(kind: string): string {
  return RULE_KIND_OPTIONS.find((o) => o.id === kind)?.label || kind
}
</script>

<template>
  <div class="assisted-page" data-testid="rules-assisted-page">
    <section class="ac-sec">
      <div class="ac-sec-line">
        <button class="ac-collapse" type="button" :aria-expanded="promptOpen" data-testid="rules-toggle-prompt" @click="promptOpen = !promptOpen">
          <Icon :name="promptOpen ? 'chevron-down' : 'chevron-right'" size="sm" /><span>提示词</span>
        </button>
        <button class="btn sm pri" type="button" data-testid="rules-copy-prompt-btn" @click="copyPrompt">
          <Icon name="copy" size="xs" />{{ copied ? '已复制' : '复制提示词' }}
        </button>
      </div>
      <p class="ac-tip">复制提示词发给 AI，让它基于现有规则增删改，再把返回的 JSON 粘贴到下方。</p>
      <div v-show="promptOpen" class="ac-prompt-wrap">
        <textarea :value="promptText" readonly rows="8" class="ac-textarea mono" data-testid="rules-prompt-preview" @focus="(e: any) => e.target.select()"></textarea>
      </div>
    </section>

    <section class="ac-sec">
      <div class="ac-sec-line">
        <span class="ac-title">返回 JSON</span>
        <div class="row-ctl">
          <button class="lnk muted" type="button" data-testid="rules-fill-current" @click="fillCurrent">填入现有规则</button>
          <button class="btn xs sec" type="button" data-testid="rules-validate-btn" @click="runValidate()">校验</button>
        </div>
      </div>
      <textarea
        v-model="jsonText" rows="8" class="ac-textarea mono ac-paste" data-testid="rules-json-input"
        placeholder="粘贴 JSON 或包含 JSON 代码块的回复"
      ></textarea>

      <div v-if="validation && !validation.ok" class="ac-errors" data-testid="rules-assisted-errors">
        <div class="ac-err-head"><Icon name="alert-triangle" size="sm" /><span>{{ validation.errors.length }} 处错误</span></div>
        <ul class="ac-err-list"><li v-for="(e, i) in validation.errors" :key="i">{{ e }}</li></ul>
      </div>

      <div v-if="validation && validation.ok" class="ac-ok" data-testid="rules-assisted-preview">
        <div class="ac-ok-head"><Icon name="circle-check" size="sm" /><span>校验通过 · {{ validation.value.length }} 条规则</span></div>
        <div v-for="r in validation.value" :key="r.id" class="ac-ok-row">
          <span class="ac-ok-model">{{ kindLabel(r.kind) }}</span>
          <span v-if="r.pattern" class="mono ac-ok-fields">{{ r.pattern }}</span>
          <span class="ac-ok-fields">{{ r.enabled ? '启用' : '停用' }}</span>
        </div>
        <div v-if="!validation.value.length" class="ac-ok-row"><span class="ac-ok-fields">应用后将清空全部规则</span></div>
      </div>
    </section>

    <div class="sub-actions">
      <span class="sp"></span>
      <button class="btn sm sec" type="button" :disabled="!jsonText.trim()" data-testid="rules-assisted-apply" @click="doApply(false)">应用</button>
      <button class="btn sm pri" type="button" :disabled="!jsonText.trim()" data-testid="rules-assisted-apply-save" @click="doApply(true)">保存</button>
    </div>
  </div>
</template>

<style scoped>
.assisted-page { display: flex; flex-direction: column; gap: 16px; }
.ac-sec { display: flex; flex-direction: column; gap: 8px; }
.ac-sec-line { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ac-title { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }
.ac-tip { margin: 0; font-size: var(--text-2xs); color: var(--color-text-faint); }

.ac-collapse { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: none; background: transparent; color: var(--color-text); font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer; }
.ac-collapse:hover { color: var(--color-accent); }
.ac-textarea { width: 100%; box-sizing: border-box; resize: vertical; font-size: var(--text-xs); line-height: 1.5; }
.ac-prompt-wrap .ac-textarea { background: var(--color-fill-1); }
.ac-paste { min-height: 120px; }

.ac-errors { border: var(--p-hairline) solid var(--color-danger-bd, var(--color-line)); background: var(--color-danger-soft, var(--color-fill-1)); border-radius: var(--radius-md); padding: 8px 10px; }
.ac-err-head { display: flex; align-items: center; gap: 6px; font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-danger); }
.ac-err-list { margin: 5px 0 0; padding-left: 18px; font-size: var(--text-xs); color: var(--color-text); line-height: 1.5; max-height: 150px; overflow-y: auto; }

.ac-ok { border: var(--p-hairline) solid var(--color-accent-bd); background: var(--color-accent-soft); border-radius: var(--radius-md); padding: 8px 10px; max-height: 220px; overflow-y: auto; }
.ac-ok-head { display: flex; align-items: center; gap: 6px; font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }
.ac-ok-row { display: flex; align-items: center; gap: 10px; margin-top: 5px; font-size: var(--text-xs); }
.ac-ok-model { font-weight: var(--weight-medium); color: var(--color-text); flex: none; }
.ac-ok-fields { color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub-actions { display: flex; align-items: center; gap: 8px; padding-top: 2px; }
</style>