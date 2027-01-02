<script setup lang="ts">
import { ref } from 'vue'
import Markdown from '../Markdown.vue'
import Icon from '../Icon.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolLine from './ToolLine.vue'
import ActivityRun from './ActivityRun.vue'
import type { RenderBlock } from '../../turns'

const props = withDefaults(defineProps<{ blocks: RenderBlock[]; live?: boolean }>(), { live: false })

const cueOpen = ref<Record<string, boolean>>({})

function isLast(i: number): boolean { return i === props.blocks.length - 1 }
function isStreamingThinking(b: RenderBlock, i: number): boolean {
  return props.live && isLast(i) && b.kind === 'thinking'
}
function isLiveRun(b: RenderBlock, i: number): boolean {
  if (!props.live || b.kind !== 'activity-run') return false
  if (isLast(i)) return true
  return b.items.some(it => it.kind === 'tool' && !it.tool.finished)
}
</script>

<template>
  <div class="block-list">
    <template v-for="(b, i) in blocks" :key="b.key">
      <ThinkingBlock
        v-if="b.kind === 'thinking'"
        :text="b.text"
        :streaming="isStreamingThinking(b, i)"
        :duration-ms="b.durationMs"
      />
      <div v-else-if="b.kind === 'text' && b.text" class="msg">
        <Markdown :text="b.text" />
      </div>
      <ToolLine v-else-if="b.kind === 'tool'" :tool="b.tool" />
      <ActivityRun v-else-if="b.kind === 'activity-run'" :items="b.items" :live="isLiveRun(b, i)" :turn-live="live" />

      <div v-else-if="b.kind === 'notice'" class="cue-row">
        <button class="cue-head" type="button" @click="cueOpen[b.key] = !cueOpen[b.key]">
          <Icon name="message" size="sm" class="cue-ic" />
          <span class="cue-label">{{ b.label }}</span>
          <span v-if="!cueOpen[b.key]" class="cue-preview">{{ b.text.replace(/\s+/g, ' ').slice(0, 120) }}</span>
          <Icon class="cue-car" :class="{ on: cueOpen[b.key] }" name="chevron-right" size="sm" />
        </button>
        <div v-if="cueOpen[b.key]" class="cue-body">{{ b.text }}</div>
      </div>

      <div v-else-if="b.kind === 'divider'" class="compact-divider" :class="[b.tone === 'warn' ? 'warn' : b.tone === 'error' ? 'err' : '']">
        <span class="cd-line"></span>
        <span class="cd-label">{{ b.text }}</span>
        <span class="cd-line"></span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.block-list {
  --chat-strip-gap: 12px;
  --chat-block-gap: 10px;
  --chat-group-gap: 6px;
  --chat-strip-tight: 4px;
  display: flex; flex-direction: column; width: 100%; min-width: 0;
}
.block-list > * + * { margin-top: var(--chat-block-gap); }
.block-list > .activity-run + *,
.block-list > .think + .think,
.block-list > .think + .activity-run { margin-top: var(--chat-strip-gap); }
.block-list > .tool-line + .tool-line { margin-top: var(--chat-strip-tight); }
.block-list > .tool-line.open + .tool-line { margin-top: var(--chat-group-gap); }
.block-list > .msg + .tool-line { margin-top: var(--chat-strip-gap); }

.msg { font-family: var(--font-transcript); font-size: var(--content-font-size); color: var(--color-text); min-width: 0; }

.cue-row { font-size: var(--text-xs); color: var(--color-text-muted); user-select: none; }
.cue-head { display: flex; align-items: center; gap: var(--space-1-5); width: 100%; padding: 2px 0; text-align: left; color: var(--color-text-faint); }
.cue-head:hover { color: var(--color-text-muted); }
.cue-ic { flex: none; }
.cue-label { flex: none; color: var(--color-text-muted); font-weight: var(--weight-medium); }
.cue-preview { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cue-car { flex: none; width: 12px; height: 12px; transition: transform var(--duration-base) var(--ease-out); margin-left: auto; }
.cue-car.on { transform: rotate(90deg); }
.cue-body { margin-top: 6px; padding: 8px var(--space-3); border-radius: var(--radius-md); background: var(--color-fill-1); color: var(--color-text-muted); white-space: pre-wrap; overflow-wrap: anywhere; line-height: var(--leading-normal); max-height: 240px; overflow-y: auto; }
</style>
