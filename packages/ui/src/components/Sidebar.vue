<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { store, sessionTree, findProfile, toast } from '../store'
import {
  openSession, startNewSession, retireSession, restoreSession, deleteSession,
  renameSession, selectProject, setProfile, openSettings,
} from '../actions'
import { api } from '../api'
import { sessionTitle, fmtRelative } from '../utils'
import { matchSessionSearch } from '../sessionSearch'
import { colorScheme, applyScheme, schemeLabel, schemeIcon, type ColorScheme } from '../theme'
import Icon from './Icon.vue'
import Spinner from './ui/Spinner.vue'
import StatusDot from './ui/StatusDot.vue'
import Dialog from './ui/Dialog.vue'
import ConfirmDialog from './ui/ConfirmDialog.vue'
import SessionExportMenuItem from './SessionExportMenuItem.vue'

const props = defineProps<{ collapsed?: boolean }>()
const emit = defineEmits<{ 'toggle-side': []; 'set-collapsed': [value: boolean] }>()

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent)
const openPop = ref('')
const searchOpen = ref(false)
const sessionQuery = ref('')
const searchEl = ref<HTMLInputElement | null>(null)
const kbId = ref('')
const collapsedProjects = reactive<Record<string, boolean>>({})

const prof = computed(() => findProfile(store.profileId))
const archivedCount = computed(() => store.allSessions.filter(s => !!s.retiredAt && !s.parentSession).length)

function togglePop(id: string, e?: Event) {
  e?.stopPropagation()
  openPop.value = openPop.value === id ? '' : id
  if (openPop.value) closeCtxMenu()
}

function openSearchBox(focus = true) {
  searchOpen.value = true
  openPop.value = ''
  if (focus) nextTick(() => { searchEl.value?.focus(); searchEl.value?.select() })
}
function toggleSearch() {
  searchOpen.value = !searchOpen.value
  if (!searchOpen.value) sessionQuery.value = ''
  else nextTick(() => searchEl.value?.focus())
}
function onOpenSearchEvent() { openSearchBox(true) }

const THEMES: Array<{ id: ColorScheme; label: string; icon: string }> = [
  { id: 'system', label: '跟随系统', icon: 'monitor' },
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'dark', label: '深色', icon: 'moon' },
]
function pickTheme(id: ColorScheme) { applyScheme(id); openPop.value = '' }

function onPickProfile(id: string) {
  setProfile(id)
  openPop.value = ''
}

// ---------- 会话与项目分组（归档会话移入「已归档会话」面板） ----------
interface SideItem {
  id: string; name: string; createdAt: number; retired: boolean
  isChild: boolean; status: string; projectId: string
}

function statusOf(id: string): string {
  const live = store.sessionRuns[id]?.status
  if (id === store.sessionId) {
    const s = store.run?.status || live || 'idle'
    return s
  }
  return live || 'idle'
}

const groups = computed(() => {
  const q = sessionQuery.value.trim()
  const out: Array<{ projectId: string; name: string; path: string; items: SideItem[] }> = []
  for (const p of store.projects) {
    const roots = store.allSessions
      .filter(s => s.projectId === p.id && !s.parentSession && !s.retiredAt && (s.eventCount ?? 0) > 0)
      .sort((a, b) => b.createdAt - a.createdAt)
    const items: SideItem[] = []
    for (const s of roots) {
      const name = sessionTitle(s.name)
      if (q && !matchSessionSearch(q, s, p)) continue
      items.push({ id: s.id, name, createdAt: s.createdAt, retired: false, isChild: false, status: statusOf(s.id), projectId: p.id })
      if (s.id === store.sessionId && !q) {
        for (const n of sessionTree.value.filter(x => x.depth > 0)) {
          items.push({ id: n.id, name: sessionTitle(n.name), createdAt: s.createdAt, retired: n.retired, isChild: true, status: n.retired ? 'idle' : n.status, projectId: p.id })
        }
      }
    }
    if (q && !items.length) continue
    out.push({ projectId: p.id, name: p.name, path: p.path, items })
  }
  return out
})

function isCollapsed(pid: string): boolean { return !!collapsedProjects[pid] && !sessionQuery.value.trim() }
function toggleProject(pid: string) { collapsedProjects[pid] = !collapsedProjects[pid] }

