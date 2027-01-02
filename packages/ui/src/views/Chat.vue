<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import {
  store, visibleTimeline, hiddenRowCount, revealMoreRows, turns,
  todos, pendingApproval, planModeActive, pendingPlan, toast, clearDelta,
  draftCache, draftAttachmentsCache, livePaintTick,
} from '../store'
import { forkSeqBeforeUser } from '../turnActions'
import { api } from '../api'
import { classifyError, type ErrorAction } from '@aganto/schema'
import { errorCardPresentation } from '../errorCard'
import { openSession, retireSession, restoreSession, deleteSession, refreshProjectUsage, refreshContextEstimate, loadOlderEvents, renameSession, refreshAgents, refreshRunState, openSettings } from '../actions'
import { fmtBytes, blobImageSrc, sessionTitle, oneLine } from '../utils'
import { resolveAgentStatus } from '../agentStatus'
import { exportSessionById } from '../sessionExport'
import { todoSummaryOf, sortTodosForDisplay } from '../todoSummary'
import { jobIsActive, jobStatusText, jobSummaryLabel } from '../jobsPanel'
import { findTranscriptMatches, formatDocumentTitle, quoteSelectionText } from '../transcriptSearch'
import { copyTextSafe } from '../clipboard'
import type { AssistantTurn as AssistantTurnType, UserTurn } from '../turns'
import Icon from '../components/Icon.vue'
import BlockList from '../components/chat/BlockList.vue'
import AssistantTurn from '../components/chat/AssistantTurn.vue'
import LiveDelta from '../components/chat/LiveDelta.vue'
import WorkingIndicator from '../components/chat/WorkingIndicator.vue'
import Spinner from '../components/ui/Spinner.vue'
import ApprovalCard from '../components/chat/ApprovalCard.vue'
import PlanCard from '../components/chat/PlanCard.vue'
import QuestionCard from '../components/chat/QuestionCard.vue'
import Composer from '../components/chat/Composer.vue'
import InfoPanel from '../components/chat/InfoPanel.vue'
import ConfirmDialog from '../components/ui/ConfirmDialog.vue'
import SessionExportMenuItem from '../components/SessionExportMenuItem.vue'

const props = defineProps<{ sideCollapsed?: boolean }>()
const emit = defineEmits<{ 'toggle-side': [] }>()

const proj = computed(() => store.projects.find(p => p.id === store.projectId))
const projName = computed(() => proj.value?.name || '')
// WorkingIndicator 只在真正生成时显示；waiting-approval 由审批卡表达，但停止按钮仍要可用
const running = computed(() => store.run?.status === 'running')
const busy = computed(() => { const s = store.run?.status; return s === 'running' || s === 'waiting-approval' })
const sessionQueue = computed(() => store.queue.filter(q => q.sessionId === store.sessionId))

// ---------- 子会话面包屑（返回父会话）----------
const crumb = computed<Array<{ id: string; name: string }>>(() => {
  const out: Array<{ id: string; name: string }> = []
  let cur = store.session as any
  const guard = new Set<string>()
  while (cur?.parentSession && !guard.has(cur.parentSession)) {
    guard.add(cur.parentSession)
    const parent = store.allSessions.find(s => s.id === cur.parentSession) || (cur.parentSession === store.sessionId ? store.session : null)
    out.unshift({ id: cur.parentSession, name: sessionTitle(parent?.name) })
    cur = parent
  }
  return out
})
const inChildSession = computed(() => crumb.value.length > 0)

// ---------- 顶栏菜单 / 重命名 / 归档 ----------
const kebab = ref(false)
const renamingHeader = ref(false)
const renameDraft = ref('')
const headerRenameEl = ref<HTMLInputElement | null>(null)
const deleteDlg = ref(false)
const isSessionRetired = computed(() => !!store.session?.retiredAt)

function startHeaderRename() {
  kebab.value = false
  if (!store.sessionId) return
  const t = sessionTitle(store.session?.name)
  renameDraft.value = t === '无会话' ? '' : t
  renamingHeader.value = true
  nextTick(() => { headerRenameEl.value?.focus(); headerRenameEl.value?.select() })
}
async function commitHeaderRename() {
  if (!renamingHeader.value) return
  renamingHeader.value = false
  const v = renameDraft.value.trim()
  if (!v || !store.sessionId || v === sessionTitle(store.session?.name)) return
  await renameSession(store.sessionId, v)
}
function cancelHeaderRename() { renamingHeader.value = false }

async function onArchiveCurrent() {
  kebab.value = false
  if (store.sessionId) await retireSession(store.sessionId)
}
async function onRestoreCurrent() {
  kebab.value = false
  if (store.sessionId) await restoreSession(store.sessionId)
}
async function confirmDeleteCurrent() {
  deleteDlg.value = false
  if (store.sessionId) await deleteSession(store.sessionId)
}

async function copyLink() {
  kebab.value = false
  try {
    const r = await api.link()
    const ok = await copyTextSafe(r.url)
    toast(ok ? '登录链接已复制到剪贴板' : r.url, !ok)
  } catch (e: any) { toast('获取链接失败：' + e.message, true) }
}
async function copySessionId() {
  if (!store.sessionId) return
  const ok = await copyTextSafe(store.sessionId)
  toast(ok ? '已复制 Session ID' : '复制失败', !ok)
}
async function copyAll() {
  kebab.value = false
  if (store.sessionId) await exportSessionById(store.sessionId, 'markdown', { download: false })
}

async function fork(fromSeq: number, isolation?: 'shared' | 'worktree') {
  kebab.value = false
  if (!store.sessionId || !fromSeq) return
  try {
    const r = await api.fork(store.sessionId, fromSeq, isolation)
    if (r?.newSessionId) {
      if (isolation === 'worktree' && r.isolation !== 'worktree') toast('已分叉：当前仓库无法创建 worktree，只复制对话，不隔离文件', true)
      else if (r.isolation === 'worktree') toast('已创建隔离分支会话（git worktree）')
      else toast('已创建分支会话')
      await openSession(r.newSessionId)
    }
  } catch (e: any) { toast('创建分支失败：' + e.message, true) }
}
/** 用户消息气泡「从此处分支」：以该消息之前为界分叉，并把原消息/附件预填到新会话输入框 */
async function forkBeforeUser(item: UserTurn) {
  if (!store.sessionId) return
  const fromSeq = forkSeqBeforeUser(store.events, item.seq)
  try {
    const r = await api.fork(store.sessionId, fromSeq)
    if (!r?.newSessionId) return
    if (item.text) draftCache.set(r.newSessionId, item.text)
    const atts = (item.attachments || []).filter((a: any) => a?.blobRef)
    if (atts.length) draftAttachmentsCache.set(r.newSessionId, atts.map((a: any) => ({
      blobRef: a.blobRef, name: a.name || '附件', mediaType: a.mediaType || 'application/octet-stream',
      size: a.size || 0, kind: a.kind === 'document' ? 'document' : 'image',
    })))
    toast('已从该消息之前分支，原消息已预填')
    await openSession(r.newSessionId)
  } catch (e: any) { toast('创建分支失败：' + e.message, true) }
}
function forkLatest(isolation?: 'shared' | 'worktree') {
  const last = store.events[store.events.length - 1]
  if (last?.seq) void fork(last.seq, isolation)
}

