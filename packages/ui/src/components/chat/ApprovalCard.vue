<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { pendingApproval, pendingApprovals, approvalReviewFailures, store, toast } from '../../store'
import { api } from '../../api'
import { translateGateReason } from '../../utils'
import { previewRows, argSummary, gitKeyFlags, toolLabel, toolIcon, type DiffRow } from '../../toolsMeta'
import { ACTIVATABLE_SELECTOR, approvalKeyAction, isApplePlatform, type ApprovalKeyAction } from '../../approvalKeys'
import { isDialogOpen } from '../../dialogStack'
import Icon from '../Icon.vue'

const deciding = ref(false)
const minimized = ref(false)
const rejectFeedback = ref('')

watch(() => pendingApproval.value?.approvalId, () => { deciding.value = false; minimized.value = false; rejectFeedback.value = '' })

const items = computed<any[]>(() => pendingApproval.value?.items || [])
const reasons = computed<string[]>(() => {
  const rs = (pendingApproval.value?.reasons || []).map(translateGateReason)
  return Array.from(new Set(rs.filter(Boolean)))
})
const queueTotal = computed(() => pendingApprovals.value.length)
const reviewFailure = computed<string>(() => {
  const id = pendingApproval.value?.approvalId
  return (id && approvalReviewFailures.value.get(id)) || ''
})

const now = ref(Date.now())
let graceTimer: ReturnType<typeof setInterval> | null = null
const graceUntil = computed(() => {
  const id = pendingApproval.value?.approvalId
  return id ? (store.approvalGrace[id] ?? 0) : 0
})
const graceActive = computed(() => graceUntil.value > now.value)
const graceSecondsText = computed(() => Math.max(0, (graceUntil.value - now.value) / 1000).toFixed(1))
const gracePct = computed(() => graceActive.value ? Math.max(0, Math.min(100, ((graceUntil.value - now.value) / 3000) * 100)) : 0)

watch(graceActive, (active) => {
  if (graceTimer) { clearInterval(graceTimer); graceTimer = null }
  if (active) {
    now.value = Date.now()
    graceTimer = setInterval(() => { now.value = Date.now() }, 100)
  }
}, { immediate: true })

function stopGraceTimer() {
  if (graceTimer) { clearInterval(graceTimer); graceTimer = null }
}

const title = computed(() => {
  const n = items.value.length
  if (n > 1) return `批准 ${n} 项操作？`
  const tool = items.value[0]?.tool
  switch (tool) {
    case 'Bash': return '运行命令？'
    case 'Edit': case 'MultiEdit': return '应用修改？'
    case 'Write': return '写入文件？'
    case 'Delete': case 'Move': return '文件操作？'
    case 'web_fetch': return '抓取 URL？'
    case 'TodoWrite': return '更新待办？'
    default: return '批准操作？'
  }
})

function rowsFor(it: any): DiffRow[] {
  return previewRows(it).slice(0, 120)
}
function isShell(it: any): boolean { return it?.tool === 'Bash' }
function itemCmd(it: any): string { return String(it?.argv?.command ?? argSummary(it?.tool, it?.argv)) }

async function decide(decision: 'approve' | 'reject', remember = false, sessionRemember = false) {
  const pa = pendingApproval.value
  if (!pa || deciding.value) return
  const approvalId = pa.approvalId
  deciding.value = true
  try {
    const fb = decision === 'reject' ? rejectFeedback.value.trim() : ''
    await api.approval({ approvalId, decision, ...(remember ? { remember: true } : {}), ...(sessionRemember ? { sessionRemember: true } : {}), ...(fb ? { feedback: fb } : {}) })
    if (store.serverApproval && (store.serverApproval.approvalId === approvalId || !store.serverApproval.approvalId)) {
      store.serverApproval = null
    }
  } catch (e: any) { toast('提交确认失败：' + e.message, true) }
  finally { deciding.value = false }
}
defineExpose({ decide })

