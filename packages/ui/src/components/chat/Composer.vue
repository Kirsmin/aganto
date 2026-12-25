<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { store, toast, draftCache, draftAttachmentsCache } from '../../store'
import { api } from '../../api'
import { createSession, setPermission, startNewSession, retireSession, restoreSession, refreshContextEstimate } from '../../actions'
import { exportSessionById } from '../../sessionExport'
import { fmtBytes, blobImageSrc, PERMISSION_OPTIONS, MESSAGE_MODE_OPTIONS, permissionLabel } from '../../utils'
import { slashQuery, matchCommands, slashEnterAction, slashCompletion, type SlashCommand } from '../../commands'
import type { UserAttachment } from '@aganto/schema'
import Icon from '../Icon.vue'
import ContextRing from '../ui/ContextRing.vue'
import Spinner from '../ui/Spinner.vue'

const emit = defineEmits<{ sent: []; openContext: [] }>()

const draft = ref('')
const sending = ref(false)
const mode = ref<'queue' | 'insert' | 'abort-insert'>(store.settings?.messaging?.defaultMode || 'queue')
watch(() => store.settings?.messaging?.defaultMode, (m) => { if (m) mode.value = m })
// 模型覆盖按会话记忆：切换会话（含草稿）时不沿用上一个项目的选择
const overrideBySession = new Map<string, string>()
const overrideProvider = ref('')
const awaitingApproval = computed(() => store.run?.status === 'waiting-approval')
// waiting-approval 同样是“这一轮还没跑完”：停止按钮、发送模式、/stop 都必须可用
const running = computed(() => store.run?.status === 'running' || awaitingApproval.value)
const isRetired = computed(() => !!store.session?.retiredAt)

const phRef = ref<HTMLTextAreaElement | null>(null)
const composerEl = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

function focus() { phRef.value?.focus() }
const openArchExp = ref(false)
function doArchive() {
  if (store.sessionId) void retireSession(store.sessionId)
}
defineExpose({ focus, askArchive: doArchive })

const modelLabel = computed(() => {
  if (overrideProvider.value) {
    const p = store.providers.find(x => x.id === overrideProvider.value)
    return p?.model || overrideProvider.value
  }
  const prof = store.profiles.find(p => p.id === (store.session?.profileId || store.profileId))
  const p = store.providers.find(x => x.id === prof?.providerId)
  return p?.model || '选择模型'
})
const followModelSub = computed(() => {
  const prof = store.profiles.find(p => p.id === (store.session?.profileId || store.profileId))
  const p = store.providers.find(x => x.id === prof?.providerId)
  return prof ? `${prof.name} · ${p?.model || '未指定模型'}` : '使用当前工作模式配置的服务'
})
const permIcon = computed(() => store.permission === 'manual' ? 'shield' : store.permission === 'full' ? 'zap' : 'shield-check')
const permissionLabelShort = computed(() => permissionLabel(store.permission))
const placeholder = computed(() => {
  if (isRetired.value) return '该会话已归档'
  if (awaitingApproval.value) return '等待操作确认中，可继续输入（消息将排队）…'
  if (running.value) {
    if (mode.value === 'insert') return '运行中，消息将在当前步骤结束后插入…'
    if (mode.value === 'abort-insert') return '运行中，发送将中断当前任务…'
    return '运行中，消息将加入发送队列…'
  }
  return '输入消息，输入 / 查看命令'
})

type MenuKind = '' | 'add' | 'perm' | 'model' | 'stop'
const openMenu = ref<MenuKind>('')
function toggleMenu(m: MenuKind) { openMenu.value = openMenu.value === m ? '' : m }
function closeMenus() { openMenu.value = '' }
function onDocClick() { closeMenus() }
function onWinKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !openMenu.value) return
  if (e.defaultPrevented) return
  e.preventDefault()
  closeMenus()
}