function hhmm(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ---------- 用户消息长文本折叠 ----------
const unclamped = reactive<Record<string, boolean>>({})
function isLong(t: string): boolean { return t.split('\n').length > 10 || t.length > 640 }
function isClamped(u: UserTurn): boolean { return isLong(u.text) && !unclamped[u.key] }
function toggleClamp(k: string) { unclamped[k] = !unclamped[k] }
function evImage(a: any): boolean { return a?.kind === 'image' }

async function copyUser(text: string) {
  const ok = await copyTextSafe(text)
  toast(ok ? '已复制' : '复制失败', !ok)
}
function refBase(p: string): string {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return s.split('/').pop() || s
}

// ---------- 会话内查找（Ctrl/⌘+F，Kimi TranscriptSearch） ----------
const findOpen = ref(false)
const findQuery = ref('')
const findIdx = ref(0)
const findInputEl = ref<HTMLInputElement | null>(null)
const flashKey = ref('')
const findMatches = computed(() => findTranscriptMatches(turns.value, findQuery.value))
const currentHitIndex = computed(() => findMatches.value.length ? Math.min(findIdx.value, findMatches.value.length - 1) : 0)
const currentHitKey = computed(() => findMatches.value[currentHitIndex.value]?.itemKey || '')
let flashTimer: any = null

function openFind() {
  findOpen.value = true
  nextTick(() => { findInputEl.value?.focus(); findInputEl.value?.select() })
}
function closeFind() {
  findOpen.value = false
  findQuery.value = ''
  findIdx.value = 0
}
async function jumpToHit(scroll = true) {
  const m = findMatches.value[currentHitIndex.value]
  if (!m) return
  if (store.renderLimit < turns.value.length) store.renderLimit = turns.value.length
  await nextTick()
  if (!scroll) return
  const el = scrollEl.value?.querySelector<HTMLElement>(`[data-item-key="${CSS.escape(m.itemKey)}"]`)
  if (el) el.scrollIntoView({ block: 'center' })
  flashKey.value = m.itemKey
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => { flashKey.value = '' }, 1200)
}
function stepFind(d: number) {
  const n = findMatches.value.length
  if (!n) return
  findIdx.value = (currentHitIndex.value + d + n) % n
  void jumpToHit(true)
}
function onFindKeydown(e: KeyboardEvent) {
  if (e.isComposing) return
  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); stepFind(e.shiftKey ? -1 : 1); return }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); findInputEl.value?.blur() }
}
watch(findQuery, () => { findIdx.value = 0; if (findQuery.value.trim()) void jumpToHit(true) })

// ---------- 选中文字引用气泡 ----------
const quotePop = reactive({ show: false, x: 0, y: 0, text: '' })
function onSelectMouseUp() {
  setTimeout(() => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount || !scrollEl.value) { quotePop.show = false; return }
    const range = sel.getRangeAt(0)
    if (!scrollEl.value.contains(range.commonAncestorContainer)) { quotePop.show = false; return }
    const txt = sel.toString().trim()
    if (!txt) { quotePop.show = false; return }
    const rect = range.getBoundingClientRect()
    quotePop.text = txt
    quotePop.x = Math.max(8, Math.min(rect.left + rect.width / 2 - 60, window.innerWidth - 150))
    quotePop.y = rect.top - 38 < 8 ? Math.min(window.innerHeight - 40, rect.bottom + 6) : rect.top - 38
    quotePop.show = true
  }, 0)
}
function applyQuoteToComposer() {
  const q = quoteSelectionText(quotePop.text)
  quotePop.show = false
  try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  if (q) composerRef.value?.insertText(q)
}
watch([() => store.session?.name, () => store.sessionId, () => store.run?.status, projName], () => {
  document.title = formatDocumentTitle({
    title: store.sessionId ? sessionTitle(store.session?.name) : projName.value,
    running: running.value || busy.value,
    awaiting: store.run?.status === 'waiting-approval',
  })
}, { immediate: true })

// ---------- 队列（渲染在消息流尾部，kimi q-stack 语义） ----------
const editingQueueId = ref('')
const editingQueueText = ref('')
const sendingQueueId = ref('')
function startEditQueue(q: any) { editingQueueId.value = q.id; editingQueueText.value = q.text }
function cancelEditQueue() { editingQueueId.value = ''; editingQueueText.value = '' }
function commitEditQueue() {
  const id = editingQueueId.value
  const t = editingQueueText.value.trim()
  editingQueueId.value = ''
  if (!id || !t) return
  patchQueue(id, t)
}
async function patchQueue(id: string, text: string) {
  try { await api.patchQueue(id, text) } catch (e: any) { toast('修改队列内容失败：' + e.message, true) }
}
async function delQueue(id: string) {
  try { await api.deleteQueue(id); store.queue = store.queue.filter(q => q.id !== id) }
  catch (e: any) { toast('移除队列项失败：' + e.message, true) }
}
async function sendQueueNow(id: string) {
  if (sendingQueueId.value) return
  sendingQueueId.value = id
  try {
    const r = await api.sendQueue(id)
    if (!r?.runId) toast('将在当前步骤结束后立即插入')
  } catch (e: any) { toast('发送失败：' + e.message, true) }
  finally { sendingQueueId.value = '' }
}

// ---------- 撤销本回合文件修改（Checkpoints：基于 journal pre/post blob，冲突拒绝）----------
async function undoRun(runId: string) {
  if (!store.sessionId) return
  try {
    const r = await api.undoRun(store.sessionId, runId)
    if (r?.ok) { toast(`已撤销该回合的文件修改（${r.restored} 个文件）`); refreshContextEstimate() }
    else toast(r?.error || '撤销失败', true)
  } catch (e: any) { toast('撤销失败：' + e.message, true) }
}
async function undoLastRun() {
  kebab.value = false
  if (!store.sessionId) return
  try {
    const r = await api.undoRun(store.sessionId)
    if (r?.ok) { toast(`已撤销最近回合的文件修改（${r.restored} 个文件）`); refreshContextEstimate() }
    else toast(r?.error || '撤销失败', true)
  } catch (e: any) { toast('撤销失败：' + e.message, true) }
}

// ---------- 错误卡片恢复：继续/重试均走无损 resume 接口（不重发原 prompt，不覆盖上下文） ----------
const errorBusy = ref(false)
async function onTurnErrorAction(_turn: AssistantTurnType, action: ErrorAction) {
  if (!store.sessionId || errorBusy.value) return
  if (action === 'settings') { openSettings('providers'); return }
  if (action === 'none') return
  if (store.run?.status === 'running') { toast('当前已有任务正在运行', true); return }
  const sid = store.sessionId
  errorBusy.value = true
  try {
    if (action === 'compact') {
      try { await api.compact(sid) }
      catch (e: any) { toast('压缩上下文失败：' + (e?.message || e), true); return }
    }
    store.queueHold = false
    await api.continueSession(sid)
  } catch (e: any) { toast('继续失败：' + (e?.message || e), true) }
  finally { errorBusy.value = false }
}

// ---------- dock 待办 / 子代理 / 后台任务面板 ----------
const dockPanel = ref<'' | 'todos' | 'agents' | 'jobs'>('')
function toggleDockPanel(p: 'todos' | 'agents' | 'jobs') { dockPanel.value = dockPanel.value === p ? '' : p }

