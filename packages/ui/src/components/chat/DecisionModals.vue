<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { store } from '../../store'
import { api } from '../../api'
import { PERMISSION_OPTIONS, translateGateReason } from '../../utils'
import { selectGlobalModalApprovals } from '../../approvals'
import { refreshPendingApprovals } from '../../actions'
import type { PermissionMode } from '@aganto/schema'
import Dialog from '../ui/Dialog.vue'

const busy = ref(false)
const password = ref('')
const feedback = ref('')
const errorText = ref('')
const targetMode = ref<PermissionMode>('workspace')
const passwordInput = ref<HTMLInputElement | null>(null)

const queue = computed(() => selectGlobalModalApprovals(store.globalApprovals, store.sessionId))
const current = computed(() => queue.value[0] || null)
const queueIndex = computed(() => {
  const c = current.value
  if (!c) return 0
  return queue.value.findIndex((x) => x.approvalId === c.approvalId) + 1
})
const isForeignTool = computed(() => current.value?.kind === 'tool' && current.value?.sessionId !== store.sessionId)
const showSource = computed(() => !!current.value && current.value.sessionId !== store.sessionId)

const titleText = computed(() => {
  const k = current.value?.kind
  if (k === 'sudo') return 'sudo 授权'
  if (k === 'escalate') return '权限提升申请'
  return '批准操作？'
})

const sudoCommand = computed(() => {
  const it = current.value?.items?.[0]
  return String(it?.argv?.command ?? '')
})

function summaryOf(it: any): string {
  if (!it) return ''
  const a = it.argv || {}
  if (typeof a.command === 'string') return a.command
  if (typeof a.file_path === 'string') return a.file_path
  return JSON.stringify(a).slice(0, 200)
}

watch(() => current.value?.approvalId, () => {
  busy.value = false
  password.value = ''
  feedback.value = ''
  errorText.value = ''
  const tm = current.value?.targetMode
  targetMode.value = tm && PERMISSION_OPTIONS.some((o) => o.id === tm) ? tm : 'managed'
  if (current.value?.kind === 'sudo') nextTick(() => passwordInput.value?.focus())
}, { immediate: true })

onBeforeUnmount(() => { password.value = '' })

function removeLocal(id: string) {
  store.globalApprovals = store.globalApprovals.filter((x) => x.approvalId !== id)
}

function cleanErr(e: any): string {
  return String(e?.message || e || '').replace(/^\d{3}\s+/, '').slice(0, 300)
}

async function rejectCurrent() {
  const c = current.value
  if (!c || busy.value) return
  busy.value = true
  errorText.value = ''
  const fb = feedback.value.trim()
  try {
    await api.approval({ approvalId: c.approvalId, decision: 'reject', ...(fb ? { feedback: fb } : {}) })
    password.value = ''
    removeLocal(c.approvalId)
  } catch (e: any) {
    errorText.value = cleanErr(e)
    await refreshPendingApprovals()
  } finally { busy.value = false }
}

async function submitSudo() {
  const c = current.value
  if (!c || c.kind !== 'sudo' || busy.value || !password.value) return
  // 立即从输入框清除，只在局部常量中活到请求发出（不留在 DOM ref 里等待网络）
  const pw = password.value
  password.value = ''
  busy.value = true
  errorText.value = ''
  try {
    await api.approval({ approvalId: c.approvalId, decision: 'approve', password: pw })
    removeLocal(c.approvalId)
  } catch (e: any) {
    errorText.value = cleanErr(e)
    await refreshPendingApprovals()
    if (current.value?.approvalId === c.approvalId) nextTick(() => passwordInput.value?.focus())
  } finally { busy.value = false }
}

async function approveEscalate(scope: 'temporary' | 'permanent') {
  const c = current.value
  if (!c || c.kind !== 'escalate' || busy.value) return
  busy.value = true
  errorText.value = ''
  try {
    await api.approval({ approvalId: c.approvalId, decision: 'approve', scope, targetMode: targetMode.value })
    removeLocal(c.approvalId)
  } catch (e: any) {
    errorText.value = cleanErr(e)
    await refreshPendingApprovals()
  } finally { busy.value = false }
}

async function approveTool() {
  const c = current.value
  if (!c || c.kind !== 'tool' || busy.value) return
  busy.value = true
  errorText.value = ''
  try {
    await api.approval({ approvalId: c.approvalId, decision: 'approve' })
    removeLocal(c.approvalId)
  } catch (e: any) {
    errorText.value = cleanErr(e)
    await refreshPendingApprovals()
  } finally { busy.value = false }
}
</script>

