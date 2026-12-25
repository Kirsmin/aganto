<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { store } from '../store'
import { openSession, refreshAllSessions, restoreSession, deleteSession } from '../actions'
import { exportSessionById, type SessionExportFormat } from '../sessionExport'
import { sessionTitle, fmtDate } from '../utils'
import { filterArchivedSessions, groupByProject, type ArchiveSort } from '../sessionSearch'
import Icon from '../components/Icon.vue'
import Dialog from '../components/ui/Dialog.vue'
import ConfirmDialog from '../components/ui/ConfirmDialog.vue'
import SegmentedControl from '../components/ui/SegmentedControl.vue'

const emit = defineEmits<{ close: [] }>()

const loading = ref(false)
const archiveQuery = ref('')
const archiveWsFilter = ref('all')
const archiveSort = ref<ArchiveSort>('archived-desc')
const searchEl = ref<HTMLInputElement | null>(null)

const archivedAll = computed(() => store.allSessions.filter(s => !!s.retiredAt && !s.parentSession))

const projectOptions = computed(() => {
  const ids = new Set(archivedAll.value.map(s => s.projectId))
  return store.projects.filter(p => ids.has(p.id))
})

const filtered = computed<any[]>(() =>
  filterArchivedSessions<any>(store.allSessions as any, { query: archiveQuery.value, projectId: archiveWsFilter.value, sort: archiveSort.value, includeChildren: true }, pid => store.projects.find(p => p.id === pid)),
)

const grouped = computed(() => groupByProject<any>(filtered.value, store.projects as any))

async function load() {
  loading.value = true
  try { await refreshAllSessions() } finally { loading.value = false }
}

function onView(s: { id: string }) {
  closeExportMenu()
  void openSession(s.id)
  emit('close')
}

async function onRestore(id: string) {
  await restoreSession(id)
}

const deleteTarget = ref<{ id: string; name: string } | null>(null)
function askDelete(s: any) {
  closeExportMenu()
  deleteTarget.value = { id: s.id, name: sessionTitle(s.name) }
}

const exportMenu = ref({ show: false, x: 0, y: 0, id: '', name: '' })
function toggleExportMenu(e: MouseEvent, s: any) {
  e.stopPropagation()
  if (exportMenu.value.show && exportMenu.value.id === s.id) { closeExportMenu(); return }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const x = Math.max(8, Math.min(r.left, window.innerWidth - 216))
  const y = Math.min(r.bottom + 4, window.innerHeight - 120)
  exportMenu.value = { show: true, x, y, id: s.id, name: s.name }
}
function closeExportMenu() { exportMenu.value.show = false }

async function runExport(format: SessionExportFormat) {
  const id = exportMenu.value.id
  closeExportMenu()
  if (id) await exportSessionById(id, format, { download: true })
}

function onDocClick() { closeExportMenu() }
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') closeExportMenu()
}

onMounted(() => {
  void load()
  document.addEventListener('click', onDocClick)
  window.addEventListener('keydown', onKey)
  requestAnimationFrame(() => searchEl.value?.focus())
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  window.removeEventListener('keydown', onKey)
})
</script>