// ---------- 后台任务（按会话过滤）----------
const jobs = ref<any[]>([])
const jobDetailId = ref('')
const jobDetail = ref<any>(null)
const runningJobs = computed(() => jobs.value.filter((j: any) => jobIsActive(j)))
async function loadJobs() {
  if (!store.sessionId) { jobs.value = []; return }
  try {
    const r = await api.jobs(store.sessionId)
    jobs.value = r?.jobs || []
    if (jobDetailId.value) {
      const still = jobs.value.find((j: any) => j.id === jobDetailId.value)
      if (still) { try { jobDetail.value = await api.job(jobDetailId.value) } catch { /* ignore */ } }
    }
  } catch { /* 忽略刷新失败 */ }
}
async function toggleJobDetail(j: any) {
  if (jobDetailId.value === j.id) { jobDetailId.value = ''; jobDetail.value = null; return }
  jobDetailId.value = j.id
  jobDetail.value = null
  try { jobDetail.value = await api.job(j.id) } catch (e: any) { toast('读取任务输出失败：' + e.message, true) }
}
async function killJobById(id: string) {
  try {
    await api.killJob(id)
    toast('已终止后台任务')
    await loadJobs()
  } catch (e: any) { toast('终止任务失败：' + e.message, true) }
}
let jobsTimer: any = null
function stopJobsPoll() { if (jobsTimer) { clearInterval(jobsTimer); jobsTimer = null } }
watch(dockPanel, (p) => {
  stopJobsPoll()
  if (p === 'jobs') {
    void loadJobs()
    jobsTimer = setInterval(() => { void loadJobs() }, 2500)
  }
})
watch(() => store.sessionId, () => { jobDetailId.value = ''; jobDetail.value = null; void loadJobs() })
const todoDone = computed(() => todos.value.filter((t: any) => t.status === 'completed').length)
const todoSum = computed(() => todoSummaryOf(todos.value))
const sortedTodos = computed(() => sortTodosForDisplay(todos.value))
const childAgents = computed(() => {
  const list: Array<{ id: string; name: string; label: string; status: string; retired: boolean; model: string; lastActivity: string }> = []
  const seen = new Set<string>()
  for (const a of store.agents || []) {
    const id = a.id || a.childId
    if (!id || seen.has(id)) continue
    seen.add(id)
    const retired = a.status === 'retired' || !!a.retired
    // catalog 里的 status 是 spawn 时的快照，不会自己变回 idle：以 sessionRuns / 服务端实时状态为准
    const status = resolveAgentStatus(store.sessionRuns[id]?.status, a.status, { retired })
    list.push({ id, name: a.name || id, label: a.label || '', status, retired, model: a.model || '', lastActivity: a.lastActivity || '' })
  }
  return list
})
const runningAgents = computed(() => childAgents.value.filter(n => !n.retired && (n.status === 'running' || n.status === 'waiting-approval')).length)

function openAgentSession(id: string) {
  dockPanel.value = ''
  openSession(id)
}
function agentStatusText(n: { status: string; retired: boolean }): string {
  if (n.retired || n.status === 'retired') return '已归档'
  if (n.status === 'running') return '运行中'
  if (n.status === 'waiting-approval') return '待确认'
  return '空闲'
}
const msgAgentId = ref('')
const msgAgentText = ref('')
const msgSending = ref(false)
function toggleAgentMsg(id: string) {
  if (msgAgentId.value === id) { msgAgentId.value = ''; msgAgentText.value = ''; return }
  msgAgentId.value = id
  msgAgentText.value = ''
}
async function sendAgentMsg(id: string) {
  const text = msgAgentText.value.trim()
  if (!text || msgSending.value) return
  msgSending.value = true
  try {
    await api.message(id, text)
    toast('指令已发送给子代理')
    msgAgentId.value = ''
    msgAgentText.value = ''
    void refreshAgents()
  } catch (e: any) { toast('发送失败：' + e.message, true) }
  finally { msgSending.value = false }
}
async function stopAgentById(id: string) {
  try {
    await api.interrupt({ sessionId: id, level: 'hard' })
    toast('已请求停止该子代理')
    setTimeout(() => { void refreshAgents() }, 200)
  } catch (e: any) { toast('停止失败：' + e.message, true) }
}
let agentsTimer: any = null
function stopAgentsPoll() { if (agentsTimer) { clearInterval(agentsTimer); agentsTimer = null } }
watch(dockPanel, (p, prev) => {
  if (p === 'agents' || prev === 'agents') {
    stopAgentsPoll()
    if (p === 'agents') {
      void refreshAgents()
      agentsTimer = setInterval(() => { void refreshAgents() }, 2500)
    } else {
      msgAgentId.value = ''; msgAgentText.value = ''
    }
  }
})
watch(() => store.sessionId, () => { msgAgentId.value = ''; msgAgentText.value = '' })

// ---------- 滚动：底部跟随、向上翻页、回到底部胶囊 ----------
const scrollEl = ref<HTMLElement | null>(null)
const dpBodyEl = ref<HTMLElement | null>(null)
const userScrolled = ref(false)
let topBusy = false

async function revealOlder() {
  const el = scrollEl.value
  if (!el || topBusy) return
  if (hiddenRowCount.value <= 0 && !store.hasMore) return
  topBusy = true
  try {
    const prevHeight = el.scrollHeight
    const prevTop = el.scrollTop
    let changed = revealMoreRows()
    if (!changed) changed = await loadOlderEvents()
    if (changed) {
      await nextTick()
      el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
    }
  } finally { topBusy = false }
}

let lastSetTop = -1
function onScroll() {
  const el = scrollEl.value
  if (!el) return
  quotePop.show = false
  const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
  if (fromBottom <= 32) userScrolled.value = false
  else if (lastSetTop < 0 || Math.abs(el.scrollTop - lastSetTop) > 4) userScrolled.value = true
  if (el.scrollTop < 80) void revealOlder()
}
function onWheel(e: WheelEvent) {
  if (e.deltaY < 0) { lastSetTop = -1; userScrolled.value = true }
}

let stickTimer: any = null
function cancelStick() {
  if (stickTimer === null) return
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(stickTimer)
  clearTimeout(stickTimer)
  stickTimer = null
}
function applyStickToBottom() {
  stickTimer = null
  if (userScrolled.value) return
  const el = scrollEl.value
  if (el) { el.scrollTop = el.scrollHeight; lastSetTop = el.scrollTop }
}
function scheduleStickToBottom() {
  if (userScrolled.value || stickTimer !== null) return
  stickTimer = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(() => applyStickToBottom())
    : setTimeout(() => applyStickToBottom(), 16)
}

function scrollToBottom() {
  cancelStick()
  userScrolled.value = false
  nextTick(() => {
    const el = scrollEl.value
    if (el) { el.scrollTop = el.scrollHeight; lastSetTop = el.scrollTop }
  })
}

const contentWrapEl = ref<HTMLElement | null>(null)
let resizeObserver: ResizeObserver | null = null
onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && contentWrapEl.value) {
    resizeObserver = new ResizeObserver(() => { if (!userScrolled.value) scheduleStickToBottom() })
    resizeObserver.observe(contentWrapEl.value)
  }
})
onUnmounted(() => { resizeObserver?.disconnect(); resizeObserver = null })

watch([() => store.events.length, livePaintTick], () => {
  if (!userScrolled.value) scheduleStickToBottom()
})
watch(() => sessionQueue.value.length, () => { if (!userScrolled.value) scrollToBottom() })
// dock 面板内联展开/收起：不遮盖对话，跟随底部时把对话内容整体上移并保持最新内容贴住面板
watch([dockPanel, () => (dockPanel.value ? todos.value.length : 0)], async ([p]) => {
  await nextTick()
  const el = scrollEl.value
  if (el && !userScrolled.value) el.scrollTop = el.scrollHeight
  if (p === 'todos' && dpBodyEl.value) dpBodyEl.value.scrollTop = 0
})

async function resumeQueueNow() {
  if (!store.sessionId) return
  try {
    await api.resumeQueue(store.sessionId)
    store.queueHold = false
    toast('已继续队列')
    setTimeout(() => { void refreshRunState?.() }, 100)
  } catch (e: any) { toast('继续队列失败：' + e.message, true) }
}

const hasLiveTurn = computed(() => {
  const list = visibleTimeline.value
  const last = list[list.length - 1]
  return !!(last && last.kind === 'assistant' && last.live)
})

