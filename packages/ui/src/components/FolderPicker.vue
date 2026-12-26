<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted, useId } from 'vue'
import { api, type BrowseDirEntry } from '../api'
import { isAbsoluteLikePathInput, pathTargetOf, isValidFolderNameClient, joinChildPath } from '../folderPath'
import Icon from './Icon.vue'
import Spinner from './ui/Spinner.vue'

interface FolderOption { name: string; path: string; label: string; isGit?: boolean; alreadyAdded?: boolean }

const props = withDefaults(defineProps<{
  defaultPath?: string
  multiple?: boolean
  searchKind?: 'dir' | 'all'
  primaryLabel?: string
  showFooter?: boolean
}>(), {
  defaultPath: '', multiple: false, searchKind: 'dir', primaryLabel: '', showFooter: true,
})

const emit = defineEmits<{
  select: [paths: string[]]
  cancel: []
  'creating-change': [creating: boolean]
}>()

const listboxId = useId()
const pathInputEl = ref<HTMLInputElement | null>(null)
const newFolderInputEl = ref<HTMLInputElement | null>(null)

const loading = ref(false)
const errorMsg = ref('')
const currentPath = ref('')
const parentPath = ref<string | null>(null)
const entries = ref<BrowseDirEntry[]>([])
const homePath = ref('')
const recentRoots = ref<string[]>([])

const pathInput = ref('')
const pathEditing = ref(false)
const activeIdx = ref(-1)

const searching = ref(false)
const searchResults = ref<FolderOption[]>([])
const searchPartial = ref(false)

const creating = ref(false)
const newFolderName = ref('')
const createErr = ref('')
const creatingBusy = ref(false)
watch(creating, (v) => emit('creating-change', v))

const selectedPaths = ref<string[]>([])
const isSearchMode = computed(() => pathEditing.value && pathInput.value.trim().length > 0 && !isAbsoluteLikePathInput(pathInput.value))

const visibleEntries = computed<FolderOption[]>(() => {
  if (isSearchMode.value) return searchResults.value
  const target = pathTargetOf(pathInput.value, currentPath.value)
  const prefix = pathEditing.value && target ? target.prefix.toLowerCase() : ''
  return entries.value
    .filter((e) => !prefix || e.name.toLowerCase().startsWith(prefix))
    .map((e) => ({ name: e.name, path: e.path, label: e.name, isGit: e.isGit, alreadyAdded: e.alreadyAdded }))
})

const canSubmit = computed(() =>
  !!currentPath.value && !loading.value && !creating.value && !creatingBusy.value,
)

const primaryText = computed(() => {
  if (props.primaryLabel) return props.primaryLabel
  if (props.multiple && selectedPaths.value.length) return `添加所选目录（${selectedPaths.value.length}）`
  return props.multiple ? '添加当前文件夹' : '选择此文件夹'
})

const activeOptionId = computed(() =>
  activeIdx.value >= 0 ? `${listboxId}-${activeIdx.value}` : undefined,
)

let navToken = 0
let navController: AbortController | null = null
let pathTimer: ReturnType<typeof setTimeout> | null = null
let searchTimer: ReturnType<typeof setTimeout> | null = null
let searchToken = 0
let searchController: AbortController | null = null
let disposed = false

function clearTimers() {
  if (pathTimer) { clearTimeout(pathTimer); pathTimer = null }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null }
}

function resetSearch() {
  searchToken++
  searchController?.abort()
  searchController = null
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null }
  searching.value = false
  searchResults.value = []
  searchPartial.value = false
}

async function runSearch(query: string) {
  const root = currentPath.value
  const q = query.trim()
  if (!root || !q || isSearchMode.value === false) return
  const seq = ++searchToken
  searchController?.abort()
  const ctrl = new AbortController()
  searchController = ctrl
  searching.value = true
  try {
    const r = await api.fsSuggest({ root, q, kind: props.searchKind, limit: 60 }, ctrl.signal)
    if (disposed || seq !== searchToken || !isSearchMode.value) return
    const items = (r?.items || []).filter((i) => props.searchKind !== 'dir' || i.kind === 'directory')
    searchResults.value = items.map((i) => ({ name: i.name, path: i.absPath, label: i.path }))
    searchPartial.value = !!r?.partial
  } catch (e: any) {
    if (seq === searchToken && e?.name !== 'AbortError') searchResults.value = []
  } finally {
    if (seq === searchToken) searching.value = false
  }
}