const slashQueryText = computed(() => slashQuery(draft.value))
const slashDismissed = ref(false)
watch(draft, () => { slashDismissed.value = false })
const slashOpen = computed(() => slashQueryText.value !== null && !slashDismissed.value)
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
// /compact：调用 host 主动压缩接口（把较早历史折叠为摘要事件 ctx.compact）
async function doCompact() {
  if (!store.sessionId) return
  try {
    const r = await api.compact(store.sessionId)
    toast(r?.seq ? `已压缩早期上下文为摘要（覆盖 #${r.fromSeq}-#${r.toSeq}）` : '已压缩上下文')
    refreshContextEstimate()
  } catch (e: any) { toast('压缩上下文失败：' + e.message, true) }
}
function runSlash(c: SlashCommand) {
  draft.value = ''
  slashIdx.value = 0
  nextTick(() => { autosize(); focus() })
  switch (c.id) {
    case 'new': clearAttachments(); startNewSession(); break
    case 'stop': doInterrupt('hard'); break
    case 'usage': store.infoOpen = true; break
    case 'context': emit('openContext'); store.modal = 'context'; break
    case 'compact': void doCompact(); break
    case 'permission': openMenu.value = 'perm'; break
    case 'model': openMenu.value = 'model'; break
    case 'settings': store.modal = 'settings'; break
    case 'archive': doArchive(); break
    case 'clear': break
  }
}

const MAX_ATTACHMENTS = 20
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
interface DraftAttachment {
  id: string; name: string; mediaType: string; size: number
  kind: 'image' | 'document'; blobRef?: string; uploading: boolean; preview?: string
}
const attachments = ref<DraftAttachment[]>([])
const uploading = computed(() => attachments.value.some(a => a.uploading))
const readyAttachments = computed(() => attachments.value.filter(a => !!a.blobRef && !a.uploading))
const canSend = computed(() => !isRetired.value && !!store.projectId && !sending.value && !uploading.value && (!!draft.value.trim() || readyAttachments.value.length > 0))

