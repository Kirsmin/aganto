<script setup lang="ts">
import { copyTextSafe } from '../../clipboard'
import { ref, computed } from 'vue'
import { store, toast } from '../../store'
import { api } from '../../api'
import { fmtDur, fmtBytes, oneLine, blobImageSrc } from '../../utils'
import {
  type ToolPair, toolStatus, toolIcon, toolLabel, argSummary, baseName, dirName, filePathOf,
  canToolDiff, toolChips, readRange, parseReadRows, localDiffRows, parseUnifiedDiff,
  diffRowsStats, toolResultText, toolImage, toolBlobRef, toolErrorText, type DiffRow,
} from '../../toolsMeta'
import Icon from '../Icon.vue'
import Markdown from '../Markdown.vue'
import Spinner from '../ui/Spinner.vue'
import StatusDot from '../ui/StatusDot.vue'

const props = defineProps<{ tool: ToolPair }>()

const open = ref(false)

const diffs = ref<string | null>(null)
const diffLoaded = ref(false)
const diffLoading = ref(false)
const loadedBlob = ref<string | undefined>(undefined)
const blobLoading = ref(false)
const showArgs = ref(false)
const copied = ref(false)

const t = computed(() => props.tool)
const name = computed(() => t.value.started?.payload?.tool || t.value.tool || '')
const argv = computed(() => t.value.started?.payload?.argv ?? t.value.argv ?? {})
const status = computed(() => toolStatus(t.value))
const isRunning = computed(() => status.value === 'running')
const isBash = computed(() => name.value === 'Bash')
const isTodo = computed(() => name.value === 'TodoWrite')
const isRead = computed(() => name.value === 'Read')
const isDiffTool = computed(() => canToolDiff(name.value))
const isPresentPlan = computed(() => name.value === 'present_plan')
const isAskQuestion = computed(() => name.value === 'ask_user_question')
const bashDiffOpen = ref(false)
const bashDiffRows = computed<DiffRow[]>(() => parseUnifiedDiff(diffs.value || '', { withFileHeaders: true }))
const bashDiffStats = computed(() => bashDiffOpen.value ? diffRowsStats(bashDiffRows.value.filter(r => r.type !== 'meta')) : null)
async function toggleBashDiff() {
  bashDiffOpen.value = !bashDiffOpen.value
  if (bashDiffOpen.value && diffs.value == null) {
    const sid = store.sessionId
    if (!sid) return
    try { const r = await api.diff(sid, t.value.callId); diffs.value = r?.diff ?? '' } catch { diffs.value = '' }
  }
}
const filePath = computed(() => filePathOf(argv.value))
const fileName = computed(() => (filePath.value ? baseName(filePath.value) : ''))
const command = computed(() => String(argv.value.command ?? '').trim())

const localRows = computed<DiffRow[]>(() => {
  if (isDiffTool.value) {
    if (name.value === 'Edit') return localDiffRows(argv.value.old_string ?? '', argv.value.new_string ?? '')
    if (name.value === 'MultiEdit' && Array.isArray(argv.value.edits)) {
      const out: DiffRow[] = []
      for (const e of argv.value.edits) {
        const r = localDiffRows(e.old_string ?? '', e.new_string ?? '')
        if (out.length && r.length) out.push({ type: 'hunk', text: '···' })
        out.push(...r)
      }
      return out
    }
    if (name.value === 'Write' && typeof argv.value.content === 'string' && !diffLoaded.value) {
      return localDiffRows('', argv.value.content).map(r => r.type === 'context' ? { ...r, type: 'add' } : r)
    }
  }
  return []
})

const diffRows = computed<DiffRow[]>(() => {
  if (diffs.value != null && diffs.value.trim()) {
    const parsed = parseUnifiedDiff(diffs.value)
    if (parsed.length) return parsed
  }
  return localRows.value
})