function menuOpen(): boolean {
  return !!document.querySelector('.menu, .slash-menu, .mention-menu, .dock-panel')
}

function resolveAction(e: KeyboardEvent): ApprovalKeyAction {
  const el = (document.activeElement || e.target) as HTMLElement | null
  return approvalKeyAction({
    key: e.key,
    isComposing: e.isComposing,
    keyCode: e.keyCode,
    repeat: e.repeat,
    metaKey: e.metaKey,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    defaultPrevented: e.defaultPrevented,
    activeTag: el?.tagName || '',
    activeContentEditable: !!(el as any)?.isContentEditable,
    activeIsActivatable: typeof el?.closest === 'function' ? !!el.closest(ACTIVATABLE_SELECTOR) : false,
    dialogOpen: isDialogOpen(),
    menuOpen: menuOpen(),
    hasPending: !!pendingApproval.value,
    busy: deciding.value,
    minimized: minimized.value,
    apple: isApplePlatform(),
  })
}

function onKey(e: KeyboardEvent) {
  const act = resolveAction(e)
  if (act === 'none') return
  e.preventDefault()
  e.stopPropagation()
  if (act === 'approve') void decide('approve', false, false)
  else if (act === 'approve-remember') void decide('approve', false, true)
  else void decide('reject')
}

onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => { window.removeEventListener('keydown', onKey, true); stopGraceTimer() })
</script>

