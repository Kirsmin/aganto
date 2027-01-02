<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { fmtTok } from '../../utils'
import { formatWorkDuration, type AssistantTurn, type RenderBlock } from '../../turns'
import Icon from '../Icon.vue'
import BlockList from './BlockList.vue'
import LiveDelta from './LiveDelta.vue'
import { copyTextSafe } from '../../clipboard'
import { turnErrorInfo, turnHasProgress } from '../../errorCard'
import type { ErrorAction } from '@aganto/schema'
import ErrorCard from './ErrorCard.vue'

const props = withDefaults(defineProps<{ turn: AssistantTurn; reveal?: boolean; continued?: boolean; busy?: boolean }>(), { reveal: false, continued: false, busy: false })
const emit = defineEmits<{ fork: [seq: number]; 'error-action': [action: ErrorAction]; undo: [runId: string] }>()

const errorInfo = computed(() => turnErrorInfo(props.turn))
const hasProgress = computed(() => turnHasProgress(props.turn))

const open = ref(false)
watch(() => props.reveal, (v) => { if (v) open.value = true })
const copied = ref(false)

const foldOpen = computed(() => props.turn.live || open.value)
const foldLabel = computed(() => {
  const d = formatWorkDuration(props.turn.durMs)
  return d ? `已工作 ${d}` : '工作过程'
})

function toggleFold() { open.value = !open.value }

function renderFlatTexts(blocks: RenderBlock[]): string {
  return blocks.flatMap(b => (b.kind === 'text' && b.text ? [b.text] : [])).join('\n\n')
}
function allTurnText(t: AssistantTurn): string {
  const parts: string[] = []
  for (const b of t.blocks) if (b.kind === 'text' && b.text) parts.push(b.text)
  return parts.join('\n\n')
}

async function copyTurn() {
  const text = allTurnText(props.turn) || renderFlatTexts(props.turn.visible)
  if (!text) return
  if (await copyTextSafe(text)) {
    copied.value = true
    setTimeout(() => { copied.value = false }, 1500)
  }
}

