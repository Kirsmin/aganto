<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import Icon from '../Icon.vue'
import SegmentedControl from '../ui/SegmentedControl.vue'
import { toast } from '../../store'
import {
  type FontTarget, fontPrefs, setFontMode, setFontFamilies, buildFontStack, quoteFontFamily,
  addFamilyToList, removeFamilyFromList, moveFamilyInList,
  autoImportLocalFonts, requestFullLocalFonts, fontSearchAliases, TARGET_CSS_VAR,
} from '../../fontPrefs'
import { COMMON_FONT_CANDIDATES } from '../../fontPrefs'

const props = defineProps<{ initialTarget?: FontTarget }>()
const emit = defineEmits<{ back: [] }>()

const target = ref<FontTarget>(props.initialTarget === 'mono' ? 'mono' : 'ui')
const TARGET_OPTS = [
  { value: 'ui', label: '界面与正文' },
  { value: 'mono', label: '代码与等宽' },
]
const MODE_OPTS = [
  { value: 'default', label: '默认字体' },
  { value: 'custom', label: '自定义字体与优先级' },
]

const mode = computed(() => fontPrefs.value[target.value].mode)
const families = computed(() => fontPrefs.value[target.value].families)

function changeTarget(v: string) {
  target.value = v === 'mono' ? 'mono' : 'ui'
  comboOpen.value = false
  draftText.value = ''
}

const previewStack = computed(() => {
  if (mode.value === 'custom' && families.value.length) return buildFontStack(families.value, target.value)
  return `var(${TARGET_CSS_VAR[target.value]})`
})
const stackText = computed(() => buildFontStack(families.value, target.value) || '（默认样式表字体栈）')
const sampleText = computed(() => target.value === 'mono'
  ? 'const answer = 42; // 永和九年，岁在癸丑 { a: [1, 2, 3] }'
  : '敏捷的棕色狐狸跳过懒狗。永和九年，岁在癸丑，暮春之初。AaGg 0123456789')

const importedFonts = ref<string[]>([])
const importLoading = ref(false)
const importStateText = ref('')

async function runAutoImport() {
  try {
    const r = await autoImportLocalFonts()
    if (r.families.length) {
      importedFonts.value = mergeSorted(importedFonts.value, r.families)
      importStateText.value = r.viaApi
        ? `已自动导入 ${r.families.length} 个本机字体（系统完整列表）`
        : (r.families.length ? `已自动检测 ${r.families.length} 个本机可用字体` : '')
    }
  } catch { /* 静默导入失败不打扰用户 */ }
}

function mergeSorted(a: string[], b: string[]): string[] {
  const s = new Set([...a, ...b])
  return [...s].sort((x, y) => x.localeCompare(y))
}

onMounted(runAutoImport)

async function onImportFull() {
  if (importLoading.value) return
  importLoading.value = true
  try {
    const r = await requestFullLocalFonts()
    importedFonts.value = mergeSorted(importedFonts.value, r.families)
    if (r.viaApi) {
      importStateText.value = `已导入 ${r.families.length} 个本机字体（系统完整列表）`
      toast(`已导入 ${r.families.length} 个本机字体`)
    } else if (r.state === 'denied') {
      importStateText.value = `未授予字体读取权限；当前显示 ${importedFonts.value.length} 个探测可用字体，也可直接输入字体名添加`
    } else {
      importStateText.value = `当前浏览器不支持完整字体列表接口，已列出 ${importedFonts.value.length} 个可用字体，可手动输入添加`
    }
  } finally { importLoading.value = false }
}

// ---------- 组合框：搜索 / 候选 / 自由添加 ----------
const draftText = ref('')
const comboOpen = ref(false)
const activeIdx = ref(-1)
const comboRef = ref<HTMLElement | null>(null)

interface Candidate { family: string; custom?: boolean }

const candidateRows = computed<Candidate[]>(() => {
  const q = draftText.value.trim().toLowerCase()
  const selected = new Set(families.value.map((f) => f.toLowerCase()))
  const pool: string[] = []
  const seen = new Set<string>()
  for (const f of [...importedFonts.value, ...COMMON_FONT_CANDIDATES]) {
    const k = f.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    pool.push(f)
  }
  const matches: Candidate[] = []
  for (const family of pool) {
    if (selected.has(family.toLowerCase())) continue
    if (q) {
      const aliasHit = [...fontSearchAliases(family)].some((a) => a.includes(q))
      if (!family.toLowerCase().includes(q) && !aliasHit) continue
    }
    matches.push({ family })
  }
  const rows = matches.slice(0, 60)
  const typed = draftText.value.trim()
  if (typed && !selected.has(typed.toLowerCase())) {
    const exact = pool.some((f) => f.toLowerCase() === typed.toLowerCase())
    if (!exact) rows.push({ family: typed, custom: true })
  }
  return rows
})