// ---------- 桌面通知 ----------
function notify(title: string, body: string) {
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  try { new Notification(title, { body: String(body || '').replace(/\s+/g, ' ').slice(0, 120), tag: 'aganto-' + store.sessionId }) } catch { /* ignore */ }
}
watch(() => pendingApproval.value?.approvalId, (id) => {
  if (id) notify('Aganto 需要你的确认', '有操作等待授权')
})
watch(() => store.run?.status, (n, o) => {
  if (o === 'running' && n !== 'running') {
    clearDelta(); store.llmRetry = null; store.stopArmed = false
    refreshProjectUsage(); refreshContextEstimate()
    if (n === 'idle') {
      void loadJobs()
      const last = [...store.events].reverse().find((e: any) => e.t === 'run.finished')
      if (last?.payload?.stopReason === 'error') notify('Aganto 任务出错', errorCardPresentation(classifyError(last.payload.error || ''), { hadProgress: true }).title)
      else if (last?.payload?.finalText) notify('Aganto 任务完成', last.payload.finalText)
    }
  }
})
watch(() => store.sessionId, () => {
  dockPanel.value = ''; editingQueueId.value = ''; kebab.value = false
  renamingHeader.value = false
  findOpen.value = false
  quotePop.show = false
  userScrolled.value = false
  for (const k of Object.keys(unclamped)) delete unclamped[k]
  scrollToBottom()
})

// ---------- Esc 两次中断 ----------
let armTimer: any = null
function disarmStop() { store.stopArmed = false; clearTimeout(armTimer) }
async function hardStop() {
  disarmStop()
  if (!store.sessionId) return
  try {
    await api.interrupt({ sessionId: store.sessionId, level: 'hard' })
    store.queueHold = true // 硬停后队列暂停，需显式继续
  }
  catch (e: any) { toast('停止失败：' + e.message, true) }
}

function onGlobalKey(e: KeyboardEvent) {
  if (e.isComposing) return
  const mod = e.metaKey || e.ctrlKey
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && !store.modal && !document.querySelector('.ui-dialog__overlay')) {
    e.preventDefault()
    openFind()
    return
  }
  if (e.repeat) return
  if (store.modal) return
  if (document.querySelector('.ui-dialog__overlay')) return
  if (e.key !== 'Escape') return
  // 已经有人处理过这次 Esc（菜单关闭 / 对话框关闭）就不要再顺手 arm Stop
  if (e.defaultPrevented) return
  if (findOpen.value) { closeFind(); e.preventDefault(); return }
  if (kebab.value || dockPanel.value) { kebab.value = false; dockPanel.value = ''; e.preventDefault(); return }
  if (renamingHeader.value) { cancelHeaderRename(); e.preventDefault(); return }
  if (pendingApproval.value) return
  if (running.value) {
    e.preventDefault()
    if (store.stopArmed) hardStop()
    else {
      store.stopArmed = true
      clearTimeout(armTimer)
      armTimer = setTimeout(() => { store.stopArmed = false }, 2200)
    }
  }
}

const composerRef = ref<any>(null)
function onFocusComposerEvent() {
  nextTick(() => composerRef.value?.focus?.())
}
function onDocClickClose(e: MouseEvent) {
  kebab.value = false; dockPanel.value = ''
  const t = e.target as HTMLElement | null
  if (!t?.closest?.('.quote-pop')) quotePop.show = false
}

function onScrollAreaClick(e: MouseEvent) {
  const target = e.target as HTMLElement
  if (target === scrollEl.value || target.classList.contains('content-wrap')) {
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    composerRef.value?.focus?.()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKey)
  document.addEventListener('click', onDocClickClose)
  window.addEventListener('aganto:focus-composer', onFocusComposerEvent)
  scrollToBottom()
  void loadJobs()
})
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKey)
  document.removeEventListener('click', onDocClickClose)
  window.removeEventListener('aganto:focus-composer', onFocusComposerEvent)
  cancelStick()
  clearTimeout(armTimer)
  clearTimeout(flashTimer)
  stopJobsPoll()
  stopAgentsPoll()
  document.title = 'Aganto'
})
</script>

