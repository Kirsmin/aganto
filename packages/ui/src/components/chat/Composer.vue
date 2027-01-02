<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { store, toast, draftCache, draftAttachmentsCache, planModeActive, pendingPlan, pendingQuestion } from '../../store'
import { api, type FsSuggestItem } from '../../api'
import {
  createSession, setPermission, startNewSession, retireSession, restoreSession, refreshContextEstimate,
  setProfile, setSessionProfile, togglePlanMode, openSettings, forkLatestSession, undoLatestRun, setModelSelection, setThinkingLevel,
} from '../../actions'
import { exportSessionById, type SessionExportFormat } from '../../sessionExport'
import { fmtBytes, blobImageSrc, PERMISSION_OPTIONS, MESSAGE_MODE_OPTIONS, THINKING_OPTIONS, permissionLabel } from '../../utils'
import { slashQuery, matchCommands, slashEnterAction, slashCompletion, type SlashCommand } from '../../commands'
import { inputPrefs, detectTouchMobile } from '../../inputPrefs'
import { loadComposerCollapsed, saveComposerCollapsed, applyCollapseAction } from '../../composerCollapse'
import { composerKeyAction } from '../../composerKeys'
import { mentionTokenAt, insertMentionAt } from '../../mention'
import { loadInputHistory, appendInputHistory, createHistoryBrowser } from '../../inputHistory'
import { providerModels, type UserAttachment, type ThinkingLevel, type PermissionMode } from '@aganto/schema'
import { planToggleDisabled } from '../../planState'
import { listModelOptions, resolveEffectiveModelSelection, resolveEffectiveThinkingLevel } from '../../modelOptions'
import Icon from '../Icon.vue'
import ContextRing from '../ui/ContextRing.vue'
import ContextUsageTip from '../ui/ContextUsageTip.vue'
import Spinner from '../ui/Spinner.vue'

const emit = defineEmits<{ sent: []; openContext: [] }>()

const draft = ref('')
const sending = ref(false)
const mode = ref<'queue' | 'insert' | 'abort-insert'>(store.settings?.messaging?.defaultMode || 'queue')
watch(() => store.settings?.messaging?.defaultMode, (m) => { if (m) mode.value = m })
const curModelSel = computed(() => resolveEffectiveModelSelection(
  store.providers,
  store.modelSelectionBySession[store.sessionId || ''] ?? null,
  store.session ? { providerId: store.session.modelProviderId || '', model: store.session.modelName || '' } : null,
))
const modelOptions = computed(() => listModelOptions(store.providers))
const awaitingApproval = computed(() => store.run?.status === 'waiting-approval')
const running = computed(() => store.run?.status === 'running' || awaitingApproval.value)
const isRetired = computed(() => !!store.session?.retiredAt)
const isTouchMobile = ref(detectTouchMobile())
const isNarrowMobile = ref(false)
const mobileCollapsed = ref(loadComposerCollapsed())
const collapsedView = computed(() => isNarrowMobile.value && mobileCollapsed.value && !isRetired.value)
const collapsedPreview = computed(() => {
  const d = draft.value.trim().replace(/\s+/g, ' ')
  return d ? d.slice(0, 36) + (d.length > 36 ? '…' : '') : placeholder.value
})

function collapseMobileComposer() {
  mobileCollapsed.value = applyCollapseAction(mobileCollapsed.value, 'collapse')
  saveComposerCollapsed(mobileCollapsed.value)
  closeMenus()
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) document.activeElement.blur()
}
function expandMobileComposer() {
  mobileCollapsed.value = applyCollapseAction(mobileCollapsed.value, 'expand')
  saveComposerCollapsed(mobileCollapsed.value)
  nextTick(() => { autosize(); phRef.value?.focus() })
}

let mobileMq: MediaQueryList | null = null
function onMobileMqChange() { isNarrowMobile.value = mobileMq ? mobileMq.matches : false }
onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mobileMq = window.matchMedia('(max-width: 760px)')
    isNarrowMobile.value = mobileMq.matches
    mobileMq.addEventListener('change', onMobileMqChange)
  } else if (typeof window !== 'undefined') {
    isNarrowMobile.value = window.innerWidth <= 760
  }
})
onUnmounted(() => { mobileMq?.removeEventListener('change', onMobileMqChange) })
const sendButtonTitle = computed(() => {
  if (isTouchMobile.value) return '发送'
  return inputPrefs.value.sendKey === 'enter' ? '发送（Enter）' : '发送（Shift/Ctrl+Enter）'
})

const phRef = ref<HTMLTextAreaElement | null>(null)
const composerEl = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

function focus() { phRef.value?.focus() }
function insertText(text: string) {
  const el = phRef.value
  const s = el?.selectionStart ?? draft.value.length
  const e = el?.selectionEnd ?? s
  const before = draft.value.slice(0, s)
  const after = draft.value.slice(e)
  const preSep = before && !before.endsWith('\n') ? '\n' : ''
  const postSep = after && !after.startsWith('\n') ? '\n' : ''
  const piece = preSep + text + postSep
  draft.value = before + piece + after
  const cursor = (before + piece).length
  nextTick(() => {
    focus()
    phRef.value?.setSelectionRange(cursor, cursor)
    autosize()
  })
}
const openArchExp = ref(false)
function doArchive() {
  if (store.sessionId) void retireSession(store.sessionId)
}
defineExpose({ focus, askArchive: doArchive, insertText })

// ---------- 工作模式 pill（草稿态选默认，空闲会话切换当前会话） ----------
const activeProfileId = computed(() => store.sessionId ? (store.session?.profileId || store.profileId) : store.profileId)
const curProfile = computed(() => store.profiles.find(p => p.id === activeProfileId.value))
const profileSwitchLocked = computed(() => running.value || isRetired.value)
async function pickProfile(id: string) {
  if (profileSwitchLocked.value) return
  closeMenus()
  if (store.sessionId) await setSessionProfile(id)
  else setProfile(id)
}
const modelLabel = computed(() => {
  const sel = curModelSel.value
  if (!sel) return '选择模型'
  const p = store.providers.find(x => x.id === sel.providerId)
  const entry = p ? providerModels(p).find(m => m.model === sel.model) : undefined
  return entry?.label?.trim() || sel.model
})
const THINKING_SHORT: Record<ThinkingLevel, string> = { off: 'Off', low: 'Low', medium: 'Medium', high: 'High', max: 'Max' }
const curThinkingLevel = computed<ThinkingLevel>(() => resolveEffectiveThinkingLevel(
  store.providers,
  curModelSel.value,
  store.thinkingBySession[store.sessionId || ''] ?? null,
))
const thinkingBadge = computed(() => curThinkingLevel.value === 'off' ? '' : THINKING_SHORT[curThinkingLevel.value])
function pickModel(providerId: string, model: string) {
  setModelSelection({ providerId, model })
  closeMenus()
}
function pickThinking(level: ThinkingLevel) { setThinkingLevel(level) }
const PERM_ICONS: Record<PermissionMode, string> = { readonly: 'shield', workspace: 'folder', full: 'zap', managed: 'shield-check' }
const permIcon = computed(() => PERM_ICONS[store.permission] || 'shield-check')
const permissionLabelShort = computed(() => permissionLabel(store.permission))