async function navigate(target?: string, opts: { keepDraft?: boolean } = {}): Promise<boolean> {
  const seq = ++navToken
  navController?.abort()
  const ctrl = new AbortController()
  navController = ctrl
  clearTimers()
  resetSearch()
  if (!opts.keepDraft) { pathEditing.value = false; activeIdx.value = -1 }
  loading.value = true
  errorMsg.value = ''
  try {
    const r = await api.fsBrowse(target, ctrl.signal)
    if (disposed || seq !== navToken) return false
    currentPath.value = r.path
    parentPath.value = r.parent ?? null
    entries.value = r.entries || []
    if (r.home) homePath.value = r.home
    if (!opts.keepDraft) pathInput.value = r.path
    creating.value = false
    createErr.value = ''
    newFolderName.value = ''
    return true
  } catch (e: any) {
    if (disposed || seq !== navToken || e?.name === 'AbortError') return false
    errorMsg.value = e?.message || '目录加载失败'
    if (!opts.keepDraft && currentPath.value) pathInput.value = currentPath.value
    return false
  } finally {
    if (seq === navToken) loading.value = false
  }
}

watch(pathInput, () => {
  if (!pathEditing.value) return
  activeIdx.value = -1
  if (pathTimer) { clearTimeout(pathTimer); pathTimer = null }
  resetSearch()
  const trimmed = pathInput.value.trim()
  if (!trimmed) return
  if (isAbsoluteLikePathInput(trimmed)) {
    const target = pathTargetOf(trimmed, currentPath.value)
    if (target && target.directory !== currentPath.value) {
      pathTimer = setTimeout(() => { pathTimer = null; void navigate(target.directory, { keepDraft: true }) }, 160)
    }
  } else {
    const q = trimmed
    searchTimer = setTimeout(() => { searchTimer = null; void runSearch(q) }, 200)
  }
})

watch(visibleEntries, (list) => {
  if (activeIdx.value >= list.length) activeIdx.value = list.length ? list.length - 1 : -1
})

function isIme(e: KeyboardEvent): boolean { return e.isComposing || (e as any).keyCode === 229 }

function onPathFocus(e: FocusEvent) {
  pathEditing.value = true
  ;(e.target as HTMLInputElement).select()
}

function onPathKeydown(e: KeyboardEvent) {
  if (isIme(e) || creating.value) return
  const n = visibleEntries.value.length
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!n) return
    e.preventDefault()
    pathEditing.value = true
    const d = e.key === 'ArrowDown' ? 1 : -1
    activeIdx.value = activeIdx.value < 0 ? (d > 0 ? 0 : n - 1) : (activeIdx.value + d + n) % n
    nextTick(() => document.getElementById(`${listboxId}-${activeIdx.value}`)?.scrollIntoView({ block: 'nearest' }))
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    e.stopPropagation()
    if (activeIdx.value >= 0 && visibleEntries.value[activeIdx.value]) {
      void openEntry(visibleEntries.value[activeIdx.value])
      return
    }
    const trimmed = pathInput.value.trim()
    if (trimmed && isAbsoluteLikePathInput(trimmed)) void navigate(trimmed)
  }
}

async function openEntry(entry: FolderOption) {
  if (loading.value || creatingBusy.value) return
  await navigate(entry.path)
}

function goUp() {
  if (parentPath.value && !loading.value && !creatingBusy.value) void navigate(parentPath.value)
}

function goQuick(dir: string) {
  if (!dir || loading.value || creatingBusy.value) return
  void navigate(dir)
}

function toggleSelect(path: string) {
  const i = selectedPaths.value.indexOf(path)
  if (i >= 0) selectedPaths.value.splice(i, 1)
  else selectedPaths.value.push(path)
}