<template>
  <section class="chat-view">
    <div class="chat-main">
      <header class="chat-header" @click.stop>
        <button class="icon-btn" type="button" :title="props.sideCollapsed ? '展开侧边栏' : '收起侧边栏'" @click="emit('toggle-side')">
          <Icon name="panel-left" size="sm" />
        </button>
        <div class="ch-id">
          <template v-if="inChildSession">
            <button class="ch-crumb" type="button" title="返回父会话" @click="openSession(crumb[crumb.length - 1].id)">
              <Icon name="arrow-left" size="xs" class="crumb-ic" />
              <span class="crumb-name">{{ crumb[crumb.length - 1].name }}</span>
            </button>
            <span class="ch-sep">/</span>
            <span class="tag sub-tag">子会话</span>
          </template>
          <span v-if="projName" class="ch-ws" :title="store.session?.cwd || proj?.path">{{ projName }}</span>
          <span v-if="projName" class="ch-sep">/</span>
          <input
            v-if="renamingHeader"
            ref="headerRenameEl"
            v-model="renameDraft"
            class="ch-rename"
            type="text"
            placeholder="会话标题"
            @keydown.enter.stop.prevent="commitHeaderRename"
            @keydown.esc.stop.prevent="cancelHeaderRename"
            @blur="commitHeaderRename"
            @click.stop
          />
          <span v-else class="ch-ses" :title="store.sessionId ? '双击重命名会话' : undefined" @dblclick="startHeaderRename">
            {{ store.projectId ? sessionTitle(store.session?.name) : '未选择项目' }}
          </span>
          <span v-if="store.run?.status === 'waiting-approval'" class="tag warn">待确认</span>
          <span v-if="store.sessionId && planModeActive" class="tag blue plan-h-tag">计划模式</span>
          <span v-if="isSessionRetired" class="tag arch-tag">已归档</span>
        </div>

        <template v-if="store.sessionId">
          <button class="icon-btn" :class="{ on: store.infoOpen }" type="button" title="会话详情（用量 / 上下文占用）" @click="store.infoOpen = !store.infoOpen">
            <Icon name="panel-right" size="sm" />
          </button>
          <div class="pop-pos">
            <button class="icon-btn" :class="{ on: kebab }" type="button" title="更多操作" @click.stop="kebab = !kebab; dockPanel = ''">
              <Icon name="dots" size="sm" />
            </button>
            <div v-if="kebab" class="menu down right header-kebab" style="min-width:228px" @click.stop>
              <button class="menu-item" type="button" @click="startHeaderRename"><Icon class="mi-icon" name="pencil" size="sm" />重命名会话</button>
              <button class="menu-item" type="button" @click="kebab = false; store.modal = 'context'"><Icon class="mi-icon" name="layers" size="sm" />上下文裁切</button>
              <button class="menu-item" type="button" @click="kebab = false; forkLatest()"><Icon class="mi-icon" name="git-fork" size="sm" />从最新处分叉会话</button>
              <button class="menu-item" type="button" @click="kebab = false; forkLatest('worktree')"><Icon class="mi-icon" name="git-fork" size="sm" />分叉会话</button>
              <button class="menu-item" type="button" @click="undoLastRun"><Icon class="mi-icon" name="undo" size="sm" />撤销最近回合的文件修改</button>
              <div class="menu-sep"></div>
              <button class="menu-item" type="button" @click="copyAll"><Icon class="mi-icon" name="copy" size="sm" />复制全部对话</button>
              <SessionExportMenuItem :session-id="store.sessionId" side="left" @done="kebab = false" />
              <button class="menu-item" type="button" @click="copySessionId"><Icon class="mi-icon" name="copy" size="sm" />复制 Session ID</button>
              <button class="menu-item" type="button" @click="copyLink"><Icon class="mi-icon" name="link" size="sm" />复制新设备登录链接</button>
              <div class="menu-sep"></div>
              <button v-if="isSessionRetired" class="menu-item ctx-restore" type="button" @click="onRestoreCurrent"><Icon class="mi-icon" name="undo" size="sm" />恢复会话</button>
              <button v-else class="menu-item ctx-archive" type="button" @click="onArchiveCurrent"><Icon class="mi-icon" name="archive" size="sm" />归档会话</button>
              <button class="menu-item danger" type="button" @click="kebab = false; deleteDlg = true"><Icon class="mi-icon" name="trash" size="sm" />删除会话</button>
            </div>
          </div>
        </template>
      </header>

      <div v-if="findOpen" class="find-bar" @click.stop>
        <Icon name="search" size="sm" class="fb-ic" />
        <input
          ref="findInputEl" v-model="findQuery" type="text" class="find-input"
          placeholder="在当前会话已加载消息中查找…" aria-label="会话内查找"
          @keydown="onFindKeydown"
        />
        <span class="find-count mono" data-testid="find-count">{{ findMatches.length ? `${currentHitIndex + 1}/${findMatches.length}` : '0/0' }}</span>
        <button class="icon-btn xs" type="button" title="上一个（Shift+Enter）" :disabled="!findMatches.length" @click="stepFind(-1)"><Icon name="chevron-up" size="sm" /></button>
        <button class="icon-btn xs" type="button" title="下一个（Enter）" :disabled="!findMatches.length" @click="stepFind(1)"><Icon name="chevron-down" size="sm" /></button>
        <button v-if="store.hasMore" class="lnk muted find-more" type="button" :disabled="store.loadingOlder" @click="loadOlderEvents().then(() => jumpToHit(true))">加载更早</button>
        <button class="icon-btn xs find-close-btn" type="button" title="关闭查找（Esc）" @click="closeFind"><Icon name="close" size="sm" /></button>
      </div>

      <div class="chat-body" :class="{ 'wi-pinned': busy }">
        <div class="chat-scroll" ref="scrollEl" @scroll.passive="onScroll" @wheel.passive="onWheel" @click="onScrollAreaClick" @mouseup="onSelectMouseUp">
          <div ref="contentWrapEl" class="content-wrap">
            <div v-if="hiddenRowCount > 0 || store.hasMore" class="top-sentinel">
              <button class="top-sentinel-btn" type="button" :disabled="store.loadingOlder" @click="revealOlder">
                <Spinner v-if="store.loadingOlder" size="xs" />
                <span>{{ store.loadingOlder ? '正在加载…' : '加载更早的消息' }}</span>
              </button>
            </div>

            <div v-for="(item, idx) in visibleTimeline" :key="store.sessionId + ':' + item.key" class="tl-item-wrap" :data-item-key="item.key" :class="{ 'find-flash': flashKey === item.key }">
              <div v-if="item.kind === 'user'" class="u-turn">
                <div class="u-bub">
                  <div v-if="item.attachments.length || item.contextRefs?.length" class="u-atts">
                    <span v-for="rp in (item.contextRefs || [])" :key="'ref-' + rp" class="u-ref-chip" :title="rp">
                      <Icon name="file-text" size="xs" /><span class="u-att-name">{{ refBase(rp) }}</span>
                    </span>
                    <template v-for="(a, ai) in item.attachments" :key="ai">
                      <a v-if="evImage(a)" class="u-att-img" :href="blobImageSrc(a)" target="_blank" rel="noopener" :title="a.name">
                        <img :src="blobImageSrc(a)" :alt="a.name || '图片附件'" loading="lazy" />
                      </a>
                      <span v-else class="u-att-doc" :title="a.name">
                        <Icon name="file-text" size="sm" />
                        <span class="u-att-name">{{ a.name }}</span>
                        <span class="u-att-size">{{ fmtBytes(a.size) }}</span>
                      </span>
                    </template>
                  </div>
                  <div v-if="item.text" class="u-text-wrap" :class="{ 'is-clamped': isClamped(item) }">
                    <div class="u-text">{{ item.text }}</div>
                    <button v-if="isLong(item.text)" class="u-text-toggle" type="button" :aria-expanded="!isClamped(item)" @click="toggleClamp(item.key)">
                      <span>{{ isClamped(item) ? '展开全文' : '收起' }}</span>
                      <Icon class="tt-car" :class="{ up: !isClamped(item) }" name="chevron-down" size="xs" />
                    </button>
                  </div>
                </div>
                <div class="u-meta">
                  <span v-if="item.source !== 'user'" class="src-tag">{{ item.source === 'agent-message' ? '代理消息' : '子代理结果' }}</span>
                  <span class="u-time">{{ hhmm(item.ts) }}</span>
                  <button v-if="item.text" class="u-op" type="button" title="复制" @click="copyUser(item.text)"><Icon name="copy" size="xs" /></button>
                  <button class="u-op" type="button" title="从此处分支（不含本条消息，原消息预填输入框）" @click="forkBeforeUser(item as UserTurn)"><Icon name="git-fork" size="xs" /></button>
                </div>
              </div>

              <AssistantTurn v-else-if="item.kind === 'assistant'" :turn="item as AssistantTurnType" :reveal="item.key === currentHitKey && findOpen" :continued="idx < visibleTimeline.length - 1" :busy="errorBusy" @fork="fork" @error-action="(act: ErrorAction) => onTurnErrorAction(item as AssistantTurnType, act)" @undo="undoRun" />

              <BlockList
                v-else-if="item.kind === 'cue'"
                :blocks="[{ kind: 'notice', key: item.key, label: item.label, text: item.text }]"
              />

              <div v-else class="compact-divider" :class="item.tone === 'warn' ? 'warn' : item.tone === 'error' ? 'err' : ''">
                <span class="cd-line"></span>
                <span class="cd-label">{{ item.text }}</span>
                <span class="cd-line"></span>
              </div>
            </div>

            <div v-if="running && !hasLiveTurn" class="a-msg-standalone">
              <LiveDelta variant="standalone" />
            </div>

            <div v-if="store.queueHold && !running" class="q-stack">
              <div class="q-head q-hold">
                <Icon name="pause" size="sm" />
                <span>队列已暂停</span>
                <button class="lnk" type="button" @click="resumeQueueNow">继续队列</button>
              </div>
            </div>
            <div v-if="sessionQueue.length" class="q-stack">
              <div class="q-head">
                <Icon name="mail" size="sm" />
                <span>队列 · {{ sessionQueue.length }} 个任务等待发送</span>
              </div>
              <div v-for="q in sessionQueue" :key="q.id" class="q-turn">
                <button class="q-act q-send" type="button" title="立即发送（当前步骤后插入）" :disabled="!!sendingQueueId" @click="sendQueueNow(q.id)">
                  <Icon name="arrow-up" size="sm" />
                </button>
                <div class="u-bub q-bub">
                  <input
                    v-if="editingQueueId === q.id"
                    class="q-input" type="text" v-model="editingQueueText"
                    @blur="commitEditQueue" @keydown.enter.prevent="commitEditQueue" @keydown.esc.stop="cancelEditQueue"
                  />
                  <span v-else class="q-text" title="点击编辑" @click="startEditQueue(q)">{{ q.text || '（仅附件）' }}</span>
                  <span v-if="q.attachments?.length" class="tag">{{ q.attachments.length }} 附件</span>
                  <span v-if="q.mode === 'insert'" class="tag blue">立即插入</span>
                </div>
                <button class="q-act q-rm" type="button" title="移除队列消息" @click="delQueue(q.id)">
                  <Icon name="close" size="sm" />
                </button>
              </div>
            </div>

            <div v-if="!visibleTimeline.length && !running" class="empty-hero">
              <template v-if="store.projectId">
                <div class="hero-ws">{{ projName }}</div>
                <div class="hero-path mono" :title="proj?.path">{{ proj?.path }}</div>
              </template>
              <template v-else>
                <div class="hero-ws">Aganto</div>
                <button class="btn sm pri hero-add" type="button" @click="store.modal = 'project'">添加项目目录</button>
              </template>
            </div>
          </div>
        </div>

        <Transition name="jp">
          <button v-if="userScrolled" class="jump-pill" type="button" @click="scrollToBottom">
            <Icon name="arrow-down" size="sm" /><span>回到底部</span>
          </button>
        </Transition>

        <WorkingIndicator />
      </div>

      <button
        v-if="quotePop.show" type="button" class="quote-pop"
        :style="{ left: quotePop.x + 'px', top: quotePop.y + 'px' }"
        @mousedown.prevent @click.stop="applyQuoteToComposer"
      ><Icon name="message" size="xs" /><span>引用到输入框</span></button>

      <div v-if="store.projectId" class="dock" @click.stop>
        <div class="dock-inner">
          <div v-if="store.stopArmed && running" class="composer-tip" role="status">
            <Icon name="info" size="sm" class="ct-ic" />
            <span class="ct-text">再按一次 Esc 立即中断当前任务</span>
            <button class="icon-btn xs" type="button" title="取消" @click="disarmStop"><Icon name="close" size="xs" /></button>
          </div>

          <div v-if="todos.length || childAgents.length || jobs.length" class="workbar-wrap">
            <div v-if="dockPanel" class="dock-panel">
              <div class="dp-head">
                <Icon :name="dockPanel === 'todos' ? 'check-list' : dockPanel === 'agents' ? 'sparkles' : 'terminal'" size="sm" class="dp-ic" />
                <span class="dp-title">{{ dockPanel === 'todos' ? '任务进度' : dockPanel === 'agents' ? '子代理' : '后台任务' }}</span>
                <span class="dp-meta">{{ dockPanel === 'todos' ? `${todoDone}/${todos.length}` : dockPanel === 'agents' ? `${runningAgents} 个运行中` : jobSummaryLabel(jobs) }}</span>
                <span class="sp"></span>
                <button class="icon-btn xs" type="button" title="关闭" @click="dockPanel = ''"><Icon name="close" size="sm" /></button>
              </div>
              <div ref="dpBodyEl" class="dp-body">
                <template v-if="dockPanel === 'todos'">
                  <div v-for="(td, i) in sortedTodos" :key="i" class="td-row" :class="`s-${td.status}`">
                    <span class="td-glyph">
                      <Spinner v-if="td.status === 'in_progress'" size="xs" />
                      <Icon v-else-if="td.status === 'completed'" name="circle-check-filled" size="md" />
                      <Icon v-else name="circle-empty" size="md" />
                    </span>
                    <span class="td-title">{{ td.content || td.activeForm }}</span>
                  </div>
                </template>
                <template v-else-if="dockPanel === 'agents'">
                  <div v-for="n in childAgents" :key="n.id" class="ag-item">
                    <div class="ag-row">
                      <Icon name="sparkles" size="sm" class="ag-ic" />
                      <div class="ag-main">
                        <div class="ag-line1">
                          <span class="ag-name" :title="n.name">{{ n.name }}</span>
                          <span class="ag-status" :class="{ run: n.status === 'running' }">{{ agentStatusText(n) }}</span>
                        </div>
                        <div v-if="n.model || n.label" class="ag-sub" :title="n.lastActivity || n.label">
                          <span v-if="n.model" class="mono">{{ n.model }}</span><span v-if="n.model && n.label"> · </span><span>{{ n.label }}</span>
                        </div>
                      </div>
                      <button class="lnk" type="button" @click="openAgentSession(n.id)">查看</button>
                      <button v-if="!n.retired" class="lnk" type="button" :data-agent-msg="n.id" @click="toggleAgentMsg(n.id)">消息</button>
                      <button v-if="!n.retired && (n.status === 'running' || n.status === 'waiting-approval')" class="lnk danger" type="button" :data-agent-stop="n.id" @click="stopAgentById(n.id)">停止</button>
                    </div>
                    <div v-if="msgAgentId === n.id" class="ag-msg-row">
                      <input type="text" v-model="msgAgentText" class="ag-msg-input" placeholder="给该子代理发送新指令（空闲立即执行，运行中步骤间注入）" @keydown.enter.prevent="sendAgentMsg(n.id)" />
                      <button class="btn xs pri" type="button" :disabled="!msgAgentText.trim() || msgSending" @click="sendAgentMsg(n.id)">发送</button>
                    </div>
                  </div>
                  <div v-if="!childAgents.length" class="meta-line">暂无子代理</div>
                </template>
                <template v-else>
                  <div v-for="j in jobs" :key="j.id" class="jb-row">
                    <div class="jb-head">
                      <Icon name="terminal" size="sm" class="ag-ic" />
                      <span class="jb-cmd mono" :title="j.command">{{ oneLine(j.command, 80) }}</span>
                      <span class="jb-status" :class="{ run: jobIsActive(j), err: !jobIsActive(j) && j.exitCode != null && j.exitCode !== 0 }">{{ jobStatusText(j) }}</span>
                      <button class="lnk" type="button" @click="toggleJobDetail(j)">{{ jobDetailId === j.id ? '收起' : '输出' }}</button>
                      <button v-if="jobIsActive(j)" class="lnk danger" type="button" @click="killJobById(j.id)">终止</button>
                    </div>
                    <pre v-if="jobDetailId === j.id && jobDetail" class="jb-out mono">{{ jobDetail.output || (jobDetail.outputUnavailable ? '（宿主重启，输出不可用）' : '（暂无输出）') }}</pre>
                  </div>
                  <div v-if="!jobs.length" class="meta-line">暂无后台任务</div>
                </template>
              </div>
            </div>

            <div class="workbar">
              <button v-if="todos.length" type="button" class="chip-trigger todo-chip" :class="{ open: dockPanel === 'todos' }" :title="todoSum.text + '（点击展开任务清单）'" @click="toggleDockPanel('todos')">
                <Icon name="check-list" size="sm" class="tc-ic" />
                <span class="ct-progress">
                  <span class="tc-head">当前进度 {{ todoSum.done }}/{{ todoSum.total }}</span>
                  <span v-for="(t, i) in todoSum.displayTitles" :key="i" class="tc-line">{{ t }}</span>
                </span>
              </button>
              <button v-if="childAgents.length" type="button" class="chip-trigger" :class="{ open: dockPanel === 'agents' }" @click="toggleDockPanel('agents')">
                <Icon name="sparkles" size="sm" /><span>子代理</span>
                <span v-if="runningAgents" class="ct-run">{{ runningAgents }} 运行中</span>
                <span v-else class="ct-count">{{ childAgents.length }}</span>
              </button>
              <button v-if="jobs.length" type="button" class="chip-trigger" :class="{ open: dockPanel === 'jobs' }" @click="toggleDockPanel('jobs')">
                <Icon name="terminal" size="sm" /><span>后台任务</span>
                <span v-if="runningJobs.length" class="ct-run">{{ runningJobs.length }} 运行中</span>
                <span v-else class="ct-count">{{ jobs.length }}</span>
              </button>
            </div>
          </div>

          <ApprovalCard />
          <PlanCard v-if="!pendingApproval" />
          <QuestionCard v-if="!pendingApproval && !pendingPlan" />
          <Composer ref="composerRef" />
        </div>
      </div>
    </div>

    <InfoPanel v-if="store.infoOpen && store.sessionId" @close="store.infoOpen = false" />

    <ConfirmDialog
      v-if="deleteDlg"
      title="删除会话"
      :desc="`永久删除「${sessionTitle(store.session?.name)}」的记录，不影响项目文件。`"
      confirm-text="永久删除"
      cancel-text="取消"
      danger
      @cancel="deleteDlg = false"
      @confirm="confirmDeleteCurrent"
    />
  </section>