const planOn = computed(() => store.sessionId ? planModeActive.value : store.draftPlanMode)
const planLocked = computed(() => !!store.sessionId && !!store.planModeLocked)
const planDisabled = computed(() => planToggleDisabled({ retired: isRetired.value, locked: planLocked.value }))
async function togglePlan() {
  if (planDisabled.value) return
  await togglePlanMode()
}

const placeholder = computed(() => {
  if (isRetired.value) return '会话已归档'
  if (awaitingApproval.value) {
    if (pendingPlan.value) return '等待确认计划…'
    if (pendingQuestion.value) return '等待回答问题…'
    return '等待确认，可继续输入…'
  }
  if (running.value) {
    if (mode.value === 'insert') return '当前步骤后插入…'
    if (mode.value === 'abort-insert') return '发送将中断当前任务…'
    return '消息将加入队列…'
  }
  return '输入消息，/ 查看命令'
})
type MenuKind = '' | 'add' | 'perm' | 'model' | 'profile' | 'stop'
const openMenu = ref<MenuKind>('')
const menuProviderId = ref('')
const menuModelOptions = computed(() => modelOptions.value.filter(o => !menuProviderId.value || o.providerId === menuProviderId.value))
watch(openMenu, (m) => {
  if (m === 'model') menuProviderId.value = curModelSel.value?.providerId || store.providers[0]?.id || ''
})
function toggleMenu(m: MenuKind) { openMenu.value = openMenu.value === m ? '' : m }
function closeMenus() { openMenu.value = '' }
function onDocClick() { closeMenus(); closeMention() }
function onWinKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (mentionOpen.value && e.defaultPrevented) return
  if (!openMenu.value) return
  if (e.defaultPrevented) return
  e.preventDefault()
  closeMenus()
}

// ---------- 斜杠命令 ----------
const slashQueryText = computed(() => slashQuery(draft.value))
const slashDismissed = ref(false)
watch(draft, () => { slashDismissed.value = false })
const slashOpen = computed(() => slashQueryText.value !== null && !slashDismissed.value && !mentionOpen.value)
const slashScope = computed(() => ({ session: !!store.sessionId, running: running.value }))
const slashItems = computed<SlashCommand[]>(() => slashOpen.value
  ? matchCommands(slashQueryText.value || '', slashScope.value)
  : [])
const slashIdx = ref(0)
watch(slashItems, (list) => { if (slashIdx.value >= list.length) slashIdx.value = Math.max(0, list.length - 1) })
function moveSlash(d: number) {
  const n = slashItems.value.length
  if (!n) return
  slashIdx.value = (slashIdx.value + d + n) % n
}

async function doCompact(instructions?: string) {
  if (!store.sessionId) return
  try {
    await api.compact(store.sessionId, instructions)
    toast('已触发上下文摘要压缩')
    refreshContextEstimate()
  } catch (e: any) { toast('压缩上下文失败：' + e.message, true) }
}

async function doExport(arg?: string): Promise<boolean> {
  const a = (arg || '').trim().toLowerCase()
  if (!store.sessionId) return false
  const fmt: SessionExportFormat = a === 'json' ? 'json' : a === 'jsonl' ? 'jsonl' : 'markdown'
  await exportSessionById(store.sessionId, fmt, { download: true })
  return true
}

function runSlash(c: SlashCommand) {
  const rawText = draft.value.trim()
  const sp = rawText.indexOf(' ')
  const rawArg = sp >= 0 ? rawText.slice(sp + 1).trim() : ''
  draft.value = ''
  slashIdx.value = 0
  closeMention()
  nextTick(() => { autosize(); focus() })
  switch (c.id) {
    case 'new': clearAttachments(); clearMentionRefs(); startNewSession(); break
    case 'stop': doInterrupt('hard'); break
    case 'plan': void togglePlan(); break
    case 'usage': store.infoOpen = true; break
    case 'context': emit('openContext'); store.modal = 'context'; break
    case 'compact': void doCompact(rawArg || undefined); break
    case 'permission': openMenu.value = 'perm'; break
    case 'model': openMenu.value = 'model'; break
    case 'settings': openSettings(''); break
    case 'archive': doArchive(); break
    case 'fork': void forkLatestSession(); break
    case 'undo': void undoLatestRun(); break
    case 'export': {
      const a = rawArg.toLowerCase()
      if (a && !['json', 'jsonl', 'markdown', 'md'].includes(a)) {
        draft.value = rawText
        toast('用法：/export [json|jsonl|markdown]', true)
        break
      }
      void doExport(rawArg || undefined)
      break
    }
    case 'clear': break
  }
}

// ---------- 输入历史（按会话维度，localStorage 持久化，上下键召回） ----------
const historyMap = ref(loadInputHistory())
const historyBrowser = createHistoryBrowser()
const historyScopeKey = computed(() => store.sessionId ? `session:${store.sessionId}` : `proj:${store.projectId || ''}`)
function recordHistory(text: string) {
  if (!text.trim()) return
  historyMap.value = appendInputHistory(historyMap.value, historyScopeKey.value, text)
}
function setCaretEnd() {
  const el = phRef.value
  if (el) el.setSelectionRange(el.value.length, el.value.length)
}
function recallHistory(dir: 'older' | 'newer'): boolean {
  const list = historyMap.value[historyScopeKey.value] || []
  const v = dir === 'older'
    ? historyBrowser.recallOlder(list, historyScopeKey.value, draft.value)
    : historyBrowser.recallNewer(list, historyScopeKey.value)
  if (v === null) return historyBrowser.isBrowsing()
  draft.value = v
  nextTick(() => { autosize(); setCaretEnd(); focus() })
  return true
}

// ---------- @ 文件/目录提及与引用 chips ----------
interface MentionRefChip { path: string; absPath: string; name: string }
const mentionRefs = ref<MentionRefChip[]>([])
const mentionOpen = ref(false)
const mentionItems = ref<FsSuggestItem[]>([])
const mentionIdx = ref(0)
const mentionLoading = ref(false)
const mentionRange = ref<{ start: number; end: number } | null>(null)
const mentionDismissedStart = ref<number | null>(null)
let mentionTimer: ReturnType<typeof setTimeout> | null = null
let mentionSeq = 0
let mentionController: AbortController | null = null

const mentionRoot = computed(() =>
  store.session?.cwd || store.projects.find(p => p.id === store.projectId)?.path || '',
)

function closeMention() {
  mentionOpen.value = false
  mentionItems.value = []
  mentionRange.value = null
  mentionLoading.value = false
  if (mentionTimer) { clearTimeout(mentionTimer); mentionTimer = null }
  mentionSeq++
  mentionController?.abort()
  mentionController = null
}

