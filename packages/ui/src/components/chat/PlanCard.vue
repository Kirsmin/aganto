<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { pendingPlan, toast } from '../../store'
import { api } from '../../api'
import { planKeyAction, ACTIVATABLE_SELECTOR } from '../../approvalKeys'
import { isDialogOpen } from '../../dialogStack'
import Markdown from '../Markdown.vue'
import Icon from '../Icon.vue'

const deciding = ref(false)
const minimized = ref(false)
const feedback = ref('')
const rawView = ref(false)

watch(() => [pendingPlan.value?.planId, pendingPlan.value?.seq], (n, o) => {
  if (n[0] !== o?.[0]) feedback.value = ''
  deciding.value = false
  if (n[0] !== o?.[0]) minimized.value = false
})

const planText = computed(() => pendingPlan.value?.plan || '')
const hasFeedback = computed(() => feedback.value.trim().length > 0)
const canApprove = computed(() => !!pendingPlan.value && !deciding.value)

async function decide(decision: 'approve' | 'reject') {
  const p = pendingPlan.value
  if (!p || deciding.value) return
  const planId = p.planId
  const fb = feedback.value.trim()
  deciding.value = true
  try {
    const r = await api.decidePlan({ planId, decision, ...(fb ? { feedback: fb } : {}) })
    if (r && r.ok === false) throw new Error(r.error || '计划决策未生效')
  } catch (e: any) {
    deciding.value = false
    toast('提交计划决定失败：' + e.message, true)
  }
}

function onFeedbackEnter(e: KeyboardEvent) {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    e.preventDefault()
    e.stopPropagation()
    void decide('approve')
  }
}

function menuOpen(): boolean {
  return !!document.querySelector('.menu, .slash-menu, .mention-menu, .dock-panel')
}

function onKey(e: KeyboardEvent) {
  const el = (document.activeElement || e.target) as HTMLElement | null
  const act = planKeyAction({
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
    hasPending: !!pendingPlan.value,
    busy: deciding.value,
    minimized: minimized.value,
  })
  if (act === 'none') return
  e.preventDefault()
  e.stopPropagation()
  void decide(act)
}

onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <div v-if="pendingPlan" class="plan-card" :class="{ minimized }" data-testid="plan-card" @click.stop>
    <div class="pc-head" :class="{ clickable: minimized }" @click="minimized && (minimized = false)">
      <Icon name="layers" size="sm" class="pc-ic" />
      <span class="pc-title">执行计划</span>
      <span class="tag blue">计划模式</span>
      <span v-if="minimized" class="pc-peek">{{ planText.slice(0, 80) }}</span>
      <span class="sp"></span>
      <button v-if="!minimized" class="lnk muted pc-toggle" type="button" @click="rawView = !rawView">{{ rawView ? '预览' : '原文' }}</button>
      <button class="icon-btn xs" type="button" :title="minimized ? '展开' : '最小化'" @click.stop="minimized = !minimized">
        <Icon :name="minimized ? 'chevron-up' : 'minus'" size="sm" />
      </button>
    </div>

    <div v-if="!minimized" class="pc-body">
      <div class="pc-plan-scroll">
        <Markdown v-if="!rawView" :text="planText" />
        <pre v-else class="pc-raw">{{ planText }}</pre>
      </div>
      <textarea
        v-model="feedback"
        class="plan-feedback-input"
        rows="2"
        placeholder="补充说明或修改意见（可选）：填写后点「批复」同意并按说明执行，或点「退回修改 / 拒绝」退回修改"
        aria-label="计划补充说明或修改意见"
        :disabled="deciding"
        @keydown.enter="onFeedbackEnter"
        @keydown.esc.stop="($event.target as HTMLTextAreaElement).blur()"
      ></textarea>
    </div>

    <div class="pc-foot">
      <button class="btn sec plan-reject-btn" type="button" :disabled="!canApprove" title="拒绝该计划（附带上方修改意见，Esc）" data-action="reject-plan" @click="decide('reject')">
        退回修改 / 拒绝 <span class="btn-cap">Esc</span>
      </button>
      <span class="sp"></span>
      <button
        class="btn pri plan-approve-btn"
        type="button"
        :disabled="!canApprove"
        :title="hasFeedback ? '同意该计划并附带补充说明开始执行，无需重写计划（Ctrl/⌘+Enter）' : '同意该计划并退出计划模式开始执行（Enter）'"
        data-action="approve-plan"
        @click="decide('approve')"
      >
        {{ deciding ? '提交中…' : (hasFeedback ? '批复' : '同意') }} <span class="btn-cap">↵</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.plan-card {
  display: flex; flex-direction: column; margin: 0 0 var(--space-2);
  background: var(--color-surface-raised);
  border: var(--p-hairline) solid var(--color-accent-bd); border-radius: var(--radius-2xl);
  box-shadow: var(--shadow-input); overflow: hidden; animation: card-in var(--duration-base) var(--ease-out);
}
.pc-head { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-3) var(--space-4) var(--space-2); flex: none; }
.pc-head.clickable { cursor: pointer; }
.pc-ic { color: var(--color-accent); }
.pc-title { color: var(--color-text); font-size: var(--text-base); font-weight: var(--weight-medium); }
.pc-peek { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-faint); font-size: var(--text-xs); }
.pc-toggle { font-size: var(--text-xs); }
.sp { flex: 1; }

.pc-body { display: flex; flex-direction: column; gap: var(--space-2); padding: 0 var(--space-4); min-height: 0; }
.pc-plan-scroll { max-height: min(300px, 38vh); overflow-y: auto; padding-right: var(--space-1); font-size: var(--content-font-size); line-height: var(--leading-normal); color: var(--color-text); }
.pc-raw { margin: 0; font-family: var(--font-mono); font-size: var(--text-xs); white-space: pre-wrap; word-break: break-word; color: var(--color-text-muted); }
.plan-feedback-input { width: 100%; min-height: 44px; resize: vertical; font-size: var(--text-xs); line-height: 1.5; }

.pc-foot { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-2); padding: var(--space-3) var(--space-4) var(--space-4); flex-wrap: wrap; }
</style>