// ---------- 搜索键盘导航（↑↓ 选择 · ↵ 打开 · Esc 关闭） ----------
const navIds = computed(() => {
  const ids: string[] = []
  for (const g of groups.value) {
    if (isCollapsed(g.projectId)) continue
    for (const n of g.items) ids.push(n.id)
  }
  return ids
})
watch([sessionQuery, searchOpen], () => {
  const first = navIds.value[0] || ''
  kbId.value = searchOpen.value && sessionQuery.value.trim() ? first : ''
})
watch(() => groups.value.map(g => g.items.map(i => i.id).join(',')).join('|'), () => {
  if (searchOpen.value && sessionQuery.value.trim() && !navIds.value.includes(kbId.value)) kbId.value = navIds.value[0] || ''
})

function moveKb(dir: number) {
  const ids = navIds.value
  if (!ids.length) return
  const cur = ids.indexOf(kbId.value)
  const next = cur < 0 ? (dir > 0 ? 0 : ids.length - 1) : (cur + dir + ids.length) % ids.length
  kbId.value = ids[next]
  nextTick(() => {
    document.querySelector(`.side .se[data-sid="${CSS.escape(kbId.value)}"]`)?.scrollIntoView({ block: 'nearest' })
  })
}
function openKbItem() {
  const id = kbId.value || navIds.value[0]
  if (!id) return
  openSession(id)
  if (window.innerWidth <= 900) emit('set-collapsed', true)
}
function onSearchKeydown(e: KeyboardEvent) {
  if (e.isComposing) return
  if (e.key === 'ArrowDown') { e.preventDefault(); moveKb(1) }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveKb(-1) }
  else if (e.key === 'Enter') { e.preventDefault(); openKbItem() }
  else if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    if (sessionQuery.value) { sessionQuery.value = ''; kbId.value = '' }
    else searchOpen.value = false
  }
}

function onPickSession(n: SideItem) {
  if (ctxMenu.show) { closeCtxMenu(); return }
  if (suppressClick) return
  if (renamingId.value) return
  if (n.id !== store.sessionId || store.modal) openSession(n.id)
  else store.modal = ''
  if (window.innerWidth <= 900) emit('set-collapsed', true)
}

function onNewInProject(pid: string, e?: Event) {
  e?.stopPropagation()
  closeCtxMenu()
  startNewSession(pid)
  if (window.innerWidth <= 900) emit('set-collapsed', true)
  nextTick(() => window.dispatchEvent(new Event('aganto:focus-composer')))
}

function openArchivedModal() {
  closeCtxMenu()
  openPop.value = ''
  store.modal = 'archived'
}

// ---------- 重命名 ----------
const renamingId = ref('')
const renameDraft = ref('')
let renameCommitted = false
function startRename(n: SideItem) {
  closeCtxMenu()
  renamingId.value = n.id
  renameDraft.value = n.name === '无会话' ? '' : n.name
  renameCommitted = false
  nextTick(() => {
    const el = document.querySelector<HTMLInputElement>(`.rename-input[data-id="${CSS.escape(n.id)}"]`)
    el?.focus(); el?.select()
  })
}
async function commitRename() {
  if (renameCommitted) return
  renameCommitted = true
  const id = renamingId.value
  const val = renameDraft.value.trim()
  renamingId.value = ''
  if (!id || !val) return
  const item = store.allSessions.find(s => s.id === id)
  const curName = item ? sessionTitle(item.name) : ''
  if (val === curName) return
  await renameSession(id, val)
}
function cancelRename() { renameCommitted = true; renamingId.value = '' }

// ---------- 右键 / 长按菜单 ----------
interface CtxTarget { kind: 'session' | 'project'; id: string; name: string; status: string; retired: boolean; projectId?: string }
const ctxMenu = reactive({ show: false, x: 0, y: 0, target: null as CtxTarget | null })

function openCtxMenuAt(x: number, y: number, t: CtxTarget) {
  const menuW = 230
  const menuH = t.kind === 'session' ? 350 : 180
  ctxMenu.target = t
  ctxMenu.x = Math.max(8, Math.min(x, window.innerWidth - menuW - 8))
  ctxMenu.y = Math.max(8, Math.min(y, window.innerHeight - menuH - 8))
  ctxMenu.show = true
  openPop.value = ''
}
function openSessionCtx(e: MouseEvent, n: SideItem) {
  openCtxMenuAt(e.clientX, e.clientY, { kind: 'session', id: n.id, name: n.name, status: n.status, retired: n.retired, projectId: n.projectId })
}
function openProjectCtx(e: MouseEvent, g: { projectId: string; name: string }) {
  openCtxMenuAt(e.clientX, e.clientY, { kind: 'project', id: g.projectId, name: g.name, status: '', retired: false })
}
function openSessionDots(e: MouseEvent, n: SideItem) {
  e.stopPropagation()
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  openCtxMenuAt(r.right - 220, r.bottom + 4, { kind: 'session', id: n.id, name: n.name, status: n.status, retired: n.retired, projectId: n.projectId })
}
function closeCtxMenu() { ctxMenu.show = false; ctxMenu.target = null }

