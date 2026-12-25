<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue'
import { store, currentProject, findProfile, sessionTree, toast } from './store'
import { bootstrap, selectProject, createProject, openSession, startNewSession, retireSession } from './actions'
import { api } from './api'
import { tip, fmtRelative, sessionTitle } from './utils'
import { colorScheme, applyScheme, initScheme, schemeLabel, schemeIcon, type ColorScheme } from './theme'
import Icon from './components/Icon.vue'
import Dialog from './components/Dialog.vue'
import Chat from './views/Chat.vue'
import Context from './views/Context.vue'
import Settings from './views/Settings.vue'

const openPop = ref('')
const newProjectPath = ref('')
const sideCollapsed = ref(localStorage.getItem('aganto.sideCollapsed') === '1' || window.innerWidth <= 900)
const sessionQuery = ref('')

const proj = computed(() => currentProject())
const prof = computed(() => findProfile(store.profileId))

// ---------- 侧栏会话列表 ----------
interface SideNode { id: string; name: string; label: string; status: string; depth: number; retired: boolean; createdAt: number }

const rootNodes = computed<SideNode[]>(() => {
  const roots = store.projectSessions.filter(s => !s.parentSession).sort((a, b) => b.createdAt - a.createdAt)
  return roots.map((s) => {
    const isCur = s.id === store.sessionId
    return {
      id: s.id,
      name: sessionTitle(s.name),
      label: (isCur ? store.session?.profileId : s.profileId) || '',
      status: isCur ? (store.run?.status === 'running' ? 'running' : store.run?.status === 'waiting-approval' ? 'waiting-approval' : 'idle') : 'idle',
      depth: 0,
      retired: !!s.retiredAt,
      createdAt: s.createdAt,
    }
  })
})

const childrenOfCurrent = computed<SideNode[]>(() =>
  sessionTree.value.filter(x => x.depth > 0).map(n => ({
    id: n.id, name: sessionTitle(n.name), label: n.label || '', status: n.status, depth: n.depth, retired: n.retired, createdAt: Date.now(),
  })))

// 按「今天 / 昨天 / 近 7 天 / 更早」分组；当前会话的子代理紧跟在其后
const groups = computed(() => {
  const q = sessionQuery.value.trim().toLowerCase()
  const kids = childrenOfCurrent.value
  const now = new Date()
  const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const DAY = 86_400_000
  const labelOf = (ts: number) => ts >= t0 ? '今天' : ts >= t0 - DAY ? '昨天' : ts >= t0 - 7 * DAY ? '近 7 天' : '更早'
  const order = ['今天', '昨天', '近 7 天', '更早']
  const buckets: Array<{ label: string; items: SideNode[] }> = []
  for (const n of rootNodes.value) {
    const isCur = n.id === store.sessionId
    if (q && !n.name.toLowerCase().includes(q) && !n.label.toLowerCase().includes(q)) continue
    const label = labelOf(n.createdAt)
    let g = buckets.find(b => b.label === label)
    if (!g) { g = { label, items: [] }; buckets.push(g) }
    g.items.push(n)
    if (isCur && !q) g.items.push(...kids)
  }
  return buckets.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label))
})

const connInfo = computed(() => {
  switch (store.wsState) {
    case 'open': return { cls: 'ok', text: '已连接' }
    case 'connecting': return { cls: 'run', text: '连接中' }
    case 'revoked': return { cls: 'bad', text: '授权已撤销' }
    case 'closed': return { cls: 'bad', text: '重连中' }
    default: return { cls: 'off', text: '未连接' }
  }
})

function profileName(id: string): string {
  const p = findProfile(id)
  return p?.name || id || ''
}

// ---------- 外观 ----------
const THEMES: Array<{ id: ColorScheme; label: string; icon: string }> = [
  { id: 'system', label: '跟随系统', icon: 'monitor' },
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'dark', label: '深色', icon: 'moon' },
]
function pickTheme(id: ColorScheme) { applyScheme(id); openPop.value = '' }

