<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import {
  store, timeline, visibleTimeline, hiddenRowCount, revealMoreRows,
  todos, pendingApproval, sessionUsage, sessionTree, currentProject,
  toast, clearDelta, type StepRow, type ToolPair,
} from '../store'
import { api } from '../api'
import { openSession, createSession, retireSession, refreshProjectUsage, refreshContextEstimate, setPermission, startNewSession, loadOlderEvents } from '../actions'
import {
  fmtTok, fmtDur, fmtTime, fmtDate, fmtBytes, pct, oneLine, argSummary, respText, respReasoning,
  sysText, sysKind, showTip, hideTip, diffLines, isBlob, isImageResult, blobImageSrc,
  toolLabel, stopReasonLabel, TOOL_OUTCOME_LABELS, itemKindLabel, QUEUE_MODE_LABELS,
  PERMISSION_OPTIONS, permissionLabel, translateGateReason, sessionTitle,
} from '../utils'
import type { UserAttachment } from '@aganto/schema'
import { slashQuery, matchCommands, type SlashCommand } from '../commands'
import Icon from '../components/Icon.vue'
import Spinner from '../components/Spinner.vue'
import Markdown from '../components/Markdown.vue'
import Dialog from '../components/Dialog.vue'

const props = defineProps<{ sideCollapsed?: boolean }>()
const emit = defineEmits<{ 'expand-side': [] }>()

// ---------- 展开状态 ----------
const expThink = reactive<Record<string, boolean>>({})
const expTools = reactive<Record<string, boolean>>({})
const diffs = reactive<Record<string, string>>({})
const diffPath = reactive<Record<string, string>>({})
const blobs = reactive<Record<string, string>>({})
const loading = reactive<Record<string, boolean>>({})
const streamThinkOpen = ref(false)

function toggleThink(k: string) { expThink[k] = !expThink[k] }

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
function stepThink(s: StepRow): string { return respReasoning(s.resp?.payload?.raw) }
function stepText(s: StepRow): string { return respText(s.resp?.payload?.raw) }
// 只在「停得不对劲」时把步骤元信息常显，其余靠 hover 揭示
function metaAlways(s: StepRow): boolean {
  const sr = stepStop(s)
  return !!sr && sr !== 'stop' && sr !== 'tool_calls'
}
function tailLine(text: string, n = 64): string {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean)
  return oneLine(lines[lines.length - 1] || '', n)
}

function toolOutcome(t: ToolPair): string { return t.finished?.payload?.outcome || (t.finished ? 'ok' : 'running') }
function toolOutcomeLabel(t: ToolPair): string { return TOOL_OUTCOME_LABELS[toolOutcome(t)] || toolOutcome(t) }
function toolOk(t: ToolPair): boolean { return toolOutcome(t) === 'ok' }
function toolResultText(t: ToolPair): string {
  const r = t.finished?.payload?.result
  if (r == null) return ''
  if (typeof r === 'string') return r
  if (isImageResult(r)) return `${r.path || ''} · ${r.mediaType} · ${fmtTok(r.size)}B`
  if (isBlob(r)) return blobs[r.blobRef] ?? r.preview
  return String(r)
}
function toolImage(t: ToolPair): any | null {
  const r = t.finished?.payload?.result
  return isImageResult(r) ? r : null
}
function toolBlobRef(t: ToolPair): string {
  const r = t.finished?.payload?.result
  return isBlob(r) ? r.blobRef : ''
}
function canDiff(t: ToolPair): boolean {
  const tool = t.started?.payload?.tool
  return (tool === 'Edit' || tool === 'MultiEdit' || tool === 'Write' || tool === 'Delete' || tool === 'Move') && !!t.finished
}

