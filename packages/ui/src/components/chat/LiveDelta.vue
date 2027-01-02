<script setup lang="ts">
import { store } from '../../store'
import ThinkingBlock from './ThinkingBlock.vue'
import Markdown from '../Markdown.vue'
import LiveTools from './LiveTools.vue'

withDefaults(defineProps<{ variant?: 'turn' | 'standalone' }>(), { variant: 'turn' })
</script>

<template>
  <template v-if="variant === 'turn'">
    <ThinkingBlock v-if="store.delta.reasoning" :text="store.delta.reasoning" :streaming="true" class="live-delta" />
    <div v-if="store.delta.text" class="msg live-delta"><Markdown :text="store.delta.text" live /></div>
    <LiveTools />
  </template>
  <template v-else>
    <ThinkingBlock v-if="store.delta.reasoning" :text="store.delta.reasoning" :streaming="true" />
    <div v-if="store.delta.text" class="msg-standalone"><Markdown :text="store.delta.text" live /></div>
    <LiveTools />
  </template>
</template>

<style scoped>
.live-delta { margin-top: 10px; }
.msg-standalone { font-size: var(--content-font-size); color: var(--color-text); }
</style>