// ---------- 弹出层 ----------
function togglePop(id: string) { openPop.value = openPop.value === id ? '' : id }
function onDocClick() {
  if (suppressClick) { suppressClick = false; return }
  openPop.value = ''
  closeCtxMenu()
}

// ---------- 离开设置页的未保存守卫 ----------
const leaveArm = ref(false)
let afterLeave: (() => void) | null = null
function guard(fn: () => void) {
  if (store.tab === 'settings' && store.unsaved) { afterLeave = fn; leaveArm.value = true; return }
  fn()
}
function confirmLeave() {
  const fn = afterLeave
  afterLeave = null
  leaveArm.value = false
  store.unsaved = false
  fn?.()
}
function cancelLeave() { afterLeave = null; leaveArm.value = false }

function leaveSettings() {
  store.unsaved = false
  store.tab = 'chat'
}
function toggleSettings() {
  if (store.tab === 'settings') { guard(() => { store.tab = 'chat' }); return }
  store.tab = 'settings'
  if (window.innerWidth <= 900) sideCollapsed.value = true
}
function toggleSide() {
  sideCollapsed.value = !sideCollapsed.value
  localStorage.setItem('aganto.sideCollapsed', sideCollapsed.value ? '1' : '0')
}

async function onNewProject() {
  const p = newProjectPath.value.trim()
  if (!p) return
  if (await createProject(p)) { newProjectPath.value = ''; openPop.value = '' }
}
function onPickProject(id: string) { selectProject(id); openPop.value = '' }
function onPickSession(id: string) {
  if (lpFired || suppressClick) return
  if (ctxMenu.show) { closeCtxMenu(); return }
  guard(() => {
    if (id !== store.sessionId) openSession(id)
    store.tab = 'chat'
    if (window.innerWidth <= 900) sideCollapsed.value = true
  })
}
function onPickProfile(id: string) {
  store.profileId = id
  localStorage.setItem('aganto.profileId', id)
  openPop.value = ''
  toast('新建会话将使用「' + (findProfile(id)?.name || id) + '」')
}
function onNewChat() {
  if (!store.projectId) { toast('请先添加项目目录', true); openPop.value = 'proj'; return }
  guard(() => {
    startNewSession()
    store.tab = 'chat'
    if (window.innerWidth <= 900) sideCollapsed.value = true
  })
}

// ---------- 会话行操作 ----------
const msgTo = ref('')
const msgText = ref('')
function openMsg(id: string) { msgTo.value = msgTo.value === id ? '' : id; msgText.value = '' }
async function sendMsg(id: string) {
  const t = msgText.value.trim(); if (!t) return
  try { await api.message(id, t); msgText.value = ''; msgTo.value = ''; toast('消息已发送') }
  catch (e: any) { toast('发送失败：' + e.message, true) }
}
async function interruptNode(id: string) {
  try { await api.interrupt({ sessionId: id, level: 'hard' }); toast('已停止该会话') } catch (e: any) { toast('停止失败：' + e.message, true) }
}

// ---------- 会话右键 / 手机长按菜单 ----------
interface CtxTarget { id: string; name: string; status: string; retired: boolean }
const ctxMenu = reactive({ show: false, x: 0, y: 0, target: null as CtxTarget | null })
const ctxRetireArm = ref(false)
let lpTimer: any = null
let lpStart = { x: 0, y: 0 }
let lpFired = false
let suppressClick = false

