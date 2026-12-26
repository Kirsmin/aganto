<script setup lang="ts">
import { ref, reactive, computed, nextTick, watch } from 'vue'
import Icon from '../Icon.vue'
import { api } from '../../api'
import { toast } from '../../store'
import { THINKING_OPTIONS, PASSBACK_OPTIONS } from '../../utils'
import {
  LEVEL_KEYS, type ModelFormRow,
  parseModelNamesInput, appendModelNames,
} from '../../providerForm'

const props = defineProps<{
  p: any
  toPayload: (row: any) => any
}>()
const emit = defineEmits<{ openAssisted: [] }>()

const batchText = ref('')
const fetching = ref(false)
const fetchError = ref('')
const modelRows = computed<ModelFormRow[]>(() => Array.isArray(props.p.models) ? props.p.models : [])
const fetchedModels = ref<string[] | null>(null)
const picked = ref<string[]>([])
const fetchFilter = ref('')

const LEVEL_LABELS: Record<string, string> = {
  off: '关闭', low: '低', medium: '中', high: '高', max: '最高',
}

function levelPlaceholder(k: string): string {
  const map: Record<string, string> = {
    off: '{"thinking":{"type":"disabled"}}',
    low: '{"reasoning_effort":"low"}',
    medium: '{"reasoning_effort":"medium"}',
    high: '{"reasoning_effort":"high"}',
    max: '{"reasoning_effort":"max"}',
  }
  return map[k] ?? '{}'
}

watch(
  () => (props.p.models as ModelFormRow[]).map((m) => m.model).join('\n'),
  () => {
    const first = props.p.models.find((m: ModelFormRow) => m.model.trim())
    props.p.model = first ? first.model.trim() : ''
  },
  { immediate: true },
)

function ensureModels(): ModelFormRow[] {
  if (!Array.isArray(props.p.models)) props.p.models = []
  return props.p.models
}

function addBatch() {
  const names = parseModelNamesInput(batchText.value)
  if (!names.length) { toast('请输入模型名称', true); return }
  const r = appendModelNames(ensureModels(), names)
  batchText.value = ''
  if (r.added) toast(`已添加 ${r.added} 个模型`)
}

function removeModel(i: number) { props.p.models.splice(i, 1) }

function makeDefault(i: number) {
  if (i <= 0 || i >= props.p.models.length) return
  const [item] = props.p.models.splice(i, 1)
  props.p.models.unshift(item)
}

function setVision(m: ModelFormRow, e: Event) {
  m.vision = (e.target as HTMLInputElement).checked ? 'true' : 'false'
}

async function fetchModels() {
  if (fetching.value) return
  fetchError.value = ''
  fetching.value = true
  try {
    const r = await api.fetchProviderModels(props.toPayload(props.p))
    if (!r.ok) {
      fetchError.value = r.error || '获取失败'
      fetchedModels.value = null
      return
    }
    const list = r.models || []
    fetchedModels.value = list
    const existing = new Set(props.p.models.map((m: ModelFormRow) => m.model.trim()))
    picked.value = list.filter((m) => !existing.has(m))
    if (!list.length) fetchError.value = '服务未返回模型'
  } catch (e: any) {
    fetchError.value = e?.message || String(e)
    fetchedModels.value = null
  } finally { fetching.value = false }
}

const existingSet = computed(() => new Set(props.p.models.map((m: ModelFormRow) => m.model.trim())))
function isAdded(name: string): boolean { return existingSet.value.has(name) }

const filteredFetched = computed(() => {
  const q = fetchFilter.value.trim().toLowerCase()
  return (fetchedModels.value || []).filter((m) => !q || m.toLowerCase().includes(q))
})
const selectableNew = computed(() => filteredFetched.value.filter((m) => !isAdded(m)))
const addablePicked = computed(() => picked.value.filter((m) => !isAdded(m)))

function selectAllFiltered() {
  const next = new Set(picked.value)
  for (const m of selectableNew.value) next.add(m)
  picked.value = [...next]
}
function clearPicked() { picked.value = [] }

function addPicked() {
  const names = addablePicked.value
  if (!names.length) return
  appendModelNames(props.p.models, names)
  fetchedModels.value = null
  picked.value = []
  fetchFilter.value = ''
}

const adding = ref(modelRows.value.length === 0)
const newInputEl = ref<HTMLInputElement | null>(null)
const newDraft = reactive({ model: '', label: '', contextWindow: '' as any, defaultMaxTokens: '' as any, vision: false })

function resetNewDraft() {
  newDraft.model = ''
  newDraft.label = ''
  newDraft.contextWindow = ''
  newDraft.defaultMaxTokens = ''
  newDraft.vision = false
}

