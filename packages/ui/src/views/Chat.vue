<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import {
  store, timeline, todos, pendingApproval, sessionUsage, sessionTree,
  toast, clearDelta, type StepRow, type ToolPair,
} from '../store'
import { api } from '../api'
import { openSession, createSession, retireSession, refreshProjectUsage, setPermission } from '../actions'
import {
  fmtTok, fmtDur, fmtCost, fmtTime, pct, oneLine, argSummary, respText, respReasoning,
  sysText, showTip, hideTip, diffLines, isBlob,
  toolLabel, stopReasonLabel, TOOL_OUTCOME_LABELS, undoLabel, QUEUE_MODE_LABELS,
  PERMISSION_OPTIONS, permissionLabel, translateGateReason,
} from '../utils'
import Icon from '../components/Icon.vue'
import Spinner from '../components/Spinner.vue'
import Markdown from '../components/Markdown.vue'

const props = defineProps<{ sideCollapsed?: boolean }>()
const emit = defineEmits<{ 'expand-side': [] }>()

// ---------- 展开状态 ----------
const expThink = reactive<Record<string, boolean>>({})
const expTools = reactive<Record<string, boolean>>({})
const diffs = reactive<Record<string, string>>({})
const diffPath = reactive<Record<string, string>>({})
const blobs = reactive<Record<string, string>>({})
const loading = reactive<Record<string, boolean>>({})

function toggleThink(k: string) { expThink[k] = !expThink[k] }
function toggleTool(c: string) { expTools[c] = !expTools[c] }

// ---------- 步骤展示辅助 ----------
function stepModel(s: StepRow): string {
  return s.req?.payload?.model || s.resp?.payload?.model || store.providers.find(p => p.id === s.req?.payload?.providerId)?.model || '助手'
}
function stepStop(s: StepRow): string { return s.resp?.payload?.stopReason || '' }
function stepUsage(s: StepRow): any { return s.resp?.payload?.usage || null }
function stepDur(s: StepRow): number | null {
  if (s.req?.ts && s.resp?.ts) return s.resp.ts - s.req.ts
  return null
}
function stepSpeed(s: StepRow): number | null {
  const u = stepUsage(s); const d = stepDur(s)
  if (u && d && d > 0) return Math.round(u.outputTokens / (d / 1000))
  return null
}
function toolOutcome(t: ToolPair): string { return t.finished?.payload?.outcome || (t.finished ? 'ok' : 'running') }
function toolOutcomeLabel(t: ToolPair): string { return TOOL_OUTCOME_LABELS[toolOutcome(t)] || toolOutcome(t) }
function toolOk(t: ToolPair): boolean { return toolOutcome(t) === 'ok' }
function toolResultText(t: ToolPair): string {
  const r = t.finished?.payload?.result
  if (r == null) return ''
  if (typeof r === 'string') return r
  if (isBlob(r)) return blobs[r.blobRef] ?? r.preview
  return String(r)
}
function toolBlobRef(t: ToolPair): string {
  const r = t.finished?.payload?.result
  return isBlob(r) ? r.blobRef : ''
}
function canDiff(t: ToolPair): boolean {
  const tool = t.started?.payload?.tool
  return (tool === 'Edit' || tool === 'Write' || tool === 'Delete' || tool === 'Move') && !!t.finished
}

const TOOL_ICONS: Record<string, string> = {
  Read: 'file-text', Edit: 'pencil', Write: 'file-plus', Delete: 'trash', Move: 'arrow-right-left',
  Glob: 'folder', Grep: 'search', Bash: 'terminal', git: 'git-branch', TodoWrite: 'check-list',
  expand: 'expand', subagent: 'sparkles', send_message: 'message', list_agents: 'users',
}
function toolIcon(name: string): string { return TOOL_ICONS[name] || 'box' }

async function loadDiff(callId: string) {
  if (diffs[callId] != null || loading['d' + callId]) { expTools[callId] = true; return }
  loading['d' + callId] = true
  expTools[callId] = true
  try {
    const r = await api.diff(store.sessionId, callId)
    diffs[callId] = r.diff || ''
    diffPath[callId] = r.path || ''
  } catch (e: any) { toast('读取文件变更失败：' + e.message, true) }
  finally { loading['d' + callId] = false }
}
async function loadBlob(refStr: string) {
  if (blobs[refStr] != null || loading['b' + refStr]) return
  loading['b' + refStr] = true
  try {
    const r = await api.blob(refStr)
    blobs[refStr] = r.content ?? ''
  } catch (e: any) { toast('读取完整结果失败：' + e.message, true) }
  finally { loading['b' + refStr] = false }
}

// ---------- 信息面板（用量 / 耗时 / 回放）----------
const showInfo = ref(false)
watch(showInfo, async (v) => {
  if (v) { await nextTick(); if (scrollEl.value) scrollEl.value.scrollTop = 0; userScrolled = true }
})
const useg = computed(() => {
  const u = sessionUsage.value
  const miss = Math.max(0, u.inputTokens - u.cacheHitTokens)
  const total = miss + u.cacheHitTokens + u.outputTokens || 1
  return [
    { cls: 'seg-miss', name: '输入（未命中缓存）', tk: miss, w: miss / total * 100 },
    { cls: 'seg-hit', name: '输入（命中缓存）', tk: u.cacheHitTokens, w: u.cacheHitTokens / total * 100 },
    { cls: 'seg-out', name: '输出', tk: u.outputTokens, w: u.outputTokens / total * 100 },
  ]
})
function segTip(s: any): string {
  const u = sessionUsage.value
  const total = (u.inputTokens + u.outputTokens) || 1
  return `${s.name} · ${fmtTok(s.tk)} Token · 占比 ${(s.tk / total * 100).toFixed(1)}%`
}