function clearMentionRefs() { mentionRefs.value = [] }
function removeMentionRef(absPath: string) {
  mentionRefs.value = mentionRefs.value.filter(r => r.absPath !== absPath)
}

async function runMentionSearch(query: string) {
  const root = mentionRoot.value
  if (!root) { closeMention(); return }
  const seq = ++mentionSeq
  mentionController?.abort()
  const ctrl = new AbortController()
  mentionController = ctrl
  mentionLoading.value = true
  try {
    const r = await api.fsSuggest({ root, q: query, kind: 'all', limit: 40 }, ctrl.signal)
    if (seq !== mentionSeq || !mentionOpen.value) return
    mentionItems.value = r?.items || []
    if (mentionIdx.value >= mentionItems.value.length) mentionIdx.value = 0
  } catch (e: any) {
    if (seq === mentionSeq && e?.name !== 'AbortError') mentionItems.value = []
  } finally {
    if (seq === mentionSeq) mentionLoading.value = false
  }
}

function scheduleMentionSearch(q: string) {
  if (mentionTimer) clearTimeout(mentionTimer)
  mentionController?.abort()
  mentionLoading.value = true
  mentionTimer = setTimeout(() => {
    mentionTimer = null
    void runMentionSearch(q)
  }, q ? 70 : 0)
}

function updateMention() {
  const el = phRef.value
  const pos = el?.selectionStart ?? draft.value.length
  if (mentionDismissedStart.value !== null) {
    const mt0 = mentionTokenAt(draft.value, pos)
    if (!mt0 || mt0.start !== mentionDismissedStart.value) mentionDismissedStart.value = null
    else { closeMention(); return }
  }
  if (!mentionRoot.value || slashOpen.value) { closeMention(); return }
  const mt = mentionTokenAt(draft.value, pos)
  if (!mt) { closeMention(); return }
  mentionRange.value = { start: mt.start, end: mt.end }
  mentionOpen.value = true
  mentionIdx.value = 0
  scheduleMentionSearch(mt.query)
}

function onUserInput() {
  historyBrowser.reset()
  slashDismissed.value = false
  updateMention()
}

function pickMention(item: FsSuggestItem) {
  const r = mentionRange.value
  if (!r) return
  const cleanedPath = item.path.replace(/\/$/, '')
  const { text, cursor } = insertMentionAt(draft.value, r, item.name, item.path)
  draft.value = text
  if (!mentionRefs.value.some(x => x.absPath === item.absPath)) {
    if (mentionRefs.value.length >= 20) toast('最多添加 20 个文件引用', true)
    else mentionRefs.value = [...mentionRefs.value, { path: cleanedPath, absPath: item.absPath, name: item.name }]
  }
  closeMention()
  nextTick(() => {
    autosize()
    focus()
    phRef.value?.setSelectionRange(cursor, cursor)
  })
}

// ---------- 附件上传（图片/文档） ----------
const MAX_ATTACHMENTS = 20
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
interface DraftAttachment {
  id: string; name: string; mediaType: string; size: number
  kind: 'image' | 'document'; blobRef?: string; uploading: boolean; preview?: string
}
const attachments = ref<DraftAttachment[]>([])
const uploading = computed(() => attachments.value.some(a => a.uploading))
const readyAttachments = computed(() => attachments.value.filter(a => !!a.blobRef && !a.uploading))
const canSend = computed(() => !isRetired.value && !!store.projectId && !sending.value && !uploading.value && (!!draft.value.trim() || readyAttachments.value.length > 0 || mentionRefs.value.length > 0))

async function send(forceMode?: 'queue' | 'insert' | 'abort-insert') {
  const t = draft.value.trim()
  const atts = readyAttachments.value
  const refs = mentionRefs.value.map(r => r.path)
  if ((!t && !atts.length && !refs.length) || !store.projectId || sending.value || uploading.value || isRetired.value) return
  const sel = curModelSel.value
  sending.value = true
  let createdId = ''
  const usedMode = forceMode || (running.value ? mode.value : 'queue')
  try {
    if (!store.sessionId) {
      const ok = await createSession()
      if (!ok || !store.sessionId) return
      createdId = store.sessionId
    }
    const wireAtts: UserAttachment[] = atts.map(a => ({
      blobRef: a.blobRef!, name: a.name, mediaType: a.mediaType, size: a.size, kind: a.kind,
    }))
    const r = await api.run({
      sessionId: store.sessionId, text: t, mode: usedMode,
      ...(sel ? { providerIdOverride: sel.providerId, model: sel.model } : {}),
      thinking: curThinkingLevel.value,
      ...(wireAtts.length ? { attachments: wireAtts } : {}),
      ...(refs.length ? { contextRefs: refs } : {}),
    })
    if (t) recordHistory(t)
    draft.value = ''
    draftCache.delete(store.sessionId || '')
    draftCache.delete(createdId)
    clearAttachments()
    clearMentionRefs()
    historyBrowser.reset()
    closeMention()
    autosize()
    if (r?.queued && usedMode !== 'queue') toast(usedMode === 'insert' ? '将在当前步骤后插入' : '已加入队列')
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission()
    emit('sent')
    nextTick(focus)
  } catch (e: any) {
    if (createdId) {
      store.allSessions = store.allSessions.filter(s => s.id !== createdId)
      if (store.sessionId === createdId) startNewSession()
    }
    toast('发送失败：' + e.message, true)
  } finally { sending.value = false }
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || (e as any).keyCode === 229) return
  if (e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault()
    void togglePlan()
    return
  }
  if (mentionOpen.value) {
    const n = mentionItems.value.length
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); mentionIdx.value = (mentionIdx.value + 1) % n; return }
    if (e.key === 'ArrowUp' && n) { e.preventDefault(); mentionIdx.value = (mentionIdx.value - 1 + n) % n; return }
    if (e.key === 'Tab' && n > 0) {
      e.preventDefault(); e.stopPropagation()
      pickMention(mentionItems.value[mentionIdx.value])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation()
      mentionDismissedStart.value = mentionRange.value?.start ?? null
      closeMention()
      return
    }
  }
  if (slashOpen.value) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSlash(1); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSlash(-1); return }
    if (e.key === 'Tab') {
      const c = slashItems.value[slashIdx.value]
      if (c) { e.preventDefault(); draft.value = slashCompletion(c); nextTick(() => { autosize(); focus() }) }
      return
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); slashDismissed.value = true; return }
  }
  if ((e.key === 'ArrowUp' && (draft.value.trim().length === 0 || historyBrowser.isBrowsing())) || (e.key === 'ArrowDown' && historyBrowser.isBrowsing())) {
    if (recallHistory(e.key === 'ArrowUp' ? 'older' : 'newer')) { e.preventDefault(); return }
  }
  if (openMenu.value && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenus(); return }
  if (e.key === 'Enter') {
    const act = composerKeyAction({
      key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey,
      isComposing: e.isComposing, keyCode: (e as any).keyCode,
      sendKey: inputPrefs.value.sendKey,
      isMobile: isTouchMobile.value,
      slashOpen: slashOpen.value, hasSlashItems: slashItems.value.length > 0,
      mentionOpen: mentionOpen.value, hasMentionItems: mentionItems.value.length > 0,
    })
    if (act.kind === 'send') { e.preventDefault(); send(); return }
    if (act.kind === 'confirm-mention') {
      const it = mentionItems.value[mentionIdx.value]
      if (it) { e.preventDefault(); e.stopPropagation(); pickMention(it) }
      return
    }
    if (act.kind === 'confirm-slash') {
      const exact = slashEnterAction(draft.value, slashScope.value)
      const target = (exact.kind === 'run' && exact.cmd) ? exact.cmd : slashItems.value[slashIdx.value]
      if (target) { e.preventDefault(); e.stopPropagation(); runSlash(target) }
      return
    }
  }
}