function startAdd() {
  resetNewDraft()
  adding.value = true
  nextTick(() => newInputEl.value?.focus())
}

function positiveInt(v: any): number | undefined | null {
  if (v === '' || v == null) return undefined
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

function confirmAdd() {
  const model = newDraft.model.trim()
  if (!model) { toast('请填写模型 ID', true); newInputEl.value?.focus(); return }
  if (existingSet.value.has(model)) { toast('模型已存在', true); return }
  const cw = positiveInt(newDraft.contextWindow)
  const mt = positiveInt(newDraft.defaultMaxTokens)
  if (cw === null) { toast('上下文窗口需为正整数', true); return }
  if (mt === null) { toast('最大输出需为正整数', true); return }
  appendModelNames(ensureModels(), [model])
  const row = props.p.models[props.p.models.length - 1]
  if (newDraft.label.trim()) row.label = newDraft.label.trim()
  if (cw !== undefined) row.contextWindow = cw
  if (mt !== undefined) row.defaultMaxTokens = mt
  row.vision = newDraft.vision ? 'true' : 'false'
  adding.value = false
  resetNewDraft()
}
</script>

<template>
  <div class="pm-editor">
    <div class="pm-sec-head">
      <div class="pm-sec-title">模型<span class="pm-count">{{ modelRows.length }}</span></div>
      <div class="row-ctl">
        <button class="lnk muted" type="button" @click="emit('openAssisted')">辅助配置</button>
        <button class="btn xs sec" type="button" :disabled="fetching" data-testid="fetch-models-btn" @click="fetchModels">
          <Icon name="refresh" size="xs" />{{ fetching ? '获取中' : '获取模型' }}
        </button>
      </div>
    </div>

    <div class="pm-list" data-testid="provider-model-list">
      <div v-for="(m, mi) in modelRows" :key="mi" class="pm-item" :class="{ open: m._open }">
        <div class="pm-row" @click="m._open = !m._open">
          <span class="pm-id mono" :class="{ 'is-label': !!m.label }">{{ m.model || '未命名模型' }}</span>
          <span v-if="m.label" class="pm-label">{{ m.label }}</span>
          <span v-if="mi === 0" class="pm-def">默认</span>
          <span class="sp"></span>
          <button
            class="icon-btn xs pm-expand" :class="{ open: m._open }" type="button"
            title="编辑模型" :aria-expanded="!!m._open" @click.stop="m._open = !m._open"
          ><Icon name="chevron-right" size="sm" /></button>
          <button class="icon-btn xs danger" type="button" title="删除模型" :data-model-remove="m.model" @click.stop="removeModel(mi)"><Icon name="trash" size="sm" /></button>
        </div>

        <div v-if="m._open" class="pm-detail" @click.stop>
          <div class="pm-detail-grid">
            <label class="pm-field"><span>模型 ID</span><input type="text" v-model="m.model" class="pm-model-input mono" placeholder="模型 ID" /></label>
            <label class="pm-field"><span>显示名称</span><input type="text" v-model="m.label" placeholder="可选" /></label>
            <label class="pm-field"><span>上下文窗口</span><input type="number" min="1" v-model="m.contextWindow" placeholder="继承默认" /></label>
            <label class="pm-field"><span>最大输出 token</span><input type="number" min="1" v-model="m.defaultMaxTokens" placeholder="继承默认" /></label>
          </div>
          <div class="pm-io-row">
            <span class="pm-field-label">输入类型</span>
            <label class="chk"><input type="checkbox" checked disabled /><span>文本</span></label>
            <label class="chk"><input type="checkbox" :checked="m.vision === 'true'" @change="setVision(m, $event)" /><span>图片</span></label>
            <span class="sp"></span>
            <button v-if="mi > 0" class="lnk muted" type="button" @click="makeDefault(mi)">设为默认</button>
          </div>
          <div class="pm-detail-grid">
            <label class="pm-field"><span>默认思考档位</span>
              <select v-model="m.thinking" class="pm-thinking-select"><option value="">继承服务默认</option><option v-for="o in THINKING_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
            </label>
            <label class="pm-field"><span>思考回传</span>
              <select v-model="m.reasoningPassback"><option value="">继承服务默认</option><option v-for="o in PASSBACK_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
            </label>
          </div>
          <details class="pm-more">
            <summary>高级参数</summary>
            <div class="pm-more-body">
              <div class="pm-detail-grid">
                <label class="pm-field"><span>输出上限字段</span><input type="text" v-model="m.maxTokensParam" class="mono" placeholder="max_tokens" /></label>
                <label class="pm-field"><span>工具调用</span>
                  <select v-model="m.supportsTools"><option value="">继承服务默认</option><option value="true">支持</option><option value="false">不支持</option></select>
                </label>
                <label class="pm-field span2"><span>额外请求体</span><textarea v-model="m.extraBody" rows="2" class="kv-ta mono" placeholder='{"top_p": 0.9}'></textarea></label>
              </div>
              <div class="pm-levels">
                <div v-for="k in LEVEL_KEYS" :key="k" class="pm-level-row">
                  <span class="pm-level-name">{{ LEVEL_LABELS[k] }}</span>
                  <input type="text" class="mono" v-model="m.levels[k]" :placeholder="levelPlaceholder(k)" />
                </div>
              </div>
            </div>
          </details>
        </div>
      </div>

      <button v-if="!adding" class="pm-add-row" type="button" data-testid="add-model-row" @click="startAdd">
        <Icon name="plus" size="sm" />添加模型
      </button>

      <div v-else class="pm-item pm-new-item" data-testid="new-model-card">
        <div class="pm-new-body">
          <div class="pm-detail-grid">
            <label class="pm-field"><span>模型 ID</span><input ref="newInputEl" type="text" v-model="newDraft.model" class="mono" data-testid="new-model-id" placeholder="模型 ID" @keydown.enter.prevent="confirmAdd" /></label>
            <label class="pm-field"><span>显示名称</span><input type="text" v-model="newDraft.label" data-testid="new-model-label" placeholder="可选" /></label>
            <label class="pm-field"><span>上下文窗口</span><input type="number" min="1" v-model="newDraft.contextWindow" data-testid="new-model-context" placeholder="如 128000" /></label>
            <label class="pm-field"><span>最大输出 token</span><input type="number" min="1" v-model="newDraft.defaultMaxTokens" data-testid="new-model-max" placeholder="如 8192" /></label>
          </div>
          <div class="pm-io-row">
            <span class="pm-field-label">输入类型</span>
            <label class="chk"><input type="checkbox" checked disabled /><span>文本</span></label>
            <label class="chk"><input type="checkbox" v-model="newDraft.vision" data-testid="new-model-vision" /><span>图片</span></label>
          </div>
          <div class="pm-new-actions">
            <span class="sp"></span>
            <button class="btn xs sec" type="button" @click="adding = false">取消</button>
            <button class="btn xs pri" type="button" data-testid="confirm-add-model" @click="confirmAdd">添加</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="fetchedModels" class="fm-panel" data-testid="fetch-models-panel">
      <div class="fm-head">
        <span class="fm-title">{{ fetchedModels.length }} 个可用模型</span>
        <input type="text" v-model="fetchFilter" class="fm-search" placeholder="筛选" />
        <button class="lnk" type="button" @click="selectAllFiltered">全选</button>
        <button class="lnk muted" type="button" @click="clearPicked">清空</button>
      </div>
      <div class="fm-list">
        <label v-for="m in filteredFetched" :key="m" class="fm-item" :class="{ added: isAdded(m) }">
          <input type="checkbox" :value="m" v-model="picked" :disabled="isAdded(m)" />
          <span class="mono fm-name">{{ m }}</span>
        </label>
        <div v-if="!filteredFetched.length" class="meta-line" style="padding:8px">无匹配模型</div>
      </div>
      <div class="fm-foot">
        <span class="meta-line">已选 {{ addablePicked.length }}</span>
        <span class="sp"></span>
        <button class="btn xs sec" type="button" @click="fetchedModels = null">取消</button>
        <button class="btn xs pri" type="button" :disabled="!addablePicked.length" data-testid="add-picked-models" @click="addPicked">添加</button>
      </div>
    </div>
    <p v-if="fetchError" class="pm-fetch-err">{{ fetchError }}</p>

    <details class="pm-batch">
      <summary>批量添加</summary>
      <div class="pm-batch-row">
        <textarea
          v-model="batchText" rows="2" class="kv-ta mono pm-batch-ta" data-testid="model-batch-input"
          placeholder="每行一个或用逗号分隔，如 deepseek-chat, deepseek-reasoner"
        ></textarea>
        <button class="btn sm outline" type="button" @click="addBatch">添加</button>
      </div>
    </details>
  </div>
</template>

<style scoped>
.pm-editor { display: flex; flex-direction: column; gap: 10px; }
.pm-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.pm-sec-title { display: flex; align-items: center; gap: 6px; font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); }
.pm-count { font-size: var(--text-xs); color: var(--color-text-faint); font-weight: var(--weight-regular); }
.pm-list { display: flex; flex-direction: column; gap: 6px; }
.pm-item { border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md); background: var(--color-bg); overflow: hidden; }
.pm-item.open { border-color: var(--color-accent-bd); }
.pm-row { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 6px 10px 6px 12px; cursor: pointer; }
.pm-row:hover { background: var(--color-hover); }
.pm-id { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-id.is-label { color: var(--color-text-muted); font-weight: var(--weight-regular); }
.pm-label { font-size: var(--text-xs); color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-def { flex: none; font-size: var(--text-2xs); color: var(--color-accent); background: var(--color-accent-soft); border-radius: var(--radius-sm); padding: 1px 5px; }
.pm-expand :deep(svg) { transition: transform var(--duration-fast) var(--ease-out); }
.pm-expand.open :deep(svg) { transform: rotate(90deg); }

.pm-detail, .pm-new-body { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-top: var(--p-hairline) solid var(--color-line); background: var(--color-fill-1); }
.pm-new-item .pm-new-body { border-top: none; }
.pm-detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 12px; }
.pm-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; font-size: var(--text-xs); color: var(--color-text-muted); }
.pm-field.span2 { grid-column: span 2; }
.pm-field input, .pm-field select, .pm-field textarea { width: 100%; height: 30px; font-size: var(--text-xs); box-sizing: border-box; }
.pm-field textarea { height: auto; resize: vertical; }
.pm-io-row { display: flex; align-items: center; gap: 14px; font-size: var(--text-xs); color: var(--color-text); min-height: 26px; }
.pm-field-label { color: var(--color-text-muted); margin-right: 2px; }
.chk { display: inline-flex; align-items: center; gap: 5px; font-size: var(--text-xs); cursor: pointer; }
.chk input[type='checkbox'] { width: 14px; height: 14px; margin: 0; }
.pm-new-actions { display: flex; align-items: center; gap: 6px; }