let lpTimer: any = null
let lpStart = { x: 0, y: 0 }
let lpFired = false
let suppressClick = false
function onTouchStart(e: TouchEvent, n: SideItem) {
  if (e.touches.length !== 1) return
  const t = e.touches[0]
  lpStart = { x: t.clientX, y: t.clientY }
  lpFired = false
  clearTimeout(lpTimer)
  lpTimer = setTimeout(() => {
    lpFired = true; suppressClick = true
    setTimeout(() => { suppressClick = false }, 500)
    openCtxMenuAt(lpStart.x, lpStart.y, { kind: 'session', id: n.id, name: n.name, status: n.status, retired: n.retired, projectId: n.projectId })
    try { navigator.vibrate?.(15) } catch { /* ignore */ }
  }, 500)
}
function onTouchMove(e: TouchEvent) {
  if (!lpTimer) return
  const t = e.touches[0]
  if (!t || Math.hypot(t.clientX - lpStart.x, t.clientY - lpStart.y) > 10) { clearTimeout(lpTimer); lpTimer = null }
}
function onTouchEnd(e: TouchEvent) {
  clearTimeout(lpTimer); lpTimer = null
  if (lpFired) { lpFired = false; e.preventDefault() }
}

// ---------- 会话动作 ----------
async function interruptNode(id: string) {
  closeCtxMenu()
  try { await api.interrupt({ sessionId: id, level: 'hard' }); toast('已停止该会话') }
  catch (e: any) { toast('停止失败：' + e.message, true) }
}

const msgTarget = ref<SideItem | null>(null)
const msgText = ref('')
const msgSending = ref(false)
function openMsgFor(id: string, name?: string) {
  closeCtxMenu()
  const found = store.allSessions.find(s => s.id === id)
  msgTarget.value = { id, name: name || sessionTitle(found?.name), projectId: '', createdAt: 0, retired: false, isChild: false, status: 'idle' }
  msgText.value = ''
}
async function sendMsg() {
  const t = msgText.value.trim()
  if (!t || !msgTarget.value || msgSending.value) return
  msgSending.value = true
  try {
    try { await api.grant(msgTarget.value.id) } catch { /* ignore */ }
    await api.message(msgTarget.value.id, t)
    msgTarget.value = null
    toast('消息已发送')
  } catch (e: any) { toast('发送失败：' + e.message, true) }
  finally { msgSending.value = false }
}

async function forkSessionById(id: string) {
  closeCtxMenu()
  if (!id) return
  try {
    try { await api.grant(id) } catch { /* ignore */ }
    const tail = await api.sessionState(id, 0, 1)
    const lastSeq = tail?.events?.length ? tail.events[tail.events.length - 1].seq : 0
    const r = await api.fork(id, lastSeq)
    if (r?.newSessionId) { toast('已创建分支会话'); await openSession(r.newSessionId) }
  } catch (e: any) { toast('创建分支失败：' + e.message, true) }
}

async function openContextFor(id: string) {
  closeCtxMenu()
  if (id !== store.sessionId) await openSession(id)
  store.modal = 'context'
}

const deleteProjectTarget = ref<any>(null)
function askDeleteProject(p: any) { closeCtxMenu(); deleteProjectTarget.value = p }
async function confirmDeleteProject() {
  const p = deleteProjectTarget.value
  deleteProjectTarget.value = null
  if (!p) return
  try {
    await api.deleteProject(p.id)
    store.projects = store.projects.filter((x: any) => x.id !== p.id)
    store.allSessions = store.allSessions.filter((s: any) => s.projectId !== p.id)
    store.projectSessions = store.projectSessions.filter((s: any) => s.projectId !== p.id)
    if (store.projectId === p.id) {
      const next = store.projects[0]
      if (next) await selectProject(next.id)
      else { store.projectId = ''; store.sessionId = ''; store.session = null; startNewSession() }
    }
    toast('项目已删除')
  } catch (e: any) { toast('删除项目失败：' + e.message, true) }
}
const deleteTarget = ref<{ id: string; name: string } | null>(null)
function askDelete(id: string, name: string) {
  closeCtxMenu()
  deleteTarget.value = { id, name }
}

async function onArchiveFromCtx(id: string) {
  closeCtxMenu()
  await retireSession(id)
}
async function onRestoreFromCtx(id: string) {
  closeCtxMenu()
  await restoreSession(id)
}