function autosize() {
  const el = phRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, Math.floor(window.innerHeight / 4)) + 'px'
}
watch(draft, () => nextTick(autosize))
watch(() => store.sessionId, (newId, oldId) => {
  draftCache.set(oldId || '', draft.value)
  draft.value = draftCache.get(newId || '') || ''
  draftCache.delete(newId || '')
  if (newId && !oldId) {
    const draftSel = store.modelSelectionBySession['']
    if (draftSel && !store.modelSelectionBySession[newId]) setModelSelection(draftSel, newId)
    const draftThinking = store.thinkingBySession['']
    if (draftThinking && !store.thinkingBySession[newId]) setThinkingLevel(draftThinking, newId)
  }
  clearAttachments()
  clearMentionRefs()
  historyBrowser.reset()
  closeMention()
  const seeded = newId ? draftAttachmentsCache.get(newId) : undefined
  if (seeded?.length) {
    attachments.value = seeded.map(a => ({
      id: attId(), name: a.name, mediaType: a.mediaType, size: a.size, kind: a.kind,
      blobRef: a.blobRef, uploading: false, preview: a.kind === 'image' ? blobImageSrc(a) : undefined,
    }))
    draftAttachmentsCache.delete(newId)
  }
  slashDismissed.value = true
  closeMenus()
  openArchExp.value = false
  nextTick(autosize)
})
onMounted(() => { isTouchMobile.value = detectTouchMobile(); nextTick(autosize) })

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
      const cur = attachments.value.find(x => x.id === entry.id)
      if (!cur) continue
      cur.name = a.name; cur.mediaType = a.mediaType; cur.size = a.size; cur.kind = a.kind
      cur.blobRef = a.blobRef; cur.uploading = false
      if (cur.kind === 'image' && !cur.preview) cur.preview = blobImageSrc(a)
      if (cur.kind !== 'image' && cur.preview) { revokePreview(cur); cur.preview = undefined }
    } catch (e: any) {
      removeAttachment(entry.id)
      toast('上传失败：' + (e?.message || e), true)
    }
  }
}
function openFilePicker() { closeMenus(); fileInput.value?.click() }
function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (files.length) void uploadFiles(files)
}
const dragActive = ref(false)
function dropHasFiles(e: DragEvent): boolean { return Array.from(e.dataTransfer?.types || []).includes('Files') }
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

async function pickPermission(m: PermissionMode) { closeMenus(); await setPermission(m) }
async function doInterrupt(level: 'soft' | 'hard') {
  closeMenus()
  store.stopArmed = false
  if (!store.sessionId) return
  try {
    await api.interrupt({ sessionId: store.sessionId, level })
    toast(level === 'soft' ? '将在当前步骤完成后停止' : '已停止')
  } catch (e: any) { toast('停止失败：' + e.message, true) }
}

async function stopAndSendDraft() {
  const t = draft.value.trim()
  if (!t || !store.sessionId) return
  const sel = curModelSel.value
  try {
    await api.interrupt({
      sessionId: store.sessionId, level: 'hard', text: t,
      ...(sel ? { providerIdOverride: sel.providerId, model: sel.model } : {}),
      thinking: curThinkingLevel.value,
    })
    draft.value = ''
    clearAttachments()
    clearMentionRefs()
    closeMenus()
    store.stopArmed = false
    autosize()
    toast('已发送')
  } catch (e: any) { toast('发送失败：' + e.message, true) }
}

const ctxWindow = computed(() => {
  if (store.ctxWindow) return store.ctxWindow
  const sel = curModelSel.value
  if (!sel) return 0
  const prov = store.providers.find(x => x.id === sel.providerId)
  if (!prov) return 0
  return providerModels(prov).find(m => m.model === sel.model)?.contextWindow ?? prov.contextWindow ?? 0
})
const ctxWindowPct = computed(() => ctxWindow.value ? Math.min(100, store.ctxTokens / ctxWindow.value * 100) : 0)
const ctxThresholdPct = computed(() => (ctxWindow.value > 0 && store.ctxBudgetTokens > 0) ? Math.min(100, store.ctxBudgetTokens / ctxWindow.value * 100) : undefined)

function closeArchExp() { openArchExp.value = false }
async function exportArchived(fmt: SessionExportFormat) {
  closeArchExp()
  if (store.sessionId) await exportSessionById(store.sessionId, fmt, { download: true })
}

onMounted(() => { document.addEventListener('click', onDocClick); document.addEventListener('click', closeArchExp); window.addEventListener('keydown', onWinKey) })
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('click', closeArchExp)
  window.removeEventListener('keydown', onWinKey)
  closeMention()
})
</script>

