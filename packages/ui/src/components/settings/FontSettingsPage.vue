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
const sampleText = computed(() => target.value === 'mono'
  ? 'assert_eq!("carved", "etched") /* Carve it in stone! 把字刻在石头上！*/'
  : '把字刻在石头上！Carve it in stone! 6789102423')

const importedFonts = ref<string[]>([])
const importLoading = ref(false)
const importStateText = ref('')

async function runAutoImport() {
  try {
    const r = await autoImportLocalFonts()
    if (r.families.length) importedFonts.value = mergeSorted(importedFonts.value, r.families)
  } catch { /* 静默失败 */ }
}

function mergeSorted(a: string[], b: string[]): string[] {
  const s = new Set([...a, ...b])
  return [...s].sort((x, y) => x.localeCompare(y))
}

onMounted(runAutoImport)

async function onImportFull() {
  if (importLoading.value) return
  importLoading.value = true
  importStateText.value = ''
  try {
    const r = await requestFullLocalFonts()
    importedFonts.value = mergeSorted(importedFonts.value, r.families)
    if (r.viaApi) toast(`已导入 ${r.families.length} 个字体`)
    else if (r.state === 'denied') importStateText.value = '未授权字体读取'
    else if (r.state === 'unsupported') importStateText.value = '仅显示探测可用字体'
  } finally { importLoading.value = false }
}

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
  <div class="font-page" data-testid="font-settings-page">
    <div class="fp-top-row">
      <span class="fp-label">应用范围</span>
      <SegmentedControl :model-value="target" :options="TARGET_OPTS" size="sm" @update:model-value="changeTarget" />
    </div>

    <div class="fp-preview-card">
      <div class="fp-preview-bar">
        <Icon name="folder" size="xs" /><span>{{ target === 'mono' ? 'main.ts' : 'aganto' }}</span>
      </div>
      <div class="fp-preview" :style="{ fontFamily: previewStack }">{{ sampleText }}</div>
    </div>

    <div class="fp-modes">
      <button type="button" class="fp-mode-default" :class="{ on: mode === 'default' }" data-testid="font-mode-default" @click="setFontMode(target, 'default')">
        <span class="fp-radio" aria-hidden="true"></span><span>默认字体</span>
      </button>

      <div class="fp-mode-card" :class="{ on: mode === 'custom' }">
        <div class="fp-mode-head">
          <button
            type="button" class="fp-mode-pick" :aria-pressed="mode === 'custom'"
            data-testid="font-mode-custom" @click="setFontMode(target, 'custom')"
          >
            <span class="fp-radio" aria-hidden="true"></span><span class="fp-mode-title">自定义</span>
          </button>
          <span class="sp"></span>
          <button v-if="mode === 'custom' && families.length" class="lnk fp-clear" type="button" data-testid="clear-fonts" @click="setFontFamilies(target, [])">清空</button>
          <span v-if="mode === 'custom'" class="fp-count">{{ families.length }}</span>
        </div>

        <div v-if="mode === 'custom'" class="fp-custom-body">
          <div class="fp-chips" data-testid="font-family-list">
            <div
              v-for="(f, i) in families" :key="f" class="fp-chip" :class="{ dragging: dragIndex === i }"
              draggable="true" @dragstart="dragIndex = i" @dragend="dragIndex = null"
              @dragover.prevent @drop.prevent="onDrop(i)"
            >
              <span class="fp-grip" aria-hidden="true"></span>
              <span class="fp-idx">{{ i + 1 }}</span>
              <span class="fp-name" :style="{ fontFamily: quoteFontFamily(f) }" :title="f">{{ f }}</span>
              <span class="fp-tag">{{ importedFonts.includes(f) ? '本机' : (COMMON_FONT_CANDIDATES.includes(f) ? '预设' : '手动') }}</span>
              <button class="fp-chip-btn" type="button" title="前移" :disabled="i === 0" :data-font-move-up="f" @click="setFontFamilies(target, moveFamilyInList(families, i, -1))"><Icon name="arrow-left" size="xs" /></button>
              <button class="fp-chip-btn" type="button" title="后移" :disabled="i === families.length - 1" :data-font-move-down="f" @click="setFontFamilies(target, moveFamilyInList(families, i, 1))"><Icon name="arrow-right" size="xs" /></button>
              <button class="fp-chip-btn danger" type="button" title="移除" :data-font-remove="f" @click="setFontFamilies(target, removeFamilyFromList(families, i))"><Icon name="close" size="xs" /></button>
            </div>
          </div>

          <div ref="comboRef" class="fp-combo" @focusout="onFocusOut">
            <div class="fp-input-wrap">
              <input
                type="text" v-model="draftText" class="fp-input" data-testid="font-add-input"
                placeholder="字体名称" role="combobox" :aria-expanded="comboOpen" aria-autocomplete="list"
                @focus="comboOpen = true; activeIdx = -1" @input="comboOpen = true; activeIdx = -1" @keydown="onKeydown"
              />
              <button class="btn sm outline" type="button" :disabled="!draftText.trim()" @click="addOne(draftText)">添加</button>
              <button class="btn sm sec" type="button" :disabled="importLoading" title="读取本机字体列表" data-testid="import-local-fonts-btn" @click="onImportFull">
                <Icon name="refresh" size="xs" />{{ importLoading ? '读取中' : '本机字体' }}
              </button>
            </div>
            <p v-if="importStateText" class="fp-status">{{ importStateText }}</p>
            <div v-if="comboOpen && candidateRows.length" class="fp-menu" role="listbox">
              <button
                v-for="(c, i) in candidateRows" :key="c.family + (c.custom ? ':custom' : '')" type="button" role="option"
                class="fp-option" :class="{ active: i === activeIdx }" :aria-selected="i === activeIdx"
                :data-font-option="c.family" @mousedown.prevent="addOne(c.family)" @mouseenter="activeIdx = i"
              >
                <span class="fp-opt-name" :style="{ fontFamily: quoteFontFamily(c.family) }">{{ c.family }}</span>
                <span v-if="!c.custom && importedFonts.includes(c.family)" class="fp-tag">本机</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.font-page { display: flex; flex-direction: column; gap: 14px; }