async function onCtxSwitchProject(pid: string) {
  closeCtxMenu()
  await selectProject(pid)
}

function onDocClick() {
  if (suppressClick) { suppressClick = false; return }
  openPop.value = ''
  closeCtxMenu()
}
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (document.querySelector('.ui-dialog__overlay')) return
  if (ctxMenu.show) closeCtxMenu()
  if (openPop.value) openPop.value = ''
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('aganto:open-search', onOpenSearchEvent)
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('aganto:open-search', onOpenSearchEvent)
  clearTimeout(lpTimer)
})
</script>

<template>
  <div v-if="!collapsed" class="side-scrim" @click="emit('set-collapsed', true)"></div>
  <aside class="side" :class="{ collapsed }">
    <div class="ch">
      <span class="brand-name">Aganto</span>
      <button class="icon-btn" type="button" title="收起侧边栏" @click="emit('toggle-side')">
        <Icon name="panel-left" size="sm" />
      </button>
    </div>

    <div class="sidebar-actions" @click.stop>
      <button class="btn-new-chat" type="button" title="新建会话（Ctrl/⌘ + K）" @click="onNewInProject(store.projectId)">
        <Icon name="chat-new" size="md" class="nc-ic" />
        <span>新建会话</span>
        <span class="nc-kbd">{{ isMac ? '⌘K' : 'Ctrl K' }}</span>
      </button>
      <button class="icon-btn nc-search" :class="{ on: searchOpen }" type="button" title="搜索会话（/ 或 Ctrl/⌘+Shift+F）" aria-label="搜索会话" @click="toggleSearch">
        <Icon name="search" size="sm" />
      </button>
    </div>

    <div v-if="searchOpen" class="side-search-wrap" @click.stop>
      <div class="side-search">
        <Icon name="search" size="sm" class="ss-ic" />
        <input
          ref="searchEl" v-model="sessionQuery" type="text"
          placeholder="搜索会话或项目" aria-label="搜索会话" autocomplete="off"
          @keydown="onSearchKeydown"
        />
        <button v-if="sessionQuery" class="icon-btn xs ss-clear" type="button" title="清除搜索" @click="sessionQuery = ''; searchEl?.focus()"><Icon name="close" size="xs" /></button>
      </div>
      <div class="search-hints"><span>↑↓ 选择</span><span>↵ 打开</span><span>Esc 关闭</span></div>
    </div>

    <div class="side-list">
      <div class="side-section">
        <span class="side-section-label">工作区</span>
        <span class="sp"></span>
        <button class="icon-btn xs" type="button" title="已归档会话" @click="openArchivedModal">
          <Icon name="archive" size="sm" />
        </button>
        <button class="icon-btn xs" type="button" title="添加项目目录" @click="store.modal = 'project'">
          <Icon name="folder-plus" size="sm" />
        </button>
      </div>

      <div v-for="g in groups" :key="g.projectId" class="ws-group">
        <div class="ws-row" :title="g.path" @click="toggleProject(g.projectId)" @contextmenu.prevent.stop="openProjectCtx($event, g)">
          <Icon :name="isCollapsed(g.projectId) ? 'folder' : 'folder-open'" size="sm" class="ws-ic" />
          <span class="ws-name">{{ g.name }}</span>
          <div class="ws-right" @click.stop>
            <button class="icon-btn xs ws-plus" type="button" title="在此项目新建会话" @click="onNewInProject(g.projectId)">
              <Icon name="plus" size="sm" />
            </button>
            <Icon name="chevron-down" size="xs" class="ws-car" :class="{ closed: isCollapsed(g.projectId) }" />
          </div>
        </div>

        <template v-if="!isCollapsed(g.projectId)">
          <div
            v-for="n in g.items" :key="n.id"
            class="se" :class="{ on: n.id === store.sessionId && store.modal === '', child: n.isChild, kb: searchOpen && kbId === n.id && !!sessionQuery }"
            :data-sid="n.id"
            @click="onPickSession(n)"
            @contextmenu.prevent.stop="openSessionCtx($event, n)"
            @touchstart.passive="onTouchStart($event, n)"
            @touchmove.passive="onTouchMove"
            @touchend="onTouchEnd"
            @touchcancel="onTouchEnd"
          >
            <input
              v-if="renamingId === n.id"
              v-model="renameDraft"
              class="rename-input"
              :data-id="n.id"
              type="text"
              placeholder="会话标题"
              @click.stop
              @keydown.enter.stop.prevent="commitRename"
              @keydown.esc.stop.prevent="cancelRename"
              @blur="commitRename"
            />
            <template v-else>
              <Icon v-if="n.isChild" name="message" size="xs" class="se-lead" />
              <span class="t">{{ n.name }}</span>
              <span v-if="sessionQuery.trim()" class="se-proj-tag">{{ g.name }}</span>
              <span v-else class="act">
                <span v-if="n.status === 'waiting-approval'" class="tag warn mini-badge">待确认</span>
                <Spinner v-else-if="n.status === 'running'" size="sm" />
                <span v-else class="ts">{{ fmtRelative(n.createdAt) }}</span>
              </span>
              <span class="ha" @click.stop>
                <button v-if="n.status === 'running'" class="icon-btn xs" type="button" title="停止会话" @click="interruptNode(n.id)">
                  <Icon name="stop" size="xs" />
                </button>
                <button class="icon-btn xs" type="button" title="更多操作" @click="openSessionDots($event, n)">
                  <Icon name="dots" size="sm" />
                </button>
              </span>
            </template>
          </div>
          <div v-if="!g.items.length && !sessionQuery.trim() && !isCollapsed(g.projectId)" class="ws-empty">暂无会话</div>
        </template>
      </div>

      <div v-if="!store.projects.length" class="empty-state side-empty">
        <Icon name="folder" />
        <span>还没有项目目录</span>
        <button class="btn sm outline" type="button" @click="store.modal = 'project'">添加项目目录</button>
      </div>
      <div v-else-if="sessionQuery && !groups.length" class="side-no-match">没有匹配的会话或项目</div>

      <button type="button" class="archived-entry" title="查看、导出、恢复或删除已归档会话" @click="openArchivedModal">
        <Icon name="archive" size="sm" class="ae-ic" />
        <span class="ae-label">已归档会话</span>
        <span v-if="archivedCount" class="ae-count">{{ archivedCount }}</span>
      </button>
    </div>

    <div class="side-footer" @click.stop>
      <div class="prof-wrap pop-pos">
        <button class="prof-trigger" :class="{ open: openPop === 'profile' }" type="button"
                :title="(store.wsState === 'open' ? '实时已连接 · ' : '实时连接状态：' + store.wsState + ' · ') + '新建会话默认工作模式'"
                @click="togglePop('profile')">
          <StatusDot v-if="store.wsState !== 'open'" :status="store.wsState === 'revoked' ? 'error' : 'warn'" size="sm" />
          <Icon v-else name="sliders" size="sm" class="pf-ic" />
          <span class="pf-name">{{ prof?.name || '选择工作模式' }}</span>
          <Icon name="chevron-up" size="xs" class="pf-cv" />
        </button>
        <div v-if="openPop === 'profile'" class="menu up left prof-menu">
          <div class="menu-title">新会话默认工作模式</div>
          <button v-for="p in store.profiles" :key="p.id" type="button" class="menu-item" :class="{ sel: store.profileId === p.id }" @click="onPickProfile(p.id)">
            <Icon class="mi-check" name="check" size="sm" />
            <span class="mi-main"><span class="mi-name">{{ p.name }}</span><span class="mi-sub">{{ p.providerId || '未指定服务' }} · {{ p.tools.length }} 个工具</span></span>
          </button>
          <div v-if="!store.profiles.length" class="menu-empty">暂无工作模式，请先在设置中创建</div>
          <div class="menu-sep"></div>
          <button type="button" class="menu-item" @click="openPop = ''; openSettings('profiles')">
            <Icon class="mi-icon" name="settings" size="sm" /><span>管理工作模式</span>
          </button>
        </div>
      </div>

      <div class="pop-pos">
        <button class="icon-btn" :class="{ on: openPop === 'theme' }" type="button" :title="'外观：' + schemeLabel(colorScheme)" @click="togglePop('theme')">
          <Icon :name="schemeIcon(colorScheme)" size="sm" />
        </button>
        <div v-if="openPop === 'theme'" class="menu up right" style="min-width:156px">
          <div class="menu-title">外观</div>
          <button v-for="t in THEMES" :key="t.id" type="button" class="menu-item" :class="{ sel: colorScheme === t.id }" @click="pickTheme(t.id)">
            <Icon class="mi-check" name="check" size="sm" />
            <span class="mi-icon"><Icon :name="t.icon" size="sm" /></span>
            <span>{{ t.label }}</span>
          </button>
        </div>
      </div>

      <button class="icon-btn" type="button" title="设置" @click="store.modal = 'settings'">
        <Icon name="settings" size="sm" />
      </button>
    </div>

    <!-- 会话 / 项目右键菜单 -->
    <Teleport to="body">
      <div v-if="ctxMenu.show && ctxMenu.target" class="menu ctx-menu" :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }" @click.stop @contextmenu.prevent>
        <template v-if="ctxMenu.target.kind === 'session'">
          <div class="menu-title ctx-title">{{ ctxMenu.target.name }}</div>
          <template v-if="!ctxMenu.target.retired">
            <button type="button" class="menu-item" @click="openMsgFor(ctxMenu.target.id, ctxMenu.target.name)">
              <Icon class="mi-icon" name="message" size="sm" />发消息
            </button>
            <button type="button" class="menu-item" @click="startRename({ id: ctxMenu.target!.id, name: ctxMenu.target!.name, createdAt: 0, retired: false, isChild: false, status: '', projectId: '' })">
              <Icon class="mi-icon" name="pencil" size="sm" />重命名
            </button>
            <button type="button" class="menu-item" @click="forkSessionById(ctxMenu.target.id)">
              <Icon class="mi-icon" name="git-fork" size="sm" />分叉会话
            </button>
            <button type="button" class="menu-item" @click="openContextFor(ctxMenu.target.id)">
              <Icon class="mi-icon" name="layers" size="sm" />上下文裁切
            </button>
            <button v-if="ctxMenu.target.status === 'running'" type="button" class="menu-item" @click="interruptNode(ctxMenu.target.id)">
              <Icon class="mi-icon" name="stop" size="sm" />停止会话
            </button>
          </template>
          <SessionExportMenuItem :session-id="ctxMenu.target.id" @done="closeCtxMenu" />
          <template v-if="ctxMenu.target.retired">
            <button type="button" class="menu-item" @click="onRestoreFromCtx(ctxMenu.target.id)">
              <Icon class="mi-icon" name="undo" size="sm" />恢复会话
            </button>
          </template>
          <div class="menu-sep"></div>
          <button v-if="!ctxMenu.target.retired" type="button" class="menu-item ctx-archive" @click="onArchiveFromCtx(ctxMenu.target.id)">
            <Icon class="mi-icon" name="archive" size="sm" />归档会话
          </button>
          <button type="button" class="menu-item danger ctx-delete" @click="askDelete(ctxMenu.target.id, ctxMenu.target.name)">
            <Icon class="mi-icon" name="trash" size="sm" />删除会话
          </button>
        </template>
        <template v-else>
          <div class="menu-title ctx-title">{{ ctxMenu.target.name }}</div>
          <button type="button" class="menu-item" @click="onNewInProject(ctxMenu.target!.id)">
            <Icon class="mi-icon" name="chat-new" size="sm" />在此项目新建会话
          </button>
          <button v-if="ctxMenu.target.id !== store.projectId" type="button" class="menu-item" @click="onCtxSwitchProject(ctxMenu.target.id)">
            <Icon class="mi-icon" name="arrow-right" size="sm" />切换到此项目
          </button>
          <button type="button" class="menu-item" @click="openArchivedModal">
            <Icon class="mi-icon" name="archive" size="sm" />查看已归档会话
          </button>
          <div class="menu-sep"></div>
          <button type="button" class="menu-item" @click="closeCtxMenu(); store.modal = 'project'">
            <Icon class="mi-icon" name="folder-plus" size="sm" />添加项目目录
          </button>
          <button type="button" class="menu-item danger" @click="askDeleteProject(ctxMenu.target)">
            <Icon class="mi-icon" name="trash" size="sm" />删除项目
          </button>
        </template>
      </div>
    </Teleport>

    <!-- 发消息对话框 -->
    <Dialog v-if="msgTarget" title="发送消息给会话" :desc="`接收方：${msgTarget.name}（Agent 间消息）`" size="md" @close="msgTarget = null">
      <textarea v-model="msgText" rows="4" placeholder="输入要发送给该会话的消息…" class="msg-textarea"
                @keydown.ctrl.enter.prevent="sendMsg" @keydown.meta.enter.prevent="sendMsg"></textarea>
      <template #footer>
        <button type="button" class="btn sec" @click="msgTarget = null">取消</button>
        <button type="button" class="btn pri" :disabled="!msgText.trim() || msgSending" @click="sendMsg">{{ msgSending ? '发送中…' : '发送' }}</button>
      </template>
    </Dialog>

    <ConfirmDialog
      v-if="deleteProjectTarget"
      title="删除项目"
      :desc="`将删除项目「${deleteProjectTarget.name}」及其全部会话记录，无法恢复。项目里的文件和代码改动不受影响。`"
      confirm-text="删除项目"
      cancel-text="取消"
      danger
      @cancel="deleteProjectTarget = null"
      @confirm="confirmDeleteProject"
    />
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
  </aside>