function openCtxMenuAt(x: number, y: number, n: CtxTarget) {
  ctxMenu.target = { id: n.id, name: n.name, status: n.status, retired: n.retired }
  ctxMenu.x = Math.max(8, Math.min(x, window.innerWidth - 216))
  ctxMenu.y = Math.max(8, Math.min(y, window.innerHeight - 170))
  ctxMenu.show = true
  ctxRetireArm.value = false
}
function openCtxMenu(e: MouseEvent, n: CtxTarget) { openCtxMenuAt(e.clientX, e.clientY, n) }
function closeCtxMenu() { ctxMenu.show = false; ctxMenu.target = null; ctxRetireArm.value = false }
function onTouchStart(e: TouchEvent, n: CtxTarget) {
  if (e.touches.length !== 1) return
  const t = e.touches[0]
  lpStart = { x: t.clientX, y: t.clientY }
  lpFired = false
  clearTimeout(lpTimer)
  lpTimer = setTimeout(() => {
    lpFired = true
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 500)
    openCtxMenuAt(lpStart.x, lpStart.y, n)
    try { navigator.vibrate?.(15) } catch { /* ignore */ }
  }, 500)
}
function onTouchMove(e: TouchEvent) {
  if (!lpTimer) return
  const t = e.touches[0]
  if (!t || Math.hypot(t.clientX - lpStart.x, t.clientY - lpStart.y) > 10) {
    clearTimeout(lpTimer)
    lpTimer = null
  }
}
function onTouchEnd(e: TouchEvent) {
  clearTimeout(lpTimer)
  lpTimer = null
  if (lpFired) {
    lpFired = false
    e.preventDefault()
  }
}
function onCtxMsg(id: string) { closeCtxMenu(); openMsg(id) }
async function onCtxInterrupt(id: string) { closeCtxMenu(); await interruptNode(id) }
async function onCtxRetire(id: string) {
  if (!ctxRetireArm.value) {
    ctxRetireArm.value = true
    setTimeout(() => { ctxRetireArm.value = false }, 3000)
    return
  }
  closeCtxMenu()
  await retireSession(id)
}
function dotCls(status: string, retired: boolean): string {
  if (retired) return 'off'
  if (status === 'running') return 'run'
  if (status === 'waiting-approval') return 'warn'
  return 'idle'
}
function nodeStatusLabel(status: string, retired: boolean): string {
  if (retired) return '已归档'
  if (status === 'running') return '运行中'
  if (status === 'waiting-approval') return '待确认'
  return '空闲'
}

function onKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); onNewChat() }
  if (e.key === 'Escape') {
    if (leaveArm.value) { cancelLeave(); return }
    if (ctxMenu.show) closeCtxMenu()
    if (openPop.value) openPop.value = ''
  }
}
let wasNarrow = window.innerWidth <= 900
function onResize() {
  const narrow = window.innerWidth <= 900
  if (narrow && !wasNarrow) sideCollapsed.value = true
  wasNarrow = narrow
  closeCtxMenu()
}

