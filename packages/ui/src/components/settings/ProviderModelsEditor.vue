<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import Icon from '../Icon.vue'
import { api } from '../../api'
import { toast } from '../../store'
import { THINKING_OPTIONS, PASSBACK_OPTIONS } from '../../utils'
import {
  LEVEL_KEYS, type ModelFormRow,
  parseModelNamesInput, appendModelNames, normModelRow,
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
  off: '关闭（off）', low: '低（low）', medium: '中（medium）', high: '高（high）', max: '最高（max）',
}

function levelPlaceholder(k: string): string {
  const map: Record<string, string> = {
    off: '{"thinking":{"type":"disabled"}} 或 {"enable_thinking":false}',
    low: '{"reasoning_effort":"low"}',
    medium: '{"reasoning_effort":"medium"}',
    high: '{"reasoning_effort":"high"}',
    max: '{"reasoning_effort":"max"}',
  }
  return `${map[k] ?? ''}（可留空继承）`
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
  if (!names.length) { toast('请先输入要添加的模型名称', true); return }
  const rows = ensureModels()
  const r = appendModelNames(rows, names)
  batchText.value = ''
  if (!rows.some((m) => m._open) && rows.length === r.added) rows[rows.length - 1]._open = false
  toast(r.added ? `已添加 ${r.added} 个模型${r.skipped ? `（跳过 ${r.skipped} 个重复项）` : ''}` : '这些模型已在列表中', !r.added)
}

function removeModel(i: number) { props.p.models.splice(i, 1) }

function moveModel(i: number, delta: -1 | 1) {
  const to = i + delta
  if (to < 0 || to >= props.p.models.length) return
  const arr = props.p.models
  const tmp = arr[i]
  arr[i] = arr[to]
  arr[to] = tmp
}

function modelSummary(m: ModelFormRow): string {
  const parts: string[] = []
  parts.push(m.thinking ? `思考 ${THINKING_OPTIONS.find(o => o.id === m.thinking)?.label || m.thinking}` : '思考继承')
  if (m.contextWindow) parts.push(`${m.contextWindow} 窗口`)
  if (m.vision === 'true') parts.push('图片')
  if (LEVEL_KEYS.some(k => m.levels[k]?.trim())) parts.push('档位映射')
  return parts.join(' · ')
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
    if (!list.length) fetchError.value = '服务返回了空模型列表，可在下方手动批量添加'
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
  const r = appendModelNames(props.p.models, names)
  fetchedModels.value = null
  picked.value = []
  fetchFilter.value = ''
  toast(`已添加 ${r.added} 个模型${r.skipped ? `，跳过 ${r.skipped} 个重复` : ''}`)
}
</script>