.pm-more summary, .pm-batch summary { font-size: var(--text-xs); color: var(--color-text-muted); cursor: pointer; user-select: none; width: fit-content; }
.pm-more summary:hover, .pm-batch summary:hover { color: var(--color-text); }
.pm-more-body { display: flex; flex-direction: column; gap: 10px; padding-top: 10px; }
.pm-levels { display: flex; flex-direction: column; gap: 5px; }
.pm-level-row { display: flex; align-items: center; gap: 8px; }
.pm-level-name { flex: none; width: 36px; font-size: var(--text-xs); color: var(--color-text-muted); }
.pm-level-row input { flex: 1; min-width: 0; height: 28px; font-size: var(--text-xs); }
.kv-ta { font-size: var(--text-xs); line-height: 1.5; }

.pm-add-row {
  display: flex; align-items: center; justify-content: center; gap: 5px; width: 100%; height: 36px;
  border: var(--p-hairline) dashed var(--color-line); border-radius: var(--radius-md);
  background: transparent; color: var(--color-text-muted); font-size: var(--text-xs); cursor: pointer;
}
.pm-add-row:hover { background: var(--color-hover); color: var(--color-text); border-color: var(--color-accent-bd); }

.fm-panel { border: var(--p-hairline) solid var(--color-accent-bd); border-radius: var(--radius-md); background: var(--color-surface); overflow: hidden; }
.fm-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: var(--p-hairline) solid var(--color-line); flex-wrap: wrap; }
.fm-title { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }
.fm-search { flex: 1; min-width: 100px; height: 26px; font-size: var(--text-xs); }
.fm-list { max-height: 200px; overflow-y: auto; padding: 4px; display: flex; flex-direction: column; }
.fm-item { display: flex; align-items: center; gap: 8px; padding: 5px 6px; border-radius: var(--radius-sm); cursor: pointer; font-size: var(--text-xs); }
.fm-item:hover { background: var(--color-hover); }
.fm-item.added { opacity: 0.5; cursor: default; }
.fm-item input[type='checkbox'] { width: 14px; height: 14px; flex: none; margin: 0; }
.fm-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fm-foot { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-top: var(--p-hairline) solid var(--color-line); }
.pm-fetch-err { margin: 0; font-size: var(--text-xs); color: var(--color-danger); white-space: pre-wrap; overflow-wrap: anywhere; }

.pm-batch { display: flex; flex-direction: column; }
.pm-batch[open] summary { margin-bottom: 6px; }
.pm-batch-row { display: flex; align-items: flex-end; gap: 8px; }
.pm-batch-ta { flex: 1; min-width: 0; width: 100%; resize: vertical; }
.pm-batch-row .btn { flex: none; height: 32px; }

@media (max-width: 560px) {
  .pm-detail-grid { grid-template-columns: 1fr; }
  .pm-field.span2 { grid-column: auto; }
  .pm-label { display: none; }
}
</style>