<template>
  <div v-if="isRetired" class="archived-bar" @click.stop>
    <Icon name="archive" size="sm" />
    <span class="ab-text">已归档</span>
    <span class="sp"></span>
    <div class="pop-pos">
      <button class="btn sm sec ab-exp" type="button" @click="openArchExp = !openArchExp">
        <Icon name="download" size="sm" />导出
      </button>
      <div v-if="openArchExp" class="menu up right ab-exp-menu" @click.stop>
        <button type="button" class="menu-item" @click="exportArchived('json')">JSON</button>
        <button type="button" class="menu-item" @click="exportArchived('markdown')">Markdown</button>
        <button type="button" class="menu-item" @click="exportArchived('jsonl')">JSONL</button>
      </div>
    </div>
    <button class="btn sm pri ab-restore" type="button" @click="store.sessionId && restoreSession(store.sessionId)">恢复</button>
    <button class="btn sm sec" type="button" @click="startNewSession()">新建会话</button>
  </div>

  <div
    v-else
    ref="composerEl"
    class="composer"
    :class="{ 'drag-over': dragActive && !collapsedView, 'is-collapsed': collapsedView }"
    @click.stop
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <button
      v-if="collapsedView" type="button" class="composer-collapsed-bar"
      data-testid="composer-collapsed-bar" :aria-expanded="false" @click="expandMobileComposer"
    >
      <Icon name="message" size="sm" class="ccb-ic" />
      <span class="ccb-text">{{ collapsedPreview }}</span>
      <span class="ccb-expand">展开<Icon name="chevron-up" size="xs" /></span>
    </button>

    <div v-show="!collapsedView" class="composer-expanded">
    <div v-if="dragActive" class="drop-hint" aria-hidden="true">松开鼠标添加附件</div>
    <div class="composer-context-bar">
      <div class="pop-pos profile-wrap">
        <button
          class="profile-pill" :class="{ open: openMenu === 'profile' }" type="button"
          :data-current-profile="activeProfileId" :data-profile-name="curProfile?.name || ''"
          title="工作模式" @click="toggleMenu('profile')"
        >
          <Icon name="layers" size="sm" class="pf-ic" />
          <span class="pf-label">{{ curProfile?.name || '工作模式' }}</span>
          <Icon class="cv" name="chevron-down" size="sm" />
        </button>
        <div v-if="openMenu === 'profile'" class="menu down left prof-menu" @click.stop>
          <button
            v-for="p in store.profiles" :key="p.id" type="button" class="menu-item"
            :class="{ sel: activeProfileId === p.id }" :data-profile-id="p.id"
            :disabled="profileSwitchLocked" @click="pickProfile(p.id)"
          >
            <Icon class="mi-check" name="check" size="sm" />
            <span class="mi-name">{{ p.name }}</span>
          </button>
          <div v-if="profileSwitchLocked" class="menu-empty">运行中不可切换</div>
          <div class="menu-sep"></div>
          <button type="button" class="menu-item" @click="closeMenus(); openSettings('profiles')">
            <Icon class="mi-icon" name="settings" size="sm" /><span>工作模式设置</span>
          </button>
        </div>
      </div>
      <button
        v-if="isNarrowMobile" class="icon-btn composer-collapse-btn" type="button"
        data-testid="composer-collapse-btn" aria-label="收起输入框" title="收起输入框" @click.stop="collapseMobileComposer"
      >
        <Icon name="chevron-down" size="sm" />
      </button>
    </div>
    <div class="composer-card" :class="{ 'has-media': attachments.length }">
      <!-- 斜杠补全菜单（Kimi §8.3） -->
      <div v-if="slashOpen" class="slash-menu" role="listbox">
        <div class="slash-scroll">
          <button v-for="(c, i) in slashItems" :key="c.id" type="button" class="slash-item" :class="{ active: i === slashIdx }"
                  role="option" :aria-selected="i === slashIdx" :data-cmd-id="c.id" @mousedown.prevent="runSlash(c)" @mouseenter="slashIdx = i">
            <span class="slash-icon"><Icon :name="c.icon" size="sm" /></span>
            <span class="slash-name">/{{ c.id }}</span>
            <span class="slash-desc">{{ c.title }}</span>
          </button>
          <div v-if="!slashItems.length" class="slash-empty">无匹配命令</div>
        </div>
        <div v-if="!isTouchMobile" class="composer-menu-hints">
          <span class="cmh-hint"><span class="kbd">↑</span><span class="kbd">↓</span>切换</span>
          <span class="cmh-hint"><span class="kbd">⏎</span>执行</span>
          <span class="cmh-hint"><span class="kbd">esc</span>关闭</span>
        </div>
      </div>

      <!-- @ 提及菜单 -->
      <div v-if="mentionOpen" class="mention-menu" role="listbox">
        <div class="slash-scroll">
          <button v-for="(it, i) in mentionItems" :key="it.absPath" type="button"
                  class="mention-item" :class="{ active: i === mentionIdx }"
                  :data-path="it.path" role="option" :aria-selected="i === mentionIdx"
                  @mousedown.prevent="pickMention(it)" @mouseenter="mentionIdx = i">
            <Icon :name="it.kind === 'directory' ? 'folder' : 'file-text'" size="sm" class="mi-ic" />
            <span class="mi-name">{{ it.name }}</span>
            <span class="mi-path mono">{{ it.path }}</span>
          </button>
          <div v-if="!mentionItems.length" class="slash-empty">{{ mentionLoading ? '搜索中…' : '无匹配文件或目录' }}</div>
        </div>
      </div>

      <!-- 文件引用与附件栏 -->
      <div v-if="mentionRefs.length || attachments.length" class="att-rail">
        <div v-for="r in mentionRefs" :key="r.absPath" class="att-item ref-item" :data-ref-path="r.path" :title="r.absPath">
          <Icon name="file-text" size="xs" class="att-doc-ic" />
          <span class="att-name">{{ r.name }}</span>
          <button class="att-rm-inline" type="button" title="移除引用" aria-label="移除文件引用" @click="removeMentionRef(r.absPath)"><Icon name="close" size="xs" /></button>
        </div>
        <div v-for="a in attachments" :key="a.id" class="att-item" :class="{ 'att-img-item': a.kind === 'image' && a.preview, uploading: a.uploading }">
          <template v-if="a.kind === 'image' && a.preview">
            <img class="att-thumb-lg" :src="a.preview" :alt="a.name" />
            <span v-if="a.uploading" class="att-up-mask"><Spinner size="sm" /></span>
          </template>
          <template v-else>
            <Icon name="file-text" size="sm" class="att-doc-ic" />
            <span class="att-name" :title="a.name">{{ a.name }}</span>
            <span class="att-size">{{ a.uploading ? '…' : fmtBytes(a.size) }}</span>
          </template>
          <button class="att-remove" type="button" title="移除附件" @click="removeAttachment(a.id)"><Icon name="close" size="xs" /></button>
        </div>
      </div>

      <!-- 文本输入 -->
      <div class="cin-wrap">
        <textarea
          ref="phRef"
          v-model="draft"
          class="ph"
          rows="1"
          :placeholder="placeholder"
          aria-label="输入消息"
          @keydown="onKeydown"
          @input="onUserInput"
          @paste="onPaste"
          @keyup="(e) => { if (!['Enter','Escape','ArrowUp','ArrowDown','Tab'].includes(e.key)) updateMention() }"
          @click="updateMention"
        ></textarea>
      </div>

      <input ref="fileInput" type="file" multiple class="att-input" @change="onFilePicked" />

      <!-- 底部工具条 -->
      <div class="toolbar">
        <div class="toolbar-left">
          <div class="pop-pos">
            <button class="icon-btn md" :class="{ on: openMenu === 'add' }" type="button" title="添加附件 / 发送方式" @click="toggleMenu('add')">
              <Icon name="plus" size="md" />
            </button>
            <div v-if="openMenu === 'add'" class="menu up left add-menu" @click.stop>
              <button class="menu-item" type="button" @click="openFilePicker">
                <Icon class="mi-icon" name="paperclip" size="sm" /><span class="mi-name">文件或图片</span>
              </button>
              <div class="menu-sep"></div>
              <div class="menu-title">运行中发送</div>
              <button v-for="o in MESSAGE_MODE_OPTIONS" :key="o.id" type="button" class="menu-item" :class="{ sel: mode === o.id }"
                      :data-mode="o.id" @click="mode = o.id as any; closeMenus()">
                <Icon class="mi-check" name="check" size="sm" />
                <span class="mi-name">{{ o.short }}</span>
              </button>
            </div>
          </div>

          <div class="pop-pos perm-wrap">
            <button class="perm-pill" :class="['perm-' + store.permission, { open: openMenu === 'perm' }]" type="button" :title="'权限：' + permissionLabel(store.permission)" @click="toggleMenu('perm')">
              <Icon :name="permIcon" size="md" class="perm-ic" />
              <span class="perm-label">{{ permissionLabelShort }}</span>
            </button>
            <div v-if="openMenu === 'perm'" class="menu up left perm-menu" @click.stop>
              <button v-for="m in PERMISSION_OPTIONS" :key="m.id" type="button" class="menu-item" :class="{ sel: m.id === store.permission }" :data-perm="m.id" @click="pickPermission(m.id)">
                <span class="mi-icon"><Icon :name="PERM_ICONS[m.id]" size="sm" /></span>
                <span class="mi-name">{{ m.label }}</span>
                <Icon class="mi-check" name="check" size="sm" />
              </button>
            </div>
          </div>

          <button
            class="plan-pill" :class="{ on: planOn }" type="button" data-testid="plan-mode-toggle"
            :aria-pressed="planOn" :disabled="planDisabled"
            :title="planLocked ? '计划模式执行期间不可切换' : '计划模式（Shift+Tab）'"
            @click="togglePlan"
          >
            <Icon name="layers" size="sm" class="pl-ic" />
            <span>计划</span>
          </button>
        </div>

        <div class="toolbar-right">
          <div class="pop-pos model-pop">
            <button
              class="model-pill" :class="{ open: openMenu === 'model' }" type="button" title="模型与思考档位"
              data-testid="model-select-pill" :data-provider-id="curModelSel?.providerId || ''"
              :data-model="curModelSel?.model || ''" :data-thinking="curThinkingLevel" @click="toggleMenu('model')"
            >
              <span class="mp-name">{{ modelLabel }}</span>
              <span v-if="thinkingBadge" class="mp-thinking">· {{ thinkingBadge }}</span>
              <Icon class="cv" name="chevron-down" size="sm" />
            </button>
            <div v-if="openMenu === 'model'" class="menu up right model-menu" @click.stop>
              <div class="mm-provider-row">
                <select v-model="menuProviderId" class="mm-provider-select" aria-label="提供商" data-testid="model-provider-select">
                  <option v-for="p in store.providers" :key="p.id" :value="p.id">{{ p.id }}</option>
                </select>
              </div>
              <div class="model-menu-scroll">
                <button v-for="opt in menuModelOptions" :key="opt.key" type="button" class="menu-item model-option"
                  :class="{ sel: curModelSel?.providerId === opt.providerId && curModelSel?.model === opt.model }"
                  :data-provider-id="opt.providerId" :data-model="opt.model"
                  @click="pickModel(opt.providerId, opt.model)">
                  <Icon class="mi-check" name="check" size="sm" />
                  <span class="mm-model-name" :title="opt.model">{{ opt.label }}</span>
                </button>
                <div v-if="!menuModelOptions.length" class="menu-empty">暂无模型</div>
              </div>
              <div class="menu-sep"></div>
              <div class="mm-thinking-block">
                <span class="mm-thinking-title">思考档位</span>
                <div class="mm-thinking-row">
                  <button
                    v-for="o in THINKING_OPTIONS" :key="o.id" type="button" class="mm-th-btn"
                    :class="{ on: curThinkingLevel === o.id }" :data-thinking="o.id"
                    :data-testid="'thinking-' + o.id" @click.stop="pickThinking(o.id as ThinkingLevel)"
                  >{{ o.label }}</button>
                </div>
              </div>
              <div class="menu-sep"></div>
              <button type="button" class="menu-item" @click="closeMenus(); openSettings('providers')">
                <Icon class="mi-icon" name="settings" size="sm" /><span>管理模型服务</span>
              </button>
            </div>
          </div>

          <ContextUsageTip v-if="store.sessionId" :tokens="store.ctxTokens" :window-tokens="ctxWindow" placement="top">
            <button class="ctx-btn" type="button" aria-label="上下文用量" @click="store.modal = 'context'">
              <ContextRing :pct="ctxWindowPct" :threshold-pct="ctxThresholdPct" />
            </button>
          </ContextUsageTip>

          <div v-if="running" class="stop-wrap">
            <button class="stop" :class="{ 'is-armed': store.stopArmed }" type="button" :title="store.stopArmed ? '再次点击立即中断' : '停止（Esc）'" @click="doInterrupt('hard')">
              <span v-if="store.stopArmed" class="stop-esc">ESC</span>
              <Icon v-else name="stop" size="md" />
            </button>
            <button class="stop-caret" type="button" title="停止方式" @click="toggleMenu('stop')">
              <Icon name="chevron-up" size="xs" />
            </button>
            <div v-if="openMenu === 'stop'" class="menu up right stop-menu" style="width:200px" @click.stop>
              <button class="menu-item" type="button" @click="doInterrupt('soft')">
                <span class="mi-icon"><Icon name="clock" size="sm" /></span>
                <span class="mi-name">完成后停止</span>
              </button>
              <button class="menu-item" type="button" @click="doInterrupt('hard')">
                <span class="mi-icon"><Icon name="power" size="sm" /></span>
                <span class="mi-name">立即停止</span>
              </button>
              <button v-if="draft.trim()" class="menu-item stop-send-draft" type="button" @click="stopAndSendDraft">
                <span class="mi-icon"><Icon name="send" size="sm" /></span>
                <span class="mi-name">停止并发送</span>
              </button>
            </div>
          </div>

          <button class="send" type="button" :disabled="!canSend" :title="sendButtonTitle" @click="send()">
            <Icon name="arrow-up" size="md" />
          </button>
        </div>
      </div>
    </div>
    </div>
  </div>