const stats = computed(() => {
  if (diffLoaded.value || localRows.value.length) return diffRowsStats(diffRows.value)
  return null
})

const chips = computed(() => toolChips(name.value, t.value, stats.value, loadedBlob.value))
const summary = computed(() => {
  if (isBash.value || isDiffTool.value || isRead.value || isTodo.value || isPresentPlan.value || isAskQuestion.value) return ''
  return argSummary(name.value, argv.value)
})
const range = computed(() => (isRead.value ? readRange(argv.value) : ''))
const resultText = computed(() => toolResultText(t.value, loadedBlob.value))
const errorText = computed(() => toolErrorText(t.value))
const image = computed(() => toolImage(t.value))
const blobRef = computed(() => toolBlobRef(t.value))
const durationMs = computed(() => t.value.finished?.payload?.durationMs)

const readRows = computed(() => (isRead.value && !image.value ? parseReadRows(resultText.value) : []))
const maxLineNo = computed(() => readRows.value.reduce((m, r) => Math.max(m, r.no ?? 0), 0))

const todosList = computed<any[]>(() => {
  const snap = t.value.finished?.payload?.todos
  if (Array.isArray(snap)) return snap
  const list = argv.value?.todos
  return Array.isArray(list) ? list : []
})
const todoDoneCount = computed(() => todosList.value.filter(x => x.status === 'completed').length)
const todoChip = computed(() => {
  if (!isTodo.value || !todosList.value.length) return null
  return { text: `${todoDoneCount.value}/${todosList.value.length}`, tone: 'faint' as const }
})

// 通用工具的关键参数（避免大段 JSON）
const genericFields = computed<Array<{ k: string; v: string }>>(() => {
  if (isBash.value || isDiffTool.value || isRead.value || isTodo.value || isPresentPlan.value || isAskQuestion.value || name.value === 'Grep' || name.value === 'Glob') return []
  const a = argv.value
  if (!a || typeof a !== 'object' || Array.isArray(a)) return []
  const skip = new Set(['todos', 'edits', 'content', 'old_string', 'new_string'])
  const out: Array<{ k: string; v: string }> = []
  for (const [k, v] of Object.entries(a)) {
    if (skip.has(k) || v == null || v === '') continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out.push({ k, v: oneLine(String(v), 240) })
      if (out.length >= 4) break
    }
  }
  return out
})

const canExpand = computed(() => {
  if (isPresentPlan.value) return !!String(argv.value.plan ?? '').trim() || !!resultText.value || !!errorText.value
  if (isAskQuestion.value) return (Array.isArray(argv.value.questions) && argv.value.questions.length > 0) || !!resultText.value
  if (isBash.value) return true
  if (isTodo.value) return todosList.value.length > 0 || !!resultText.value || !!errorText.value
  if (isRead.value) return !!image.value || !!resultText.value || isRunning.value || !!errorText.value
  if (isDiffTool.value) return diffRows.value.length > 0 || !!resultText.value || isRunning.value || !!errorText.value
  return !!resultText.value || !!errorText.value || isRunning.value || genericFields.value.length > 0 || summary.value.length >= 75
})

async function loadDiff() {
  const sid = store.sessionId
  if (!sid || diffLoaded.value || diffLoading.value) return
  diffLoading.value = true
  try {
    const r = await api.diff(sid, t.value.callId)
    diffs.value = r.diff || ''
    diffLoaded.value = true
  } catch { /* diff 不可用时保留本地预览 */ }
  finally { diffLoading.value = false }
}

async function toggle() {
  if (!canExpand.value) return
  open.value = !open.value
  if (open.value && isDiffTool.value && !diffLoaded.value) loadDiff()
}

async function loadFullBlob() {
  if (!blobRef.value || blobLoading.value) return
  blobLoading.value = true
  try {
    const r = await api.blob(blobRef.value)
    loadedBlob.value = r.content ?? ''
  } catch (e: any) { toast('读取完整结果失败：' + e.message, true) }
  finally { blobLoading.value = false }
}