</template>

<style scoped>
.chat-view { display: flex; width: 100%; height: 100%; min-height: 0; min-width: 0; background: var(--color-bg); }
.chat-main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; position: relative; }

.chat-header {
  flex: none; display: flex; align-items: center; gap: var(--space-2);
  height: var(--panel-head-h); padding: 0 var(--space-4);
  border-bottom: var(--p-hairline) solid var(--color-line);
  background: var(--color-topbar-bg-frost);
  -webkit-backdrop-filter: saturate(150%) blur(12px); backdrop-filter: saturate(150%) blur(12px);
  position: relative; z-index: var(--z-sticky); user-select: none;
}
.ch-id { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; margin-left: 4px; }
.ch-crumb {
  display: inline-flex; align-items: center; gap: 4px; max-width: 180px; flex: none;
  height: 22px; padding: 0 8px; border: none; border-radius: var(--radius-full);
  background: var(--color-selected); color: var(--color-text-muted);
  font-family: var(--font-ui); font-size: var(--text-xs); cursor: pointer;
  transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out);
}
.ch-crumb:hover { background: var(--color-selected-hover); color: var(--color-text); }
.crumb-ic { transform: rotate(90deg); flex: none; }
.crumb-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub-tag { flex: none; background: var(--color-fill-2); color: var(--color-text-muted); }
.ch-ws { color: var(--color-text-muted); font-size: var(--text-base); font-weight: var(--weight-medium); flex: none; max-width: 32%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-sep { color: var(--color-text-faint); flex: none; font-size: var(--text-sm); }
.ch-ses { color: var(--color-text); font-weight: var(--weight-medium); font-size: var(--text-base); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: default; }
.arch-tag { background: var(--color-fill-2); color: var(--color-text-muted); flex: none; }
.ch-rename { width: min(320px, 60%); height: 28px; font-size: var(--text-sm); }

.chat-body { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.chat-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.content-wrap {
  max-width: var(--p-content-max); margin: 0 auto;
  padding: var(--space-4) var(--space-5) var(--space-5);
  display: flex; flex-direction: column; min-height: 100%;
}
.content-wrap > * + * { margin-top: var(--chat-turn-gap, 16px); }
.tl-item-wrap { min-width: 0; border-radius: var(--radius-lg); transition: background-color 0.9s var(--ease-out); }
.tl-item-wrap.find-flash { background-color: var(--color-accent-soft); box-shadow: 0 0 0 6px var(--color-accent-soft); }
.plan-h-tag { flex: none; }

.find-bar {
  flex: none; display: flex; align-items: center; gap: var(--space-1-5);
  margin: var(--space-2) auto 0; width: min(var(--p-content-max), calc(100% - 32px));
  padding: 4px 8px; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg);
  background: var(--color-surface-raised); box-shadow: var(--shadow-sm);
}
.fb-ic { color: var(--color-text-faint); flex: none; }
.find-input { flex: 1; min-width: 0; border: none; background: transparent; box-shadow: none; height: 26px; padding: 0; font-size: var(--text-sm); }
.find-input:focus { border: none; box-shadow: none; }
.find-count { flex: none; font-size: var(--text-xs); color: var(--color-text-muted); min-width: 36px; text-align: center; }
.find-more { flex: none; font-size: var(--text-xs); }

.u-ref-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 200px;
  padding: 3px 8px; border-radius: var(--radius-sm); background: var(--color-fill-1); color: var(--color-text-muted);
  font-size: var(--text-xs);
}
.u-ref-chip :deep(.kw-icon) { color: var(--color-text-faint); flex: none; }