</template>

<style scoped>
.side {
  flex: none; width: var(--sidebar-w); height: 100%;
  background: var(--color-sidebar-bg);
  border-right: var(--p-hairline) solid var(--color-line);
  display: flex; flex-direction: column; min-height: 0; user-select: none;
  transition: margin-left var(--motion-layout, var(--duration-slow)) var(--ease-in-out);
  position: relative; z-index: var(--z-raised);
}
.side.collapsed { margin-left: calc(-1 * var(--sidebar-w)); }
.side-scrim { display: none; }

.ch {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-2);
  padding: var(--space-3); min-height: var(--panel-head-h);
}
.brand-name { font-size: var(--text-base); font-weight: var(--weight-medium); line-height: 22px; color: var(--color-text); letter-spacing: 0.01em; }

.sidebar-actions {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1);
  padding: 0 var(--space-2) var(--space-1); align-items: center;
}
.btn-new-chat {
  display: flex; align-items: center; gap: var(--space-2); width: 100%; min-width: 0;
  padding: 7px var(--space-2); border: none; border-radius: var(--radius-sm);
  background: transparent; color: var(--color-text);
  font-size: var(--text-sm); font-weight: var(--weight-medium); text-align: left;
  transition: background var(--duration-base) var(--ease-out);
}
.btn-new-chat:hover { background: var(--color-hover); }
.nc-ic { color: var(--color-text-muted); flex: none; }
.nc-kbd { margin-left: auto; color: var(--color-text-faint); font-size: var(--text-2xs); font-weight: var(--weight-regular); flex: none; }
.nc-search { width: 32px; height: 32px; border-radius: var(--radius-sm); }

