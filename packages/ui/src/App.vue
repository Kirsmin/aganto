<script setup lang="ts">
import { ref, onMounted, onUnmounted, nextTick } from 'vue'
import { store, runToastAction } from './store'
import { bootstrap, createProject, startNewSession } from './actions'
import { initScheme } from './theme'
import { tip } from './utils'
import Sidebar from './components/Sidebar.vue'
import Chat from './views/Chat.vue'
import Context from './views/Context.vue'
import Settings from './views/Settings.vue'
import Archived from './views/Archived.vue'
import Dialog from './components/ui/Dialog.vue'
import Icon from './components/Icon.vue'

const sideCollapsed = ref(localStorage.getItem('aganto.sideCollapsed') === '1' || window.innerWidth <= 900)

function setSideCollapsed(v: boolean) {
  sideCollapsed.value = v
  try { localStorage.setItem('aganto.sideCollapsed', v ? '1' : '0') } catch { /* ignore */ }
}
function toggleSide() { setSideCollapsed(!sideCollapsed.value) }

// 添加项目目录弹窗
const newProjectPath = ref('')
const addingProject = ref(false)
async function submitProject() {
  const p = newProjectPath.value.trim()
  if (!p || addingProject.value) return
  addingProject.value = true
  const ok = await createProject(p)
  addingProject.value = false
  if (ok) {
    newProjectPath.value = ''
    store.modal = ''
    nextTick(() => window.dispatchEvent(new Event('aganto:focus-composer')))
  }
}

function onNewChatShortcut() {
  if (!store.projectId) { store.modal = 'project'; return }
  if (store.modal && store.modal !== 'project') return
  startNewSession(store.projectId)
  nextTick(() => window.dispatchEvent(new Event('aganto:focus-composer')))
}

function openSessionSearch() {
  if (sideCollapsed.value) setSideCollapsed(false)
  nextTick(() => window.dispatchEvent(new Event('aganto:open-search')))
}

function isEditableTarget(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null
  if (!el || !el.tagName) return false
  const tag = el.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable
}

function onKeydown(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey
  const k = e.key.toLowerCase()
  if (mod && !e.shiftKey && !e.altKey && k === 'k') {
    e.preventDefault()
    onNewChatShortcut()
    return
  }
  if (mod && e.shiftKey && !e.altKey && k === 'f') {
    e.preventDefault()
    if (!store.modal) openSessionSearch()
    return
  }
  if (mod && !e.shiftKey && !e.altKey && k === 'b') {
    e.preventDefault()
    if (!store.modal) toggleSide()
    return
  }
  if (mod && e.shiftKey && !e.altKey && k === 'b') {
    e.preventDefault()
    if (!store.modal && store.sessionId) store.infoOpen = !store.infoOpen
    return
  }
  // 非输入状态下按 / 快速聚焦会话搜索（Kimi / 搜索习惯）
  if (!mod && !e.altKey && !e.shiftKey && k === '/' && !e.isComposing && !store.modal && !isEditableTarget(e)) {
    e.preventDefault()
    openSessionSearch()
  }
}

let wasNarrow = window.innerWidth <= 900
function onResize() {
  const narrow = window.innerWidth <= 900
  if (narrow && !wasNarrow) setSideCollapsed(true)
  wasNarrow = narrow
}

onMounted(() => {
  initScheme()
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', onResize)
  bootstrap()
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <div v-if="store.authFailed || store.revokedMsg" class="auth-wall">
    <div class="auth-icon"><Icon :name="store.revokedMsg ? 'shield' : 'link'" :size="24" /></div>
    <h1 class="auth-title">{{ store.revokedMsg ? '设备授权已失效' : '需要访问授权' }}</h1>
    <p v-if="store.revokedMsg" class="auth-desc">{{ store.revokedMsg }}</p>
    <p v-else class="auth-desc">请在终端中运行 <code>./aganto link</code>，复制输出的完整链接在浏览器中打开。</p>
    <button class="btn pri" type="button" @click="() => { store.authFailed = false; store.revokedMsg = ''; bootstrap() }">重新尝试连接</button>
  </div>

  <div v-else class="app">
    <Sidebar :collapsed="sideCollapsed" @toggle-side="toggleSide" @set-collapsed="setSideCollapsed" />
    <main class="main">
      <Chat :side-collapsed="sideCollapsed" @toggle-side="toggleSide" />
    </main>

    <Settings v-if="store.modal === 'settings'" @close="store.modal = ''" />
    <Context v-if="store.modal === 'context'" @close="store.modal = ''" />
    <Archived v-if="store.modal === 'archived'" @close="store.modal = ''" />

    <Dialog
      v-if="store.modal === 'project'"
      title="添加项目目录"
      desc="输入本地项目文件夹的绝对路径，会话将在该目录下工作。"
      size="md"
      @close="store.modal = ''"
    >
      <input
        v-model="newProjectPath" type="text" class="proj-path-input mono"
        placeholder="例如 /home/user/repo" autofocus
        @keyup.enter="submitProject"
      />
      <template #footer>
        <button class="btn sec" type="button" @click="store.modal = ''">取消</button>
        <button class="btn pri" type="button" :disabled="!newProjectPath.trim() || addingProject" @click="submitProject">{{ addingProject ? '添加中…' : '添加' }}</button>
      </template>
    </Dialog>
  </div>

  <div id="tip" v-show="tip.show" :style="{ left: tip.x + 'px', top: tip.y + 'px' }">{{ tip.text }}</div>
  <div id="toast" :class="{ on: store.toast.show, err: store.toast.err, 'has-act': !!store.toast.action }">
    <span class="toast-msg">{{ store.toast.text }}</span>
    <button v-if="store.toast.action" type="button" class="toast-act" @click="runToastAction">{{ store.toast.action.label }}</button>
  </div>
</template>

<style scoped>
.app { display: flex; width: 100%; height: 100dvh; overflow: hidden; position: relative; background: var(--color-bg); }
.main { flex: 1; min-width: 0; min-height: 0; display: flex; position: relative; }

.auth-wall {
  height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: var(--space-3); padding: var(--space-6); text-align: center; background: var(--color-bg);
}
.auth-icon {
  width: 52px; height: 52px; border-radius: var(--radius-xl); background: var(--color-surface);
  color: var(--color-text-muted); display: flex; align-items: center; justify-content: center; margin-bottom: 4px;
}
.auth-title { font-size: var(--text-xl); font-weight: var(--weight-medium); color: var(--color-text); }
.auth-desc { color: var(--color-text-muted); max-width: 460px; font-size: var(--text-sm); line-height: var(--leading-normal); }
.auth-desc code { font-family: var(--font-mono); background: var(--color-inline-code-bg); padding: 2px 6px; border-radius: var(--radius-xs); font-size: var(--text-xs); color: var(--color-text); }
.proj-path-input { width: 100%; }

#toast { display: flex; align-items: center; gap: 12px; }
#toast.has-act { pointer-events: auto; }
.toast-msg { min-width: 0; overflow-wrap: anywhere; }
.toast-act {
  flex: none; border: none; border-radius: var(--radius-sm); padding: 3px 8px;
  background: var(--color-accent-soft); color: var(--color-accent);
  font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer;
}
.toast-act:hover { background: var(--color-accent); color: var(--color-text-on-accent); }
</style>