function toggleCreate() {
  if (!currentPath.value || loading.value) return
  creating.value = !creating.value
  createErr.value = ''
  newFolderName.value = ''
  if (creating.value) nextTick(() => newFolderInputEl.value?.focus())
}

async function submitCreate() {
  if (creatingBusy.value || !creating.value) return
  const name = newFolderName.value.trim()
  if (!isValidFolderNameClient(name)) { createErr.value = '文件夹名称无效' ; newFolderInputEl.value?.focus(); return }
  const parent = currentPath.value
  const dest = joinChildPath(parent, name)
  creatingBusy.value = true
  createErr.value = ''
  try {
    const r = await api.fsMkdir(dest)
    const target = r?.path || dest
    const entered = await navigate(target, { keepDraft: false })
    if (!entered) {
      creating.value = false
      await navigate(parent)
    }
  } catch (e: any) {
    createErr.value = e?.message || '创建文件夹失败'
    newFolderInputEl.value?.focus()
  } finally {
    creatingBusy.value = false
  }
}

function onCreateKeydown(e: KeyboardEvent) {
  if (isIme(e)) return
  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void submitCreate() }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); creating.value = false; createErr.value = '' }
}

function onListKeydown(e: KeyboardEvent) {
  if (isIme(e)) return
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return
  const n = visibleEntries.value.length
  if (!n) return
  if (e.key === 'Enter') {
    e.preventDefault()
    const cur = visibleEntries.value[activeIdx.value] || visibleEntries.value[0]
    if (cur) void openEntry(cur)
    return
  }
  e.preventDefault()
  const d = e.key === 'ArrowDown' ? 1 : -1
  activeIdx.value = activeIdx.value < 0 ? (d > 0 ? 0 : n - 1) : (activeIdx.value + d + n) % n
  nextTick(() => document.getElementById(`${listboxId}-${activeIdx.value}`)?.scrollIntoView({ block: 'nearest' }))
}

function submitPick() {
  if (!canSubmit.value) return
  const paths = props.multiple && selectedPaths.value.length ? [...selectedPaths.value] : [currentPath.value]
  emit('select', paths)
}

async function loadInitial() {
  try {
    const h = await api.fsHome()
    homePath.value = h?.home || ''
    recentRoots.value = h?.recentRoots || []
  } catch { /* 最近目录可选 */ }
  const initial = props.defaultPath?.trim() || homePath.value || undefined
  const ok = await navigate(initial)
  if (!ok && initial !== homePath.value) await navigate(homePath.value || undefined)
  nextTick(() => pathInputEl.value?.focus())
}

onMounted(loadInitial)
onUnmounted(() => {
  disposed = true
  navToken++; searchToken++
  clearTimers()
  navController?.abort()
  searchController?.abort()
})

defineExpose({ currentPath, selectedPaths, loading, navigate, submitPick, canSubmit })
</script>