interface Block { left: number; width: number; tip: string }
const traj = computed<{ input: Block[]; model: Block[]; tool: Block[]; active: boolean }>(() => {
  const evs = store.events
  let startIdx = -1
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i].t === 'run.started') { startIdx = i; break }
  const active = store.run?.status === 'running'
  const seg = evs.slice(startIdx >= 0 ? startIdx : 0)
  const t0 = seg.length ? seg[0].ts : Date.now()
  let tEnd = t0
  for (const e of seg) if (e.ts > tEnd) tEnd = e.ts
  if (active) tEnd = Math.max(tEnd, Date.now())
  const span = Math.max(1, tEnd - t0)
  const pos = (a: number, b: number) => ({ left: (a - t0) / span * 100, width: Math.max(0.6, (b - a) / span * 100) })
  const input: Block[] = []; const model: Block[] = []; const tool: Block[] = []
  let firstReq = -1
  const toolStart: Record<string, number> = {}
  let lastReq = -1
  for (const e of seg) {
    if (e.t === 'llm.request') { if (firstReq < 0) firstReq = e.ts; lastReq = e.ts }
    else if (e.t === 'llm.response') { const p = pos(lastReq >= 0 ? lastReq : e.ts, e.ts); model.push({ ...p, tip: `模型生成 · ${fmtDur(e.ts - (lastReq >= 0 ? lastReq : e.ts))}` }) }
    else if (e.t === 'tool.started') toolStart[e.payload.callId] = e.ts
    else if (e.t === 'tool.finished') {
      const st = toolStart[e.payload.callId] ?? e.ts
      const p = pos(st, e.ts); tool.push({ ...p, tip: `${toolLabel(e.payload.tool)} · ${TOOL_OUTCOME_LABELS[e.payload.outcome] || e.payload.outcome} · ${fmtDur(e.ts - st)}` })
    }
  }
  if (firstReq >= 0) { const p = pos(t0, firstReq); input.push({ ...p, tip: `准备输入 · ${fmtDur(firstReq - t0)}` }) }
  else if (active) { input.push({ left: 0, width: 100, tip: '正在准备输入…' }) }
  return { input, model, tool, active }
})

const replay = ref<any[] | null>(null)
const showReplay = ref(false)
async function toggleReplay() {
  if (showReplay.value) { showReplay.value = false; return }
  try {
    const r = await api.replay(store.sessionId)
    replay.value = r.steps || []
    showReplay.value = true
    showInfo.value = true
  } catch (e: any) { toast('加载回放失败：' + e.message, true) }
}
function replayText(resp: any): string { return respText(resp?.raw ?? resp) }
function replayReason(resp: any): string { return respReasoning(resp?.raw ?? resp) }

// ---------- 审批 ----------
const remember = ref(false)
const deciding = ref(false)
async function decide(decision: 'approve' | 'reject') {
  const pa = pendingApproval.value
  if (!pa || deciding.value) return
  deciding.value = true
  try {
    await api.approval({ approvalId: pa.approvalId, decision, remember: remember.value || undefined })
    store.serverApproval = null
    remember.value = false
    toast(decision === 'approve' ? '已允许执行' : '已拒绝执行')
  } catch (e: any) { toast('提交确认失败：' + e.message, true) }
  finally { deciding.value = false }
}

// ---------- 输入区 ----------
const draft = ref('')
const sending = ref(false)
const mode = ref<'queue' | 'insert' | 'abort-insert'>(store.settings?.messaging?.defaultMode || 'queue')
watch(() => store.settings?.messaging?.defaultMode, (m) => { if (m) mode.value = m })
const overrideProvider = ref('')
const rewindArm = ref(false)
const running = computed(() => store.run?.status === 'running')
const paused = computed(() => store.run?.status === 'paused')
const phRef = ref<HTMLTextAreaElement | null>(null)
const narrowMq = window.matchMedia('(max-width: 600px)')
const isNarrow = ref(narrowMq.matches)
function onNarrowChange(e: MediaQueryListEvent) { isNarrow.value = e.matches }

const permIcon = computed(() => store.permission === 'manual' ? 'shield' : store.permission === 'full' ? 'zap' : 'shield-check')
const modelLabel = computed(() => {
  if (overrideProvider.value) {
    const p = store.providers.find(x => x.id === overrideProvider.value)
    return p?.model || overrideProvider.value
  }
  const prof = store.profiles.find(p => p.id === (store.session?.profileId || store.profileId))
  const p = store.providers.find(x => x.id === prof?.providerId)
  return p?.model || '跟随模式'
})

