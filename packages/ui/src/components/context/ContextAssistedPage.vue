<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import { api } from '../../api'
import { toast } from '../../store'
import { fmtTok } from '../../utils'
import { copyTextSafe } from '../../clipboard'
import Icon from '../Icon.vue'
import { roleLabel, roleTagClass } from '../../contextItems'
import { downloadTextFile } from '../../sessionExport'
import {
  buildContextAssistedPrompt, buildContextExport, contextExportFileName, parseContextAssistedInput,
  type CtxEditOpPayload,
} from '../../contextAssisted'

const props = withDefaults(defineProps<{
  items: any[]
  estimateTokens?: number
  sessionId?: string
  busy?: boolean
}>(), { estimateTokens: 0, sessionId: '', busy: false })

const emit = defineEmits<{
  back: []
  apply: [ops: CtxEditOpPayload[]]
}>()

const promptText = computed(() => buildContextAssistedPrompt())
const promptOpen = ref(false)
const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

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

function downloadContext() {
  if (!props.sessionId || !props.items.length) return
  try {
    const content = buildContextExport({ items: props.items, estimateTokens: props.estimateTokens, sessionId: props.sessionId })
    const filename = contextExportFileName(props.sessionId)
    downloadTextFile(filename, content, 'application/json;charset=utf-8')
    toast('上下文已下载')
  } catch (e: any) { toast('下载上下文失败：' + (e?.message || e), true) }
}

// 输入即算（同步纯函数模拟，无文案、无需点校验）
const inputText = ref('')
const preview = computed(() => {
  if (!inputText.value.trim()) return null
  return parseContextAssistedInput(inputText.value, props.items)
})

const MAX_ROWS = 50
const shownRows = computed(() => (preview.value?.removedItems || []).slice(0, MAX_ROWS))
const canApply = computed(() => !props.busy && !!props.sessionId && !!preview.value?.ok && preview.value.ops.length > 0)

function fmtDelta(d: number): string {
  const sign = d < 0 ? '−' : d > 0 ? '+' : ''
  return `${sign}${fmtTok(Math.abs(d))}`
}

const quote = ref<{ baseTokens: number; estimateTokens: number; deltaTokens: number } | null>(null)
let quoteTimer: ReturnType<typeof setTimeout> | null = null
let quoteReq = 0

watch(preview, (p) => {
  if (quoteTimer) clearTimeout(quoteTimer)
  quote.value = null
  const sid = props.sessionId
  if (!p || !p.ok || !p.ops.length || !sid) return
  const ops = p.ops.map((o) => ({ ...o }))
  quoteTimer = setTimeout(async () => {
    const reqId = ++quoteReq
    try {
      const r = await api.ctxQuote({ sessionId: sid, ops })
      if (reqId === quoteReq) quote.value = r
    } catch { /* 报价失败不阻塞预览 */ }
  }, 160)
})

function doApply() {
  if (!canApply.value || !preview.value) return
  emit('apply', preview.value.ops.map((o) => ({ ...o })))
}

onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
  if (quoteTimer) clearTimeout(quoteTimer)
  quoteReq++
})
</script>