<template>
  <div class="fp" @click.stop>
    <div class="fp-pathbar">
      <button class="icon-btn" type="button" title="上一级" :disabled="!parentPath || loading || creating" @click="goUp">
        <Icon name="arrow-up" size="sm" />
      </button>
      <div class="fp-input-wrap">
        <input
          ref="pathInputEl"
          v-model="pathInput"
          type="text"
          class="fp-path-input mono"
          placeholder="输入完整路径，或直接输入目录名搜索"
          aria-label="目录路径或搜索"
          role="combobox"
          aria-autocomplete="list"
          :aria-controls="listboxId"
          :aria-expanded="pathEditing"
          :aria-activedescendant="activeOptionId"
          autocomplete="off"
          spellcheck="false"
          :disabled="creating || creatingBusy"
          @focus="onPathFocus"
          @keydown="onPathKeydown"
        />
      </div>
      <Spinner v-if="searching" size="sm" />
      <button class="btn sm outline fp-new-btn" type="button" :disabled="loading || !currentPath || creatingBusy" :aria-expanded="creating" @click="toggleCreate">
        <Icon name="folder-plus" size="sm" /><span>新建文件夹</span>
      </button>
    </div>

    <div v-if="recentRoots.length || homePath" class="fp-quick" @click.stop>
      <button v-if="homePath" type="button" class="fp-chip" title="主目录" @click="goQuick(homePath)">
        <Icon name="folder" size="xs" /><span>主目录</span>
      </button>
      <button
        v-for="r in recentRoots.slice(0, 5)" :key="r" type="button" class="fp-chip mono"
        :title="r" :class="{ on: currentPath === r }" @click="goQuick(r)"
      ><span class="fp-chip-txt">{{ r.split('/').filter(Boolean).pop() || r }}</span></button>
      <span v-if="isSearchMode" class="fp-hint">在当前目录 {{ currentPath }} 中搜索</span>
    </div>

    <div v-if="creating" class="fp-createbar" @keydown.stop="onCreateKeydown">
      <div class="fp-create-row">
        <Icon name="folder-plus" size="sm" class="fp-create-ic" />
        <input
          ref="newFolderInputEl" v-model="newFolderName" type="text" class="fp-create-input"
          placeholder="新文件夹名称" aria-label="新文件夹名称" autocomplete="off" :disabled="creatingBusy"
        />
        <button class="btn sm pri" type="button" :disabled="creatingBusy || !newFolderName.trim()" @click="submitCreate">创建</button>
        <button class="btn sm sec" type="button" :disabled="creatingBusy" @click="creating = false">取消</button>
      </div>
      <div v-if="createErr" class="fp-err" role="alert">{{ createErr }}</div>
    </div>

    <div v-if="multiple && selectedPaths.length" class="fp-selbar">
      <span v-for="p in selectedPaths" :key="p" class="fp-sel-chip mono" :title="p">
        <span class="fp-sel-name">{{ p.split('/').filter(Boolean).pop() || p }}</span>
        <button type="button" class="fp-sel-x" aria-label="移除所选目录" @click="toggleSelect(p)">×</button>
      </span>
    </div>

    <div :id="listboxId" class="fp-list" :role="pathEditing ? 'listbox' : undefined" :tabindex="0" @keydown="onListKeydown">
      <div v-if="loading && !visibleEntries.length" class="fp-state" role="status">
        <Spinner size="sm" /><span>正在加载目录…</span>
      </div>
      <template v-else>
        <div v-if="errorMsg" class="fp-banner" role="alert">
          <span class="fp-banner-msg">{{ errorMsg }}</span>
          <button class="btn xs outline" type="button" @click="navigate(currentPath || undefined, { keepDraft: true })">重试</button>
        </div>
        <div
          v-for="(entry, i) in visibleEntries"
          :key="entry.path"
          :id="`${listboxId}-${i}`"
          class="fp-row"
          :class="{ active: pathEditing && activeIdx === i, selected: multiple && selectedPaths.includes(entry.path) }"
          role="option"
          :aria-selected="multiple ? selectedPaths.includes(entry.path) : undefined"
          :data-path="entry.path"
          @mouseenter="activeIdx = i"
          @click="openEntry(entry)"
        >
          <input
            v-if="multiple"
            type="checkbox"
            class="fp-check"
            :checked="selectedPaths.includes(entry.path)"
            :aria-label="entry.name"
            @click.stop="toggleSelect(entry.path)"
          />
          <Icon name="folder" size="sm" class="fp-dir-ic" />
          <span class="fp-name" :title="entry.label">{{ isSearchMode ? entry.label : entry.label }}</span>
          <span v-if="entry.isGit" class="tag blue fp-tag">Git</span>
          <span v-if="entry.alreadyAdded" class="tag fp-tag">已添加</span>
          <Icon name="chevron-right" size="xs" class="fp-car" />
        </div>
        <div v-if="!visibleEntries.length && !loading && !errorMsg" class="fp-state fp-empty">
          {{ isSearchMode ? '没有匹配的子文件夹' : '此处没有子文件夹' }}
        </div>
        <div v-if="searchPartial" class="fp-partial">结果较多，仅显示前部分匹配项</div>
      </template>
    </div>

    <div v-if="showFooter" class="fp-footer">
      <span class="fp-browse-hint">点击文件夹进入，勾选可同时添加多个目录</span>
      <span class="sp"></span>
      <button class="btn sec" type="button" :disabled="creatingBusy" @click="emit('cancel')">取消</button>
      <button class="btn pri fp-submit" type="button" :disabled="!canSubmit" :title="currentPath" @click="submitPick">{{ primaryText }}</button>
    </div>
  </div>