<template>
  <div v-if="pendingApproval" class="appr" :class="{ minimized }" @click.stop>
    <div class="ah" :class="{ clickable: minimized }" @click="minimized && (minimized = false)">
      <span class="adot" aria-hidden="true"></span>
      <span class="akind">{{ title }}</span>
      <span v-if="graceUntil" class="ag-head-tag mono">{{ graceSecondsText }}s</span>
      <span v-if="queueTotal > 1" class="aq-count" :title="`还有 ${queueTotal - 1} 项待确认`">1/{{ queueTotal }}</span>
      <span v-if="minimized" class="apeek">{{ argSummary(items[0]?.tool, items[0]?.argv) }}</span>
      <button class="icon-btn xs amin" type="button" :title="minimized ? '展开' : '最小化'" @click.stop="minimized = !minimized">
        <Icon :name="minimized ? 'chevron-up' : 'minus'" size="sm" />
      </button>
    </div>

    <div v-if="!minimized" class="ab">
      <div v-if="graceUntil" class="ag-grace" role="status" data-testid="approval-grace-banner">
        <div class="ag-grace-row">
          <span class="ag-grace-title">{{ graceActive ? `${graceSecondsText}s 后拒绝执行` : '即将拒绝' }}</span>
          <span class="ag-grace-hint">可点「同意一次」「本次会话始终同意」或切换权限放行</span>
        </div>
        <div class="ag-grace-bar"><div class="ag-grace-fill" :style="{ width: gracePct + '%' }"></div></div>
      </div>
      <div v-if="reviewFailure" class="appr-review-failed" role="alert">
        <Icon name="alert-triangle" size="sm" class="arf-ic" />
        <span class="arf-main">
          <span class="arf-title">审核失败</span>
          <span class="arf-sub">辅助审核未完成，请人工确认。{{ reviewFailure }}</span>
        </span>
      </div>
      <div v-if="reasons.length" class="appr-reasons">
        <div v-for="(r, i) in reasons" :key="i" class="appr-reason">{{ r }}</div>
      </div>

      <div v-for="(it, i) in items" :key="i" class="appr-item">
        <template v-if="isShell(it)">
          <div class="body-shell mono">$ {{ itemCmd(it) }}</div>
          <div v-if="it.argv?.cwd" class="body-sub mono">工作目录：{{ it.argv.cwd }}</div>
        </template>
        <template v-else-if="rowsFor(it).length">
          <div v-if="it.argv?.file_path" class="code-path mono" :title="it.argv.file_path">{{ it.argv.file_path }}</div>
          <div class="diff-view appr-preview">
            <div v-for="(r, ri) in rowsFor(it)" :key="ri" class="diff-row" :class="{ 'row-add': r.type === 'add', 'row-del': r.type === 'del', 'row-hunk': r.type === 'hunk' }">
              <span class="diff-sign">{{ r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' ' }}</span>
              <span class="diff-text">{{ r.text }}</span>
            </div>
          </div>
        </template>
        <template v-else>
          <div class="gen-line">
            <Icon :name="toolIcon(it.tool)" size="sm" class="gen-ic" />
            <span class="gen-name">{{ toolLabel(it.tool) }}</span>
            <span class="gen-arg mono">{{ argSummary(it.tool, it.argv) }}</span>
          </div>
          <div v-if="it.tool === 'git' && gitKeyFlags(it.argv).length" class="res git-flags mono">
            <span v-for="(f, fi) in gitKeyFlags(it.argv)" :key="fi" class="git-flag">{{ f }}</span>
          </div>
          <div v-if="(it.resourceKeys || []).length" class="res mono">{{ it.resourceKeys.slice(0, 4).join('、') }}{{ it.resourceKeys.length > 4 ? ` 等 ${it.resourceKeys.length} 项` : '' }}</div>
        </template>
      </div>
      <div v-if="!items.length" class="appr-nopreview">该计划的操作详情不在已加载的历史里，仍可直接允许或拒绝。</div>
    </div>

    <div class="af">
      <input
        v-model="rejectFeedback"
        type="text"
        class="appr-fb-input"
        placeholder="拒绝原因或修改建议（可选，点拒绝时反馈给模型）"
        aria-label="拒绝原因或修改建议"
        :disabled="deciding"
        @keydown.enter.prevent.stop="decide('reject', false)"
        @keydown.esc.stop="() => {}"
      />
      <div class="abtns">
        <button v-if="items.length > 0" class="btn sec" type="button" :disabled="deciding" title="批准并在本次会话内始终同意同类操作（Ctrl/⌘+Enter）" data-action="approve-session" @click="decide('approve', false, true)">
          本次会话始终同意
        </button>
        <button class="btn sec" type="button" :disabled="deciding" :title="graceUntil ? '立即拒绝，不再等待倒计时（Esc）' : '仅拒绝本次操作（Esc）'" data-action="reject-approval" @click="decide('reject')">
          拒绝 <span class="btn-cap">Esc</span>
        </button>
        <button class="btn pri" type="button" :disabled="deciding" title="仅批准本次操作（Enter）" data-action="approve-once" @click="decide('approve', false, false)">
          同意一次 <span class="btn-cap">↵</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.appr {
  display: flex; flex-direction: column; margin: 0 0 var(--space-2);
  background: var(--color-surface-raised);
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-2xl);
  box-shadow: var(--shadow-input); max-height: min(460px, 54vh);
  overflow: hidden auto; container-type: inline-size;
  animation: card-in var(--duration-base) var(--ease-out);
}
.ah { display: flex; align-items: center; gap: var(--space-1-5); padding: var(--space-4) var(--space-4) 0; flex: none; }
.ah.clickable { cursor: pointer; }
.adot { width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.adot::before { content: ''; width: 6px; height: 6px; border-radius: var(--radius-full); background: var(--color-warning); }
.akind { flex: none; color: var(--color-text); font-size: var(--text-lg); line-height: var(--leading-normal); font-weight: var(--weight-medium); }
.aq-count { flex: none; font-size: var(--text-2xs); color: var(--color-text-muted); background: var(--color-fill-2); border-radius: var(--radius-full); padding: 1px 7px; }
.ag-head-tag { flex: none; font-size: var(--text-xs); color: var(--color-warning); background: var(--color-warning-soft); border-radius: var(--radius-full); padding: 2px 8px; font-variant-numeric: tabular-nums; }
.ag-grace { padding: 8px 10px; border-radius: var(--radius-md); background: var(--color-warning-soft); border: var(--p-hairline) solid var(--color-warning-bd, var(--color-line)); display: flex; flex-direction: column; gap: 6px; }
.ag-grace-row { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px; font-size: var(--text-xs); }
.ag-grace-title { color: var(--color-warning); font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; flex: none; }
.ag-grace-hint { color: var(--color-text-muted); font-size: var(--text-2xs); }
.ag-grace-bar { height: 3px; border-radius: var(--radius-full); background: var(--color-fill-2); overflow: hidden; }
.ag-grace-fill { height: 100%; background: var(--color-warning); transition: width 100ms linear; }
.apeek { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-faint); font-size: var(--text-xs); font-family: var(--font-mono); margin-left: var(--space-2); }
.amin { margin-left: auto; }

