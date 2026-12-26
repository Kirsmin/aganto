<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import Icon from '../Icon.vue'
import { toast } from '../../store'
import { copyTextSafe } from '../../clipboard'
import { buildAssistedPrompt, parseAssistedJsonInput, validateAssistedConfig, type AssistedModelPatch } from '../../providerForm'

const props = defineProps<{
  providers: any[]
  initialProviderId?: string
}>()
const emit = defineEmits<{
  back: []
  apply: [payload: { providerId: string; patches: Record<string, AssistedModelPatch>; autoSave: boolean }]
}>()

const providerId = ref(props.initialProviderId && props.providers.some((p) => p.id === props.initialProviderId)
  ? props.initialProviderId
  : (props.providers[0]?.id || ''))
const targetProvider = computed(() => props.providers.find((p) => p.id === providerId.value) || null)
const providerModelNames = computed<string[]>(() => {
  const p = targetProvider.value
  if (!p) return []
  const list: string[] = Array.isArray(p.models) ? p.models.map((m: any) => String(m.model ?? '').trim()).filter(Boolean) : []
  if (!list.length && p.model) list.push(String(p.model).trim())
  return [...new Set(list)]
})

const selectedModels = ref<string[]>([...providerModelNames.value])
watch(providerModelNames, (list) => {
  const keep = new Set(list)
  selectedModels.value = selectedModels.value.filter((m) => keep.has(m))
  for (const m of list) if (!selectedModels.value.includes(m)) selectedModels.value.push(m)
})

function toggleModel(m: string) {
  const i = selectedModels.value.indexOf(m)
  if (i >= 0) selectedModels.value.splice(i, 1)
  else selectedModels.value.push(m)
}
function selectAll() { selectedModels.value = [...providerModelNames.value] }
function selectNone() { selectedModels.value = [] }

const promptText = computed(() => buildAssistedPrompt(selectedModels.value))
const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null
onUnmounted(() => { if (copiedTimer) clearTimeout(copiedTimer) })

async function copyPrompt() {
  if (!promptText.value) { toast('请先勾选至少一个模型', true); return }
  try {
    const ok = await copyTextSafe(promptText.value)
    if (!ok) { toast('复制失败，请在下方预览框手动全选复制', true); return }
    copied.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = false }, 2000)
    toast('提示词已复制，可粘贴到外部 AI 网页')
  } catch { toast('复制失败，请在下方预览框手动全选复制', true) }
}

const jsonText = ref('')
const validation = ref<{ ok: boolean; errors: string[]; value: Record<string, AssistedModelPatch> } | null>(null)
watch(jsonText, () => { validation.value = null })

function runValidate(silent = false): { ok: boolean; value: Record<string, AssistedModelPatch> } {
  if (!providerModelNames.value.length) {
    validation.value = { ok: false, errors: ['当前服务还没有模型，请先在模型列表中添加模型'], value: {} }
    return { ok: false, value: {} }
  }
  if (!selectedModels.value.length) {
    validation.value = { ok: false, errors: ['请至少勾选一个要配置的模型'], value: {} }
    return { ok: false, value: {} }
  }
  const parsed = parseAssistedJsonInput(jsonText.value)
  if (!parsed.ok) {
    validation.value = { ok: false, errors: [parsed.error || 'JSON 解析失败'], value: {} }
  } else {
    validation.value = validateAssistedConfig(parsed.value, selectedModels.value)
  }
  if (!silent && validation.value.ok) toast(`校验通过：共 ${Object.keys(validation.value.value).length} 个模型配置有效`)
  return { ok: validation.value.ok, value: validation.value.value }
}

function fillExample() {
  const names = selectedModels.value.length ? selectedModels.value.slice(0, 3) : providerModelNames.value.slice(0, 3)
  const obj: Record<string, any> = {}
  for (const n of names) {
    obj[n] = {
      thinking: 'high',
      thinkingLevels: { off: { enable_thinking: false }, high: { enable_thinking: true, reasoning_effort: 'high' } },
      contextWindow: 128000,
      defaultMaxTokens: 8192,
      reasoningPassback: 'always',
      supportsTools: true,
      vision: false,
    }
  }
  jsonText.value = JSON.stringify(obj, null, 2)
  runValidate(true)
}