async function send() {
  const t = draft.value.trim()
  if (!t || !store.projectId || sending.value) return
  sending.value = true
  try {
    // 首条消息发送时才真正创建会话
    if (!store.sessionId) {
      const ok = await createSession()
      if (!ok || !store.sessionId) return
    }
    const r = await api.run({
      sessionId: store.sessionId, text: t, mode: mode.value,
      providerIdOverride: overrideProvider.value || undefined,
    })
    draft.value = ''
    autosize()
    if (r?.queued) toast('已加入待发送队列')
    else if (r?.runId) toast(mode.value === 'abort-insert' ? '已停止当前任务并发送' : '已开始处理')
  } catch (e: any) { toast('发送失败：' + e.message, true) }
  finally { sending.value = false }
}
function onKeydown(e: KeyboardEvent) {
  if (e.isComposing) return
  // 审批优先：输入框为空时 Enter 允许 / Esc 拒绝
  if (pendingApproval.value && !draft.value.trim()) {
    if (e.key === 'Enter') { e.preventDefault(); decide('approve'); return }
    if (e.key === 'Escape') { e.preventDefault(); decide('reject'); return }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
}
function autosize() {
  const el = phRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, window.innerHeight / 4) + 'px'
}
watch(draft, () => nextTick(autosize))

async function interrupt(level: 'soft' | 'hard' | 'rewind') {
  if (level === 'rewind' && !rewindArm.value) { rewindArm.value = true; setTimeout(() => rewindArm.value = false, 3000); return }
  stopMenu.value = false
  rewindArm.value = false
  try {
    await api.interrupt({ sessionId: store.sessionId, level })
    toast(level === 'soft' ? '将在当前步骤完成后停止' : (level === 'hard' ? '已立即停止' : '已停止并尝试撤销修改'))
  } catch (e: any) { toast('停止失败：' + e.message, true) }
}
async function undo() {
  kebab.value = false
  try {
    const r = await api.undo({ sessionId: store.sessionId, lastN: 1 })
    const n = (r?.results || []).length
    toast(`已撤销最近 ${n} 项修改`)
  } catch (e: any) { toast('撤销失败：' + e.message, true) }
}

// ---------- 队列 ----------
const sessionQueue = computed(() => store.queue.filter(q => q.sessionId === store.sessionId))
const editingQueueId = ref('')
const sendingQueueId = ref('')
function onQueueEdit(id: string, e: any) {
  const v = e?.target?.value
  editingQueueId.value = ''
  if (typeof v === 'string') patchQueue(id, v)
}
async function patchQueue(id: string, text: string) {
  try { await api.patchQueue(id, text) } catch (e: any) { toast('修改队列内容失败：' + e.message, true) }
}
async function delQueue(id: string) {
  try { await api.deleteQueue(id); store.queue = store.queue.filter(q => q.id !== id) } catch (e: any) { toast('移除队列项失败：' + e.message, true) }
}
async function sendQueueNow(id: string) {
  if (sendingQueueId.value) return
  sendingQueueId.value = id
  try {
    const r = await api.sendQueue(id)
    if (r?.runId) toast('已开始处理')
    else toast('将在当前步骤结束后立即发送')
  } catch (e: any) { toast('发送失败：' + e.message, true) }
  finally { sendingQueueId.value = '' }
}

// ---------- 分支 / 归档 / 链接 ----------
async function fork(fromSeq: number) {
  try {
    const r = await api.fork(store.sessionId, fromSeq)
    if (r?.newSessionId) { toast('已创建分支会话'); await openSession(r.newSessionId) }
  } catch (e: any) { toast('创建分支失败：' + e.message, true) }
}
const retireArm = ref(false)
async function retireCurrent() {
  kebab.value = false
  if (!retireArm.value) { retireArm.value = true; setTimeout(() => retireArm.value = false, 3000); toast('再次点击确认归档当前会话'); return }
  retireArm.value = false
  await retireSession(store.sessionId)
}
async function copyLink() {
  kebab.value = false
  try {
    const r = await api.link()
    try { await navigator.clipboard.writeText(r.url); toast('登录链接已复制到剪贴板') }
    catch { toast('已生成链接：' + r.url) }
  } catch (e: any) { toast('获取链接失败：' + e.message, true) }
}

// ---------- dock 面板 / 菜单 ----------
const dockPanel = ref<'' | 'todos' | 'agents'>('')
const permMenu = ref(false)
const modelMenu = ref(false)
const stopMenu = ref(false)
const kebab = ref(false)
function closeMenus() { permMenu.value = modelMenu.value = stopMenu.value = kebab.value = false }
function toggleDockPanel(p: 'todos' | 'agents') { dockPanel.value = dockPanel.value === p ? '' : p }
function onDocClick() { closeMenus(); dockPanel.value = '' }
const todoDone = computed(() => todos.value.filter((t: any) => t.status === 'completed').length)
const childAgents = computed(() => sessionTree.value.filter(n => n.depth > 0))
const runningAgents = computed(() => childAgents.value.filter(n => n.status === 'running').length)

async function pickPermission(m: 'manual' | 'auto' | 'full') { permMenu.value = false; await setPermission(m) }

// ---------- 流式状态文案 ----------
const streamLabel = computed(() => {
  if (store.delta.text) return '正在生成'
  if (Object.keys(store.delta.toolArgs).length) return '正在调用工具'
  if (store.delta.reasoning) return '正在思考'
  return '正在思考'
})

// ---------- 自动滚动 ----------
const scrollEl = ref<HTMLElement | null>(null)
let userScrolled = false
function onScroll() {
  const el = scrollEl.value
  if (!el) return
  userScrolled = el.scrollTop + el.clientHeight < el.scrollHeight - 140
}
watch([() => store.events.length, () => store.delta.text, () => store.delta.reasoning], async () => {
  if (userScrolled) return
  await nextTick()
  const el = scrollEl.value
  if (el) el.scrollTop = el.scrollHeight
})
watch(() => store.run?.status, (n, o) => {
  if (o === 'running' && n !== 'running') { clearDelta(); refreshProjectUsage() }
})
watch(() => store.sessionId, () => {
  showReplay.value = false; replay.value = null; showInfo.value = false; dockPanel.value = ''; editingQueueId.value = ''
  userScrolled = false
  for (const k of Object.keys(expThink)) delete expThink[k]
  for (const k of Object.keys(expTools)) delete expTools[k]
})