.fp-top-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.fp-label { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }

.fp-preview-card { border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-surface); overflow: hidden; }
.fp-preview-bar { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-bottom: var(--p-hairline) solid var(--color-line); color: var(--color-text-faint); font-size: var(--text-2xs); }
.fp-preview { padding: 12px 14px; font-size: var(--text-sm); line-height: 1.6; color: var(--color-text); overflow-wrap: anywhere; }

.fp-modes { display: flex; flex-direction: column; gap: 8px; }
.fp-mode-default {
  display: flex; align-items: center; gap: 8px; width: 100%; min-height: 40px; padding: 8px 12px;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg);
  background: var(--color-surface); color: var(--color-text); font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer; text-align: left;
}
.fp-mode-default:hover { background: var(--color-hover); }
.fp-mode-default.on, .fp-mode-card.on { border-color: var(--color-accent); box-shadow: 0 0 0 1px var(--color-accent-bd); }

.fp-mode-card { border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-surface); overflow: visible; }
.fp-mode-head { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 8px 12px; user-select: none; border-radius: var(--radius-lg); font-size: var(--text-xs); color: var(--color-text); }
.fp-mode-pick { display: inline-flex; align-items: center; gap: 8px; padding: 0; border: none; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.fp-clear { font-size: var(--text-2xs); }
.fp-mode-card.on .fp-mode-head { border-radius: var(--radius-lg) var(--radius-lg) 0 0; }
.fp-mode-title { font-weight: var(--weight-medium); }
.fp-count { font-size: var(--text-2xs); color: var(--color-text-faint); font-variant-numeric: tabular-nums; }

.fp-radio { width: 14px; height: 14px; flex: none; border-radius: 50%; border: 1.5px solid var(--color-text-faint); box-sizing: border-box; position: relative; }
.on > .fp-radio, .fp-mode-default.on .fp-radio, .fp-mode-head .fp-radio { border-color: var(--color-accent); }
.fp-mode-default.on .fp-radio::after, .fp-mode-card.on .fp-mode-head .fp-radio::after {
  content: ''; position: absolute; inset: 2px; border-radius: 50%; background: var(--color-accent);
}

.fp-custom-body { display: flex; flex-direction: column; gap: 10px; padding: 0 12px 12px 32px; }
.fp-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.fp-chip {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%; height: 28px; padding: 0 5px 0 7px;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md);
  background: var(--color-bg); font-size: var(--text-xs); cursor: grab;
}
.fp-chip.dragging { opacity: 0.5; }
.fp-grip { width: 7px; height: 11px; flex: none; color: var(--color-text-faint); background-image: radial-gradient(circle, currentColor 1px, transparent 1.2px); background-size: 3.5px 3.5px; }
.fp-idx { color: var(--color-text-faint); font-size: var(--text-2xs); font-variant-numeric: tabular-nums; }
.fp-name { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text); }
.fp-tag { flex: none; font-size: 10px; line-height: 16px; padding: 0 5px; border-radius: var(--radius-sm); background: var(--color-fill-1); color: var(--color-text-muted); }
.fp-chip-btn { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 20px; padding: 0; border: none; border-radius: var(--radius-xs); background: transparent; color: var(--color-text-faint); cursor: pointer; }
.fp-chip-btn:hover:not(:disabled) { background: var(--color-hover); color: var(--color-text); }
.fp-chip-btn.danger:hover { color: var(--color-danger); }
.fp-chip-btn:disabled { opacity: 0.35; cursor: default; }

.fp-combo { position: relative; }
.fp-input-wrap { display: flex; align-items: center; gap: 6px; }
.fp-input { flex: 1; min-width: 0; height: 32px; font-size: var(--text-xs); }
.fp-input-wrap .btn { flex: none; height: 32px; }
.fp-status { margin: -4px 0 0; font-size: var(--text-2xs); color: var(--color-text-muted); }
.fp-menu {
  position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 30;
  max-height: 220px; overflow-y: auto; padding: 4px;
  background: var(--color-menu-bg); border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md);
  box-shadow: var(--shadow-menu);
}
.fp-option { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; padding: 5px 8px; border: none; border-radius: var(--radius-sm); background: transparent; text-align: left; cursor: pointer; }
.fp-option:hover, .fp-option.active { background: var(--color-hover); }
.fp-opt-name { font-size: var(--text-xs); color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

@media (max-width: 600px) {
  .fp-custom-body { padding-left: 12px; }
  .fp-input-wrap { flex-wrap: wrap; }
  .fp-input { flex-basis: 100%; }
}
</style>