function doApply(autoSave: boolean) {
  const r = runValidate(true)
  if (!r.ok) { toast('请先修正校验错误后再应用', true); return }
  emit('apply', { providerId: providerId.value, patches: r.value, autoSave })
}

const FIELD_LABELS: Record<string, string> = {
  thinking: '默认档位', thinkingLevels: '思考映射', reasoningPassback: '回传', contextWindow: '窗口',
  defaultMaxTokens: '输出上限', maxTokensParam: '上限字段', supportsTools: '工具', vision: '图片', extraBody: '额外体',
}
const validSummaries = computed(() => {
  if (!validation.value?.ok) return []
  return Object.entries(validation.value.value).map(([model, patch]) => ({
    model,
    fields: Object.keys(patch).map((k) => k === 'thinkingLevels' && patch.thinkingLevels
      ? `思考映射(${Object.keys(patch.thinkingLevels).join('/')})`
      : (FIELD_LABELS[k] || k)),
  }))
})
</script>

<template>
  <div class="subpage assisted-page" data-testid="assisted-config-page">
    <div class="sub-head">
      <button class="btn sm sec" type="button" @click="emit('back')"><Icon name="arrow-left" size="sm" />返回设置</button>
      <div class="sub-titles">
        <h3 class="sub-title">辅助配置模式</h3>
        <p class="sub-desc">复制动态生成的提示词给外部 AI 联网查询各模型思考档位等参数，再把返回的 JSON 粘贴回来校验并应用。</p>
      </div>
    </div>

    <div class="sec">
      <h4 class="sec-title">1. 选择服务与模型</h4>
      <div v-if="providers.length" class="field-grid">
        <div class="field span2">
          <label>目标模型服务</label>
          <select v-model="providerId" data-testid="assisted-provider-select">
            <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.id }}（{{ (p.models?.length || (p.model ? 1 : 0)) }} 个模型）</option>
          </select>
        </div>
        <div class="field span2">
          <label class="sp-between">
            <span>参与配置的模型（已选 {{ selectedModels.length }} / {{ providerModelNames.length }}）</span>
            <span class="tool-links"><button class="lnk" type="button" @click="selectAll">全选</button><button class="lnk muted" type="button" @click="selectNone">清空</button></span>
          </label>
          <div v-if="providerModelNames.length" class="ac-model-chips">
            <button v-for="m in providerModelNames" :key="m" type="button" class="ac-chip" :class="{ on: selectedModels.includes(m) }" :data-model="m" @click="toggleModel(m)">
              <Icon v-if="selectedModels.includes(m)" name="check" size="xs" /><span class="mono">{{ m }}</span>
            </button>
          </div>
          <p v-else class="meta-line">该服务尚未添加模型，请先返回「模型服务」添加模型列表。</p>
        </div>
      </div>
      <p v-else class="empty-state">还没有配置模型服务，请先返回添加服务。</p>
    </div>

    <div class="sec">
      <div class="sec-line">
        <h4 class="sec-title">2. 复制提示词到外部 AI</h4>
        <button class="btn sm pri" type="button" :disabled="!promptText" data-testid="copy-prompt-btn" @click="copyPrompt">
          <Icon name="copy" size="sm" />{{ copied ? '已复制' : '复制提示词' }}
        </button>
      </div>
      <p class="meta-line">提示词已自动填入模型名称与 JSON 格式要求（无需手动替换占位符）。外部 AI 需支持联网搜索以查询厂商真实思考参数。</p>
      <textarea :value="promptText" readonly rows="9" class="kv-ta mono ac-prompt" data-testid="prompt-preview" @focus="(e: any) => e.target.select()"></textarea>
    </div>

    <div class="sec">
      <div class="sec-line">
        <h4 class="sec-title">3. 粘贴 AI 返回的 JSON</h4>
        <div class="row-ctl">
          <button class="lnk muted" type="button" @click="fillExample">填入示例</button>
          <button class="btn xs sec" type="button" @click="runValidate()">校验配置</button>
        </div>
      </div>
      <textarea
        v-model="jsonText" rows="11" class="kv-ta mono ac-paste" data-testid="assisted-json-input"
        placeholder="粘贴完整回复（含 ```json 代码块）或直接粘贴 JSON 对象…"
      ></textarea>

      <div v-if="validation && !validation.ok" class="ac-errors" data-testid="assisted-errors">
        <div class="ac-err-head"><Icon name="alert-triangle" size="sm" /><span>发现 {{ validation.errors.length }} 处问题，请修正后重试</span></div>
        <ul class="ac-err-list"><li v-for="(e, i) in validation.errors" :key="i">{{ e }}</li></ul>
      </div>

      <div v-if="validation && validation.ok" class="ac-ok" data-testid="assisted-valid-preview">
        <div class="ac-ok-head"><Icon name="circle-check" size="sm" /><span>校验通过，将更新以下 {{ validSummaries.length }} 个模型：</span></div>
        <div v-for="s in validSummaries" :key="s.model" class="ac-ok-row">
          <span class="mono ac-ok-model">{{ s.model }}</span>
          <span class="ac-ok-fields">{{ s.fields.join(' · ') }}</span>
        </div>
      </div>
    </div>

    <div class="sub-actions">
      <span class="sp"></span>
      <button class="btn sm sec" type="button" :disabled="!jsonText.trim()" @click="doApply(false)">仅应用到表单</button>
      <button class="btn sm pri" type="button" :disabled="!jsonText.trim()" data-testid="assisted-apply-save" @click="doApply(true)">应用并保存</button>
    </div>
  </div>