function addOne(family: string) {
  const next = addFamilyToList(families.value, family)
  if (next.length !== families.value.length) setFontFamilies(target.value, next)
  draftText.value = ''
  activeIdx.value = -1
  comboOpen.value = true
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (comboOpen.value || draftText.value) {
      e.preventDefault()
      e.stopPropagation()
      comboOpen.value = false
      draftText.value = ''
    }
    return
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    comboOpen.value = true
    if (!candidateRows.value.length) return
    activeIdx.value = activeIdx.value < candidateRows.value.length - 1 ? activeIdx.value + 1 : 0
    return
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    comboOpen.value = true
    if (!candidateRows.value.length) return
    activeIdx.value = activeIdx.value > 0 ? activeIdx.value - 1 : candidateRows.value.length - 1
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    const rows = candidateRows.value
    if (activeIdx.value >= 0 && activeIdx.value < rows.length) addOne(rows[activeIdx.value].family)
    else if (draftText.value.trim()) addOne(draftText.value.trim())
    return
  }
  if (e.key === 'Backspace' && !draftText.value && families.value.length) {
    setFontFamilies(target.value, removeFamilyFromList(families.value, families.value.length - 1))
  }
}

function onFocusOut() {
  setTimeout(() => {
    if (!comboRef.value?.contains(document.activeElement)) comboOpen.value = false
  }, 120)
}

// ---------- 拖拽与按钮调整顺序 ----------
const dragIndex = ref<number | null>(null)
function onDrop(targetIdx: number) {
  const from = dragIndex.value
  dragIndex.value = null
  if (from === null || from === targetIdx || from < 0 || from >= families.value.length) return
  const next = [...families.value]
  const [item] = next.splice(from, 1)
  next.splice(targetIdx, 0, item)
  setFontFamilies(target.value, next)
}
</script>