.quote-pop {
  position: fixed; z-index: var(--z-overlay);
  display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 10px;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-full);
  background: var(--color-surface-raised); color: var(--color-text); font-size: var(--text-xs); font-family: var(--font-ui);
  box-shadow: var(--shadow-md); cursor: pointer;
}
.quote-pop:hover { background: var(--color-hover); }

.top-sentinel { display: flex; justify-content: center; align-items: center; min-height: 28px; margin-bottom: 4px; }
.top-sentinel-btn {
  display: inline-flex; align-items: center; gap: var(--space-1-5);
  padding: 4px 10px; border: none; border-radius: var(--radius-full); background: transparent;
  color: var(--color-text-faint); font-size: var(--text-xs); cursor: pointer;
}
.top-sentinel-btn:hover { color: var(--color-text); background: var(--color-hover); }

/* 用户气泡（kimi .u-bub：无描边、12px 圆角、最大 min(640px, 78%)） */
.u-turn { display: flex; flex-direction: column; align-items: flex-end; width: 100%; }
.u-bub {
  max-width: min(640px, 78%); background: var(--color-user-bubble-bg); color: var(--color-text);
  border: none; border-radius: var(--radius-lg); padding: 10px 12px;
  font-size: var(--content-font-size); line-height: 1.5;
}
.u-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.u-atts { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-1-5); margin-bottom: var(--space-2); }
.u-att-img { display: block; border-radius: var(--radius-md); overflow: hidden; background: var(--color-well); }
.u-att-img img { display: block; max-width: min(240px, 56vw); max-height: 200px; object-fit: contain; }
.u-att-doc {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 8px;
  border-radius: var(--radius-md); background: var(--color-fill-1);
  font-size: var(--text-xs); color: var(--color-text);
}
.u-att-doc svg { color: var(--color-text-muted); flex: none; }
.u-att-name { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.u-att-size { color: var(--color-text-faint); font-size: var(--text-2xs); }

.u-text-wrap { position: relative; display: flex; flex-direction: column; align-items: center; }
.u-text-wrap.is-clamped > .u-text {
  max-height: calc(10 * 1.5em); overflow: hidden; width: 100%;
  mask-image: linear-gradient(to bottom, black calc(100% - 4em), transparent calc(100% - 0.6em));
  -webkit-mask-image: linear-gradient(to bottom, black calc(100% - 4em), transparent calc(100% - 0.6em));
}
.u-text-toggle {
  display: inline-flex; align-items: center; gap: 4px;
  border: none; border-radius: var(--radius-full);
  background: var(--color-surface-raised); box-shadow: var(--shadow-sm); color: var(--color-text-muted);
  font-size: var(--text-xs); line-height: 1; padding: 7px 12px; margin-top: 6px; cursor: pointer; white-space: nowrap;
  transition: box-shadow var(--duration-base) var(--ease-out);
}
.u-text-wrap.is-clamped .u-text-toggle { position: absolute; bottom: 0; left: 50%; transform: translateX(-50%); margin-top: 0; }
.u-text-toggle:hover { box-shadow: var(--shadow-md); color: var(--color-text); }
.tt-car { transition: transform var(--duration-base) var(--ease-out); }
.tt-car.up { transform: rotate(180deg); }

.u-meta { display: flex; align-items: center; gap: 4px; margin-top: 4px; color: var(--color-text-faint); user-select: none; }
.u-meta .u-op { opacity: 0; transition: opacity var(--duration-base) var(--ease-out); }
.u-turn:hover .u-meta .u-op { opacity: 1; }
.u-time { font-size: var(--text-2xs); color: var(--color-text-faint); margin-right: 2px; }
.src-tag { font-size: var(--text-2xs); color: var(--color-text-faint); margin-right: 4px; }
.u-op { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 20px; border: none; border-radius: var(--radius-xs); background: transparent; color: var(--color-text-faint); cursor: pointer; padding: 0; }
.u-op:hover { color: var(--color-text); background: var(--color-hover); }

.a-msg-standalone { display: flex; flex-direction: column; gap: 10px; }
.msg-standalone { font-size: var(--content-font-size); color: var(--color-text); }

/* 队列（kimi q-stack） */
.q-stack { display: flex; flex-direction: column; gap: var(--space-2); }
.q-hold { color: var(--color-warning); }
.q-hold .lnk { margin-left: auto; color: var(--color-accent); background: none; border: none; cursor: pointer; font-size: var(--text-xs); }
.q-head { display: flex; align-items: center; justify-content: flex-end; gap: 6px; color: var(--color-text-faint); font-size: var(--text-xs); user-select: none; }
.q-head svg { color: var(--color-text-faint); }
.q-turn { display: flex; align-items: center; justify-content: flex-end; gap: 6px; width: 100%; }
.q-bub { opacity: 0.86; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 12px; min-width: 0; }
.q-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--text-sm); line-height: var(--leading-normal); cursor: text; }
.q-input { flex: 1; min-width: 180px; height: 28px; font-size: var(--text-xs); }
.q-act {
  flex: none; width: 26px; height: 26px; border: none; border-radius: var(--radius-full);
  background: transparent; color: var(--color-text-faint); display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; transition: background var(--duration-fast), color var(--duration-fast);
}
.q-act:hover { background: var(--color-hover); color: var(--color-text); }
.q-rm:hover { background: var(--color-danger-soft); color: var(--color-danger); }