</template>

<style scoped>
.subpage { display: flex; flex-direction: column; gap: var(--space-4); padding-top: var(--space-1); }
.sub-head { display: flex; align-items: flex-start; gap: var(--space-3); }
.sub-head .btn { flex: none; margin-top: 2px; }
.sub-titles { flex: 1; min-width: 0; }
.sub-title { font-size: var(--text-lg); font-weight: var(--weight-medium); color: var(--color-text); }
.sub-desc { margin-top: 4px; font-size: var(--text-xs); color: var(--color-text-muted); line-height: var(--leading-normal); }
.sec { display: flex; flex-direction: column; gap: var(--space-2); }
.sec-title { font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); margin: 0; }
.sec-line { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.sp-between { width: 100%; justify-content: space-between; }
.tool-links { display: inline-flex; gap: var(--space-3); }
.kv-ta { width: 100%; resize: vertical; font-size: var(--text-xs); line-height: 1.55; }

.ac-model-chips { display: flex; flex-wrap: wrap; gap: 6px; max-height: 130px; overflow-y: auto; padding: 2px 0; }
.ac-chip {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 8px;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md);
  background: transparent; color: var(--color-text-muted); font-size: var(--text-xs); cursor: pointer;
}
.ac-chip.on { background: var(--color-accent-soft); border-color: var(--color-accent-bd); color: var(--color-accent); }
.ac-prompt { background: var(--color-fill-1); }

.ac-errors { border: var(--p-hairline) solid var(--color-danger-bd, var(--color-line)); background: var(--color-danger-soft, var(--color-fill-1)); border-radius: var(--radius-md); padding: 10px 12px; }
.ac-err-head { display: flex; align-items: center; gap: 6px; font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-danger); }
.ac-err-list { margin: 6px 0 0; padding-left: 18px; font-size: var(--text-xs); color: var(--color-text); line-height: 1.6; max-height: 180px; overflow-y: auto; }

.ac-ok { border: var(--p-hairline) solid var(--color-accent-bd); background: var(--color-accent-soft); border-radius: var(--radius-md); padding: 10px 12px; }
.ac-ok-head { display: flex; align-items: center; gap: 6px; font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }
.ac-ok-row { display: flex; align-items: center; gap: 10px; margin-top: 6px; font-size: var(--text-xs); }
.ac-ok-model { font-weight: var(--weight-medium); color: var(--color-text); min-width: 120px; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ac-ok-fields { color: var(--color-text-muted); }
.sub-actions { display: flex; align-items: center; gap: 8px; padding: 8px 0 var(--space-3); }
</style>