async function copyText(text: string) {
  if (!text) return
  if (await copyTextSafe(text)) {
    copied.value = true
    setTimeout(() => { copied.value = false }, 1500)
  } else toast('复制失败', true)
}

const copyContent = computed(() => {
  if (isBash.value) return command.value
  const nonMeta = diffRows.value.filter(r => r.type !== 'meta')
  if (nonMeta.length) return nonMeta.map(r => (r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' ') + r.text).join('\n')
  return resultText.value || JSON.stringify(argv.value, null, 2)
})

const questionItems = computed<any[]>(() => (isAskQuestion.value && Array.isArray(argv.value.questions)) ? argv.value.questions : [])

const statusLabel = computed(() => {
  if (status.value === 'error') return t.value.finished?.payload?.outcome === 'indeterminate' ? '结果待确认' : '失败'
  if (status.value === 'cancelled') return '已中止'
  return ''
})
</script>

<template>
  <div class="tool-line" :class="{ open, expandable: canExpand, err: status === 'error' }">
    <div class="tl-head" :class="{ clickable: canExpand }" role="button" :tabindex="canExpand ? 0 : -1"
         :aria-expanded="canExpand ? open : undefined"
         @click="toggle" @keydown.enter.prevent="toggle" @keydown.space.prevent="toggle">
      <span class="tl-ic" aria-hidden="true"><Icon :name="toolIcon(name)" :size="18" /></span>
      <span class="tl-main">
        <span class="tl-lead">
          <span class="tl-name">{{ toolLabel(name) }}</span>

          <template v-if="isBash">
            <span v-if="command && !open" class="tl-mono">{{ oneLine(command, 90) }}</span>
          </template>
          <template v-else-if="isTodo">
            <span class="tl-dim">{{ argSummary('TodoWrite', argv) }}</span>
          </template>
          <template v-else-if="isPresentPlan || isAskQuestion">
            <span class="tl-dim" :title="argSummary(name, argv)">{{ argSummary(name, argv) }}</span>
          </template>
          <template v-else-if="(isRead || isDiffTool) && fileName">
            <span class="tl-file" :title="filePath">{{ fileName }}</span>
            <span v-if="range && !open" class="tl-faint">{{ range }}</span>
          </template>
          <template v-else>
            <span v-if="summary || filePath" class="tl-dim" :title="summary || filePath">{{ summary || filePath }}</span>
          </template>

          <span v-if="isTodo && todoChip" class="tl-faint">{{ todoChip.text }}</span>
          <template v-else-if="!open || (!isDiffTool && !isTodo)">
            <span v-for="(c, ci) in chips" :key="ci" :class="c.tone === 'add' ? 'tl-add' : c.tone === 'del' ? 'tl-del' : 'tl-faint'">{{ c.text }}</span>
          </template>

          <button v-if="canExpand" class="tl-car" type="button" :aria-label="open ? '收起' : '展开'" @click.stop="toggle">
            <Icon class="tl-car-ic" name="chevron-right" size="sm" />
          </button>
        </span>

        <span class="tl-tail">
          <span v-if="!isRunning && durationMs != null" class="tl-chip mono">{{ fmtDur(durationMs) }}</span>
          <span v-if="statusLabel" class="tl-state-label" :class="{ err: status === 'error' }">{{ statusLabel }}</span>
          <span v-if="status !== 'ok'" class="tl-status" :class="status">
            <StatusDot v-if="status === 'running'" status="running" />
            <Icon v-else name="close" size="sm" />
          </span>
        </span>
      </span>
    </div>

    <div v-if="canExpand" class="tl-body" :class="{ open }" :inert="!open">
      <div class="tl-body-inner">
        <div class="tl-body-content">
          <!-- Bash：命令井 + 输出井 + 可选文件变更 diff -->
          <div v-if="isBash" class="bash-boxes">
            <div v-if="command" class="tp flush compact">
              <div class="tp-head">
                <span class="tp-titles"><span class="tp-title">Bash</span></span>
                <button class="icon-btn xs" type="button" title="复制命令" @click.stop="copyText(command)">
                  <Icon :name="copied ? 'check' : 'copy'" size="sm" />
                </button>
              </div>
              <pre class="op bash-cmd">{{ command }}</pre>
            </div>
            <div v-if="resultText || isRunning || errorText" class="tp">
              <pre v-if="resultText" class="op">{{ resultText }}</pre>
              <div v-else-if="isRunning" class="op-empty">等待输出…</div>
              <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
            </div>
            <div class="bash-diff-wrap">
              <button class="lnk bash-diff-btn" type="button" :aria-expanded="bashDiffOpen" @click.stop="toggleBashDiff">
                {{ bashDiffOpen ? '收起文件变更' : '查看文件变更' }}
              </button>
              <span v-if="bashDiffStats && (bashDiffStats.added || bashDiffStats.removed)" class="bash-diff-stats">
                <span class="tl-add">+{{ bashDiffStats.added }}</span>
                <span class="tl-del">−{{ bashDiffStats.removed }}</span>
              </span>
            </div>
            <div v-if="bashDiffOpen" class="tp flush bash-diff-box">
              <div v-if="bashDiffRows.length" class="diff-view">
                <div v-for="(r, i) in bashDiffRows" :key="i" class="diff-row" :class="[{ 'row-add': r.type === 'add', 'row-del': r.type === 'del', 'row-hunk': r.type === 'hunk' }, r.type === 'meta' ? 'row-meta' : '']">
                  <span class="diff-sign">{{ r.type === 'meta' ? '' : r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' ' }}</span>
                  <span class="diff-text" :class="{ 'meta-file-text': r.type === 'meta' }">{{ r.type === 'meta' ? r.text.replace(/^diff --git /, '') : r.text }}</span>
                </div>
              </div>
              <div v-else class="diff-empty">本次命令没有可展示的工作区文件变更</div>
            </div>
          </div>

          <!-- present_plan：呈递的计划正文 -->
          <div v-else-if="isPresentPlan" class="tp plan-well">
            <Markdown :text="String(argv.plan ?? '')" />
            <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
            <pre v-else-if="resultText" class="op">{{ resultText }}</pre>
          </div>

          <!-- ask_user_question：问题与选项清单 -->
          <div v-else-if="isAskQuestion" class="tp ask-well">
            <div v-for="(q, qi) in questionItems" :key="qi" class="ask-q">
              <div class="ask-q-title">{{ q.question }}</div>
              <div class="ask-q-opts">
                <span v-for="o in (q.options || [])" :key="o.label" class="tag">{{ o.label }}</span>
              </div>
            </div>
            <pre v-if="resultText" class="op">{{ resultText }}</pre>
            <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
          </div>

          <!-- TodoWrite：直接渲染清单 -->
          <div v-else-if="isTodo">
            <div v-if="todosList.length" class="todo-list">
              <div v-for="(td, i) in todosList" :key="i" class="todo-row" :class="`s-${td.status}`">
                <span class="todo-glyph">
                  <Spinner v-if="td.status === 'in_progress'" size="xs" />
                  <Icon v-else-if="td.status === 'completed'" name="circle-check-filled" size="md" />
                  <Icon v-else name="circle-empty" size="md" />
                </span>
                <span class="todo-title">{{ td.content || td.activeForm || td.title }}</span>
              </div>
            </div>
            <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
            <pre v-else-if="!todosList.length && resultText" class="op">{{ resultText }}</pre>
          </div>

          <!-- 文件变更：路径 + 统计 + diff -->
          <div v-else-if="isDiffTool" class="tp flush">
            <div v-if="filePath || diffRows.length || diffLoaded" class="tp-head">
              <span class="tp-titles">
                <span v-if="filePath" class="tp-meta path-full" :title="filePath">{{ filePath }}</span>
                <span class="stats-inline">
                  <span v-if="stats?.added" class="tl-add">+{{ stats.added }}</span>
                  <span v-if="stats?.removed" class="tl-del">−{{ stats.removed }}</span>
                </span>
              </span>
              <button v-if="copyContent" class="icon-btn xs" type="button" title="复制" @click.stop="copyText(copyContent)">
                <Icon :name="copied ? 'check' : 'copy'" size="sm" />
              </button>
            </div>
            <div v-if="diffRows.length" class="diff-view">
              <div v-for="(r, i) in diffRows" :key="i" class="diff-row" :class="[{ 'row-add': r.type === 'add', 'row-del': r.type === 'del', 'row-hunk': r.type === 'hunk' }, r.type === 'meta' ? 'row-meta' : '']">
                <span class="diff-sign">{{ r.type === 'meta' ? '' : r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' ' }}</span>
                <span class="diff-text" :class="{ 'meta-file-text': r.type === 'meta' }">{{ r.text }}</span>
              </div>
            </div>
            <div v-else-if="diffLoading" class="diff-empty">正在加载变更…</div>
            <div v-else-if="name === 'Move' || name === 'Delete'">
              <pre v-if="resultText" class="op">{{ resultText }}</pre>
            </div>
            <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
          </div>

          <!-- Read：图片或行号代码井 -->
          <div v-else-if="isRead" class="tp" :class="{ 'tp-media': image }">
            <template v-if="image">
              <img class="tool-img" :src="blobImageSrc(image)" :alt="image.path || '图片'" loading="lazy" />
              <div class="tool-img-meta">{{ resultText }}</div>
            </template>
            <template v-else-if="resultText">
              <div class="read-well" :style="{ '--gutter-ch': String(Math.max(3, String(maxLineNo).length + 1) + 'ch') }">
                <div v-for="(r, i) in readRows" :key="i" class="hl-row" :class="{ 'hl-note': r.no == null }">
                  <span v-if="r.no != null" class="hl-gutter">{{ r.no }}</span>
                  <span class="hl-text">{{ r.text }}</span>
                </div>
              </div>
            </template>
            <div v-else-if="isRunning" class="op-empty">正在读取…</div>
            <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
          </div>

          <!-- 通用工具：参数摘要字段 + 输出 -->
          <div v-else class="tp">
            <dl v-if="genericFields.length" class="gt-fields">
              <template v-for="f in genericFields" :key="f.k">
                <dt>{{ f.k }}</dt><dd>{{ f.v }}</dd>
              </template>
            </dl>
            <div v-if="summary.length >= 70" class="gt-fullarg">{{ summary }}</div>
            <pre v-if="resultText" class="op">{{ resultText }}</pre>
            <div v-else-if="isRunning" class="op-empty">正在执行…</div>
            <div v-else-if="!errorText" class="op-empty">无输出</div>
            <pre v-if="errorText" class="op op-err">{{ errorText }}</pre>
          </div>

          <div v-if="(blobRef && loadedBlob == null) || (!isBash && !isDiffTool && !isRead && !isTodo && Object.keys(argv).length > 0)" class="tool-extra">
            <button v-if="blobRef && loadedBlob == null" class="lnk" type="button" @click.stop="loadFullBlob">
              {{ blobLoading ? '加载中…' : '加载完整结果' }}
            </button>
            <button v-if="!isBash && !isDiffTool && !isRead && !isTodo && Object.keys(argv).length" class="lnk muted" type="button" @click.stop="showArgs = !showArgs">
              {{ showArgs ? '收起参数' : '完整参数' }}
            </button>
          </div>
          <pre v-if="showArgs" class="op args-pre">{{ JSON.stringify(argv, null, 2) }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tool-line { --tl-gutter: 20px; --tl-gap: var(--space-2); --tl-indent: calc(var(--tl-gutter) + var(--tl-gap)); width: 100%; min-width: 0; }
.tl-head {
  display: flex; align-items: center; gap: var(--tl-gap); width: 100%; min-height: var(--tl-gutter);
  color: var(--color-text-muted); font-family: var(--font-ui); font-size: var(--text-base);
  line-height: var(--tl-gutter); text-align: left; border-radius: var(--radius-sm);
  transition: color var(--duration-base) var(--ease-out);
}
.tl-head.clickable { cursor: pointer; user-select: none; }
.tl-head.clickable:hover { color: var(--color-text); }
.tl-head:focus-visible { outline: none; box-shadow: var(--p-focus-ring); }
.tl-ic { display: inline-flex; align-items: center; justify-content: center; flex: none; width: var(--tl-gutter); height: var(--tl-gutter); color: var(--color-text-faint); }

.tl-main { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: var(--tl-gap); }
.tl-lead { display: flex; align-items: center; gap: var(--tl-gap); min-width: 0; flex: 0 1 auto; overflow: hidden; }
.tl-tail { display: flex; align-items: center; gap: var(--space-2); flex: none; margin-left: auto; }

.tl-name { font-weight: var(--weight-regular); color: var(--color-text-muted); flex: none; white-space: nowrap; }
.tl-head:hover .tl-name { color: var(--color-text); }
.tl-dim { color: var(--color-text-muted); min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tl-faint { color: var(--color-text-faint); min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); }
.tl-mono { font-family: var(--font-mono); font-size: var(--code-font-size); color: var(--color-text-muted); min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tl-file { color: var(--color-text-muted); font-weight: var(--weight-regular); flex: 0 1 auto; min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tl-head:hover .tl-file { color: var(--color-text); }
.tl-add { color: var(--color-diff-add-fg); flex: none; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.tl-del { color: var(--color-diff-del-fg); flex: none; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }

.tl-car {
  display: inline-flex; align-items: center; justify-content: center;
  width: 14px; height: 14px; padding: 0; border: none; border-radius: var(--radius-sm);
  background: transparent; color: var(--color-text-faint); cursor: pointer; flex: none;
}
.tl-car:hover { color: var(--color-text); }
.tl-car-ic { width: 12px; height: 12px; transition: transform var(--duration-base) var(--ease-out); }
.tool-line.open .tl-car-ic { transform: rotate(90deg); }

.tl-chip { color: var(--color-text-faint); font-size: var(--text-xs); flex: none; white-space: nowrap; }
.tl-state-label { color: var(--color-text-faint); font-size: var(--text-xs); flex: none; }
.tl-state-label.err { color: var(--color-danger); }
.tl-status { display: inline-flex; align-items: center; flex: none; width: 14px; height: 14px; justify-content: center; }
.tl-status.error { color: var(--color-danger); }
.tl-status.cancelled { color: var(--color-text-faint); }

.tl-body { display: grid; grid-template-rows: minmax(0, 0fr); overflow: hidden; transition: grid-template-rows var(--duration-base) var(--ease-out); }
.tl-body.open { grid-template-rows: minmax(0, 1fr); }
.tl-body-inner { position: relative; min-height: 0; overflow: hidden; padding-left: var(--tl-indent); }
.tl-body-inner::before {
  content: ''; position: absolute; top: 0; bottom: 0; left: calc((var(--tl-gutter) - var(--p-hairline)) / 2); width: var(--p-hairline);
  background-image: repeating-linear-gradient(to bottom, var(--color-line) 0 2px, transparent 2px 4px);
}
.tl-body-content { padding-top: 6px; padding-bottom: var(--space-1); display: flex; flex-direction: column; gap: var(--space-2); }

.bash-boxes { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; }
.bash-cmd { padding: 0 var(--space-3) var(--space-2); max-height: calc(8 * 1.6em); color: var(--color-text); }
.bash-diff-wrap { display: flex; align-items: center; gap: var(--space-3); }
.bash-diff-btn { font-size: var(--text-xs); }
.bash-diff-stats { display: inline-flex; gap: var(--space-1-5); font-family: var(--font-mono); font-size: var(--text-xs); }
.row-meta { background: var(--color-surface-sunken); border-top: var(--p-hairline) solid var(--color-subtle); }
.meta-file-text { font-weight: var(--weight-medium); color: var(--color-text-muted); font-size: var(--text-2xs); }
.plan-well { gap: var(--space-2); font-size: var(--content-font-size); }
.ask-well { gap: var(--space-2); }
.ask-q { display: flex; flex-direction: column; gap: var(--space-1-5); }
.ask-q-title { font-size: var(--text-sm); color: var(--color-text); font-weight: var(--weight-medium); }
.ask-q-opts { display: flex; flex-wrap: wrap; gap: var(--space-1); }

.tp-body, .tp > .op { min-width: 0; }

.todo-list { display: flex; flex-direction: column; gap: var(--space-1-5); padding: 2px 0; }
.todo-row { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); line-height: 20px; color: var(--color-text); }
.todo-glyph { width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; flex: none; color: var(--color-fill-4); }
.todo-row.s-in_progress .todo-glyph { color: var(--color-accent); }
.todo-row.s-in_progress .todo-title { font-weight: var(--weight-medium); }
.todo-row.s-completed .todo-title { color: var(--color-text-quaternary); }
.todo-row.s-completed .todo-glyph { color: var(--color-fill-3); }

.path-full { font-family: var(--font-mono); font-size: var(--text-xs); color: var(--color-text-muted); direction: rtl; text-align: left; }
.stats-inline { display: inline-flex; gap: var(--space-1-5); font-family: var(--font-mono); font-size: var(--text-xs); flex: none; }
.stats-inline .tl-add { color: var(--color-diff-add-fg); }
.stats-inline .tl-del { color: var(--color-diff-del-fg); }

.tp-media { padding: var(--space-2); }
.tool-img { max-width: 100%; max-height: 380px; border-radius: var(--radius-sm); display: block; object-fit: contain; background: var(--color-well); }
.tool-img-meta { margin-top: 6px; color: var(--color-text-faint); font-size: var(--text-xs); }

.read-well { max-height: 340px; overflow: auto; overscroll-behavior: contain; font-family: var(--font-mono); font-size: var(--code-font-size); line-height: 1.6; }
.hl-row { display: flex; align-items: flex-start; min-width: max-content; width: 100%; }
.hl-gutter {
  flex: none; min-width: var(--gutter-ch, 4ch); padding: 0 var(--space-2); text-align: right;
  color: var(--color-text-faint); user-select: none; border-right: var(--p-hairline) solid var(--color-subtle);
  font-variant-numeric: tabular-nums;
}
.hl-text { flex: 1; padding: 0 var(--space-2); white-space: pre-wrap; word-break: break-word; color: var(--color-text); font-feature-settings: "liga" 0, "calt" 0; }
.hl-note .hl-text { color: var(--color-text-faint); font-style: italic; padding-left: var(--space-2); }

.gt-fields { display: grid; grid-template-columns: fit-content(32%) minmax(0, 1fr); gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-xs); line-height: 1.55; }
.gt-fields dt { color: var(--color-text-faint); user-select: none; font-family: var(--font-mono); }
.gt-fields dd { margin: 0; color: var(--color-text-muted); overflow-wrap: anywhere; }
.gt-fullarg { color: var(--color-text-muted); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.tool-extra { display: flex; align-items: center; gap: var(--space-3); padding: 0 2px; }
.args-pre { background: var(--color-fill-1); border-radius: var(--radius-md); padding: var(--space-2) var(--space-3); }

@media (max-width: 640px) {
  .tl-chip { display: none; }
}
</style>