</template>

<style scoped>
.fp { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; }
.fp-pathbar { display: flex; align-items: center; gap: var(--space-2); }
.fp-input-wrap { flex: 1; min-width: 0; }
.fp-path-input { width: 100%; font-family: var(--font-mono); font-size: var(--text-sm); }
.fp-new-btn { flex: none; }

.fp-quick { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.fp-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 160px; height: 24px; padding: 0 8px;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-full);
  background: transparent; color: var(--color-text-muted); font-size: var(--text-xs); cursor: pointer;
}
.fp-chip:hover { background: var(--color-hover); color: var(--color-text); }
.fp-chip.on { background: var(--color-selected); color: var(--color-text); }
.fp-chip-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-hint { margin-left: auto; font-size: var(--text-xs); color: var(--color-text-faint); max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.fp-createbar {
  padding: var(--space-2); border-radius: var(--radius-md); background: var(--color-surface-sunken);
  border: var(--p-hairline) solid var(--color-line);
}
.fp-create-row { display: flex; align-items: center; gap: var(--space-2); }
.fp-create-ic { color: var(--color-text-faint); flex: none; }
.fp-create-input { flex: 1; min-width: 0; }
.fp-err { margin-top: 4px; font-size: var(--text-xs); color: var(--color-danger); }

.fp-selbar { display: flex; flex-wrap: wrap; gap: 4px; max-height: 64px; overflow-y: auto; }
.fp-sel-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 200px; padding: 2px 6px 2px 8px;
  border-radius: var(--radius-sm); background: var(--color-accent-soft); color: var(--color-text); font-size: var(--text-xs);
}
.fp-sel-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fp-sel-x { border: none; background: transparent; color: inherit; cursor: pointer; padding: 0 2px; font-size: var(--text-sm); line-height: 1; }

.fp-list {
  height: min(320px, 44vh); min-height: 180px; overflow-y: auto; overscroll-behavior: contain;
  padding: var(--space-1); border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg);
  background: var(--color-bg); outline: none;
}
.fp-list:focus-visible { box-shadow: var(--p-focus-ring); }
.fp-state { display: flex; align-items: center; justify-content: center; gap: var(--space-2); padding: var(--space-8) var(--space-4); color: var(--color-text-muted); font-size: var(--text-sm); }
.fp-empty { color: var(--color-text-faint); }
.fp-banner {
  display: flex; align-items: center; gap: var(--space-2); margin: var(--space-1) var(--space-1) var(--space-2);
  padding: var(--space-2) var(--space-3); border-radius: var(--radius-md);
  background: var(--color-danger-soft); color: var(--color-danger); font-size: var(--text-xs);
}
.fp-banner-msg { flex: 1; min-width: 0; overflow-wrap: anywhere; }

.fp-row {
  display: flex; align-items: center; gap: var(--space-2); min-height: 32px; padding: 4px var(--space-2);
  border-radius: var(--radius-md); cursor: pointer; user-select: none;
  transition: background var(--duration-fast) var(--ease-out);
}
.fp-row:hover, .fp-row.active { background: var(--color-hover); }
.fp-row.selected { background: var(--color-selected); }
.fp-check { flex: none; margin: 0; cursor: pointer; }
.fp-dir-ic { color: var(--color-text-muted); flex: none; }
.fp-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); color: var(--color-text); }
.fp-tag { flex: none; font-size: 10px; height: 18px; padding: 0 5px; }
.fp-car { color: var(--color-text-faint); flex: none; }
.fp-partial { padding: 4px var(--space-2); font-size: var(--text-2xs); color: var(--color-text-faint); text-align: center; }

.fp-footer { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-2); padding-top: var(--space-1); }
.fp-browse-hint { flex: 1; min-width: 0; font-size: var(--text-xs); color: var(--color-text-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sp { flex: 1; }

@media (max-width: 640px) {
  .fp-new-btn span { display: none; }
  .fp-browse-hint { display: none; }
}
</style>