</template>

<style scoped>
.composer { position: relative; width: 100%; }
.composer.drag-over { background: transparent; }
.composer-collapse-btn { margin-left: auto; flex: none; color: var(--color-text-muted); }
.composer-collapsed-bar {
  width: 100%; display: flex; align-items: center; gap: 8px;
  height: 38px; padding: 0 12px; cursor: pointer;
  border: var(--p-hairline) solid var(--color-composer-line); border-radius: var(--radius-lg);
  background: var(--color-composer-bg); color: var(--color-text-muted);
  box-shadow: var(--shadow-input); font-family: var(--font-ui);
}
.composer-collapsed-bar:hover { border-color: var(--color-composer-focus-line); }
.ccb-ic { flex: none; color: var(--color-text-faint); }
.ccb-text { flex: 1; min-width: 0; text-align: left; font-size: var(--text-xs); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ccb-expand { flex: none; display: inline-flex; align-items: center; gap: 2px; font-size: var(--text-xs); color: var(--color-accent); }

.composer-context-bar {
  position: relative; z-index: 4; display: flex; align-items: center; gap: 6px;
  min-height: 28px; margin: 0 0 6px; padding: 0 2px;
}

.composer-card {
  --composer-control-size: 32px;
  position: relative;
  border: var(--p-hairline) solid var(--color-composer-line);
  border-radius: var(--radius-composer);
  corner-shape: var(--corner-shape-composer);
  background: var(--color-composer-bg);
  box-shadow: var(--shadow-input);
  container-type: inline-size;
}
.composer-card::after {
  content: ''; position: absolute; inset: -0.5px; border: var(--p-hairline) solid var(--color-composer-focus-line);
  border-radius: var(--radius-composer); corner-shape: var(--corner-shape-composer);
  opacity: 0; pointer-events: none; transition: opacity var(--duration-slow) var(--ease-in-out);
}
.composer-card:focus-within::after { opacity: 1; }

.drop-hint {
  position: absolute; inset: 0; z-index: 6; pointer-events: none;
  display: flex; align-items: center; justify-content: center;
  border: var(--p-hairline) dashed var(--color-accent); border-radius: var(--radius-xl);
  background: color-mix(in srgb, var(--color-accent-soft) 92%, transparent);
  color: var(--color-accent); font-size: var(--text-sm); font-weight: var(--weight-medium);
}

.cin-wrap { position: relative; padding: 14px 16px 6px; }
.ph {
  width: 100%; border: none; outline: none; background: transparent;
  color: var(--color-text); caret-color: var(--color-text);
  font-family: var(--font-ui); font-size: var(--content-font-size); line-height: 1.5; text-autospace: normal;
  min-height: 32px; max-height: 25dvh; overflow-y: auto; resize: none; padding: 0; margin: 0;
  scrollbar-width: none;
}
.ph::-webkit-scrollbar { display: none; }
.ph:focus { border: none; box-shadow: none; }
.ph::placeholder { color: var(--color-text-faint); }

.att-input { display: none; }
.att-rail { display: flex; flex-wrap: wrap; gap: var(--space-2); padding: 12px 16px 0; }
.att-item {
  position: relative; display: inline-flex; align-items: center; gap: 6px;
  max-width: 220px; min-width: 0; padding: 4px 24px 4px 8px;
  border: var(--p-hairline) solid var(--color-subtle); border-radius: var(--radius-md);
  background: var(--color-fill-1); font-size: var(--text-xs); color: var(--color-text);
}
.att-item.ref-item { padding-right: 22px; background: var(--color-accent-soft); border-color: var(--color-accent-bd); }
.att-rm-inline {
  position: absolute; top: 50%; right: 4px; transform: translateY(-50%);
  border: none; background: transparent; color: var(--color-text-faint); cursor: pointer; padding: 2px; display: inline-flex;
}
.att-rm-inline:hover { color: var(--color-danger); }
.att-item.att-img-item { padding: 0; border: none; background: transparent; width: 60px; height: 60px; }
.att-thumb-lg { width: 60px; height: 60px; object-fit: cover; border-radius: var(--radius-md); border: var(--p-hairline) solid var(--color-line); }
.att-up-mask { position: absolute; inset: 0; border-radius: var(--radius-md); background: rgba(0,0,0,0.35); display: flex; align-items: center; justify-content: center; }
.att-doc-ic { color: var(--color-text-faint); flex: none; }
.att-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.att-size { color: var(--color-text-faint); font-size: var(--text-2xs); flex: none; }
.att-remove {
  position: absolute; top: -5px; right: -5px; width: 18px; height: 18px;
  border: none; border-radius: var(--radius-full); background: var(--color-surface-raised);
  box-shadow: var(--shadow-sm); color: var(--color-text-muted); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; padding: 0;
}
.att-remove:hover { color: var(--color-danger); }

.toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-1); padding: 4px var(--space-2) var(--space-2); position: relative; min-width: 0; }
.toolbar-left { display: flex; align-items: center; gap: 4px; flex: none; min-width: 0; }
.toolbar-right { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-1); flex: 1 1 auto; min-width: 0; }