.ab { display: flex; flex-direction: column; flex: 1; min-height: 0; padding: var(--space-2) var(--space-4) 0; gap: var(--space-2); }
.appr-review-failed {
  display: flex; align-items: flex-start; gap: var(--space-2);
  padding: 8px 10px; border-radius: var(--radius-md);
  background: var(--color-danger-soft); border: var(--p-hairline) solid var(--color-danger-bd);
  color: var(--color-text-muted); font-size: var(--text-xs); line-height: var(--leading-normal);
}
.arf-ic { color: var(--color-danger); flex: none; margin-top: 2px; }
.arf-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.arf-title { color: var(--color-danger); font-weight: var(--weight-medium); }
.arf-sub { overflow-wrap: anywhere; }
.appr-reasons { display: flex; flex-direction: column; gap: 2px; }
.appr-reason { color: var(--color-warning); font-size: var(--text-xs); line-height: var(--leading-normal); }
.appr-item { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.appr-nopreview { color: var(--color-text-faint); font-size: var(--text-xs); padding: var(--space-2) 0; }
.body-shell {
  font-size: var(--code-font-size); line-height: 1.55; color: var(--color-text);
  background: var(--color-fill-1); border-radius: var(--radius-md); padding: 8px 12px;
  white-space: pre-wrap; word-break: break-word; max-height: 120px; overflow: auto; margin: 0;
}
.body-sub { font-size: var(--text-2xs); color: var(--color-text-faint); }
.code-path { font-size: var(--text-xs); color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.appr-preview { max-height: 180px; }

.gen-line { display: flex; align-items: baseline; gap: var(--space-2); font-size: var(--text-sm); min-width: 0; flex-wrap: wrap; }
.gen-ic { color: var(--color-text-faint); align-self: center; }
.gen-name { color: var(--color-text); font-weight: var(--weight-medium); flex: none; }
.gen-arg { color: var(--color-text-muted); font-size: var(--code-font-size); overflow-wrap: anywhere; min-width: 0; }
.res { font-size: var(--text-2xs); color: var(--color-text-faint); overflow-wrap: anywhere; }
.git-flags { display: flex; flex-wrap: wrap; gap: 4px; }
.git-flag { padding: 1px 6px; border-radius: var(--radius-sm); background: var(--color-fill-1); color: var(--color-text-muted); font-size: var(--text-2xs); }

.af { display: flex; flex-direction: column; align-items: stretch; gap: var(--space-2); margin-top: 10px; padding: 0 var(--space-4) var(--space-4); flex: none; }
.appr-fb-input { width: 100%; height: 28px; font-size: var(--text-xs); }
.appr-fb-input:focus { border-color: var(--color-line-strong); box-shadow: none; }
.abtns { display: flex; justify-content: flex-end; gap: var(--space-2); width: 100%; flex-wrap: wrap; }

@container (max-width: 480px) {
  .abtns { display: grid; grid-template-columns: 1fr 1fr; }
  .abtns .btn:first-child:last-child, .abtns .btn { min-width: 0; }
}
</style>