.side-search-wrap { padding: 0 var(--space-2) var(--space-1-5); }
.side-search {
  display: flex; align-items: center; gap: 6px; padding: 0 6px 0 8px;
  border: var(--p-hairline) solid var(--color-line-strong); border-radius: var(--radius-md);
  background: var(--color-surface-overlay); color: var(--color-text-faint);
}
.side-search:focus-within { border-color: var(--color-accent); box-shadow: var(--p-focus-ring); }
.side-search input[type="text"] { flex: 1; min-width: 0; border: none; background: transparent; height: 28px; padding: 0; box-shadow: none; font-size: var(--text-xs); }
.side-search input[type="text"]:focus { border: none; box-shadow: none; }
.ss-clear { width: 20px; height: 20px; }
.search-hints {
  display: flex; align-items: center; gap: 10px; padding: 5px 2px 2px;
  color: var(--color-text-faint); font-size: var(--text-2xs); user-select: none;
}

.side-list { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-1) var(--space-2) var(--space-3); display: flex; flex-direction: column; }
.side-section { display: flex; align-items: center; gap: 2px; padding: var(--space-2) var(--space-2) var(--space-1); }
.side-section-label { color: var(--color-text-faint); font-size: var(--text-xs); font-weight: var(--weight-medium); }
.ws-group { margin-top: 2px; }
.ws-row {
  display: flex; align-items: center; gap: 7px; width: 100%;
  padding: 6px var(--space-2); border-radius: var(--radius-sm); cursor: pointer; color: var(--color-text);
  transition: background var(--duration-fast) var(--ease-out);
}
.ws-row:hover { background: var(--color-hover); }
.ws-ic { color: var(--color-text-muted); flex: none; }
.ws-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.ws-right { display: flex; align-items: center; gap: 2px; flex: none; }
.ws-plus { opacity: 0; transition: opacity var(--duration-fast); }
.ws-row:hover .ws-plus, .ws-plus:focus-visible { opacity: 1; }
.ws-car { color: var(--color-text-faint); transition: transform var(--duration-base) var(--ease-out); width: 12px; height: 12px; }
.ws-car.closed { transform: rotate(-90deg); }