<template>
  <Dialog headless :close-on-esc="!deleteTarget" width="min(940px, calc(100vw - 32px))" height="min(700px, calc(100dvh - 48px))" aria-label="已归档会话" @close="emit('close')">
    <div class="am">
      <header class="am-head">
        <Icon name="archive" size="md" class="am-ic" />
        <span class="am-title">已归档会话</span>
        <span class="am-sub">共 {{ archivedAll.length }} 个 · 归档会话不参与侧边栏列表，可随时恢复或导出</span>
        <span class="sp"></span>
        <button class="icon-btn" type="button" title="刷新" :disabled="loading" @click="load"><Icon name="refresh" size="sm" /></button>
        <button class="icon-btn" type="button" title="关闭" @click="emit('close')"><Icon name="close" size="sm" /></button>
      </header>

      <div class="am-toolbar">
        <label class="archive-search">
          <Icon name="search" size="sm" />
          <input ref="searchEl" v-model="archiveQuery" type="text" placeholder="搜索已归档会话" aria-label="搜索已归档会话" />
          <button v-if="archiveQuery" class="icon-btn xs" type="button" title="清空" @click="archiveQuery = ''"><Icon name="close" size="xs" /></button>
        </label>
        <select v-model="archiveWsFilter" class="archive-ws-select" aria-label="按项目筛选">
          <option value="all">全部项目</option>
          <option v-for="p in projectOptions" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
        <SegmentedControl
          :model-value="archiveSort"
          @update:model-value="v => archiveSort = (v as ArchiveSort)"
          size="sm"
          :options="[
            { value: 'archived-desc', label: '归档时间', icon: 'clock' },
            { value: 'created-desc', label: '创建时间' },
            { value: 'name-asc', label: '名称' },
          ]"
        />
      </div>

      <div class="am-body">
        <div v-if="loading && !filtered.length" class="archive-empty">加载中…</div>
        <template v-else-if="grouped.length">
          <section v-for="g in grouped" :key="g.projectId" class="archive-group">
            <div class="archive-ws">
              <Icon name="folder" size="sm" />
              <span class="ws-label">{{ g.name }}</span>
              <span v-if="g.path" class="ws-path mono" :title="g.path">{{ g.path }}</span>
              <span class="sp"></span>
              <span class="ws-count">{{ g.items.length }} 个会话</span>
            </div>
            <div class="archive-card">
              <div v-for="s in g.items" :key="s.id" class="archive-row">
                <button type="button" class="archive-meta" title="打开查看会话内容" @click="onView(s)">
                  <span class="archive-name">{{ sessionTitle(s.name) }}</span>
                  <span class="archive-time">归档于 {{ fmtDate(s.retiredAt || s.createdAt) }}<template v-if="s.eventCount"> · {{ s.eventCount }} 条记录</template></span>
                </button>
                <div class="archive-actions">
                  <button type="button" class="btn sm sec exp-btn" :class="{ on: exportMenu.show && exportMenu.id === s.id }" title="导出会话文件" @click="toggleExportMenu($event, s)">
                    <Icon name="download" size="sm" />导出
                  </button>
                  <button type="button" class="btn sm sec restore-btn" @click="onRestore(s.id)">
                    <Icon name="undo" size="sm" />恢复
                  </button>
                  <button type="button" class="btn sm sec danger del-btn" @click="askDelete(s)">
                    <Icon name="trash" size="sm" />删除
                  </button>
                </div>
              </div>
            </div>
          </section>
        </template>
        <div v-else class="archive-empty">
          <Icon name="archive" size="lg" />
          <p>{{ archivedAll.length === 0 ? '暂无已归档的会话' : '没有匹配的已归档会话' }}</p>
          <p class="hint">{{ archivedAll.length === 0 ? '在会话右键菜单或顶栏「…」中选择「归档会话」即可归档' : '换个关键词或项目筛选试试' }}</p>
        </div>
      </div>

      <ConfirmDialog
        v-if="deleteTarget"
        title="删除会话"
        :desc="`将永久删除「${deleteTarget.name}」的全部对话记录，无法恢复。项目里的文件和代码改动不受影响。`"
        confirm-text="永久删除"
        cancel-text="取消"
        danger
        @cancel="deleteTarget = null"
        @confirm="async () => { const t = deleteTarget; deleteTarget = null; if (t) await deleteSession(t.id) }"
      />

      <Teleport to="body">
        <div
          v-if="exportMenu.show"
          class="menu down export-pop"
          :style="{ left: exportMenu.x + 'px', top: exportMenu.y + 'px' }"
          @click.stop
        >
          <div class="menu-title">导出会话文件</div>
          <button type="button" class="menu-item exp-json" @click="runExport('json')"><Icon class="mi-icon" name="file-text" size="sm" />JSON</button>
          <button type="button" class="menu-item exp-md" @click="runExport('markdown')"><Icon class="mi-icon" name="file-text" size="sm" />Markdown</button>
        </div>
      </Teleport>
    </div>
  </Dialog>