.perm-pill, .model-pill, .profile-pill, .plan-pill {
  position: relative; display: inline-flex; align-items: center; gap: 4px;
  height: var(--composer-control-size, 32px); padding: 0 9px;
  border: var(--p-hairline) solid transparent; border-radius: var(--radius-full);
  appearance: none; -webkit-appearance: none;
  background: transparent; color: var(--color-text); font-family: var(--font-ui);
  font-size: var(--text-xs); font-weight: var(--weight-medium); line-height: 1;
  white-space: nowrap; cursor: pointer; user-select: none;
  transition: background var(--duration-base) var(--ease-out), color var(--duration-base) var(--ease-out);
}
.perm-pill:hover, .model-pill:hover, .profile-pill:hover, .plan-pill:hover { background: var(--color-hover); }
.perm-pill.open, .model-pill.open, .profile-pill.open { background: var(--color-accent-soft); }
.perm-wrap { flex: none; min-width: max-content; }
.perm-pill { flex: none; flex-shrink: 0; max-width: none; overflow: visible; }
.perm-pill.perm-readonly { color: var(--color-text-muted); }
.perm-pill.perm-workspace { color: var(--color-text); }
.perm-pill.perm-managed { color: var(--color-warning); }
.perm-pill.perm-full { color: var(--color-danger); }
.perm-menu { width: min(240px, calc(100vw - 32px)); max-width: calc(100vw - 32px); z-index: var(--z-dropdown); }
.perm-ic { flex: none; }
.perm-label { flex: none; white-space: nowrap; line-height: 1.2; }

.profile-pill { max-width: 160px; background: var(--color-fill-1); }
.profile-pill:hover { background: var(--color-hover); }
.profile-pill .pf-ic { color: var(--color-text-muted); flex: none; }
.pf-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.profile-pill .cv, .model-pill .cv { color: var(--color-text-faint); flex: none; }
.prof-menu { width: 210px; max-width: calc(100vw - 32px); z-index: var(--z-dropdown); }

.plan-pill { color: var(--color-text-muted); }
.plan-pill .pl-ic { color: var(--color-text-faint); flex: none; }
.plan-pill.on { background: var(--color-accent-soft); color: var(--color-accent); }
.plan-pill.on .pl-ic { color: var(--color-accent); }
.plan-pill:disabled { opacity: 0.6; cursor: not-allowed; }
.plan-pill.on:disabled { background: var(--color-fill-1); color: var(--color-text-muted); }
.plan-pill.on:disabled .pl-ic { color: var(--color-text-faint); }