function hhmm(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const showFooter = computed(() => !props.turn.live && props.turn.endedMs !== undefined && (props.turn.folded.length > 0 || props.turn.visible.length > 0 || props.turn.error))
const showUsage = computed(() => props.turn.usage.inputTokens > 0 || props.turn.usage.outputTokens > 0)

</script>

<template>
  <div class="a-msg turn-anchor" :class="{ 'is-live': turn.live }">
    <!-- 回合过程折叠（kimi TurnFold）：live 时展开无头，结束后收成「已工作 Ns ›」 -->
    <div v-if="turn.folded.length > 0" class="turn-fold" :class="{ open: foldOpen, streaming: turn.live }">
      <button v-if="!turn.live" class="tf-head" type="button" :aria-expanded="open" @click="toggleFold">
        <span class="tf-sum">{{ foldLabel }}</span>
        <Icon class="tf-car" name="chevron-right" size="sm" aria-hidden="true" />
      </button>
      <div class="tf-body" :class="{ open: foldOpen }" :inert="!foldOpen">
        <div class="tf-body-inner">
          <BlockList :blocks="turn.folded" :live="turn.live" />
        </div>
      </div>
    </div>

    <!-- 最终回答 / 尾部可见块 -->
    <div v-if="turn.visible.length > 0" class="a-visible" :class="{ 'has-fold': turn.folded.length > 0 }">
      <BlockList :blocks="turn.visible" :live="turn.live" />
    </div>

    <!-- 正在流式输出的增量（独立子组件节流，避免整棵回合树随 token 重渲染） -->
    <LiveDelta v-if="turn.live" variant="turn" />

    <ErrorCard
      v-if="errorInfo && !turn.live" :info="errorInfo" :had-progress="hasProgress"
      :superseded="continued" :busy="busy" @action="(a) => emit('error-action', a)"
    />

    <!-- 手动中断标记（kimi compact-divider-interrupted） -->
    <div v-if="turn.interrupted && !turn.live" class="compact-divider interrupted" role="separator">
      <span class="cd-line"></span>
      <span class="cd-label">已手动终止</span>
      <span class="cd-line"></span>
    </div>

    <!-- 每回合一条轻量页脚（替代原先每步一条元信息） -->
    <div v-if="showFooter && !turn.error" class="a-msg-ft">
      <div class="a-msg-meta">
        <button v-if="allTurnText(turn)" class="a-cpbtn" type="button" :title="copied ? '已复制' : '复制回复'" @click="copyTurn">
          <Icon :name="copied ? 'check' : 'copy'" size="sm" />
        </button>
        <button class="a-cpbtn" type="button" title="从此处分支" @click="emit('fork', turn.lastSeq)">
          <Icon name="git-fork" size="sm" />
        </button>
        <button v-if="turn.runId" class="a-cpbtn" type="button" title="撤销本回合文件修改（校验 hash，冲突拒绝）" @click="emit('undo', turn.runId)">
          <Icon name="undo" size="sm" />
        </button>
        <span v-if="showUsage" class="a-usage mono">↑{{ fmtTok(turn.usage.inputTokens) }} ↓{{ fmtTok(turn.usage.outputTokens) }}</span>
        <span class="a-time">{{ hhmm(turn.createdMs) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.a-msg {
  align-self: flex-start; width: 100%; max-width: 100%; min-width: 0;
  display: flex; flex-direction: column; gap: 0;
}
.a-visible { width: 100%; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.a-visible.has-fold { margin-top: var(--space-2); }

.turn-fold { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.tf-head {
  display: flex; align-items: center; gap: var(--space-1); width: 100%;
  min-height: 20px; padding: 0; border: none; border-radius: var(--radius-sm);
  background: transparent; color: var(--color-text-muted);
  font-family: var(--font-ui); font-size: var(--text-base); line-height: 20px; text-align: left;
  cursor: pointer; user-select: none; transition: color var(--duration-base) var(--ease-out);
}
.tf-head:hover { color: var(--color-text); }
.tf-head:focus-visible { outline: none; box-shadow: inset 0 0 0 2px var(--color-accent-soft); }
.tf-sum { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--weight-regular); }
.tf-car { color: var(--color-text-faint); flex: none; width: 12px; height: 12px; transition: transform var(--duration-base) var(--ease-out); margin-left: 2px; }
.turn-fold.open .tf-car { transform: rotate(90deg); }

.tf-body { display: grid; grid-template-rows: minmax(0, 0fr); overflow: hidden; transition: grid-template-rows var(--duration-base) var(--ease-out); }
.tf-body.open { grid-template-rows: minmax(0, 1fr); }
.tf-body-inner { min-height: 0; overflow: hidden; display: flex; flex-direction: column; padding-top: 0; }
.turn-fold.open:not(.streaming) .tf-body-inner { padding-top: var(--space-3); }

.interrupted { margin-top: var(--space-3); }

.a-msg-ft { display: flex; align-items: center; margin-top: var(--space-1-5); min-height: 22px; }
.a-msg-meta { display: flex; align-items: center; gap: var(--space-1); color: var(--color-text-muted); }
.a-cpbtn {
  display: inline-flex; align-items: center; justify-content: center; padding: 3px;
  border: none; border-radius: var(--radius-xs); background: none;
  color: var(--color-text-muted); min-height: 22px; line-height: 1; cursor: pointer;
  transition: color var(--duration-fast), background-color var(--duration-fast);
}
.a-cpbtn:hover { color: var(--color-accent); background: var(--color-hover); }
.a-time { font-size: var(--text-xs); color: var(--color-text-faint); line-height: 20px; margin-left: 2px; user-select: none; }
.a-usage { font-size: var(--text-xs); color: var(--color-text-faint); opacity: 0; transition: opacity var(--duration-base) var(--ease-out); padding: 0 4px; }
.a-msg:hover .a-usage { opacity: 1; }

@media (hover: none) {
  .a-usage { opacity: 1; }
}
</style>