<template>
  <div class="subpage font-page" data-testid="font-settings-page">
    <div class="sub-head">
      <button class="btn sm sec" type="button" @click="emit('back')"><Icon name="arrow-left" size="sm" />返回设置</button>
      <div class="sub-titles">
        <h3 class="sub-title">字体设置</h3>
        <p class="sub-desc">配置界面/正文与代码字体的字体列表和 fallback（回退）优先级，更改立即生效并保存在当前浏览器。</p>
      </div>
    </div>

    <div class="sec">
      <div class="sg-row">
        <span class="rlabel">应用范围<span class="hint">分别设置界面正文与代码/等宽内容的字体</span></span>
        <SegmentedControl :model-value="target" :options="TARGET_OPTS" size="sm" @update:model-value="changeTarget" />
      </div>
      <div class="sg-row">
        <span class="rlabel">字体模式<span class="hint">默认使用内置字体栈；自定义按下方列表顺序回退</span></span>
        <SegmentedControl :model-value="mode" :options="MODE_OPTS" size="sm" @update:model-value="(v: string) => setFontMode(target, v === 'custom' ? 'custom' : 'default')" />
      </div>
    </div>

    <div class="sec">
      <h4 class="sec-title">效果预览</h4>
      <div class="fp-preview" :style="{ fontFamily: previewStack }">{{ sampleText }}</div>
      <p class="meta-line mono fp-stack">{{ stackText }}</p>
    </div>

    <div class="sec">
      <div class="sec-line">
        <h4 class="sec-title">字体优先级列表（{{ families.length }}）</h4>
        <span class="meta-line">从上到下依次回退；可拖拽或用箭头调整</span>
      </div>

      <div class="fp-list" data-testid="font-family-list">
        <div
          v-for="(f, i) in families" :key="f" class="fp-row" :class="{ dragging: dragIndex === i }"
          draggable="true" @dragstart="dragIndex = i" @dragend="dragIndex = null"
          @dragover.prevent @drop.prevent="onDrop(i)"
        >
          <span class="fp-rank">{{ i + 1 }}</span>
          <div class="fp-info">
            <span class="fp-name" :style="{ fontFamily: quoteFontFamily(f) }">{{ f }}</span>
            <span class="fp-sample" :style="{ fontFamily: quoteFontFamily(f) }">{{ target === 'mono' ? 'AaBb 0123 永和九年' : 'AaGg 永和九年 0123' }}</span>
          </div>
          <button class="icon-btn xs" type="button" title="提高优先级" :disabled="i === 0" :data-font-move-up="f" @click="setFontFamilies(target, moveFamilyInList(families, i, -1))"><Icon name="arrow-up" size="sm" /></button>
          <button class="icon-btn xs" type="button" title="降低优先级" :disabled="i === families.length - 1" :data-font-move-down="f" @click="setFontFamilies(target, moveFamilyInList(families, i, 1))"><Icon name="arrow-down" size="sm" /></button>
          <button class="icon-btn xs danger" type="button" :title="`移除字体 ${f}`" :data-font-remove="f" @click="setFontFamilies(target, removeFamilyFromList(families, i))"><Icon name="close" size="sm" /></button>
        </div>
        <div v-if="!families.length" class="fp-empty">自定义列表为空，请从下方添加字体。</div>
      </div>

      <p class="meta-line">Fallback 说明：浏览器先尝试第 1 个字体，若该字体不包含某个字形（如中文汉字），会自动用后续字体补位；末尾始终附带通用回退（sans-serif / monospace）。常见做法：把英文字体放前面、中文字体放后面。</p>
    </div>

    <div class="sec">
      <div class="sec-line">
        <h4 class="sec-title">添加字体</h4>
        <button class="btn xs sec" type="button" :disabled="importLoading" data-testid="import-local-fonts-btn" @click="onImportFull">
          <Icon name="refresh" size="sm" />{{ importLoading ? '读取中…' : '导入本机字体列表' }}
        </button>
      </div>
      <p v-if="importStateText" class="meta-line">{{ importStateText }}</p>

      <div ref="comboRef" class="fp-combo" @focusout="onFocusOut">
        <div class="fp-input-wrap">
          <input
            type="text" v-model="draftText" class="fp-input" data-testid="font-add-input"
            placeholder="输入或搜索字体名称（从下拉选择或回车直接添加）"
            role="combobox" :aria-expanded="comboOpen" aria-autocomplete="list"
            @focus="comboOpen = true; activeIdx = -1" @input="comboOpen = true; activeIdx = -1" @keydown="onKeydown"
          />
          <button class="btn sm outline" type="button" :disabled="!draftText.trim()" @click="addOne(draftText)">添加</button>
        </div>
        <div v-if="comboOpen && candidateRows.length" class="fp-menu" role="listbox">
          <button
            v-for="(c, i) in candidateRows" :key="c.family + (c.custom ? ':custom' : '')" type="button" role="option"
            class="fp-option" :class="{ active: i === activeIdx }" :aria-selected="i === activeIdx"
            :data-font-option="c.family" @mousedown.prevent="addOne(c.family)" @mouseenter="activeIdx = i"
          >
            <span class="fp-opt-name" :style="{ fontFamily: quoteFontFamily(c.family) }">{{ c.family }}</span>
            <span v-if="c.custom" class="meta-line">手动添加该名称</span>
            <span v-else class="meta-line">{{ importedFonts.includes(c.family) ? '本机字体' : '常见字体' }}</span>
          </button>
        </div>
      </div>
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
.sec-line { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }

.fp-preview { padding: 16px; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--text-lg); line-height: 1.7; overflow-wrap: anywhere; }
.fp-stack { overflow-wrap: anywhere; }

.fp-list { display: flex; flex-direction: column; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md); overflow: hidden; }
.fp-row { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: var(--color-bg); cursor: grab; }
.fp-row + .fp-row { border-top: var(--p-hairline) solid var(--color-line); }
.fp-row.dragging { opacity: 0.5; }
.fp-rank { flex: none; width: 22px; height: 22px; border-radius: var(--radius-full); background: var(--color-fill-1); color: var(--color-text-muted); font-size: var(--text-xs); display: inline-flex; align-items: center; justify-content: center; font-variant-numeric: tabular-nums; }
.fp-info { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 12px; }
.fp-name { font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-sample { font-size: var(--text-xs); color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-empty { padding: 14px; text-align: center; font-size: var(--text-xs); color: var(--color-text-faint); }

.fp-combo { position: relative; }
.fp-input-wrap { display: flex; gap: 8px; }
.fp-input { flex: 1; min-width: 0; height: 34px; font-size: var(--text-sm); }
.fp-menu {
  position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 30;
  max-height: 230px; overflow-y: auto; padding: 4px;
  background: var(--color-bg); border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md);
  box-shadow: var(--shadow-pop, 0 8px 24px rgba(0, 0, 0, 0.14));
}
.fp-option { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; padding: 6px 8px; border: none; border-radius: var(--radius-sm); background: transparent; text-align: left; cursor: pointer; }
.fp-option:hover, .fp-option.active { background: var(--color-hover); }
.fp-opt-name { font-size: var(--text-sm); color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