<template>
  <div class="ctx-assisted" data-testid="ctx-assisted-page">
    <div class="ca-scroll">
      <section class="ca-sec">
        <div class="ca-line">
          <button class="ca-collapse" type="button" :aria-expanded="promptOpen" data-testid="ctx-assisted-toggle-prompt" @click="promptOpen = !promptOpen">
            <Icon :name="promptOpen ? 'chevron-down' : 'chevron-right'" size="sm" /><span>提示词</span>
          </button>
          <div class="ca-btns">
            <button class="btn xs sec" type="button" :disabled="!sessionId || !items.length" data-testid="ctx-assisted-download" @click="downloadContext">
              <Icon name="download" size="xs" />下载上下文
            </button>
            <button class="btn xs pri" type="button" data-testid="ctx-assisted-copy" @click="copyPrompt">
              <Icon name="copy" size="xs" />{{ copied ? '已复制' : '复制提示词' }}
            </button>
          </div>
        </div>
        <textarea v-if="promptOpen" :value="promptText" readonly rows="8" class="ca-prompt mono" data-testid="ctx-assisted-prompt-preview" @focus="(e: any) => e.target.select()"></textarea>
      </section>

      <textarea
        v-model="inputText" rows="8" class="ca-paste mono"
        placeholder="粘贴 JSON 或包含 JSON 代码块的回复"
        data-testid="ctx-assisted-input"
      ></textarea>

      <div v-if="preview" class="ca-preview" data-testid="ctx-assisted-preview">
        <template v-if="!preview.ok">
          <div v-for="(e, i) in preview.errors" :key="i" class="ca-err" data-testid="ctx-assisted-error">{{ e }}</div>
        </template>
        <template v-else>
          <div v-if="preview.ops.length" class="ca-stats mono">
            <span>{{ preview.baseCount }} → {{ preview.remainCount }}</span>
            <span v-if="quote" class="ca-tok" :class="{ good: quote.deltaTokens < 0 }">{{ fmtDelta(quote.deltaTokens) }}</span>
          </div>
          <div v-if="preview.removedItems.length" class="ca-rows">
            <div v-for="r in shownRows" :key="r.seq" class="ca-row" :data-seq="r.seq">
              <span class="ca-sign mono">−</span>
              <span class="ca-seq mono">#{{ r.seq }}</span>
              <span class="role-tag" :class="roleTagClass(r.role)">{{ roleLabel(r.role) }}</span>
              <span v-if="r.toolName" class="ca-tool">{{ r.toolName }}</span>
              <span class="ca-sum">{{ r.summary }}</span>
            </div>
            <div v-if="preview.removedItems.length > MAX_ROWS" class="ca-more mono">… +{{ preview.removedItems.length - MAX_ROWS }}</div>
          </div>
        </template>
      </div>
    </div>

    <div class="ca-foot">
      <span class="sp"></span>
      <button class="btn sm pri" type="button" :disabled="!canApply" data-testid="ctx-assisted-apply" @click="doApply">应用</button>
    </div>
  </div>
</template>

<style scoped>
.ctx-assisted { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--color-bg); }
.ca-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 12px var(--space-5); display: flex; flex-direction: column; gap: 12px; }
.ca-sec { display: flex; flex-direction: column; gap: 8px; }
.ca-line { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ca-btns { display: inline-flex; align-items: center; gap: 8px; }
.ca-btns .btn { display: inline-flex; align-items: center; gap: 4px; }
.ca-collapse { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: none; background: transparent; color: var(--color-text); font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer; }
.ca-collapse:hover { color: var(--color-accent); }
.ca-prompt, .ca-paste { width: 100%; box-sizing: border-box; resize: vertical; font-size: var(--text-xs); line-height: 1.5; }
.ca-prompt { background: var(--color-fill-1); }
.ca-paste { min-height: 140px; }

.ca-preview { display: flex; flex-direction: column; gap: 6px; min-height: 0; }
.ca-err { font-size: var(--text-xs); color: var(--color-danger); line-height: 1.5; overflow-wrap: anywhere; }
.ca-stats { display: flex; align-items: center; gap: 10px; font-size: var(--text-xs); color: var(--color-text-muted); }
.ca-tok { padding: 1px 6px; border-radius: var(--radius-xs); background: var(--color-fill-2); color: var(--color-text-muted); font-weight: var(--weight-medium); }
.ca-tok.good { background: var(--color-success-soft); color: var(--color-success); }

.ca-rows {
  max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px;
  border: var(--p-hairline) solid var(--color-subtle); border-radius: var(--radius-md);
  background: var(--color-surface); padding: 4px 6px;
}
.ca-row { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: var(--text-xs); line-height: 24px; padding: 0 4px; border-radius: var(--radius-xs); }
.ca-sign { color: var(--color-danger); flex: none; width: 10px; text-align: center; font-weight: var(--weight-medium); }
.ca-seq { color: var(--color-text-faint); font-size: var(--text-2xs); flex: none; }
.ca-tool { font-size: var(--text-2xs); color: var(--color-text-muted); flex: none; }
.ca-sum { color: var(--color-text-muted); min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ca-more { font-size: var(--text-2xs); color: var(--color-text-faint); padding: 2px 8px; }

.role-tag {
  display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: var(--radius-xs);
  font-size: var(--text-2xs); font-weight: var(--weight-medium); flex: none; line-height: 1;
}
.rt-user { background: var(--color-accent-soft); color: var(--color-link); }
.rt-assistant { background: color-mix(in srgb, var(--color-context-assistant) 14%, transparent); color: var(--color-context-assistant); }
.rt-tool { background: color-mix(in srgb, var(--color-orange) 14%, transparent); color: var(--color-orange); }
.rt-system, .rt-other { background: var(--color-fill-2); color: var(--color-text-muted); }

.ca-foot {
  flex: none; display: flex; align-items: center; gap: 8px;
  padding: 8px var(--space-5); border-top: var(--p-hairline) solid var(--color-subtle);
}
</style>