const TOOL_ICONS: Record<string, string> = {
  Read: 'file-text', Edit: 'pencil', Write: 'file-plus', Delete: 'trash', Move: 'arrow-right-left',
  Glob: 'folder', Grep: 'search', Bash: 'terminal', git: 'git-branch', TodoWrite: 'check-list',
  expand: 'expand', subagent: 'sparkles', send_message: 'message', list_agents: 'users',
  MultiEdit: 'pencil', job_output: 'terminal', job_kill: 'power', web_fetch: 'globe',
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
// 展开即加载变更对比（少一次点击）；有变更的工具把 diff 放在最前面
function toggleTool(t: ToolPair) {
  const id = t.callId
  expTools[id] = !expTools[id]
  if (expTools[id] && canDiff(t) && diffs[id] == null) loadDiff(id)
}

// ---------- 信息抽屉（用量 / 耗时 / 回放 / 会话信息）----------
const showInfo = ref(false)
const useg = computed(() => {
  const u = sessionUsage.value
  const miss = u.cacheMissTokens || Math.max(0, u.inputTokens - u.cacheHitTokens)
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

const projName = computed(() => currentProject()?.name || '')
const sessionProfileName = computed(() => {
  const id = store.session?.profileId || ''
  return store.profiles.find(p => p.id === id)?.name || id || '—'
})

// ---------- 审批 ----------
const remember = ref(false)
const deciding = ref(false)
watch(() => pendingApproval.value?.approvalId, () => { remember.value = false })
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

// ---------- 确认对话框 ----------
const dlg = reactive({ show: false, title: '', desc: '', confirmText: '确认', danger: false })
let dlgAction: (() => void) | null = null
function ask(opts: { title: string; desc?: string; confirmText?: string; danger?: boolean }, action: () => void) {
  dlg.title = opts.title
  dlg.desc = opts.desc || ''
  dlg.confirmText = opts.confirmText || '确认'
  dlg.danger = !!opts.danger
  dlg.show = true
  dlgAction = action
}
function dlgConfirm() { const a = dlgAction; dlgAction = null; dlg.show = false; a?.() }
function dlgCancel() { dlgAction = null; dlg.show = false }

// ---------- 输入区 ----------
const draft = ref('')
const sending = ref(false)
const mode = ref<'queue' | 'insert' | 'abort-insert'>(store.settings?.messaging?.defaultMode || 'queue')
watch(() => store.settings?.messaging?.defaultMode, (m) => { if (m) mode.value = m })
const overrideProvider = ref('')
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

// ---------- 斜杠命令 ----------
const slashOpen = computed(() => slashQuery(draft.value) !== null)
const slashItems = computed<SlashCommand[]>(() => slashOpen.value
  ? matchCommands(slashQuery(draft.value) || '', { session: !!store.sessionId, running: running.value })
  : [])
const slashIdx = ref(0)
watch(slashItems, () => { if (slashIdx.value >= slashItems.value.length) slashIdx.value = 0 })
function moveSlash(d: number) {
  const n = slashItems.value.length
  if (!n) return
  slashIdx.value = (slashIdx.value + d + n) % n
}
function runSlash(c: SlashCommand) {
  draft.value = ''
  slashIdx.value = 0
  nextTick(autosize)
  switch (c.id) {
    case 'new': clearAttachments(); startNewSession(); toast('已进入新会话草稿'); break
    case 'stop': doInterrupt('hard'); break
    case 'usage': showInfo.value = true; break
    case 'context': store.tab = 'context'; break
    case 'permission': permMenu.value = true; break
    case 'model': modelMenu.value = true; break
    case 'settings': store.tab = 'settings'; break
    case 'archive': askArchive(); break
    case 'clear': break
  }
}

async function send() {
  const t = draft.value.trim()
  const atts = readyAttachments.value
  if ((!t && !atts.length) || !store.projectId || sending.value || uploading.value) return
  sending.value = true
  let createdId = ''
  try {
    // 首条消息发送时才真正创建会话
    if (!store.sessionId) {
      const ok = await createSession()
      if (!ok || !store.sessionId) return
      createdId = store.sessionId
    }
    const wireAtts: UserAttachment[] = atts.map(a => ({
      blobRef: a.blobRef!, name: a.name, mediaType: a.mediaType, size: a.size, kind: a.kind,
    }))
    const r = await api.run({
      sessionId: store.sessionId, text: t, mode: mode.value,
      providerIdOverride: overrideProvider.value || undefined,
      ...(wireAtts.length ? { attachments: wireAtts } : {}),
    })
    draft.value = ''
    clearAttachments()
    autosize()
    if (r?.queued) toast(mode.value === 'insert' ? '将在当前步骤结束后插入' : '已加入待发送队列')
    else if (r?.runId) toast(mode.value === 'abort-insert' ? '已停止当前任务并发送' : '已开始处理')
    // 首次交互时请求通知权限（用于后台标签页的审批/完成提示）
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission()
  } catch (e: any) {
    // 首次发送失败：不保留空会话（回到「无会话」草稿态），草稿与附件仍在输入框
    if (createdId) {
      store.projectSessions = store.projectSessions.filter(s => s.id !== createdId)
      if (store.sessionId === createdId) startNewSession()
    }
    toast('发送失败：' + e.message, true)
  }
  finally { sending.value = false }
}
function onKeydown(e: KeyboardEvent) {
  if (e.isComposing) return
  // 命令面板优先
  if (slashOpen.value && slashItems.value.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSlash(1); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSlash(-1); return }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); runSlash(slashItems.value[slashIdx.value]); return }
    if (e.key === 'Escape') { e.preventDefault(); draft.value = ''; nextTick(autosize); return }
  }
  // 审批优先：输入框为空（且无附件）时 Enter 允许 / Esc 拒绝
  if (pendingApproval.value && !draft.value.trim() && !attachments.value.length) {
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

// ---------- 附件（拖入 / 粘贴自动上传） ----------
interface DraftAttachment {
  id: string
  name: string
  mediaType: string
  size: number
  kind: 'image' | 'document'
  blobRef?: string
  uploading: boolean
  preview?: string
}
const MAX_ATTACHMENTS = 20
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
const attachments = ref<DraftAttachment[]>([])
const dragActive = ref(false)
const composerEl = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const uploading = computed(() => attachments.value.some(a => a.uploading))
const readyAttachments = computed(() => attachments.value.filter(a => !!a.blobRef && !a.uploading))
const canSend = computed(() => !!store.projectId && !sending.value && !uploading.value && (!!draft.value.trim() || readyAttachments.value.length > 0))

let attSeq = 0
function attId() { return `att-${Date.now()}-${++attSeq}` }
function revokePreview(a: DraftAttachment) {
  if (a.preview?.startsWith('blob:')) { try { URL.revokeObjectURL(a.preview) } catch { /* ignore */ } }
}
function removeAttachment(id: string) {
  const i = attachments.value.findIndex(a => a.id === id)
  if (i >= 0) { revokePreview(attachments.value[i]); attachments.value.splice(i, 1) }
}
function clearAttachments() {
  for (const a of attachments.value) revokePreview(a)
  attachments.value = []
}
function isImageFile(f: File): boolean {
  const t = (f.type || '').toLowerCase()
  if (t === 'image/png' || t === 'image/jpeg' || t === 'image/jpg' || t === 'image/webp' || t === 'image/gif') return true
  if (t && t !== 'application/octet-stream') return false
  return /\.(png|jpe?g|webp|gif)$/i.test(f.name || '')
}
async function uploadFiles(files: File[]) {
  for (const f of files) {
    if (attachments.value.length >= MAX_ATTACHMENTS) { toast(`最多添加 ${MAX_ATTACHMENTS} 个附件`, true); break }
    if (f.size > MAX_UPLOAD_BYTES) { toast(`文件过大：${f.name || '未命名文件'}（上限 20MB）`, true); continue }
    const img = isImageFile(f)
    const entry: DraftAttachment = {
      id: attId(), name: f.name || (img ? '粘贴的图片' : '文件'), mediaType: f.type || '', size: f.size,
      kind: img ? 'image' : 'document', uploading: true, preview: img ? URL.createObjectURL(f) : undefined,
    }
    attachments.value.push(entry)
    try {
      const r = await api.upload(f)
      const a = r?.attachment
      if (!a) throw new Error('响应缺少附件信息')
      // 取数组里的响应式代理再写回（直接改原始对象不会触发 Vue 更新）
      const cur = attachments.value.find(x => x.id === entry.id)
      if (!cur) continue // 上传期间已被移除
      cur.name = a.name
      cur.mediaType = a.mediaType
      cur.size = a.size
      cur.kind = a.kind
      cur.blobRef = a.blobRef
      cur.uploading = false
      if (cur.kind === 'image' && !cur.preview) cur.preview = blobImageSrc(a)
      if (cur.kind !== 'image' && cur.preview) { revokePreview(cur); cur.preview = undefined }
    } catch (e: any) {
      removeAttachment(entry.id)
      toast('上传失败：' + (e?.message || e), true)
    }
  }
}
function openFilePicker() { fileInput.value?.click() }
function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (files.length) void uploadFiles(files)
}
function dropHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types || []).includes('Files')
}
function onDragOver(e: DragEvent) {
  if (!dropHasFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  dragActive.value = true
}
function onDragLeave(e: DragEvent) {
  const el = composerEl.value
  if (el && e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return
  dragActive.value = false
}
function onDrop(e: DragEvent) {
  dragActive.value = false
  const files = Array.from(e.dataTransfer?.files || [])
  if (!files.length) return
  e.preventDefault()
  void uploadFiles(files)
}
function onPaste(e: ClipboardEvent) {
  const dt = e.clipboardData
  if (!dt) return
  const files: File[] = []
  for (const it of Array.from(dt.items || [])) {
    if (it.kind !== 'file') continue
    const f = it.getAsFile()
    if (f) files.push(f)
  }
  if (!files.length) for (const f of Array.from(dt.files || [])) files.push(f)
  if (!files.length) return
  e.preventDefault()
  void uploadFiles(files)
}
function evAttachments(ev: any): any[] {
  return Array.isArray(ev?.payload?.attachments) ? ev.payload.attachments : []
}

async function doInterrupt(level: 'soft' | 'hard') {
  stopMenu.value = false
  try {
    await api.interrupt({ sessionId: store.sessionId, level })
    toast(level === 'soft' ? '将在当前步骤完成后停止' : '已立即停止')
  } catch (e: any) { toast('停止失败：' + e.message, true) }
}
function interrupt(level: 'soft' | 'hard') {
  doInterrupt(level)
}

// ---------- 队列 ----------
const sessionQueue = computed(() => store.queue.filter(q => q.sessionId === store.sessionId))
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
function askArchive() {
  kebab.value = false
  ask({ title: '归档当前会话？', desc: '归档后不再出现在会话列表，且无法继续发送消息。', confirmText: '归档会话', danger: true }, async () => {
    await retireSession(store.sessionId)
  })
}
async function copyStep(s: StepRow) { await copyText(stepText(s)) }
async function copyText(text: string) {
  const t = String(text || '')
  if (!t) return
  try { await navigator.clipboard.writeText(t); toast('已复制到剪贴板') }
  catch { toast('复制失败：浏览器不允许访问剪贴板', true) }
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

// ---------- 上下文窗口占用 ----------
const ctxWindow = computed(() => {
  const prof = store.profiles.find(p => p.id === (store.session?.profileId || store.profileId))
  const pid = overrideProvider.value || prof?.providerId
  return store.providers.find(x => x.id === pid)?.contextWindow || 0
})
const ctxWindowPct = computed(() => ctxWindow.value ? store.ctxTokens / ctxWindow.value * 100 : 0)

// ---------- LLM 重试倒计时 ----------
const nowTick = ref(Date.now())
const tickTimer = setInterval(() => { nowTick.value = Date.now() }, 1000)
const retryLeftSec = computed(() => {
  const r = store.llmRetry
  if (!r) return 0
  return Math.max(0, Math.ceil((r.delayMs - (nowTick.value - r.at)) / 1000))
})

// ---------- 桌面通知（页面不可见时提示审批/完成） ----------
function notify(title: string, body: string) {
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  try { new Notification(title, { body: oneLine(body, 120), tag: 'aganto-' + store.sessionId }) } catch { /* ignore */ }
}
watch(() => pendingApproval.value?.approvalId, (id) => {
  if (id) notify('Aganto 需要你的确认', (pendingApproval.value?.reasons || []).map(translateGateReason).join('；') || '有操作等待授权')
})

// ---------- 失败重发 ----------
const lastRunFailed = computed(() => {
  for (let i = store.events.length - 1; i >= 0; i--) {
    const e = store.events[i]
    if (e.t === 'run.finished') return e.payload?.stopReason === 'error'
  }
  return false
})
const lastUserText = computed(() => {
  for (let i = store.events.length - 1; i >= 0; i--) {
    const e = store.events[i]
    if (e.t === 'user.msg' && e.payload?.source === 'user') return e.payload.text
  }
  return ''
})
async function retryLast() {
  const t = lastUserText.value
  if (!t || !store.sessionId) return
  try {
    await api.run({ sessionId: store.sessionId, text: t, mode: 'queue', providerIdOverride: overrideProvider.value || undefined })
    toast('已重新发送上一条消息')
  } catch (e: any) { toast('重发失败：' + e.message, true) }
}

// ---------- 流式状态文案 ----------
const streamLabel = computed(() => {
  if (store.delta.text) return '正在生成'
  if (Object.keys(store.delta.toolArgs).length) return '正在调用工具'
  return '正在思考'
})

// ---------- 自动滚动 + 顶部懒加载 ----------
const scrollEl = ref<HTMLElement | null>(null)
let userScrolled = false
let topBusy = false
// 先揭示已加载未渲染的行；没有隐藏行再向服务端翻更早的页。保持滚动锚点不跳动。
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
function onScroll() {
  const el = scrollEl.value
  if (!el) return
  userScrolled = el.scrollTop + el.clientHeight < el.scrollHeight - 140
  if (el.scrollTop < 80) void revealOlder()
}
watch([() => store.events.length, () => store.delta.text, () => store.delta.reasoning], async () => {
  if (userScrolled) return
  await nextTick()
  const el = scrollEl.value
  if (el) el.scrollTop = el.scrollHeight
})
watch(() => store.run?.status, (n, o) => {
  if (o === 'running' && n !== 'running') {
    clearDelta(); store.llmRetry = null; refreshProjectUsage(); refreshContextEstimate()
    if (n === 'idle') {
      const last = [...store.events].reverse().find((e: any) => e.t === 'run.finished')
      if (last?.payload?.stopReason === 'error') notify('Aganto 任务出错', last.payload.error || '运行失败')
      else if (last?.payload?.finalText) notify('Aganto 任务完成', last.payload.finalText)
    }
  }
})
watch(() => store.sessionId, () => {
  showReplay.value = false; replay.value = null; showInfo.value = false; dockPanel.value = ''; editingQueueId.value = ''
  userScrolled = false
  for (const k of Object.keys(expThink)) delete expThink[k]
  for (const k of Object.keys(expTools)) delete expTools[k]
})

// 审批快捷键：Enter 允许 / Esc 拒绝（输入框聚焦时除外）
function onGlobalKey(e: KeyboardEvent) {
  if (dlg.show) return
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
    if (running.value && !inField) doInterrupt('hard')
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  window.addEventListener('keydown', onGlobalKey)
  narrowMq.addEventListener('change', onNarrowChange)
})
onUnmounted(() => {
  clearInterval(tickTimer)
  document.removeEventListener('click', onDocClick)
  window.removeEventListener('keydown', onGlobalKey)
  narrowMq.removeEventListener('change', onNarrowChange)
})

const statusText = computed(() => ({
  running: '运行中', idle: '空闲', 'waiting-approval': '等待确认', paused: '已暂停',
} as Record<string, string>)[store.run?.status || 'idle'] || '空闲')
const runDot = computed(() => store.run?.status === 'running' ? 'run' : store.run?.status === 'waiting-approval' ? 'warn' : store.run?.status === 'paused' ? 'warn' : 'idle')

function sourceLabel(src: string): string {
  if (src === 'agent-message') return '代理消息'
  if (src === 'subagent-settled') return '子代理结果'
  return src
}
function sysVisible(ev: any): boolean {
  return sysKind(ev.t) !== 'hidden' && !!sysText(ev)
}
</script>

<template>
  <section class="chat-view">
    <div class="chat-main">
      <!-- ===== 头部 ===== -->
      <header class="chat-header" @click.stop>
        <button v-if="props.sideCollapsed" class="icon-btn" title="展开侧边栏" @click="emit('expand-side')">
          <Icon name="panel-left" size="sm" />
        </button>
        <div class="ch-id">
          <span v-if="projName" class="ch-ws">{{ projName }}</span>
          <span v-if="projName" class="ch-sep">/</span>
          <span class="ch-ses">{{ store.projectId ? sessionTitle(store.session?.name) : '未选择项目' }}</span>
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
          <div class="pop-pos">
            <button class="icon-btn" :class="{ on: kebab }" title="更多操作" @click="kebab = !kebab">
              <Icon name="dots" size="sm" />
            </button>
            <div v-if="kebab" class="menu down right" @click.stop>
              <button class="menu-item" @click="toggleReplay(); kebab = false"><Icon class="mi-icon" name="history" size="sm" />{{ showReplay ? '关闭运行回放' : '运行回放' }}</button>
              <button class="menu-item" @click="copyLink"><Icon class="mi-icon" name="link" size="sm" />复制新设备登录链接</button>
              <div class="menu-sep"></div>
              <button class="menu-item danger" @click="askArchive"><Icon class="mi-icon" name="archive" size="sm" />归档会话</button>
            </div>
          </div>
        </template>
      </header>

      <!-- ===== 消息流 ===== -->
      <div class="chat-scroll" ref="scrollEl" @scroll.passive="onScroll">
        <div class="content-wrap">
          <template v-if="store.sessionId">
            <!-- 更早历史：分块揭示 / 服务端翻页 -->
            <div v-if="hiddenRowCount > 0 || store.hasMore" class="load-older">
              <button class="lnk muted" :disabled="store.loadingOlder" @click="revealOlder">
                {{ store.loadingOlder ? '正在加载…' : '加载更早的消息' }}
              </button>
            </div>
            <!-- 时间线（尾部窗口渲染） -->
            <template v-for="row in visibleTimeline" :key="row.key">
              <!-- 用户消息 -->
              <div v-if="row.kind === 'user'" class="u-turn">
                <div v-if="row.ev.payload.text" class="u-bub">{{ row.ev.payload.text }}</div>
                <div v-if="evAttachments(row.ev).length" class="u-atts">
                  <template v-for="(a, ai) in evAttachments(row.ev)" :key="ai">
                    <a v-if="a.kind === 'image'" class="u-att-img" :href="blobImageSrc(a)" target="_blank" rel="noopener" :title="a.name">
                      <img :src="blobImageSrc(a)" :alt="a.name || '图片附件'" loading="lazy" />
                    </a>
                    <span v-else class="u-att-doc" :title="a.name">
                      <Icon name="file-text" size="sm" />
                      <span class="u-att-name">{{ a.name }}</span>
                      <span class="u-att-size mono">{{ fmtBytes(a.size) }}</span>
                    </span>
                  </template>
                </div>
                <div class="u-meta">
                  <span v-if="row.ev.payload.source !== 'user'">{{ sourceLabel(row.ev.payload.source) }} ·</span>
                  <span>{{ fmtTime(row.ev.ts) }}</span>
                  <button v-if="row.ev.payload.text" class="lnk muted" @click="copyText(row.ev.payload.text)">复制</button>
                  <button class="lnk muted" title="以这条消息为起点，创建独立的新会话分支" @click="fork(row.ev.seq)">从此处分支</button>
                </div>
              </div>

              <!-- 系统事件：分隔线内嵌标签 -->
              <div v-else-if="row.kind === 'sys'" v-show="sysVisible(row.ev)" class="compact-divider" :class="{ err: row.ev.t === 'run.finished' && row.ev.payload?.error }">
                <span class="cd-line"></span>
                <span class="cd-label"><time>{{ fmtTime(row.ev.ts) }}</time><span>{{ sysText(row.ev) }}</span></span>
                <span class="cd-line"></span>
              </div>

              <!-- 模型步骤 -->
              <div v-else-if="row.kind === 'step'" class="a-msg">
                <div v-if="stepThink(row)" class="think" :class="{ open: expThink[row.key] }">
                  <button class="think-head" :aria-expanded="!!expThink[row.key]" @click="toggleThink(row.key)">
                    <span class="think-ic"><Icon name="brain" size="md" /></span>
                    <span class="think-title">深度思考</span>
                    <span class="think-sum">{{ tailLine(stepThink(row)) }}</span>
                    <Icon class="think-car" name="chevron-right" size="sm" />
                  </button>
                  <div class="think-body" :class="{ open: expThink[row.key] }">
                    <div class="think-body-inner"><div class="think-text">{{ stepThink(row) }}</div></div>
                  </div>
                </div>

                <Markdown v-if="stepText(row)" :text="stepText(row)" />

                <template v-for="t in row.tools" :key="t.callId">
                  <div class="tool-line" :class="{ open: expTools[t.callId], err: t.finished && !toolOk(t) }">
                    <button class="tl-head" :aria-expanded="!!expTools[t.callId]" @click="toggleTool(t)">
                      <span class="tl-ic"><Icon :name="toolIcon(t.started?.payload?.tool || '')" size="md" /></span>
                      <span class="tl-lead">
                        <span class="tl-name">{{ toolLabel(t.started?.payload?.tool || '') }}</span>
                        <span class="tl-dim">{{ argSummary(t.started?.payload?.tool, t.started?.payload?.argv) }}</span>
                      </span>
                      <span class="tl-tail">
                        <span v-if="t.finished?.payload?.durationMs != null" class="tl-chip mono">{{ fmtDur(t.finished.payload.durationMs) }}</span>
                        <span class="tl-status" :class="toolOutcome(t)">
                          <Spinner v-if="!t.finished" size="xs" />
                          <Icon v-else-if="!toolOk(t)" name="close" size="sm" />
                          <Icon v-else name="check" size="sm" />
                        </span>
                        <Icon class="tl-car" name="chevron-right" size="sm" />
                      </span>
                    </button>
                    <div class="tl-body" :class="{ open: expTools[t.callId] }">
                      <div class="tl-body-inner">
                        <div class="tl-body-content">
                          <div v-if="canDiff(t)" class="tool-panel">
                            <div class="tool-panel-head">
                              <span class="mono">{{ diffPath[t.callId] || '文件变更对比' }}</span>
                              <span class="sp"></span>
                              <button class="lnk" @click.stop="loadDiff(t.callId)">查看变更</button>
                            </div>
                            <div v-if="diffs[t.callId]" class="diff-view"><span v-for="(ln, i) in diffLines(diffs[t.callId])" :key="i" :class="ln.c">{{ ln.l }}</span></div>
                            <div v-else-if="loading['d' + t.callId]" class="tool-panel-empty">正在加载变更对比…</div>
                            <div v-else class="tool-panel-empty">无文本差异</div>
                          </div>
                          <div v-if="t.finished" class="tool-panel">
                            <div class="tool-panel-head">
                              <span>执行结果 · {{ toolOutcomeLabel(t) }}</span>
                              <span class="sp"></span>
                              <button v-if="toolBlobRef(t) && blobs[toolBlobRef(t)] == null" class="lnk" @click.stop="loadBlob(toolBlobRef(t))">
                                {{ loading['b' + toolBlobRef(t)] ? '加载中…' : '加载完整结果' }}
                              </button>
                            </div>
                            <div v-if="toolImage(t)" class="tool-image">
                              <img :src="blobImageSrc(toolImage(t))" :alt="toolImage(t).path || '工具返回图片'" loading="lazy" />
                              <div class="tool-image-meta mono">{{ toolResultText(t) }}</div>
                            </div>
                            <pre v-else-if="toolResultText(t)">{{ toolResultText(t) }}</pre>
                            <pre v-if="t.finished?.payload?.error" class="err">{{ t.finished.payload.error }}</pre>
                            <div v-if="!toolResultText(t) && !t.finished?.payload?.error" class="tool-panel-empty">无输出</div>
                          </div>
                          <details class="tool-params">
                            <summary>调用参数</summary>
                            <pre>{{ JSON.stringify(t.started?.payload?.argv ?? {}, null, 2) }}</pre>
                          </details>
                        </div>
                      </div>
                    </div>
                  </div>
                </template>

                <div v-if="row.resp" class="a-meta" :class="{ always: metaAlways(row) }">
                  <span class="mono">{{ stepModel(row) }}</span>
                  <span v-if="stepStop(row) && stepStop(row) !== 'stop' && stepStop(row) !== 'tool_calls'" :class="stepStop(row) === 'error' ? 'errc' : ''">{{ stopReasonLabel(stepStop(row)) }}</span>
                  <span v-if="stepUsage(row)" class="mono">↑{{ fmtTok(stepUsage(row).inputTokens) }} ↓{{ fmtTok(stepUsage(row).outputTokens) }}</span>
                  <span v-if="stepSpeed(row) != null" class="mono">{{ stepSpeed(row) }} tok/s</span>
                  <span v-if="stepDur(row) != null" class="mono">{{ fmtDur(stepDur(row)) }}</span>
                  <span class="sp"></span>
                  <button class="lnk muted" @click="copyStep(row)">复制</button>
                </div>
              </div>
            </template>

            <!-- 流式输出 -->
            <div v-if="running" class="a-msg">
              <div v-if="store.delta.reasoning" class="think streaming" :class="{ open: streamThinkOpen }">
                <button class="think-head" :aria-expanded="streamThinkOpen" @click="streamThinkOpen = !streamThinkOpen">
                  <span class="think-ic"><Icon name="brain" size="md" /></span>
                  <span class="think-title shimmer">正在思考…</span>
                  <span class="think-sum">{{ tailLine(store.delta.reasoning) }}</span>
                  <Icon class="think-car" name="chevron-right" size="sm" />
                </button>
                <div class="think-body" :class="{ open: streamThinkOpen }">
                  <div class="think-body-inner"><div class="think-text">{{ store.delta.reasoning }}</div></div>
                </div>
              </div>
              <template v-if="store.delta.text">
                <Markdown :text="store.delta.text" />
                <div><i class="caret"></i></div>
              </template>
              <div v-if="!store.delta.text && !store.delta.reasoning" class="stream-status">
                <Spinner size="sm" />
                <span v-if="store.llmRetry" class="retry-note">请求失败（{{ oneLine(store.llmRetry.error, 80) }}）· {{ retryLeftSec }}s 后第 {{ store.llmRetry.attempt }}/{{ store.llmRetry.maxAttempts }} 次重试</span>
                <span v-else class="shimmer">{{ streamLabel }}…</span>
              </div>
            </div>

            <!-- 空会话 hero -->
            <div v-if="!timeline.length && !running" class="empty-hero">
              <div class="wordmark">Aganto</div>
              <div class="hint">{{ store.projectId ? '在下方输入需求开始任务，或输入 / 使用命令。' : '请先在左侧添加一个项目工作目录。' }}</div>
              <div v-if="store.projectId" class="hero-keys">
                <span class="kbd">/</span>命令 <span class="kbd">Enter</span>发送 <span class="kbd">Shift</span><span class="kbd">Enter</span>换行
              </div>
            </div>
          </template>

          <div v-else class="empty-hero">
            <div class="wordmark">Aganto</div>
            <div class="hint">{{ store.projectId ? '在下方输入你的需求，开始新的任务。' : '请先在左侧添加一个项目工作目录。' }}</div>
            <div v-if="store.projectId" class="hero-keys">
              <span class="kbd">/</span>命令 <span class="kbd">Enter</span>发送 <span class="kbd">Shift</span><span class="kbd">Enter</span>换行
            </div>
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
              <span class="appr-keys"><span class="kbd">Enter</span>允许 <span class="kbd">Esc</span>拒绝</span>
            </div>
            <div class="appr-body">
              <div v-if="pendingApproval.reasons?.length" class="appr-reasons">
                <span v-for="(r, i) in pendingApproval.reasons" :key="i">{{ translateGateReason(r) }}</span>
              </div>
              <div v-for="(it, i) in pendingApproval.items" :key="i" class="appr-item">
                <div class="appr-item-head">
                  <Icon :name="toolIcon(it.tool)" size="sm" />
                  <b>{{ toolLabel(it.tool) }}</b>
                  <span class="tag">{{ itemKindLabel(it) }}</span>
                </div>
                <span class="mono">{{ argSummary(it.tool, it.argv) }}</span>
                <span v-if="(it.resourceKeys || []).length" class="res mono">{{ it.resourceKeys.join(', ') }}</span>
                <div v-if="it.preview" class="diff-view appr-preview"><span v-for="(ln, i) in diffLines(it.preview)" :key="i" :class="ln.c">{{ ln.l }}</span></div>
              </div>
            </div>
            <div class="appr-foot">
              <label class="chk">
                <input type="checkbox" v-model="remember" />
                <span>记住此类授权（30 分钟）</span>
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
                <input v-if="editingQueueId === q.id" type="text" v-model="editingQueueText"
                       @blur="commitEditQueue" @keydown.enter.prevent="commitEditQueue" @keydown.esc.stop="cancelEditQueue" />
                <span v-else class="q-text" :title="q.text" @click="startEditQueue(q)">{{ q.text || '（仅附件）' }}</span>
                <span v-if="q.attachments?.length" class="tag">{{ q.attachments.length }} 个附件</span>
                <span v-if="q.mode !== 'queue'" class="tag blue">{{ QUEUE_MODE_LABELS[q.mode] || q.mode }}</span>
                <div class="q-ops">
                  <button class="btn sm sec q-send-now" :disabled="!!sendingQueueId" @click="sendQueueNow(q.id)">
                    <Icon name="arrow-up" size="sm" />{{ sendingQueueId === q.id ? '发送中…' : '立即发送' }}
                  </button>
                  <button class="icon-btn" title="编辑" @click="startEditQueue(q)"><Icon name="pencil" size="sm" /></button>
                  <button class="icon-btn danger" title="移除" @click="delQueue(q.id)"><Icon name="trash" size="sm" /></button>
                </div>
              </div>
            </div>
          </div>

          <!-- composer -->
          <div
            class="composer-card"
            :class="{ 'drag-active': dragActive }"
            ref="composerEl"
            @dragover="onDragOver"
            @dragleave="onDragLeave"
            @drop.prevent="onDrop"
          >
            <div v-if="dragActive" class="drop-overlay" aria-hidden="true">
              <Icon name="paperclip" size="md" />
              <span>松开以上传图片或文档</span>
            </div>
            <div v-if="slashOpen && slashItems.length" class="slash-menu" role="listbox" @click.stop>
              <div class="slash-scroll">
                <button v-for="(c, i) in slashItems" :key="c.id" class="slash-item" :class="{ active: i === slashIdx }" role="option"
                        :aria-selected="i === slashIdx" @mousedown.prevent="runSlash(c)" @mouseenter="slashIdx = i">
                  <span class="slash-icon"><Icon :name="c.icon" size="sm" /></span>
                  <span class="slash-name">/{{ c.id }}</span>
                  <span class="slash-desc">{{ c.title }} · {{ c.hint }}</span>
                  <span v-if="c.kbd" class="slash-kbd">{{ c.kbd }}</span>
                </button>
              </div>
              <div class="composer-menu-hints">
                <span class="cmh-hint"><span class="kbd">↑</span><span class="kbd">↓</span>切换</span>
                <span class="cmh-hint"><span class="kbd">⏎</span>执行</span>
                <span class="cmh-hint"><span class="kbd">Esc</span>取消</span>
              </div>
            </div>
            <div class="cin-wrap">
              <div v-if="attachments.length" class="att-list" @click.stop>
                <div v-for="a in attachments" :key="a.id" class="att-chip" :class="{ uploading: a.uploading, doc: a.kind !== 'image' }">
                  <img v-if="a.kind === 'image' && a.preview" class="att-thumb" :src="a.preview" alt="" />
                  <span v-else class="att-ic"><Icon :name="a.kind === 'image' ? 'image' : 'file-text'" size="sm" /></span>
                  <span class="att-name" :title="a.name">{{ a.name }}</span>
                  <span class="att-size mono">{{ a.uploading ? '上传中…' : fmtBytes(a.size) }}</span>
                  <Spinner v-if="a.uploading" size="xs" />
                  <button class="att-remove" title="移除附件" @click="removeAttachment(a.id)"><Icon name="close" size="sm" /></button>
                </div>
              </div>
              <textarea
                ref="phRef"
                v-model="draft"
                class="ph"
                rows="1"
                aria-label="输入消息"
                @keydown="onKeydown"
                @paste="onPaste"
              ></textarea>
              <div v-if="!draft && !attachments.length" class="ph-hint" aria-hidden="true">
                <span>输入消息，可拖入或粘贴图片/文档，输入 <span class="kbd">/</span> 使用命令</span>
                <span class="ph-hint-keys"><span class="kbd">Enter</span>发送 <span class="kbd">Shift</span><span class="kbd">Enter</span>换行</span>
              </div>
            </div>
            <div class="toolbar">
              <div class="toolbar-left">
                <input ref="fileInput" type="file" multiple class="att-input" @change="onFilePicked" />
                <button class="att-add" title="添加附件（也可拖入或粘贴）" @click="openFilePicker">
                  <Icon name="paperclip" size="md" />
                </button>
                <!-- 权限 -->
                <div class="pop-pos">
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
                <div class="pop-pos">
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
                <button v-if="store.sessionId" class="ctx-meter" :title="'上下文估算 ' + fmtTok(store.ctxTokens) + ' Token · 点击查看会话信息'" @click="showInfo = !showInfo">
                  <Icon name="layers" size="sm" />
                  <span class="mono">≈{{ fmtTok(store.ctxTokens) }}</span>
                  <span v-if="ctxWindowPct" class="ctx-meter-win mono" :class="{ warn: ctxWindowPct > 80 }">{{ ctxWindowPct.toFixed(0) }}%</span>
                </button>
                <template v-if="running || paused">
                  <div class="stop-wrap">
                    <button class="stop" title="立即停止（Esc）" @click="interrupt('hard')">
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
                    </div>
                  </div>
                </template>
                <button class="send" :disabled="!canSend" :title="running ? '加入待发送队列（Enter）' : '发送（Enter）'" @click="send">
                  <Icon name="arrow-up" size="md" />
                </button>
              </div>
            </div>
          </div>

          <!-- 状态条：当前状态 + 快捷键提示 -->
          <div class="dock-bar">
            <span class="db-left"><i class="dot" :class="runDot"></i>{{ statusText }}<template v-if="overrideProvider"> · 模型覆盖：{{ overrideProvider }}</template>
              <button v-if="lastRunFailed && !running && lastUserText" class="lnk retry-last" @click="retryLast">重试上一条</button>
            </span>
            <span class="sp"></span>
            <span class="db-right">
              <template v-if="running"><span class="kbd">Esc</span>立即停止</template>
              <template v-else><span class="kbd">Enter</span>发送 <span class="kbd">Shift</span><span class="kbd">Enter</span>换行 <span class="kbd">/</span>命令</template>
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- ===== 右侧信息抽屉 ===== -->
    <aside v-if="showInfo && store.sessionId" class="panel-right" @click.stop>
      <div class="pr-head">
        <Icon name="activity" size="sm" />
        <span class="pr-title">会话信息</span>
        <span class="sp"></span>
        <button class="icon-btn" title="关闭" @click="showInfo = false"><Icon name="close" size="sm" /></button>
      </div>
      <div class="pr-body info-panel">
        <div class="info-meta">
          <div class="im-row"><span class="k">会话 ID</span><span class="v mono">{{ store.sessionId }}</span></div>
          <div class="im-row"><span class="k">工作模式</span><span class="v">{{ sessionProfileName }}</span></div>
          <div class="im-row"><span class="k">创建时间</span><span class="v mono">{{ fmtDate(store.session?.createdAt || 0) }}</span></div>
        </div>

        <div class="info-sect-title"><Icon name="activity" size="sm" />会话用量</div>
        <div class="info-grid">
          <div class="info-cell"><span class="k">输入</span><span class="v">{{ fmtTok(sessionUsage.inputTokens) }}</span></div>
          <div class="info-cell"><span class="k">输出</span><span class="v">{{ fmtTok(sessionUsage.outputTokens) }}</span></div>
          <div class="info-cell"><span class="k">缓存命中</span><span class="v">{{ fmtTok(sessionUsage.cacheHitTokens) }}</span></div>
          <div class="info-cell"><span class="k">缓存未命中</span><span class="v">{{ fmtTok(sessionUsage.cacheMissTokens) }}</span></div>
          <div class="info-cell"><span class="k">缓存命中率</span><span class="v">{{ pct(sessionUsage.cacheHitTokens, sessionUsage.inputTokens, 1) }}</span></div>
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
          <div class="info-sect-title"><Icon name="history" size="sm" />运行回放 <span class="dim" style="font-weight:400;font-size:12px">共 {{ replay.length }} 步 · 仅查看历史</span></div>
          <div v-for="(st, i) in replay" :key="i" class="replay-step">
            <div class="row" style="align-items:baseline">
              <span class="dim">第 {{ i + 1 }} 步</span>
              <span class="mono" style="font-size:12px">{{ st.request?.model || '—' }}</span>
              <span class="sp" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ oneLine(replayText(st.response), 100) || '（工具调用）' }}</span>
            </div>
            <details v-if="replayReason(st.response)">
              <summary class="lnk muted" style="display:inline-block;cursor:pointer">思考过程</summary>
              <div class="think-text">{{ replayReason(st.response) }}</div>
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
    </aside>

    <Dialog v-if="dlg.show" :title="dlg.title" :desc="dlg.desc" :confirm-text="dlg.confirmText" :danger="dlg.danger" @confirm="dlgConfirm" @cancel="dlgCancel" />
  </section>
</template>