<template>
  <Dialog
    v-if="current"
    size="md"
    :title="titleText"
    :close-on-esc="false"
    :close-on-overlay="false"
    @close="() => {}"
  >
    <div class="dm-body" :data-kind="current.kind">
      <div v-if="showSource || queue.length > 1" class="dm-topline">
        <span v-if="showSource" class="dm-source">{{ current.sessionLabel || current.sessionId }}</span>
        <span class="sp"></span>
        <span v-if="queue.length > 1" class="dm-count mono">{{ queueIndex }}/{{ queue.length }}</span>
      </div>

      <template v-if="current.kind === 'sudo'">
        <pre class="dm-cmd mono">{{ sudoCommand }}</pre>
        <input
          ref="passwordInput"
          v-model="password"
          type="password"
          class="dm-password"
          placeholder="系统用户密码"
          aria-label="系统用户密码"
          autocomplete="off"
          spellcheck="false"
          :disabled="busy"
          @keydown.enter.prevent="submitSudo"
          @keydown.esc.stop
        />
      </template>

      <template v-else-if="current.kind === 'escalate'">
        <div v-if="current.reasons.length" class="dm-reasons">
          <div v-for="(r, i) in current.reasons" :key="i" class="dm-reason">{{ r }}</div>
        </div>
        <div class="dm-field">
          <label for="dm-target-mode">目标权限</label>
          <select id="dm-target-mode" v-model="targetMode" class="dm-select" data-testid="escalate-target-mode" :disabled="busy">
            <option v-for="o in PERMISSION_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option>
          </select>
        </div>
      </template>

      <template v-else>
        <div v-if="current.reasons.length" class="dm-reasons">
          <div v-for="(r, i) in current.reasons.slice(0, 4)" :key="i" class="dm-reason">{{ translateGateReason(r) }}</div>
        </div>
        <div class="dm-items">
          <div v-for="(it, i) in current.items.slice(0, 12)" :key="i" class="dm-item-line">
            <span class="dm-item-tool">{{ it.tool }}</span>
            <span class="dm-item-sum mono">{{ summaryOf(it) }}</span>
          </div>
        </div>
        <input
          v-model="feedback"
          type="text"
          class="dm-password"
          placeholder="拒绝原因（可选）"
          aria-label="拒绝原因"
          :disabled="busy"
          @keydown.enter.prevent="rejectCurrent"
        />
      </template>

      <div v-if="errorText" class="dm-error" role="alert">{{ errorText }}</div>
    </div>

    <template #footer>
      <template v-if="current.kind === 'sudo'">
        <button class="btn sec" type="button" data-action="sudo-reject" :disabled="busy" @click="rejectCurrent">拒绝</button>
        <span class="sp"></span>
        <button class="btn pri" type="button" data-action="sudo-approve" :disabled="busy || !password" @click="submitSudo">{{ busy ? '验证中…' : '授权并执行' }}</button>
      </template>
      <template v-else-if="current.kind === 'escalate'">
        <button class="btn sec" type="button" data-action="escalate-reject" :disabled="busy" @click="rejectCurrent">拒绝</button>
        <span class="sp"></span>
        <button class="btn sec" type="button" data-action="escalate-permanent" :disabled="busy" @click="approveEscalate('permanent')">永久允许</button>
        <button class="btn pri" type="button" data-action="escalate-temporary" :disabled="busy" @click="approveEscalate('temporary')">临时允许</button>
      </template>
      <template v-else>
        <button class="btn sec" type="button" :disabled="busy" @click="rejectCurrent">拒绝</button>
        <span class="sp"></span>
        <button class="btn pri" type="button" :disabled="busy" @click="approveTool">同意一次</button>
      </template>
    </template>
  </Dialog>
</template>

<style scoped>
.dm-body { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dm-topline { display: flex; align-items: center; gap: 8px; font-size: var(--text-xs); color: var(--color-text-muted); }
.dm-source { overflow-wrap: anywhere; }
.dm-count { font-size: var(--text-2xs); color: var(--color-text-faint); }
.dm-cmd {
  margin: 0; padding: 10px 12px; border-radius: var(--radius-md); background: var(--color-fill-1);
  font-size: var(--code-font-size); line-height: 1.5; color: var(--color-text);
  white-space: pre-wrap; overflow-wrap: anywhere; max-height: 200px; overflow-y: auto;
}
.dm-password { width: 100%; height: 34px; font-size: var(--text-sm); }
.dm-reasons { display: flex; flex-direction: column; gap: 3px; }
.dm-reason { font-size: var(--text-xs); color: var(--color-warning); overflow-wrap: anywhere; }
.dm-field { display: flex; align-items: center; gap: 12px; }
.dm-field label { font-size: var(--text-sm); color: var(--color-text); flex: none; }
.dm-select { flex: 1; min-width: 0; height: 34px; font-size: var(--text-sm); }
.dm-items { display: flex; flex-direction: column; gap: 6px; max-height: 200px; overflow-y: auto; }
.dm-item-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: var(--text-xs); }
.dm-item-tool { flex: none; font-weight: var(--weight-medium); }
.dm-item-sum { min-width: 0; overflow-wrap: anywhere; color: var(--color-text-muted); }
.dm-error { font-size: var(--text-xs); color: var(--color-danger); overflow-wrap: anywhere; }
</style>