async function send(forceMode?: 'queue' | 'insert' | 'abort-insert') {
  const t = draft.value.trim()
  const atts = readyAttachments.value
  if ((!t && !atts.length) || !store.projectId || sending.value || uploading.value || isRetired.value) return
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
      providerIdOverride: overrideProvider.value || undefined,
      ...(wireAtts.length ? { attachments: wireAtts } : {}),
    })
    draft.value = ''
    draftCache.delete(store.sessionId || '')
    draftCache.delete(createdId)
    clearAttachments()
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
  if (e.isComposing) return
  if (slashOpen.value) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSlash(1); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSlash(-1); return }
    if (e.key === 'Tab') {
      // Tab 只做补全，不执行命令；补全后再按 Enter 才是“明确选择”
      const c = slashItems.value[slashIdx.value]
      if (c) { e.preventDefault(); draft.value = slashCompletion(c); nextTick(() => { autosize(); focus() }) }
      return
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); slashDismissed.value = true; return }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const act = slashEnterAction(draft.value, slashScope.value)
      if (act.kind === 'run' && act.cmd) { e.preventDefault(); runSlash(act.cmd); return }
      // 无匹配 / 只输入了前缀（如 `/u`）：不劫持，按普通消息发送
    }
  }
  if (openMenu.value && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenus(); return }
  if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); send() }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && running.value) {
    e.preventDefault(); send('insert')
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
  // 模型覆盖按会话记忆（草稿态 → 新建会话时继承草稿的选择）
  overrideBySession.set(oldId || '', overrideProvider.value)
  const inherited = newId && !oldId ? overrideBySession.get('') : undefined
  overrideProvider.value = newId ? (overrideBySession.get(newId) ?? inherited ?? '') : ''
  clearAttachments()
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
onMounted(() => nextTick(autosize))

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

async function pickPermission(m: 'manual' | 'auto' | 'full') { closeMenus(); await setPermission(m) }
async function doInterrupt(level: 'soft' | 'hard') {
  closeMenus()
  store.stopArmed = false
  if (!store.sessionId) return
  try {
    await api.interrupt({ sessionId: store.sessionId, level })
    toast(level === 'soft' ? '将在当前步骤完成后停止' : '已停止')
  } catch (e: any) { toast('停止失败：' + e.message, true) }
}

const ctxWindow = computed(() => {
  const prof = store.profiles.find(p => p.id === (store.session?.profileId || store.profileId))
  const pid = overrideProvider.value || prof?.providerId
  return store.providers.find(x => x.id === pid)?.contextWindow || 0
})
const ctxWindowPct = computed(() => ctxWindow.value ? Math.min(100, store.ctxTokens / ctxWindow.value * 100) : 0)
const ctxTitle = computed(() => {
  const base = `上下文 ≈${Math.round(store.ctxTokens)} Token`
  return ctxWindow.value ? `${base} / ${Math.round(ctxWindow.value / 1000)}k（${ctxWindowPct.value.toFixed(1)}%）· 点击裁切上下文` : `${base} · 点击裁切上下文`
})

function closeArchExp() { openArchExp.value = false }
async function exportArchived(fmt: 'json' | 'markdown') {
  closeArchExp()
  if (store.sessionId) await exportSessionById(store.sessionId, fmt, { download: true })
}

onMounted(() => { document.addEventListener('click', onDocClick); document.addEventListener('click', closeArchExp); window.addEventListener('keydown', onWinKey) })
onUnmounted(() => { document.removeEventListener('click', onDocClick); document.removeEventListener('click', closeArchExp); window.removeEventListener('keydown', onWinKey) })
</script>

<template>
  <div v-if="isRetired" class="archived-bar" @click.stop>
    <Icon name="archive" size="sm" />
    <span class="ab-text">该会话已归档，仅可查看历史</span>
    <span class="sp"></span>
    <div class="pop-pos">
      <button class="btn sm sec ab-exp" type="button" @click="openArchExp = !openArchExp">
        <Icon name="download" size="sm" />导出
      </button>
      <div v-if="openArchExp" class="menu up right ab-exp-menu" @click.stop>
        <div class="menu-title">导出会话文件</div>
        <button type="button" class="menu-item" @click="exportArchived('json')">JSON</button>
        <button type="button" class="menu-item" @click="exportArchived('markdown')">Markdown</button>
      </div>
    </div>
    <button class="btn sm pri ab-restore" type="button" @click="store.sessionId && restoreSession(store.sessionId)">恢复会话</button>
    <button class="btn sm sec" type="button" @click="startNewSession()">新建会话</button>
  </div>

  <div
    v-else
    ref="composerEl"
    class="composer"
    :class="{ 'drag-over': dragActive }"
    @click.stop
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <div v-if="dragActive" class="drop-hint" aria-hidden="true">松开鼠标添加附件</div>
    <div class="composer-card" :class="{ 'has-media': attachments.length }">
      <!-- 斜杠补全菜单（Kimi §8.3） -->
      <div v-if="slashOpen" class="slash-menu" role="listbox">
        <div class="slash-scroll">
          <button v-for="(c, i) in slashItems" :key="c.id" type="button" class="slash-item" :class="{ active: i === slashIdx }"
                  role="option" :aria-selected="i === slashIdx" @mousedown.prevent="runSlash(c)" @mouseenter="slashIdx = i">
            <span class="slash-icon"><Icon :name="c.icon" size="sm" /></span>
            <span class="slash-name">/{{ c.id }}</span>
            <span class="slash-desc">{{ c.title }} · {{ c.hint }}</span>
          </button>
          <div v-if="!slashItems.length" class="slash-empty">无匹配命令</div>
        </div>
        <div class="composer-menu-hints">
          <span class="cmh-hint"><span class="kbd">↑</span><span class="kbd">↓</span>切换</span>
          <span class="cmh-hint"><span class="kbd">⏎</span>执行</span>
          <span class="cmh-hint"><span class="kbd">esc</span>关闭</span>
        </div>
      </div>

      <!-- 附件栏 -->
      <div v-if="attachments.length" class="att-rail">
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
          @paste="onPaste"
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
                <Icon class="mi-icon" name="paperclip" size="sm" />
                <span class="mi-main"><span class="mi-name">添加文件或图片</span><span class="mi-sub">也可直接拖入或粘贴到输入框</span></span>
              </button>
              <div class="menu-sep"></div>
              <div class="menu-title">运行中发送消息时</div>
              <button v-for="o in MESSAGE_MODE_OPTIONS" :key="o.id" type="button" class="menu-item" :class="{ sel: mode === o.id }"
                      @click="mode = o.id as any; closeMenus()">
                <Icon class="mi-check" name="check" size="sm" />
                <span class="mi-main"><span class="mi-name">{{ o.short }}</span><span class="mi-desc">{{ o.desc }}</span></span>
              </button>
            </div>
          </div>

          <div class="pop-pos">
            <button class="perm-pill" :class="['perm-' + store.permission, { open: openMenu === 'perm' }]" type="button" title="执行确认方式" @click="toggleMenu('perm')">
              <Icon :name="permIcon" size="md" class="perm-ic" />
              <span>{{ permissionLabelShort }}</span>
            </button>
            <div v-if="openMenu === 'perm'" class="menu up left" style="width:300px" @click.stop>
              <div class="menu-title">执行操作时的确认方式（当前项目）</div>
              <button v-for="m in PERMISSION_OPTIONS" :key="m.id" type="button" class="menu-item" :class="{ sel: m.id === store.permission }" @click="pickPermission(m.id)">
                <Icon class="mi-check" name="check" size="sm" />
                <span class="mi-icon"><Icon :name="m.id === 'manual' ? 'shield' : m.id === 'full' ? 'zap' : 'shield-check'" size="sm" /></span>
                <span class="mi-main"><span class="mi-name">{{ m.label }}</span><span class="mi-desc">{{ m.desc }}</span></span>
              </button>
            </div>
          </div>
        </div>

        <div class="toolbar-right">
          <button class="model-pill" :class="{ open: openMenu === 'model' }" type="button" title="本次发送使用的模型服务" @click="toggleMenu('model')">
            <span class="mp-name">{{ modelLabel }}</span>
            <Icon class="cv" name="chevron-down" size="sm" />
          </button>
          <div v-if="openMenu === 'model'" class="menu up right" style="width:270px" @click.stop>
            <div class="menu-title">本次发送使用的模型服务</div>
            <button type="button" class="menu-item" :class="{ sel: !overrideProvider }" @click="overrideProvider = ''; closeMenus()">
              <Icon class="mi-check" name="check" size="sm" />
              <span class="mi-main"><span class="mi-name">跟随工作模式</span><span class="mi-sub">{{ followModelSub }}</span></span>
            </button>
            <div class="menu-sep"></div>
            <button v-for="p in store.providers" :key="p.id" type="button" class="menu-item" :class="{ sel: overrideProvider === p.id }" @click="overrideProvider = p.id; closeMenus()">
              <Icon class="mi-check" name="check" size="sm" />
              <span class="mi-main"><span class="mi-name">{{ p.model }}</span><span class="mi-sub">{{ p.id }}</span></span>
            </button>
          </div>

          <button v-if="store.sessionId" class="ctx-btn" type="button" :title="ctxTitle" @click="store.modal = 'context'">
            <ContextRing :pct="ctxWindowPct" />
          </button>

          <div v-if="running" class="stop-wrap">
            <button class="stop" :class="{ 'is-armed': store.stopArmed }" type="button" :title="store.stopArmed ? '再点一次立即中断' : '停止（Esc）'" @click="doInterrupt('hard')">
              <span v-if="store.stopArmed" class="stop-esc">ESC</span>
              <Icon v-else name="stop" size="md" />
            </button>
            <button class="stop-caret" type="button" title="更多停止方式" @click="toggleMenu('stop')">
              <Icon name="chevron-up" size="xs" />
            </button>
            <div v-if="openMenu === 'stop'" class="menu up right" style="width:250px" @click.stop>
              <button class="menu-item" type="button" @click="doInterrupt('soft')">
                <span class="mi-icon"><Icon name="clock" size="sm" /></span>
                <span class="mi-main"><span class="mi-name">完成后停止</span><span class="mi-sub">等待当前工具调用完成后停止</span></span>
              </button>
              <button class="menu-item" type="button" @click="doInterrupt('hard')">
                <span class="mi-icon"><Icon name="power" size="sm" /></span>
                <span class="mi-main"><span class="mi-name">立即停止</span><span class="mi-sub">立即中止请求并结束进程</span></span>
              </button>
            </div>
          </div>

          <button class="send" type="button" :disabled="!canSend" :title="running ? '发送（加入队列 / 按所选方式处理）' : '发送（Enter）'" @click="send()">
            <Icon name="arrow-up" size="md" />
          </button>
        </div>
      </div>
    </div>

  </div>
</template>

<style scoped>
.composer { position: relative; width: 100%; }
.composer.drag-over { background: transparent; }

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

.toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: 4px var(--space-2) var(--space-2); position: relative; }
.toolbar-left { display: flex; align-items: center; gap: var(--space-1); flex: none; min-width: 0; }
.toolbar-right { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-1); flex: 1 1 auto; min-width: 0; }