.se {
  position: relative; display: flex; align-items: center; gap: 6px;
  height: 32px; padding: 0 var(--space-2); margin-left: var(--space-2); width: calc(100% - var(--space-2));
  border-radius: var(--radius-sm); cursor: pointer; color: var(--color-text);
  transition: background var(--duration-fast) var(--ease-out);
  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none;
}
.se:hover { background: var(--color-hover); }
.se.on { background: var(--color-selected); }
.se.on:hover { background: var(--color-selected-hover); }
.se.kb { background: var(--color-selected); box-shadow: inset 0 0 0 1px var(--color-accent-bd); }
.se.child { height: 29px; margin-left: var(--space-4); width: calc(100% - var(--space-4)); }
.se-lead { color: var(--color-text-faint); flex: none; }

.t {
  flex: 1; min-width: 0; color: var(--color-text); font-size: var(--text-sm); font-weight: 450;
  line-height: var(--leading-tight); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.se.child .t { font-size: var(--text-xs); color: var(--color-text-muted); }
.se-proj-tag {
  flex: none; max-width: 72px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--text-2xs); color: var(--color-text-faint); background: var(--color-fill-1); border-radius: var(--radius-xs); padding: 1px 5px;
}
.se:hover .t {
  mask-image: linear-gradient(to right, var(--color-text-strong) calc(100% - 44px), transparent calc(100% - 28px));
  -webkit-mask-image: linear-gradient(to right, var(--color-text-strong) calc(100% - 44px), transparent calc(100% - 28px));
}
.se:has(.se-proj-tag) .t { mask-image: none; -webkit-mask-image: none; }