/* 空态首页 */
.empty-hero {
  margin: auto 0; padding: 12vh 0 var(--space-6);
  display: flex; flex-direction: column; align-items: center; text-align: center; gap: 8px; user-select: none;
}
.hero-ws { font-size: 24px; font-weight: var(--weight-medium); color: var(--color-text); letter-spacing: -0.01em; }
.hero-path { font-size: var(--text-xs); color: var(--color-text-faint); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hero-hint { margin-top: 10px; font-size: var(--text-sm); color: var(--color-text-faint); }
.hero-slash { display: inline-block; padding: 0 5px; border-radius: var(--radius-xs); background: var(--color-fill-1); color: var(--color-text-muted); font-family: var(--font-mono); font-size: var(--text-xs); }
.hero-add { margin-top: var(--space-3); }

/* 回到底部 */
.jump-pill {
  position: absolute; left: 50%; bottom: var(--space-3); transform: translateX(-50%);
  z-index: var(--z-sticky); display: inline-flex; align-items: center; gap: 6px;
  padding: 6px var(--space-3); border: var(--p-hairline) solid var(--color-line);
  border-radius: var(--radius-full); background: var(--color-surface-raised); box-shadow: var(--shadow-sm);
  color: var(--color-text); font-family: var(--font-ui); font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer;
}
.jp-enter-active, .jp-leave-active { transition: opacity var(--duration-base), transform var(--duration-base); }
.jp-enter-from, .jp-leave-to { opacity: 0; transform: translateX(-50%) translateY(8px); }
.chat-body.wi-pinned .jump-pill { bottom: 38px; }

/* dock */
.dock { flex: none; position: relative; padding: 0 var(--space-4) var(--space-3); background: transparent; }
.dock-inner { max-width: var(--p-content-max); margin: 0 auto; position: relative; display: flex; flex-direction: column; }

.composer-tip {
  display: flex; align-items: center; gap: var(--space-2); margin: 0 0 var(--space-2);
  padding: 6px 8px 6px 12px; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg);
  background: var(--color-surface-raised); box-shadow: var(--shadow-xs); color: var(--color-text-muted); font-size: var(--text-xs);
  animation: card-in var(--duration-base) var(--ease-out);
}
.ct-ic { color: var(--color-accent); }
.ct-text { flex: 1; }

.workbar-wrap { position: relative; }
.workbar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 0 2px var(--space-2); }
.chip-trigger {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
  border: none; border-radius: var(--radius-dock-pill); background: var(--color-selected);
  color: var(--color-text); font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer;
  transition: background var(--duration-base) var(--ease-out);
}
.chip-trigger:hover { background: var(--color-selected-hover); }
.chip-trigger.open { background: var(--color-accent-soft); color: var(--color-accent); }
.ct-count { color: var(--color-text-muted); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.todo-chip {
  flex: 1 1 100%; width: 100%; max-width: none; height: auto; max-height: none; min-height: 28px;
  align-items: flex-start; justify-content: flex-start; padding: 6px 10px; overflow: visible;
}
.todo-chip .tc-ic { flex: none; margin-top: 2px; }
.ct-progress { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left; overflow: visible; max-height: none; }
.tc-head { color: var(--color-text-muted); font-size: var(--text-2xs); line-height: 1.4; font-variant-numeric: tabular-nums; }
.tc-line { display: block; width: 100%; white-space: normal; overflow-wrap: anywhere; word-break: break-word; line-height: 1.45; }
.ct-run { color: var(--color-accent); font-size: var(--text-2xs); }

.dock-panel {
  position: relative; width: 100%; margin-bottom: 6px;
  background: var(--color-surface);
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-xl);
  max-height: min(32dvh, 300px); display: flex; flex-direction: column; overflow: hidden;
  user-select: none;
}
.dp-head { flex: none; display: flex; align-items: center; gap: var(--space-2); padding: 12px var(--space-4) 8px; }
.dp-ic { color: var(--color-text-muted); }
.dp-title { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.dp-meta { color: var(--color-text-faint); font-size: var(--text-xs); }
.dp-body { flex: 1; min-height: 0; overflow-y: auto; padding: 4px var(--space-4) 14px; display: flex; flex-direction: column; gap: 6px; }

.td-row { display: flex; align-items: flex-start; gap: var(--space-2); font-size: var(--text-sm); line-height: 20px; color: var(--color-text); }
.td-glyph { width: 18px; height: 18px; margin-top: 1px; display: inline-flex; align-items: center; justify-content: center; flex: none; color: var(--color-fill-4); }
.td-title { flex: 1; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.td-row.s-in_progress .td-glyph { color: var(--color-accent); }
.td-row.s-in_progress .td-title { font-weight: var(--weight-medium); }
.td-row.s-completed .td-title { color: var(--color-text-quaternary); }
.td-row.s-completed .td-glyph { color: var(--color-fill-3); }

.ag-row { display: flex; align-items: center; gap: var(--space-2); padding: 4px 0; font-size: var(--text-sm); }
.ag-ic { color: var(--color-text-faint); flex: none; }
.ag-item { padding: 4px 0; border-top: var(--p-hairline) solid var(--color-line); }
.ag-item:first-child { border-top: none; }
.ag-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ag-line1 { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ag-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text); }
.ag-sub { font-size: var(--text-2xs); color: var(--color-text-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ag-msg-row { display: flex; align-items: center; gap: 6px; margin: 4px 0 4px 24px; }
.ag-msg-input { flex: 1; min-width: 0; height: 28px; font-size: var(--text-xs); }
.ag-status { color: var(--color-text-faint); font-size: var(--text-xs); }
.ag-status.run { color: var(--color-accent); }

.jb-row { display: flex; flex-direction: column; gap: 4px; padding: 4px 0; font-size: var(--text-sm); }
.jb-head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.jb-cmd { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text); font-size: var(--text-xs); }
.jb-status { flex: none; color: var(--color-text-faint); font-size: var(--text-xs); }
.jb-status.run { color: var(--color-accent); }
.jb-status.err { color: var(--color-danger); }
.jb-out { margin: 0; padding: 8px 10px; max-height: 160px; overflow: auto; white-space: pre-wrap; word-break: break-word; background: var(--color-fill-1); border-radius: var(--radius-md); font-size: var(--text-2xs); color: var(--color-text-muted); }

@media (max-width: 900px) {
  .chat-header { padding: 0 var(--space-3); gap: 6px; background: var(--color-bg); -webkit-backdrop-filter: none; backdrop-filter: none; }
  .ch-ws, .ch-sep { display: none; }
  .dock { padding: 0 var(--space-2) var(--space-2); }
  .content-wrap { padding: var(--space-3) var(--space-3) var(--space-4); }
  .dock-panel { max-height: min(30dvh, 240px); }
  .ch-ses { font-size: var(--text-sm); }
}

@media (hover: none) {
  .u-meta .u-op { opacity: 1; }
}
</style>