.perm-pill, .model-pill {
  position: relative; display: inline-flex; align-items: center; gap: var(--space-1);
  height: var(--composer-control-size); padding: 0 var(--space-2-5, 10px);
  border: var(--p-hairline) solid transparent; border-radius: var(--radius-full);
  background: transparent; color: var(--color-text); font-family: var(--font-ui);
  font-size: var(--text-sm); font-weight: var(--weight-medium); line-height: 1;
  white-space: nowrap; cursor: pointer; user-select: none;
  transition: background var(--duration-base) var(--ease-out), color var(--duration-base) var(--ease-out);
}
.perm-pill:hover, .model-pill:hover { background: var(--color-hover); }
.perm-pill.open, .model-pill.open { background: var(--color-accent-soft); }
.perm-pill.perm-manual { color: var(--color-text-muted); }
.perm-pill.perm-auto { color: var(--color-warning); }
.perm-pill.perm-full { color: var(--color-danger); }
.perm-ic { flex: none; }

.model-pill { max-width: 220px; }
.mp-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-pill .cv { color: var(--color-text-faint); flex: none; }

.ctx-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: var(--composer-control-size); height: var(--composer-control-size);
  border: none; border-radius: var(--radius-full); background: transparent; cursor: pointer; flex: none;
  transition: background var(--duration-base) var(--ease-out);
}
.ctx-btn:hover { background: var(--color-hover); }