<template>
  <div class="pm-editor">
    <div class="pm-top">
      <label class="pm-label">模型名称（列表）<span class="hint">同一服务下可添加多个模型，首个为默认模型；点「参数」可独立配置各模型思考档位</span></label>
      <div class="row-ctl">
        <button class="btn xs sec" type="button" @click="emit('openAssisted')">
          <Icon name="sparkles" size="sm" />辅助配置
        </button>
        <button class="btn xs sec" type="button" :disabled="fetching" data-testid="fetch-models-btn" @click="fetchModels">
          <Icon name="refresh" size="sm" />{{ fetching ? '获取中…' : '获取模型列表' }}
        </button>
      </div>
    </div>

    <div class="pm-list" data-testid="provider-model-list">
      <div v-for="(m, mi) in modelRows" :key="mi" class="pm-item">
        <div class="pm-row">
          <span class="pm-idx" :class="{ def: mi === 0 }" :title="mi === 0 ? '默认模型' : `优先级 #${mi + 1}`">{{ mi === 0 ? '默认' : '#' + (mi + 1) }}</span>
          <input type="text" class="mono pm-name" v-model="m.model" placeholder="模型名称，如 deepseek-chat" />
          <span class="pm-summary">{{ modelSummary(m) }}</span>
          <button class="icon-btn xs" type="button" title="上移" :disabled="mi === 0" @click="moveModel(mi, -1)"><Icon name="arrow-up" size="sm" /></button>
          <button class="icon-btn xs" type="button" title="下移" :disabled="mi === modelRows.length - 1" @click="moveModel(mi, 1)"><Icon name="arrow-down" size="sm" /></button>
          <button class="btn xs outline" type="button" @click="m._open = !m._open">{{ m._open ? '收起' : '参数' }}</button>
          <button class="icon-btn xs danger" type="button" title="删除该模型" @click="removeModel(mi)"><Icon name="trash" size="sm" /></button>
        </div>

        <div v-if="m._open" class="pm-detail field-grid">
          <div class="field"><label>默认思考档位</label>
            <select v-model="m.thinking"><option value="">继承服务默认</option><option v-for="o in THINKING_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
          </div>
          <div class="field"><label>思考内容回传</label>
            <select v-model="m.reasoningPassback"><option value="">继承服务默认</option><option v-for="o in PASSBACK_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
          </div>
          <div class="field"><label>上下文窗口（Token）</label><input type="number" min="1" v-model="m.contextWindow" placeholder="继承服务默认" /></div>
          <div class="field"><label>默认输出上限（Token）</label><input type="number" min="1" v-model="m.defaultMaxTokens" placeholder="继承服务默认" /></div>
          <div class="field"><label>输出上限字段名</label><input type="text" v-model="m.maxTokensParam" class="mono" placeholder="继承服务默认，如 max_tokens" /></div>
          <div class="field"><label>工具调用能力</label>
            <select v-model="m.supportsTools"><option value="">继承服务默认</option><option value="true">支持</option><option value="false">不支持</option></select>
          </div>
          <div class="field"><label>图片输入能力</label>
            <select v-model="m.vision"><option value="">继承服务默认</option><option value="true">支持</option><option value="false">不支持</option></select>
          </div>
          <div class="field span2"><label>该模型额外请求体 JSON<span class="hint">合并到服务级额外请求体之上</span></label>
            <textarea v-model="m.extraBody" rows="2" class="kv-ta mono" placeholder='{"top_p": 0.9}'></textarea>
          </div>
          <div class="field span2">
            <label>思考档位独立映射（本模型）<span class="hint">每个档位单独填写合并进请求体的 JSON 对象；非空时覆盖服务级同档位配置</span></label>
            <div class="pm-levels">
              <div v-for="k in LEVEL_KEYS" :key="k" class="pm-level-row">
                <span class="pm-level-name">{{ LEVEL_LABELS[k] }}</span>
                <input type="text" class="mono" v-model="m.levels[k]" :placeholder="levelPlaceholder(k)" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div v-if="!modelRows.length" class="pm-empty">尚未添加模型：可在下方批量输入，或点击「获取模型列表」从服务自动拉取。</div>
    </div>

    <div v-if="fetchedModels" class="fm-panel" data-testid="fetch-models-panel">
      <div class="fm-head">
        <span class="fm-title">服务可用模型（{{ fetchedModels.length }}）</span>
        <input type="text" v-model="fetchFilter" class="fm-search" placeholder="筛选模型…" />
        <button class="lnk" type="button" @click="selectAllFiltered">全选</button>
        <button class="lnk muted" type="button" @click="clearPicked">清空</button>
      </div>
      <div class="fm-list">
        <label v-for="m in filteredFetched" :key="m" class="fm-item" :class="{ added: isAdded(m) }">
          <input type="checkbox" :value="m" v-model="picked" :disabled="isAdded(m)" />
          <span class="mono fm-name">{{ m }}</span>
          <span v-if="isAdded(m)" class="tag">已添加</span>
        </label>
        <div v-if="!filteredFetched.length" class="meta-line" style="padding:8px">没有匹配的模型</div>
      </div>
      <div class="fm-foot">
        <span class="meta-line">已勾选 {{ addablePicked.length }} 个新模型</span>
        <span class="sp"></span>
        <button class="btn xs sec" type="button" @click="fetchedModels = null">取消</button>
        <button class="btn xs pri" type="button" :disabled="!addablePicked.length" data-testid="add-picked-models" @click="addPicked">添加所选（{{ addablePicked.length }}）</button>
      </div>
    </div>
    <p v-if="fetchError" class="pm-fetch-err">{{ fetchError }}</p>

    <div class="pm-batch-row">
      <textarea
        v-model="batchText" rows="2" class="kv-ta mono pm-batch-ta" data-testid="model-batch-input"
        placeholder="批量添加模型名称：支持换行、逗号、空格分隔，如 deepseek-chat, deepseek-reasoner"
      ></textarea>
      <button class="btn sm outline" type="button" @click="addBatch"><Icon name="plus" size="sm" />批量添加</button>
    </div>
  </div>
