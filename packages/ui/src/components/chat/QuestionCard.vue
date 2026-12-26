<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { pendingQuestion, toast } from '../../store'
import { api } from '../../api'
import { isEditableTarget } from '../../approvalKeys'
import { isDialogOpen } from '../../dialogStack'
import Icon from '../Icon.vue'

interface AnswerDraft { selected: string[]; other: string; useOther: boolean }

const deciding = ref(false)
const minimized = ref(false)
const drafts = ref<AnswerDraft[]>([])

function resetDrafts() {
  const qs = pendingQuestion.value?.questions || []
  drafts.value = qs.map(() => ({ selected: [], other: '', useOther: false }))
}
watch(() => pendingQuestion.value?.questionId, (id, old) => {
  if (id !== old) { resetDrafts(); minimized.value = false; deciding.value = false }
}, { immediate: true })

const questions = computed<any[]>(() => pendingQuestion.value?.questions || [])

function isSelected(qi: number, label: string): boolean {
  return drafts.value[qi]?.selected.includes(label) ?? false
}

function toggleOption(qi: number, q: any, label: string) {
  const d = drafts.value[qi]
  if (!d || deciding.value) return
  if (q.multi_select) {
    const i = d.selected.indexOf(label)
    if (i >= 0) d.selected.splice(i, 1)
    else d.selected.push(label)
  } else {
    d.selected = [label]
    d.useOther = false
  }
}

function toggleOther(qi: number, q: any, on?: boolean) {
  const d = drafts.value[qi]
  if (!d || deciding.value) return
  d.useOther = on !== undefined ? on : !d.useOther
  if (!q.multi_select && d.useOther) d.selected = []
}

function onOtherInput(qi: number, q: any) {
  toggleOther(qi, q, true)
}

function questionAnswered(q: any, d: AnswerDraft | undefined): boolean {
  if (!d) return false
  if (q.multi_select) return d.selected.length > 0 || (d.useOther && d.other.trim().length > 0)
  return d.useOther ? d.other.trim().length > 0 : d.selected.length === 1
}

const canSubmit = computed(() =>
  !deciding.value && !!pendingQuestion.value && questions.value.length > 0
  && questions.value.every((q, i) => questionAnswered(q, drafts.value[i])),
)

async function submit() {
  const p = pendingQuestion.value
  if (!p || !canSubmit.value) return
  const answers: Record<string, string> = {}
  questions.value.forEach((q, i) => {
    const d = drafts.value[i]
    if (!d) return
    const parts = [...d.selected]
    if (d.useOther && d.other.trim()) parts.push(d.other.trim())
    answers[q.question] = q.multi_select ? parts.join(', ') : (parts[parts.length - 1] || '')
  })
  deciding.value = true
  try {
    const r = await api.decideQuestion({ questionId: p.questionId, outcome: 'answered', answers })
    if (r?.ok === false) throw new Error(r.error || '提交失败')
  } catch (e: any) {
    deciding.value = false
    toast('提交回答失败：' + e.message, true)
  }
}

async function dismiss() {
  const p = pendingQuestion.value
  if (!p || deciding.value) return
  deciding.value = true
  try {
    const r = await api.decideQuestion({ questionId: p.questionId, outcome: 'dismissed' })
    if (r?.ok === false) throw new Error(r.error || '操作失败')
  } catch (e: any) {
    deciding.value = false
    toast('操作失败：' + e.message, true)
  }
}

function onKey(e: KeyboardEvent) {
  const el = (document.activeElement || e.target) as HTMLElement | null
  if (!pendingQuestion.value || deciding.value || isDialogOpen()) return
  if (e.isComposing || (e as any).keyCode === 229 || e.defaultPrevented) return
  if (document.querySelector('.menu, .slash-menu, .mention-menu')) return
  if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !isEditableTarget(el?.tagName || '', !!(el as any)?.isContentEditable)) {
    e.preventDefault()
    e.stopPropagation()
    void dismiss()
    return
  }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canSubmit.value) {
    e.preventDefault()
    e.stopPropagation()
    void submit()
  }
}

onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <div v-if="pendingQuestion" class="question-card" :class="{ minimized }" data-testid="question-card" @click.stop>
    <div class="qc-head" :class="{ clickable: minimized }" @click="minimized && (minimized = false)">
      <Icon name="message" size="sm" class="qc-ic" />
      <span class="qc-title">向你提问（{{ questions.length }}）</span>
      <span class="sp"></span>
      <button class="icon-btn xs" type="button" :title="minimized ? '展开' : '最小化'" @click.stop="minimized = !minimized">
        <Icon :name="minimized ? 'chevron-up' : 'minus'" size="sm" />
      </button>
    </div>

    <div v-if="!minimized" class="qc-body">
      <div v-for="(q, qi) in questions" :key="qi" class="qc-q" :data-q-index="qi">
        <div class="qc-q-head">
          <span v-if="q.header" class="tag qc-h-tag">{{ q.header }}</span>
          <span class="qc-q-text">{{ q.question }}</span>
        </div>
        <div class="qc-opts">
          <button
            v-for="o in q.options" :key="o.label" type="button"
            class="qc-opt" :class="{ on: isSelected(qi, o.label) }"
            :data-option-label="o.label" :aria-pressed="isSelected(qi, o.label)"
            @click="toggleOption(qi, q, o.label)"
          >
            <span class="qc-opt-box">{{ q.multi_select ? (isSelected(qi, o.label) ? '☑' : '☐') : (isSelected(qi, o.label) ? '●' : '○') }}</span>
            <span class="qc-opt-main">
              <span class="qc-opt-label">{{ o.label }}</span>
              <span v-if="o.description" class="qc-opt-desc">{{ o.description }}</span>
            </span>
          </button>

          <div class="qc-opt qc-other" :class="{ on: drafts[qi]?.useOther }">
            <button type="button" class="qc-other-pick" @click="toggleOther(qi, q)">
              <span class="qc-opt-box">{{ q.multi_select ? (drafts[qi]?.useOther ? '☑' : '☐') : (drafts[qi]?.useOther ? '●' : '○') }}</span>
              <span class="qc-opt-label">其他（自定义回答）</span>
            </button>
            <input
              v-if="drafts[qi]?.useOther || drafts[qi]?.other"
              v-model="drafts[qi].other"
              type="text"
              class="qc-other-input"
              placeholder="输入你的回答…"
              aria-label="自定义回答"
              @focus="onOtherInput(qi, q)"
            />
          </div>
        </div>
      </div>
    </div>

    <div class="qc-foot">
      <button class="btn ghost qc-dismiss-btn" type="button" :disabled="deciding" data-action="dismiss-question" @click="dismiss">暂不回答 <span class="btn-cap">Esc</span></button>
      <span class="sp"></span>
      <button class="btn pri qc-submit-btn" type="button" :disabled="!canSubmit" data-action="submit-question" @click="submit">{{ deciding ? '提交中…' : '提交回答' }}</button>
    </div>
  </div>
</template>

<style scoped>
.question-card {
  display: flex; flex-direction: column; margin: 0 0 var(--space-2);
  background: var(--color-surface-raised);
  border: var(--p-hairline) solid var(--color-accent-bd); border-radius: var(--radius-2xl);
  box-shadow: var(--shadow-input); max-height: min(480px, 56vh); overflow: hidden auto;
  animation: card-in var(--duration-base) var(--ease-out);
}
.qc-head { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-3) var(--space-4) var(--space-2); }
.qc-head.clickable { cursor: pointer; }
.qc-ic { color: var(--color-accent); }
.qc-title { color: var(--color-text); font-size: var(--text-base); font-weight: var(--weight-medium); }
.sp { flex: 1; }

.qc-body { display: flex; flex-direction: column; gap: var(--space-4); padding: 0 var(--space-4); }
.qc-q { display: flex; flex-direction: column; gap: var(--space-2); }
.qc-q-head { display: flex; align-items: baseline; gap: var(--space-2); flex-wrap: wrap; }
.qc-h-tag { background: var(--color-fill-2); color: var(--color-text-muted); flex: none; }
.qc-q-text { font-size: var(--text-base); font-weight: var(--weight-medium); color: var(--color-text); }
.qc-opts { display: flex; flex-direction: column; gap: var(--space-1-5); }

.qc-opt {
  display: flex; align-items: flex-start; gap: var(--space-2); width: 100%; text-align: left;
  padding: 7px 10px; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-md);
  background: transparent; color: var(--color-text); cursor: pointer; font-family: inherit;
}
.qc-opt:hover { background: var(--color-hover); }
.qc-opt.on { background: var(--color-accent-soft); border-color: var(--color-accent-bd); }
.qc-opt-box { flex: none; width: 16px; text-align: center; font-size: var(--text-sm); line-height: 20px; color: var(--color-accent); }
.qc-opt-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.qc-opt-label { font-size: var(--text-sm); font-weight: var(--weight-medium); color: inherit; }
.qc-opt-desc { font-size: var(--text-xs); color: var(--color-text-muted); line-height: 1.4; }

.qc-other { flex-direction: column; gap: var(--space-1-5); cursor: default; }
.qc-other-pick { display: flex; align-items: center; gap: var(--space-2); background: none; border: none; padding: 0; cursor: pointer; color: inherit; font-family: inherit; }
.qc-other-input { width: 100%; height: 30px; font-size: var(--text-xs); }

.qc-foot { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-2); padding: var(--space-3) var(--space-4) var(--space-4); flex-wrap: wrap; }
</style>