.stop-wrap { position: relative; display: flex; align-items: center; margin-right: 2px; }
.stop {
  width: var(--composer-control-size); height: var(--composer-control-size);
  border-radius: var(--radius-full); background: var(--color-subtle); color: var(--color-stop-glyph);
  border: none; box-shadow: var(--shadow-xs); padding: 0;
  display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0;
  transition: background var(--duration-base) var(--ease-out), color var(--duration-base) var(--ease-out), transform var(--duration-fast) var(--ease-out);
}
.stop:hover { background: var(--color-danger); color: #ffffff; }
.stop.is-armed, .stop.is-armed:hover { background: var(--color-danger-soft); color: var(--color-danger); }
.stop:active { transform: scale(0.92); }
.stop-esc { font-size: 10px; font-weight: 700; letter-spacing: 0.02em; transform: scale(0.88); }
.stop-caret {
  width: 14px; height: var(--composer-control-size); border: none; background: transparent;
  color: var(--color-text-faint); cursor: pointer; display: flex; align-items: center; justify-content: center;
  border-radius: var(--radius-sm); padding: 0;
}
.stop-caret:hover { color: var(--color-text); }

.send {
  width: var(--composer-control-size); height: var(--composer-control-size);
  border-radius: var(--radius-full); background: var(--color-send-bg); color: var(--color-send-icon);
  border: none; box-shadow: var(--shadow-send); padding: 0;
  display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; position: relative;
  transition: background var(--duration-slow) var(--ease-out), transform var(--duration-fast) var(--ease-out), box-shadow var(--duration-slow) var(--ease-out);
}
.send:hover:not(:disabled) { background: var(--color-send-bg-hover); box-shadow: var(--shadow-send-hover); }
.send:active:not(:disabled) { transform: scale(0.92); }
.send :deep(svg) { width: 18px; height: 18px; stroke-width: 2.2; }
.send:disabled { cursor: not-allowed; background: var(--color-send-bg-disabled); color: var(--color-send-icon-disabled); box-shadow: none; }

/* 斜杠菜单 */
.slash-menu {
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
.composer-menu-hints {
  display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1) var(--space-3);
  margin: var(--space-1-5) calc(-1 * var(--space-3)) 0; padding: var(--space-1-5) var(--space-3) 0;
  border-top: var(--p-hairline) solid var(--color-line); color: var(--color-text-faint); font-size: var(--text-xs);
}
.cmh-hint { display: inline-flex; align-items: center; gap: 4px; }
.cmh-hint .kbd { height: 16px; min-width: 16px; font-size: 11px; padding: 0 3px; }

.archived-bar {
  position: relative; display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2);
  padding: var(--space-3) var(--space-4); border-radius: var(--radius-xl);
  background: var(--color-surface); color: var(--color-text-muted); font-size: var(--text-sm);
}
.ab-text { font-size: var(--text-xs); }
.ab-exp { display: inline-flex; align-items: center; gap: 4px; }
.ab-exp-menu { width: 140px; min-width: 140px; z-index: var(--z-dropdown); }

@media (max-width: 720px) {
  .composer-card, .composer-card::after { border-radius: var(--radius-xl); }
  .perm-pill { padding: 0 var(--space-2); }
  .model-pill { max-width: 120px; }
}
</style>