onMounted(async () => {
  initScheme()
  document.addEventListener('click', onDocClick)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', onResize)
  await bootstrap()
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <div v-if="store.authFailed || store.revokedMsg" class="auth-wall">
    <h1>{{ store.revokedMsg ? '设备授权已失效' : '需要访问授权' }}</h1>
    <p v-if="store.revokedMsg">{{ store.revokedMsg }}</p>
    <p v-else>请在终端中运行 <code>./aganto link</code>，复制输出的完整链接在浏览器中打开。</p>
    <button class="btn pri" @click="() => { store.authFailed = false; store.revokedMsg = ''; bootstrap() }">重新尝试连接</button>
  </div>

  <div v-else class="app">
    <!-- ===== 侧边栏 ===== -->
    <aside class="side" :class="{ collapsed: sideCollapsed }">
      <div class="side-head">
        <div class="brand">
          <span class="brand-name">Aganto</span>
        </div>
        <button class="icon-btn" title="收起侧边栏" @click="toggleSide"><Icon name="panel-left" size="sm" /></button>
      </div>

      <div class="side-actions">
        <button class="btn-new-chat" @click="onNewChat">
          <Icon name="chat-new" size="md" />
          <span>新建会话</span>
          <span class="kbd">⌘K</span>
        </button>
      </div>

      <div class="side-project" @click.stop>
        <button class="proj-chip" :class="{ open: openPop === 'proj' }" @click="togglePop('proj')">
          <Icon name="folder" size="md" />
          <span class="pc-name">{{ proj?.name || '添加项目目录' }}</span>
          <Icon class="pc-chev" name="chevron-down" size="sm" />
        </button>
        <div v-if="openPop === 'proj'" class="menu down left" style="min-width:300px">
          <div class="menu-title">切换项目</div>
          <button v-for="p in store.projects" :key="p.id" class="menu-item" :class="{ sel: p.id === store.projectId }" @click="onPickProject(p.id)">
            <Icon class="mi-check" name="check" size="sm" />
            <span class="mi-main">
              <span class="mi-name">{{ p.name }}</span>
              <span class="mi-sub mono">{{ p.path }}</span>
            </span>
          </button>
          <div v-if="!store.projects.length" class="menu-empty">还没有项目，请添加工作目录。</div>
          <div class="menu-sep"></div>
          <div class="menu-title">添加项目目录</div>
          <div class="menu-form">
            <input type="text" v-model="newProjectPath" placeholder="目录绝对路径，如 /home/user/repo" style="flex:1;min-width:0;font-size:13px" @keyup.enter="onNewProject" />
            <button class="btn sm pri" @click="onNewProject">添加</button>
          </div>
        </div>

        <div class="profile-row">
          <span class="pr-label">新会话模式</span>
          <button @click="togglePop('prof')">
            {{ prof?.name || '未配置' }}
            <Icon name="chevron-down" size="sm" />
          </button>
          <div v-if="openPop === 'prof'" class="menu down left" style="min-width:280px">
            <div class="menu-title">新建会话时使用的模式</div>
            <button v-for="p in store.profiles" :key="p.id" class="menu-item" :class="{ sel: p.id === store.profileId }" @click="onPickProfile(p.id)">
              <Icon class="mi-check" name="check" size="sm" />
              <span class="mi-main">
                <span class="mi-name">{{ p.name }}</span>
                <span class="mi-sub">{{ p.providerId || '未指定服务' }} · {{ p.tools.length }} 个工具</span>
              </span>
            </button>
            <div v-if="!store.profiles.length" class="menu-empty">请先在「设置 → 工作模式」中创建。</div>
          </div>
        </div>
      </div>

      <div class="side-search">
        <Icon name="search" size="sm" />
        <input v-model="sessionQuery" type="text" placeholder="搜索会话" aria-label="搜索会话" />
        <button v-if="sessionQuery" class="icon-btn" title="清空搜索" @click="sessionQuery = ''"><Icon name="close" size="sm" /></button>
      </div>

      <div class="side-list">
        <template v-for="g in groups" :key="g.label">
          <div class="side-group">{{ g.label }}</div>
          <div v-for="n in g.items" :key="n.id" class="side-item" :class="{ on: n.id === store.sessionId && store.tab === 'chat' }"
               @click="onPickSession(n.id)"
               @contextmenu.prevent.stop="openCtxMenu($event, n)"
               @touchstart.passive="onTouchStart($event, n)"
               @touchmove.passive="onTouchMove"
               @touchend="onTouchEnd"
               @touchcancel="onTouchEnd">
            <div class="side-item-top">
              <i class="dot" :class="dotCls(n.status, n.retired)"></i>
              <span class="side-item-name" :class="{ retired: n.retired }" :style="{ paddingLeft: (n.depth * 10) + 'px' }">{{ n.name }}</span>
              <span class="side-item-time">{{ fmtRelative(n.createdAt) }}</span>
            </div>
            <div class="side-item-sub" :style="{ paddingLeft: (14 + n.depth * 10) + 'px' }">
              <span>{{ nodeStatusLabel(n.status, n.retired) }}</span>
              <span v-if="n.label">{{ profileName(n.label) }}</span>
            </div>
            <div v-if="!n.retired" class="side-item-ops" @click.stop>
              <button class="lnk muted" @click="openMsg(n.id)">{{ msgTo === n.id ? '收起' : '发消息' }}</button>
              <button v-if="n.status === 'running'" class="lnk muted" @click="interruptNode(n.id)">停止</button>
            </div>
            <div v-if="msgTo === n.id" class="side-msg-box" @click.stop>
              <textarea v-model="msgText" rows="2" placeholder="发送给该会话的消息…" @keydown.ctrl.enter="sendMsg(n.id)"></textarea>
              <div class="row">
                <button class="btn sm sec" @click="msgTo = ''">取消</button>
                <button class="btn sm pri" :disabled="!msgText.trim()" @click="sendMsg(n.id)">发送</button>
              </div>
            </div>
          </div>
        </template>
        <div v-if="!groups.length && sessionQuery" class="side-empty">没有匹配「{{ sessionQuery }}」的会话</div>
        <div v-else-if="!groups.length" class="side-empty">暂无会话，在右侧输入需求并发送即可创建。</div>
      </div>

      <div class="side-footer" @click.stop>
        <span class="conn" :title="'实时连接：' + connInfo.text"><i class="dot" :class="connInfo.cls"></i>{{ connInfo.text }}</span>
        <div class="foot-pos">
          <button class="icon-btn" :class="{ on: openPop === 'theme' }" :title="'外观：' + schemeLabel(colorScheme)" @click="togglePop('theme')">
            <Icon :name="schemeIcon(colorScheme)" size="sm" />
          </button>
          <div v-if="openPop === 'theme'" class="menu up right" style="min-width:168px">
            <div class="menu-title">外观</div>
            <button v-for="t in THEMES" :key="t.id" class="menu-item" :class="{ sel: colorScheme === t.id }" @click="pickTheme(t.id)">
              <Icon class="mi-check" name="check" size="sm" />
              <span class="mi-icon"><Icon :name="t.icon" size="sm" /></span>
              <span class="mi-main"><span class="mi-name">{{ t.label }}</span></span>
            </button>
          </div>
        </div>
        <button class="icon-btn" :class="{ on: store.tab === 'settings' }" title="设置" @click="toggleSettings">
          <Icon name="settings" size="sm" />
        </button>
      </div>
    </aside>
    <div v-if="!sideCollapsed" class="side-scrim" @click="sideCollapsed = true"></div>

    <!-- ===== 主区域 ===== -->
    <div class="main">
      <Chat v-show="store.tab === 'chat'" :side-collapsed="sideCollapsed" @expand-side="toggleSide" />
      <Context v-if="store.tab === 'context'" :side-collapsed="sideCollapsed" @expand-side="toggleSide" />
      <Settings v-if="store.tab === 'settings'" :side-collapsed="sideCollapsed" @expand-side="toggleSide" @back="leaveSettings" />
    </div>
  </div>

  <!-- 会话右键 / 长按菜单 -->
  <div v-if="ctxMenu.show && ctxMenu.target" class="menu ctx-menu" :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }" @click.stop @contextmenu.prevent>
    <div class="menu-title ctx-title">{{ ctxMenu.target.name }}</div>
    <button v-if="!ctxMenu.target.retired" class="menu-item" @click="onCtxMsg(ctxMenu.target.id)">
      <Icon class="mi-icon" name="message" size="sm" />{{ msgTo === ctxMenu.target.id ? '收起消息框' : '发消息' }}
    </button>
    <button v-if="ctxMenu.target.status === 'running'" class="menu-item" @click="onCtxInterrupt(ctxMenu.target.id)">
      <Icon class="mi-icon" name="stop" size="sm" />停止会话
    </button>
    <template v-if="!ctxMenu.target.retired">
      <div class="menu-sep"></div>
      <button class="menu-item ctx-danger" @click="onCtxRetire(ctxMenu.target.id)">
        <Icon class="mi-icon" name="archive" size="sm" />{{ ctxRetireArm ? '确认归档该会话？' : '归档会话' }}
      </button>
    </template>
    <div v-else class="menu-empty">该会话已归档</div>
  </div>

  <Dialog v-if="leaveArm" title="设置有未保存的修改" desc="离开后这些修改会丢失。" confirm-text="放弃修改并离开" cancel-text="继续编辑" danger @confirm="confirmLeave" @cancel="cancelLeave" />

  <div id="tip" :style="{ display: tip.show ? 'block' : 'none', left: tip.x + 'px', top: tip.y + 'px' }">{{ tip.text }}</div>
  <div id="toast" :class="{ on: store.toast.show, err: store.toast.err }">{{ store.toast.text }}</div>
</template>
