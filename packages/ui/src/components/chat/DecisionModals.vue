<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { store } from '../../store'
import { api } from '../../api'
import { PERMISSION_OPTIONS, translateGateReason } from '../../utils'
import { extractSudoCommands, type ApprovalInsight } from '@aganto/schema'
import { selectGlobalModalApprovals } from '../../approvals'
import { refreshPendingApprovals } from '../../actions'
import type { PermissionMode } from '@aganto/schema'
import Dialog from '../ui/Dialog.vue'
import Spinner from '../ui/Spinner.vue'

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
const rootCommands = computed(() => current.value?.kind === 'sudo' ? extractSudoCommands(sudoCommand.value) : [])
const commandCwd = computed(() => String(current.value?.items?.[0]?.argv?.cwd || ''))

const insight = computed<ApprovalInsight | null>(() => current.value?.kind === 'sudo' ? current.value?.insight || null : null)
const insightTimedOut = ref(false)
const retryingInsight = ref(false)
let insightTimer: ReturnType<typeof setTimeout> | null = null
function clearInsightTimer() { if (insightTimer) { clearTimeout(insightTimer); insightTimer = null } }
function armInsightTimer() {
  clearInsightTimer()
  if (current.value?.kind !== 'sudo') return
  insightTimer = setTimeout(() => { insightTimedOut.value = true }, 22_000)
}

const insightState = computed<'loading' | 'ok' | 'error'>(() => {
  const ins = insight.value
  if (ins && !ins.error && ins.intent) return 'ok'
  if (insightTimedOut.value || (ins && ins.error)) return 'error'
  return 'loading'
})
const riskColorLevel = computed<'high' | 'medium' | null>(() => {
  const ins = insight.value
  if (!ins || ins.error || !ins.intent) return null
  if (ins.riskLevel === 'high') return 'high'
  if (ins.riskLevel === 'medium') return 'medium'
  return null
})
const hasSeparateRisk = computed(() => !!(insight.value?.risk && insight.value?.riskLevel !== 'low'))
const sudoApproveClass = computed(() => riskColorLevel.value === 'high' ? 'pri danger' : riskColorLevel.value === 'medium' ? 'pri warn' : 'pri')

async function retryInsight() {
  const c = current.value
  if (!c || c.kind !== 'sudo' || retryingInsight.value) return
  retryingInsight.value = true
  insightTimedOut.value = false
  try {
    await api.retrySudoInsight(c.sessionId, c.approvalId)
    armInsightTimer()
  } catch { insightTimedOut.value = true }
  finally { retryingInsight.value = false }
}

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
  retryingInsight.value = false
  insightTimedOut.value = false
  clearInsightTimer()
  const tm = current.value?.targetMode
  targetMode.value = tm && PERMISSION_OPTIONS.some((o) => o.id === tm) ? tm : 'managed'
  if (current.value?.kind === 'sudo') {
    if (!insight.value) armInsightTimer()
    nextTick(() => passwordInput.value?.focus())
  }
}, { immediate: true })

watch(() => current.value?.insight, (v) => {
  if (v) { insightTimedOut.value = false; clearInsightTimer() }
})

onBeforeUnmount(() => { password.value = ''; clearInsightTimer() })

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
    :width="current.kind === 'sudo' ? 'min(780px, 100%)' : undefined"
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
        <div v-if="rootCommands.length" class="sudo-roots">
          <div class="sudo-label">将以 root 权限执行的命令</div>
          <div class="sudo-root-box">
            <code v-for="(rc, i) in rootCommands" :key="i" class="sudo-root-line mono">{{ rc }}</code>
          </div>
        </div>

        <div class="sudo-insight" :data-state="insightState">
          <div v-if="insightState === 'loading'" class="si-loading">
            <Spinner size="xs" /><span>正在分析命令意图…</span>
          </div>
          <template v-else-if="insightState === 'ok' && insight">
            <div class="si-intent" :class="!hasSeparateRisk && riskColorLevel ? 'rk-' + riskColorLevel : ''">{{ insight.intent }}</div>
            <div v-if="hasSeparateRisk" class="si-risk" :class="riskColorLevel ? 'rk-' + riskColorLevel : ''">{{ insight.risk }}</div>
          </template>
          <div v-else class="si-fail-row">
            <span class="si-fail-text">{{ insight?.error || '意图分析暂不可用' }}</span>
            <button class="btn xs outline" type="button" data-action="sudo-insight-retry" :disabled="retryingInsight" @click="retryInsight">重新分析</button>
          </div>
        </div>

        <div class="sudo-label">完整命令</div>
        <pre class="dm-cmd sudo-dm-cmd mono">{{ sudoCommand }}</pre>
        <div v-if="commandCwd" class="dm-cwd mono">工作目录：{{ commandCwd }}</div>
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
        <button class="btn" :class="sudoApproveClass" type="button" data-action="sudo-approve" :data-risk="riskColorLevel || 'low'" :disabled="busy || !password" @click="submitSudo">{{ busy ? '验证中…' : '授权并执行' }}</button>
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
.sudo-label { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text-muted); }
.sudo-roots { display: flex; flex-direction: column; gap: 6px; }
.sudo-root-box { display: flex; flex-direction: column; gap: 6px; max-height: 180px; overflow: auto; padding: 10px 12px; border-radius: var(--radius-md); background: var(--color-surface); border: var(--p-hairline) solid var(--color-line); }
.sudo-root-line { display: block; font-size: var(--code-font-size); line-height: 1.55; color: var(--color-text); white-space: pre-wrap; overflow-wrap: anywhere; }
.sudo-dm-cmd { max-height: 300px; }
.dm-cwd { font-size: var(--text-xs); color: var(--color-text-faint); overflow-wrap: anywhere; }
.sudo-insight { display: flex; flex-direction: column; gap: 4px; padding: 2px 0; min-height: 20px; }
.si-loading { display: flex; align-items: center; gap: 6px; font-size: var(--text-xs); color: var(--color-text-faint); }
.si-intent { font-size: var(--text-sm); line-height: 1.55; color: var(--color-text); overflow-wrap: anywhere; }
.si-risk { font-size: var(--text-xs); line-height: 1.55; color: var(--color-text-muted); overflow-wrap: anywhere; }
.rk-high { color: var(--color-danger); font-weight: var(--weight-medium); }
.rk-medium { color: var(--color-warning); font-weight: var(--weight-medium); }
html[data-color-scheme="dark"] .rk-medium { color: #e5b03b; }
.si-fail-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.si-fail-text { font-size: var(--text-xs); color: var(--color-text-faint); }
</style>