// 审批快捷键：Enter 允许 / Esc 拒绝（输入框聚焦时除外）
function onGlobalKey(e: KeyboardEvent) {
  const tag = (e.target as HTMLElement)?.tagName
  const inField = tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT'
  if (pendingApproval.value && !inField) {
    if (e.key === 'Enter') { e.preventDefault(); decide('approve') }
    else if (e.key === 'Escape') { e.preventDefault(); decide('reject') }
    return
  }
  if (e.key === 'Escape') {
    if (dockPanel.value || permMenu.value || modelMenu.value || stopMenu.value || kebab.value) {
      closeMenus(); dockPanel.value = ''; return
    }
    if (running.value && !inField) interrupt('soft')
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  window.addEventListener('keydown', onGlobalKey)
  narrowMq.addEventListener('change', onNarrowChange)
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  window.removeEventListener('keydown', onGlobalKey)
  narrowMq.removeEventListener('change', onNarrowChange)
})

const statusText = computed(() => ({
  running: '运行中', idle: '空闲', 'waiting-approval': '等待确认', paused: '已暂停',
} as Record<string, string>)[store.run?.status || 'idle'] || '空闲')

function sourceLabel(src: string): string {
  if (src === 'agent-message') return '代理消息'
  if (src === 'subagent-settled') return '子代理结果'
  return src
}
</script>