.model-pop { position: relative; display: inline-flex; flex: 0 1 auto; min-width: 0; }
.model-pill { min-width: 0; max-width: min(260px, 48vw); flex-shrink: 1; }
.mp-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mp-thinking { flex: none; color: var(--color-accent); font-weight: var(--weight-medium); }
.model-menu { width: min(280px, calc(100vw - 32px)); max-width: calc(100vw - 32px); z-index: var(--z-dropdown); }
.model-menu-scroll { max-height: 236px; overflow-y: auto; }
.model-option { min-height: 30px; padding-top: 5px; padding-bottom: 5px; }
.mm-model-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mm-provider-row { padding: 2px 4px 4px; }
.mm-provider-select { width: 100%; height: 28px; padding: 0 8px; font-size: var(--text-xs); border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-sm); background: var(--color-surface); }
.mm-thinking-block { display: flex; flex-direction: column; gap: 5px; padding: 2px 6px 4px; }
.mm-thinking-title { font-size: var(--text-xs); color: var(--color-text-muted); }
.mm-thinking-row { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 4px; }
.mm-th-btn { height: 26px; padding: 0 2px; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-sm); background: transparent; color: var(--color-text-muted); font-size: var(--text-xs); cursor: pointer; }
.mm-th-btn:hover { background: var(--color-hover); color: var(--color-text); }
.mm-th-btn.on { background: var(--color-accent-soft); border-color: var(--color-accent-bd); color: var(--color-accent); }

.ctx-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 32px; height: 32px;
  border: none; border-radius: var(--radius-full); background: transparent; cursor: pointer; flex: none;
  transition: background var(--duration-base) var(--ease-out);
}
.ctx-btn:hover { background: var(--color-hover); }

.stop-wrap { position: relative; display: flex; align-items: center; flex: none; margin-right: 2px; }
.stop {
  width: 32px; height: 32px;
  border-radius: var(--radius-full); background: var(--color-subtle); color: var(--color-stop-glyph);
  border: none; box-shadow: var(--shadow-xs); padding: 0;
  display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0;
  transition: background var(--duration-base) var(--ease-out), color var(--duration-base) var(--ease-out), transform var(--duration-fast) var(--ease-out);
}
.stop:hover { background: var(--color-danger); color: var(--color-text-on-accent); }
.stop.is-armed, .stop.is-armed:hover { background: var(--color-danger-soft); color: var(--color-danger); }
.stop:active { transform: scale(0.92); }
.stop-esc { font-size: 10px; font-weight: 700; letter-spacing: 0.02em; transform: scale(0.88); }
.stop-caret {
  width: 14px; height: 32px; border: none; background: transparent;
  color: var(--color-text-faint); cursor: pointer; display: flex; align-items: center; justify-content: center;
  border-radius: var(--radius-sm); padding: 0;
}
.stop-caret:hover { color: var(--color-text); }

.send {
  width: 32px; height: 32px;
  border-radius: var(--radius-full); background: var(--color-send-bg); color: var(--color-send-icon);
  border: none; box-shadow: var(--shadow-send); padding: 0;
  display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; position: relative;
  transition: background var(--duration-slow) var(--ease-out), transform var(--duration-fast) var(--ease-out), box-shadow var(--duration-slow) var(--ease-out);
}
.send:hover:not(:disabled) { background: var(--color-send-bg-hover); box-shadow: var(--shadow-send-hover); }
.send:active:not(:disabled) { transform: scale(0.92); }
.send :deep(svg) { width: 18px; height: 18px; stroke-width: 2.2; }
.send:disabled { cursor: not-allowed; background: var(--color-send-bg-disabled); color: var(--color-send-icon-disabled); box-shadow: none; }

.slash-menu, .mention-menu {
  position: absolute; bottom: calc(100% + var(--space-2)); left: 0; right: 0; z-index: var(--z-dropdown);
  padding: var(--space-1-5) var(--space-3);
  background: var(--color-menu-bg-frost);
  -webkit-backdrop-filter: var(--p-menu-backdrop); backdrop-filter: var(--p-menu-backdrop);
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-menu); animation: menu-pop var(--duration-base) var(--ease-out);
}
.slash-scroll { max-height: 228px; overflow-y: auto; scrollbar-width: none; }
.slash-scroll::-webkit-scrollbar { display: none; }
.slash-item {
  display: flex; align-items: baseline; gap: var(--space-2); width: 100%;
  padding: 5px 10px; margin: 0 -4px; border: none; border-radius: var(--radius-sm);
  background: transparent; font-family: var(--font-ui); font-size: var(--text-sm); cursor: pointer; text-align: left;
}
.slash-item + .slash-item { margin-top: 1px; }
.slash-item:hover { background: var(--color-hover); }
.slash-item.active { background: var(--color-selected); }
.slash-icon { width: var(--p-ic-sm); height: var(--p-ic-sm); color: var(--color-text-faint); align-self: center; flex: none; }
.slash-item.active .slash-icon, .slash-item:hover .slash-icon { color: var(--color-text-strong); }
.slash-name { flex: none; max-width: 50%; color: var(--color-text); font-weight: var(--weight-medium); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.slash-desc { flex: 1; min-width: 0; color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.slash-empty { padding: var(--space-3); color: var(--color-text-muted); font-size: var(--text-xs); }

.mention-item {
  display: flex; align-items: center; gap: var(--space-2); width: 100%;
  padding: 5px 10px; border: none; border-radius: var(--radius-sm);
  background: transparent; cursor: pointer; text-align: left; font-family: var(--font-ui); font-size: var(--text-xs);
}
.mention-item + .mention-item { margin-top: 1px; }
.mention-item:hover, .mention-item.active { background: var(--color-selected); }
.mi-ic { color: var(--color-text-faint); flex: none; }
.mention-item .mi-name { flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text); font-weight: var(--weight-medium); }
.mi-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-faint); font-size: var(--text-2xs); }

.composer-menu-hints {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1) var(--space-3);
  margin: var(--space-1-5) calc(-1 * var(--space-3)) 0; padding: var(--space-1-5) var(--space-3) 0;
  border-top: var(--p-hairline) solid var(--color-line); color: var(--color-text-faint); font-size: var(--text-xs);
}
.cmh-hint { display: inline-flex; align-items: center; gap: 4px; }
.cmh-hint .kbd { height: 16px; min-width: 16px; font-size: 10px; padding: 0 3px; }

.archived-bar {
  position: relative; display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2);
  padding: var(--space-3) var(--space-4); border-radius: var(--radius-xl);
  background: var(--color-surface); color: var(--color-text-muted); font-size: var(--text-sm);
}
.ab-text { font-size: var(--text-xs); }
.ab-exp { display: inline-flex; align-items: center; gap: 4px; }
.ab-exp-menu { width: 140px; min-width: 140px; z-index: var(--z-dropdown); }

@media (max-width: 760px) {
  .composer-card, .composer-card::after { border-radius: var(--radius-xl); }
  .toolbar-left { gap: 2px; }
  .toolbar-right { gap: 3px; }
  .perm-pill { padding: 0 6px; }
  .perm-pill > span { display: none; }
  .plan-pill { padding: 0 7px; gap: 3px; }
  .model-pop { position: static; flex: 0 1 auto; min-width: 0; max-width: 100%; }
  .model-pill { width: 100%; max-width: 100%; min-width: 0; padding: 0 7px; }
  .mp-thinking { display: none; }
  .model-menu { left: var(--space-2); right: var(--space-2); width: auto; max-width: none; }
  .ctx-btn { width: 28px; }
  .stop-wrap { margin-right: 0; }
  .stop-caret { width: 12px; }
  .profile-pill { max-width: 120px; }
}
</style>