</template>

<style scoped>
.pm-editor { display: flex; flex-direction: column; gap: 8px; }
.pm-top { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
.pm-label { display: flex; flex-direction: column; font-size: var(--text-xs); color: var(--color-text-muted); font-weight: var(--weight-medium); }
.pm-list { display: flex; flex-direction: column; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md); overflow: hidden; }
.pm-item + .pm-item { border-top: var(--p-hairline) solid var(--color-line); }
.pm-row { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: var(--color-bg); }
.pm-idx { flex: none; min-width: 34px; text-align: center; font-size: var(--text-2xs); color: var(--color-text-faint); border-radius: var(--radius-sm); padding: 2px 4px; background: var(--color-fill-1); }
.pm-idx.def { color: var(--color-accent); background: var(--color-accent-soft); }
.pm-name { flex: 1; min-width: 120px; height: 30px; font-size: var(--text-xs); }
.pm-summary { font-size: var(--text-2xs); color: var(--color-text-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 170px; }
.pm-detail { padding: 10px 12px 12px; background: var(--color-surface); border-top: var(--p-hairline) dashed var(--color-line); gap: var(--space-2); }
.pm-levels { display: flex; flex-direction: column; gap: 5px; }
.pm-level-row { display: flex; align-items: center; gap: 8px; }
.pm-level-name { flex: none; width: 92px; font-size: var(--text-xs); color: var(--color-text-muted); }
.pm-level-row input { flex: 1; min-width: 0; height: 30px; font-size: var(--text-xs); }
.pm-empty { padding: 12px; font-size: var(--text-xs); color: var(--color-text-faint); text-align: center; background: var(--color-bg); }

.fm-panel { border: var(--p-hairline) solid var(--color-accent-bd); border-radius: var(--radius-md); background: var(--color-surface); overflow: hidden; }
.fm-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: var(--p-hairline) solid var(--color-line); flex-wrap: wrap; }
.fm-title { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }
.fm-search { flex: 1; min-width: 100px; height: 26px; font-size: var(--text-xs); }
.fm-list { max-height: 200px; overflow-y: auto; padding: 4px; display: flex; flex-direction: column; }
.fm-item { display: flex; align-items: center; gap: 8px; padding: 5px 6px; border-radius: var(--radius-sm); cursor: pointer; font-size: var(--text-xs); }
.fm-item:hover { background: var(--color-hover); }
.fm-item.added { opacity: 0.6; cursor: default; }
.fm-item input[type='checkbox'] { width: 14px; height: 14px; flex: none; margin: 0; }
.fm-item .tag { flex: none; }
.fm-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fm-foot { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-top: var(--p-hairline) solid var(--color-line); }
.pm-fetch-err { margin: 0; font-size: var(--text-xs); color: var(--color-danger); white-space: pre-wrap; overflow-wrap: anywhere; }

.pm-batch-row { display: flex; align-items: flex-end; gap: 8px; }
.pm-batch-ta { flex: 1; min-width: 0; }
.pm-batch-row .btn { flex: none; height: 34px; }

@media (max-width: 760px) {
  .pm-summary { display: none; }
}
</style>