</template>

<style scoped>
.am { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--color-bg); border-radius: var(--radius-xl); overflow: hidden; }
.am-head {
  flex: none; display: flex; align-items: center; gap: var(--space-2);
  height: 52px; padding: 0 var(--space-5); border-bottom: var(--p-hairline) solid var(--color-line);
}
.am-ic { color: var(--color-text-muted); }
.am-title { font-size: var(--text-lg); font-weight: var(--weight-medium); color: var(--color-text); }
.am-sub { font-size: var(--text-xs); color: var(--color-text-faint); margin-left: var(--space-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.am-toolbar {
  flex: none; display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap;
  padding: var(--space-3) var(--space-5); border-bottom: var(--p-hairline) solid var(--color-subtle);
}
.archive-search {
  flex: 1; min-width: 200px; height: 32px; display: flex; align-items: center; gap: var(--space-2);
  padding: 0 8px 0 10px; border-radius: var(--radius-md); border: var(--p-hairline) solid var(--color-line);
  color: var(--color-text-faint); background: var(--color-surface-overlay);
}
.archive-search:focus-within { border-color: var(--color-accent); box-shadow: var(--p-focus-ring); }
.archive-search input[type="text"] { flex: 1; min-width: 0; border: none; background: transparent; padding: 0; height: 30px; font-size: var(--text-xs); box-shadow: none; }
.archive-search input[type="text"]:focus { border: none; box-shadow: none; }
.archive-ws-select { height: 32px; font-size: var(--text-xs); max-width: 200px; }

.am-body { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-3) var(--space-5) var(--space-5); }
.archive-group { margin-bottom: var(--space-4); }
.archive-ws { display: flex; align-items: center; gap: 6px; margin: 0 2px var(--space-2); color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); }
.ws-label { color: var(--color-text); }
.ws-path { color: var(--color-text-faint); font-weight: var(--weight-regular); font-size: var(--text-2xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 45%; }
.ws-count { color: var(--color-text-faint); font-weight: var(--weight-regular); flex: none; }
.archive-card { border-radius: var(--radius-lg); background: var(--color-surface); overflow: hidden; border: var(--p-hairline) solid var(--color-subtle); }
.archive-row {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-3);
  padding: 10px var(--space-3) 10px var(--space-4); border-top: var(--p-hairline) solid var(--color-subtle);
}
.archive-row:first-child { border-top: none; }
.archive-row:hover { background: var(--color-hover); }
.archive-meta {
  flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
  border: none; background: transparent; padding: 0; text-align: left; cursor: pointer; color: inherit;
}
.archive-name { font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.archive-time { font-size: var(--text-xs); color: var(--color-text-faint); }
.archive-actions { flex: none; display: flex; align-items: center; gap: 6px; }
.archive-actions .btn { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.archive-actions .btn.on { background: var(--color-accent-soft); color: var(--color-accent); }

.archive-empty {
  margin-top: var(--space-4); padding: var(--space-6) var(--space-4); border-radius: var(--radius-lg);
  background: var(--color-surface); color: var(--color-text-muted); font-size: var(--text-sm);
  display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center;
}
.archive-empty .hint { font-size: var(--text-xs); color: var(--color-text-faint); }
.export-pop { position: fixed; min-width: 160px; z-index: var(--z-toast); }

@media (max-width: 720px) {
  .am-sub { display: none; }
  .archive-row { flex-direction: column; align-items: stretch; }
  .archive-actions { justify-content: flex-end; }
}
</style>