.act { flex: none; display: inline-flex; align-items: center; justify-content: flex-end; min-width: 18px; transition: opacity var(--duration-fast); }
.se:hover .act { opacity: 0; }
.ts { color: var(--color-text-faint); font-size: var(--text-2xs); white-space: nowrap; }
.mini-badge { height: 17px; padding: 0 5px; font-size: 10px; }

.ha {
  position: absolute; right: 4px; top: 50%; transform: translateY(-50%);
  display: none; align-items: center; gap: 1px;
}
.se:hover .ha { display: flex; }

.rename-input { flex: 1; min-width: 0; height: 24px; font-size: var(--text-xs); padding: 0 6px; }

.ws-empty { padding: 4px var(--space-2) 4px 30px; font-size: var(--text-xs); color: var(--color-text-quaternary); }
.side-empty { padding: var(--space-6) var(--space-2); font-size: var(--text-xs); }
.side-no-match { padding: var(--space-4) var(--space-2); color: var(--color-text-faint); font-size: var(--text-xs); text-align: center; }

.archived-entry {
  margin-top: var(--space-3); display: flex; align-items: center; gap: 8px; width: 100%;
  height: 32px; padding: 0 var(--space-2); border: none; border-radius: var(--radius-sm);
  background: transparent; color: var(--color-text-muted); font-size: var(--text-xs); cursor: pointer; text-align: left;
}
.archived-entry:hover { background: var(--color-hover); color: var(--color-text); }
.ae-ic { color: var(--color-text-faint); flex: none; }
.ae-label { flex: 1; min-width: 0; }
.ae-count { font-size: var(--text-2xs); color: var(--color-text-faint); background: var(--color-fill-1); border-radius: var(--radius-full); padding: 1px 7px; }

.side-footer {
  flex: none; display: flex; align-items: center; gap: var(--space-1);
  padding: var(--space-2); min-height: 48px; border-top: var(--p-hairline) solid var(--color-line);
}
.prof-wrap { flex: 1; min-width: 0; }
.prof-trigger {
  display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; height: 32px;
  padding: 0 var(--space-2); border: none; border-radius: var(--radius-sm); background: transparent;
  color: var(--color-text-muted); font-size: var(--text-xs); cursor: pointer; text-align: left;
}
.prof-trigger:hover, .prof-trigger.open { background: var(--color-hover); color: var(--color-text); }
.pf-ic { color: var(--color-text-faint); flex: none; }
.pf-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text); }
.pf-cv { color: var(--color-text-faint); flex: none; }
.prof-menu { width: 250px; max-width: calc(100vw - 32px); }

.ctx-menu { width: 228px; min-width: 0; }
.ctx-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 210px; }
.msg-textarea { width: 100%; resize: vertical; min-height: 96px; }

@media (hover: none) {
  .ws-plus { opacity: 1; }
  .se .act { display: none; }
  .se .ha { display: flex; }
  .se:hover .t { mask-image: none; -webkit-mask-image: none; }
}

@media (max-width: 900px) {
  .side { position: absolute; left: 0; top: 0; bottom: 0; z-index: var(--z-overlay); box-shadow: var(--shadow-lg); }
  .side.collapsed { box-shadow: none; }
  .side-scrim { display: block; position: fixed; inset: 0; z-index: calc(var(--z-overlay) - 1); background: var(--color-scrim); animation: fade-in var(--duration-base) var(--ease-out); }
}
</style>