<template>
  <section class="chat-view">
    <!-- ===== 头部 ===== -->
    <header class="chat-header" @click.stop>
      <button v-if="props.sideCollapsed" class="icon-btn" title="展开侧边栏" @click="emit('expand-side')">
        <Icon name="panel-left" size="sm" />
      </button>
      <div class="ch-id">
        <span class="ch-ses">{{ store.session?.name || (store.projectId ? '新会话' : '未选择项目') }}</span>
        <span v-if="store.sessionId" class="tag" :class="store.run?.status === 'waiting-approval' ? 'warn' : (running ? 'blue' : '')">
          <i v-if="running" class="dot run" style="width:5px;height:5px"></i>{{ statusText }}
        </span>
      </div>
      <template v-if="store.sessionId">
        <button class="icon-btn" :class="{ on: showInfo }" title="会话信息（用量 / 耗时 / 回放）" @click="showInfo = !showInfo">
          <Icon name="activity" size="sm" />
        </button>
        <button class="icon-btn" title="上下文管理" @click="store.tab = 'context'">
          <Icon name="layers" size="sm" />
        </button>
        <div style="position:relative">
          <button class="icon-btn" :class="{ on: kebab }" title="更多操作" @click="kebab = !kebab">
            <Icon name="dots" size="sm" />
          </button>
          <div v-if="kebab" class="menu down right" @click.stop>
            <button class="menu-item" @click="toggleReplay(); kebab = false"><Icon class="mi-icon" name="history" size="sm" />{{ showReplay ? '关闭运行回放' : '运行回放' }}</button>
            <button class="menu-item" :disabled="running" @click="undo"><Icon class="mi-icon" name="undo" size="sm" />撤销上次修改</button>
            <button class="menu-item" @click="copyLink"><Icon class="mi-icon" name="link" size="sm" />复制新设备登录链接</button>
            <div class="menu-sep"></div>
            <button class="menu-item" style="color:var(--color-danger)" @click="retireCurrent"><Icon class="mi-icon" name="archive" size="sm" />{{ retireArm ? '确认归档当前会话？' : '归档会话' }}</button>
          </div>
        </div>
      </template>
    </header>

    <!-- ===== 消息流 ===== -->
    <div class="chat-scroll" ref="scrollEl" @scroll.passive="onScroll">
      <div class="content-wrap">
        <!-- 信息面板 -->
        <div v-if="showInfo && store.sessionId" class="card info-panel">
          <div class="info-sect-title"><Icon name="activity" size="sm" />会话用量</div>
          <div class="info-grid">
            <div class="info-cell"><span class="k">输入</span><span class="v">{{ fmtTok(sessionUsage.inputTokens) }}</span></div>
            <div class="info-cell"><span class="k">输出</span><span class="v">{{ fmtTok(sessionUsage.outputTokens) }}</span></div>
            <div class="info-cell"><span class="k">缓存命中率</span><span class="v">{{ pct(sessionUsage.cacheHitTokens, sessionUsage.inputTokens, 1) }}</span></div>
            <div class="info-cell"><span class="k">费用</span><span class="v">¥{{ fmtCost(sessionUsage.cost) }}</span></div>
          </div>
          <template v-if="sessionUsage.inputTokens || sessionUsage.outputTokens">
            <div class="usage-bar">
              <i v-for="(s, i) in useg" :key="i" :class="s.cls" :style="{ width: s.w + '%' }"
                 @mousemove="showTip($event, segTip(s))" @mouseleave="hideTip"></i>
            </div>
            <div class="usage-legend">
              <span v-for="(s, i) in useg" :key="'l' + i"><i class="swatch" :class="s.cls"></i>{{ s.name }} <b class="mono">{{ fmtTok(s.tk) }}</b></span>
            </div>
          </template>
          <template v-if="traj.model.length || traj.tool.length || traj.input.length">
            <div class="info-sect-title"><Icon name="clock" size="sm" />本轮耗时分布 <span v-if="traj.active" class="bluec" style="font-weight:400;font-size:12px">正在运行…</span></div>
            <div class="traj-lane"><label>准备输入</label><div class="traj-track">
              <i v-for="(b, i) in traj.input" :key="'i' + i" class="traj-blk b-in" :style="{ left: b.left + '%', width: b.width + '%' }"
                 @mousemove="showTip($event, b.tip)" @mouseleave="hideTip"></i></div></div>
            <div class="traj-lane"><label>模型生成</label><div class="traj-track">
              <i v-for="(b, i) in traj.model" :key="'m' + i" class="traj-blk b-model" :style="{ left: b.left + '%', width: b.width + '%' }"
                 @mousemove="showTip($event, b.tip)" @mouseleave="hideTip"></i></div></div>
            <div class="traj-lane"><label>工具执行</label><div class="traj-track">
              <i v-for="(b, i) in traj.tool" :key="'t' + i" class="traj-blk b-tool" :style="{ left: b.left + '%', width: b.width + '%' }"
                 @mousemove="showTip($event, b.tip)" @mouseleave="hideTip"></i></div></div>
          </template>
          <template v-if="showReplay && replay">
            <div class="info-sect-title"><Icon name="history" size="sm" />运行回放 <span class="dim" style="font-weight:400;font-size:12px">共 {{ replay.length }} 步 · 仅查看历史，不会重新调用模型</span></div>
            <div v-for="(st, i) in replay" :key="i" class="replay-step">
              <div class="row" style="align-items:baseline">
                <span class="dim">第 {{ i + 1 }} 步</span>
                <span class="mono" style="font-size:12px">{{ st.request?.model || '—' }}</span>
                <span class="sp" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ oneLine(replayText(st.response), 100) || '（工具调用）' }}</span>
              </div>
              <details v-if="replayReason(st.response)">
                <summary class="lnk muted" style="display:inline-block;cursor:pointer">思考过程</summary>
                <div class="think-body">{{ replayReason(st.response) }}</div>
              </details>
              <div v-if="st.tools?.length" class="row" style="flex-wrap:wrap;font-size:12px">
                <span v-for="(t, j) in st.tools" :key="j" class="dim">
                  {{ toolLabel(t.started?.payload?.tool || t.tool) }} ·
                  <span :class="t.finished?.payload?.outcome === 'ok' ? 'okc' : 'errc'">{{ TOOL_OUTCOME_LABELS[t.finished?.payload?.outcome] || '未完成' }}</span>
                </span>
              </div>
            </div>
            <div v-if="!replay.length" class="empty-state">暂无可回放的内容</div>
          </template>
        </div>

        <template v-if="store.sessionId">
          <!-- 时间线 -->
          <template v-for="row in timeline" :key="row.key">
            <!-- 用户消息 -->
            <div v-if="row.kind === 'user'" class="u-turn">
              <div class="u-bub">{{ row.ev.payload.text }}</div>
              <div class="u-meta">
                <span v-if="row.ev.payload.source !== 'user'">{{ sourceLabel(row.ev.payload.source) }} ·</span>
                <span>{{ fmtTime(row.ev.ts) }}</span>
                <button class="lnk muted" title="以这条消息为起点，创建独立的新会话分支" @click="fork(row.ev.seq)">从此处分支</button>
              </div>
            </div>

            <!-- 系统事件 -->
            <div v-else-if="row.kind === 'sys' && sysText(row.ev)" class="sys-line" :class="{ err: row.ev.t === 'run.finished' && row.ev.payload?.error }">
              <time>{{ fmtTime(row.ev.ts) }}</time>
              <span>{{ sysText(row.ev) }}</span>
            </div>

            <!-- 模型步骤 -->
            <div v-else-if="row.kind === 'step'" class="a-msg">
              <div v-if="respReasoning(row.resp?.payload?.raw)" class="think" :class="{ open: expThink[row.key] }">
                <button class="think-head" @click="toggleThink(row.key)">
                  <Icon name="brain" size="sm" />
                  <span>已深度思考</span>
                  <Icon class="chev" name="chevron-right" size="sm" />
                </button>
                <div v-if="expThink[row.key]" class="think-body">{{ respReasoning(row.resp?.payload?.raw) }}</div>
              </div>

              <Markdown v-if="respText(row.resp?.payload?.raw)" :text="respText(row.resp?.payload?.raw)" />

              <template v-for="t in row.tools" :key="t.callId">
                <div class="tool-line" :class="{ open: expTools[t.callId], expandable: true, err: t.finished && !toolOk(t) }">
                  <div class="tl-head clickable" @click="toggleTool(t.callId)">
                    <span class="tl-ic"><Icon :name="toolIcon(t.started?.payload?.tool || '')" size="md" /></span>
                    <span class="tl-main">
                      <span class="tl-lead">
                        <span class="tl-name">{{ toolLabel(t.started?.payload?.tool || '') }}</span>
                        <span class="tl-dim">{{ argSummary(t.started?.payload?.tool, t.started?.payload?.argv) }}</span>
                        <button class="tl-car" :aria-expanded="!!expTools[t.callId]" @click.stop="toggleTool(t.callId)">
                          <Icon name="chevron-right" size="sm" />
                        </button>
                      </span>
                      <span class="tl-tail">
                        <span v-if="t.finished?.payload?.durationMs != null" class="tl-chip mono">{{ fmtDur(t.finished.payload.durationMs) }}</span>
                        <span v-if="canDiff(t)" class="tl-chip"><button class="lnk" style="font-size:12px" @click.stop="loadDiff(t.callId)">查看变更</button></span>
                        <span class="tl-status" :class="toolOutcome(t)">
                          <Spinner v-if="!t.finished" size="xs" />
                          <Icon v-else-if="!toolOk(t)" name="close" size="sm" />
                        </span>
                      </span>
                    </span>
                  </div>
                  <div class="tl-body" :class="{ open: expTools[t.callId] }">
                    <div class="tl-body-inner">
                      <div class="tl-body-content">
                        <div class="tool-panel">
                          <div class="tool-panel-head"><span>调用参数</span></div>
                          <pre>{{ JSON.stringify(t.started?.payload?.argv ?? {}, null, 2) }}</pre>
                        </div>
                        <div v-if="t.finished" class="tool-panel">
                          <div class="tool-panel-head">
                            <span>执行结果 · {{ toolOutcomeLabel(t) }}</span>
                            <span class="sp"></span>
                            <button v-if="toolBlobRef(t) && blobs[toolBlobRef(t)] == null" class="lnk" style="font-size:12px" @click="loadBlob(toolBlobRef(t))">
                              {{ loading['b' + toolBlobRef(t)] ? '加载中…' : '加载完整结果' }}
                            </button>
                          </div>
                          <pre v-if="toolResultText(t)">{{ toolResultText(t) }}</pre>
                          <pre v-if="t.finished?.payload?.error" class="err">{{ t.finished.payload.error }}</pre>
                        </div>
                        <div v-if="diffs[t.callId] != null" class="tool-panel">
                          <div class="tool-panel-head"><span class="mono">{{ diffPath[t.callId] || '文件变更对比' }}</span></div>
                          <div v-if="diffs[t.callId]" class="diff-view"><span v-for="(ln, i) in diffLines(diffs[t.callId])" :key="i" :class="ln.c">{{ ln.l }}</span></div>
                          <div v-else class="menu-empty">无文本差异</div>
                        </div>
                        <div v-else-if="canDiff(t) && loading['d' + t.callId]" class="dim" style="font-size:13px">正在加载变更对比…</div>
                      </div>
                    </div>
                  </div>
                </div>
              </template>

              <div v-if="row.resp" class="a-meta">
                <span class="mono">{{ stepModel(row) }}</span>
                <span v-if="stepStop(row) && stepStop(row) !== 'stop' && stepStop(row) !== 'tool_calls'" :class="stepStop(row) === 'error' ? 'errc' : ''">{{ stopReasonLabel(stepStop(row)) }}</span>
                <span v-if="stepUsage(row)" class="mono">输入 {{ fmtTok(stepUsage(row).inputTokens) }} · 输出 {{ fmtTok(stepUsage(row).outputTokens) }}</span>
                <span v-if="stepSpeed(row) != null" class="mono">{{ stepSpeed(row) }} tok/s</span>
                <span v-if="stepDur(row) != null" class="mono">{{ fmtDur(stepDur(row)) }}</span>
              </div>
            </div>
          </template>

          <!-- 流式输出 -->
          <div v-if="running" class="a-msg">
            <div v-if="store.delta.reasoning" class="think open">
              <span class="think-head" style="cursor:default">
                <Icon name="brain" size="sm" />
                <span class="shimmer">正在思考…</span>
              </span>
              <div class="think-body">{{ store.delta.reasoning }}</div>
            </div>
            <template v-if="store.delta.text">
              <Markdown :text="store.delta.text" />
              <div><i class="caret"></i></div>
            </template>
            <div v-if="!store.delta.text && !store.delta.reasoning" class="stream-status">
              <Spinner size="sm" />
              <span class="shimmer">{{ streamLabel }}…</span>
            </div>
          </div>

          <!-- 空会话 hero -->
          <div v-if="!timeline.length && !running" class="empty-hero">
            <div class="wordmark">Aganto</div>
            <div class="hint">在下方输入你的需求，开始新的任务。</div>
          </div>
        </template>

        <div v-else class="empty-hero">
          <div class="wordmark">Aganto</div>
          <div class="hint">{{ store.projectId ? '在下方输入你的需求，开始新的任务。' : '请先在左侧添加一个项目工作目录。' }}</div>
        </div>
      </div>
    </div>

    <!-- ===== dock ===== -->
    <div class="dock" v-if="store.projectId" @click.stop>
      <div class="dock-inner">
        <!-- 上弹面板 -->
        <div v-if="dockPanel" class="dock-panel">
          <div class="dock-panel-head">
            <Icon :name="dockPanel === 'todos' ? 'check-list' : 'sparkles'" size="md" />
            <span class="t">{{ dockPanel === 'todos' ? '任务进度' : '子代理' }}</span>
            <span class="meta">{{ dockPanel === 'todos' ? `${todoDone}/${todos.length}` : `${runningAgents} 运行中` }}</span>
            <span class="sp"></span>
            <button class="icon-btn" @click="dockPanel = ''"><Icon name="close" size="sm" /></button>
          </div>
          <div class="dock-panel-body">
            <div v-if="dockPanel === 'todos'" class="todo-card">
              <div v-for="(td, i) in todos" :key="i" class="tc-row" :class="`s-${td.status}`">
                <span class="tc-glyph" :class="`g-${td.status}`">
                  <Spinner v-if="td.status === 'in_progress'" size="xs" />
                  <Icon v-else-if="td.status === 'completed'" name="circle-check" size="md" />
                </span>
                <span class="tc-name">{{ td.content }}</span>
              </div>
              <div v-if="!todos.length" class="empty-state"><Icon name="check-list" />暂无任务</div>
            </div>
            <template v-else>
              <div v-for="n in childAgents" :key="n.id" class="agent-row">
                <i class="dot" :class="n.retired ? 'off' : n.status === 'running' ? 'run' : 'idle'"></i>
                <span class="a-name">{{ n.name }}</span>
                <span class="a-sub">{{ n.label }}</span>
                <button class="lnk muted" @click="openSession(n.id); dockPanel = ''">查看</button>
              </div>
              <div v-if="!childAgents.length" class="empty-state"><Icon name="sparkles" />暂无子代理</div>
            </template>
          </div>
        </div>

        <!-- workbar pills -->
        <div v-if="todos.length || store.queue.length || childAgents.length" class="workbar">
          <button v-if="todos.length" class="pill" :class="{ 'is-active': dockPanel === 'todos' }" @click="toggleDockPanel('todos')">
            <Icon :name="todoDone === todos.length ? 'check-list' : 'list'" size="md" />
            <span>任务</span>
            <span class="dw-count">{{ todoDone }}/{{ todos.length }}</span>
          </button>
          <button v-if="childAgents.length" class="pill" :class="{ 'is-active': dockPanel === 'agents' }" @click="toggleDockPanel('agents')">
            <Icon name="sparkles" size="md" />
            <span>子代理</span>
            <span v-if="runningAgents" class="dw-running"><i class="dot run" style="width:5px;height:5px"></i>{{ runningAgents }}</span>
            <span v-else class="dw-count">{{ childAgents.length }}</span>
          </button>
        </div>

        <!-- 审批卡 -->
        <div v-if="pendingApproval" class="appr">
          <div class="appr-head">
            <span class="appr-dot"></span>
            <span class="appr-title">需要你的确认</span>
            <span class="tag warn">等待授权</span>
            <span class="sp"></span>
            <span class="dim" style="font-size:12px"><span class="kbd">Enter</span> 允许 · <span class="kbd">Esc</span> 拒绝</span>
          </div>
          <div class="appr-body">
            <div v-if="pendingApproval.reasons?.length" class="appr-reasons">
              <span v-for="(r, i) in pendingApproval.reasons" :key="i">{{ translateGateReason(r) }}</span>
            </div>
            <div v-for="(it, i) in pendingApproval.items" :key="i" class="appr-item">
              <div class="appr-item-head">
                <Icon :name="toolIcon(it.tool)" size="sm" />
                <b>{{ toolLabel(it.tool) }}</b>
                <span class="tag">{{ undoLabel(it.undo) }}</span>
              </div>
              <span class="mono">{{ argSummary(it.tool, it.argv) }}</span>
              <span v-if="(it.resourceKeys || []).length" class="res mono">{{ it.resourceKeys.join(', ') }}</span>
              <div v-if="it.preview" class="diff-view appr-preview"><span v-for="(ln, i) in diffLines(it.preview)" :key="i" :class="ln.c">{{ ln.l }}</span></div>
            </div>
          </div>
          <div class="appr-foot">
            <label class="chk" @click.prevent="remember = !remember">
              <i class="sq" :class="{ f: remember }"></i>记住此类授权（30 分钟）
            </label>
            <span class="sp"></span>
            <button class="btn sec" :disabled="deciding" @click="decide('reject')">拒绝</button>
            <button class="btn pri" :disabled="deciding" @click="decide('approve')">允许执行</button>
          </div>
        </div>

        <!-- 待发送队列：显示在输入框上方，可编辑 / 立即发送 / 移除 -->
        <div v-if="sessionQueue.length" class="queue-inline">
          <div class="queue-inline-head">
            <Icon name="list" size="sm" />
            <span class="t">待发送队列</span>
            <span class="meta">{{ sessionQueue.length }} 条</span>
            <span class="sp"></span>
            <span class="queue-inline-hint">默认排队，运行结束后按顺序发送</span>
          </div>
          <div class="queue-inline-list">
            <div v-for="(q, idx) in sessionQueue" :key="q.id" class="queue-item">
              <span class="q-idx">{{ idx + 1 }}</span>
              <input v-if="editingQueueId === q.id" type="text" :value="q.text"
                     @blur="onQueueEdit(q.id, $event)" @keydown.enter.prevent="($event.target as HTMLInputElement)?.blur?.()"
                     @keydown.esc.stop="editingQueueId = ''" />
              <span v-else class="q-text" :title="q.text" @click="editingQueueId = q.id">{{ q.text }}</span>
              <span v-if="q.mode !== 'queue'" class="tag blue">{{ QUEUE_MODE_LABELS[q.mode] || q.mode }}</span>
              <div class="q-ops">
                <button class="btn sm sec q-send-now" :disabled="!!sendingQueueId" @click="sendQueueNow(q.id)">
                  <Icon name="arrow-up" size="sm" />{{ sendingQueueId === q.id ? '发送中…' : '立即发送' }}
                </button>
                <button class="icon-btn" title="编辑" @click="editingQueueId = q.id"><Icon name="pencil" size="sm" /></button>
                <button class="icon-btn danger" title="移除" @click="delQueue(q.id)"><Icon name="trash" size="sm" /></button>
              </div>
            </div>
          </div>
        </div>

        <!-- composer -->
        <div class="composer-card">
          <div class="cin-wrap">
            <textarea
              ref="phRef"
              v-model="draft"
              class="ph"
              rows="1"
              :placeholder="isNarrow ? '输入你的需求…' : '输入你的需求…（Enter 发送，Shift + Enter 换行）'"
              @keydown="onKeydown"
            ></textarea>
          </div>
          <div class="toolbar">
            <div class="toolbar-left">
              <!-- 权限 -->
              <div style="position:relative">
                <button class="ctl-pill" :class="['perm-' + store.permission, { open: permMenu }]" @click="permMenu = !permMenu; modelMenu = false">
                  <Icon class="pi" :name="permIcon" size="md" />
                  <span>{{ permissionLabel(store.permission) }}</span>
                  <Icon class="chev" name="chevron-down" size="sm" />
                </button>
                <div v-if="permMenu" class="menu up left" style="min-width:320px" @click.stop>
                  <div class="menu-title">本项目执行操作时如何确认</div>
                  <button v-for="m in PERMISSION_OPTIONS" :key="m.id" class="menu-item" :class="{ sel: m.id === store.permission }" @click="pickPermission(m.id)">
                    <Icon class="mi-check" name="check" size="sm" />
                    <span class="mi-icon"><Icon :name="m.id === 'manual' ? 'shield' : m.id === 'full' ? 'zap' : 'shield-check'" size="md" /></span>
                    <span class="mi-main">
                      <span class="mi-name">{{ m.label }}</span>
                      <span class="mi-desc">{{ m.desc }}</span>
                    </span>
                  </button>
                </div>
              </div>
              <!-- 模型 -->
              <div style="position:relative">
                <button class="ctl-pill" :class="{ open: modelMenu }" title="本次发送使用的模型服务" @click="modelMenu = !modelMenu; permMenu = false">
                  <Icon name="cpu" size="sm" />
                  <span>{{ modelLabel }}</span>
                  <Icon class="chev" name="chevron-down" size="sm" />
                </button>
                <div v-if="modelMenu" class="menu up left" style="min-width:280px" @click.stop>
                  <div class="menu-title">本次发送使用的模型服务</div>
                  <button class="menu-item" :class="{ sel: !overrideProvider }" @click="overrideProvider = ''; modelMenu = false">
                    <Icon class="mi-check" name="check" size="sm" />
                    <span class="mi-main"><span class="mi-name">跟随工作模式</span><span class="mi-desc">使用会话模式配置的服务</span></span>
                  </button>
                  <button v-for="p in store.providers" :key="p.id" class="menu-item" :class="{ sel: overrideProvider === p.id }" @click="overrideProvider = p.id; modelMenu = false">
                    <Icon class="mi-check" name="check" size="sm" />
                    <span class="mi-main"><span class="mi-name">{{ p.id }}</span><span class="mi-sub mono">{{ p.model }}</span></span>
                  </button>
                </div>
              </div>
            </div>
            <div class="toolbar-right">
              <span class="ctx-ring" title="本会话累计费用">
                <span class="mono">¥{{ fmtCost(sessionUsage.cost) }}</span>
              </span>
              <template v-if="running || paused">
                <div style="position:relative;display:flex;align-items:center">
                  <button class="stop" title="完成后停止（Esc）" @click="interrupt('soft')">
                    <Icon name="stop" size="md" />
                  </button>
                  <button class="stop-caret" title="更多停止方式" @click="stopMenu = !stopMenu">
                    <Icon name="chevron-up" size="sm" />
                  </button>
                  <div v-if="stopMenu" class="menu up right" style="min-width:260px" @click.stop>
                    <button class="menu-item" @click="interrupt('soft')">
                      <span class="mi-icon"><Icon name="pause" size="sm" /></span>
                      <span class="mi-main"><span class="mi-name">完成后停止</span><span class="mi-desc">等待当前工具调用完成后停止</span></span>
                    </button>
                    <button class="menu-item" @click="interrupt('hard')">
                      <span class="mi-icon"><Icon name="power" size="sm" /></span>
                      <span class="mi-main"><span class="mi-name">立即停止</span><span class="mi-desc">立即中止请求并结束进程</span></span>
                    </button>
                    <button class="menu-item" style="color:var(--color-danger)" @click="interrupt('rewind')">
                      <span class="mi-icon"><Icon name="undo" size="sm" /></span>
                      <span class="mi-main"><span class="mi-name">{{ rewindArm ? '确认停止并撤销？' : '停止并撤销' }}</span><span class="mi-desc">停止运行并撤销本轮已执行的文件修改</span></span>
                    </button>
                  </div>
                </div>
              </template>
              <button class="send" :disabled="!draft.trim() || !store.projectId || sending" :title="running ? '加入待发送队列（Enter）' : '发送（Enter）'" @click="send">
                <Icon name="arrow-up" size="md" />
              </button>
            </div>
          </div>
        </div>
        <div v-if="!isNarrow" class="dock-hint">Enter 发送 · Shift + Enter 换行 · Esc 停止</div>
      </div>
    </div>
  </section>
</template>