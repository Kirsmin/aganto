<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { pendingApproval, store, toast } from '../../store'
import { api } from '../../api'
import { translateGateReason } from '../../utils'
import { previewRows, argSummary, toolLabel, toolIcon, type DiffRow } from '../../toolsMeta'
import Icon from '../Icon.vue'

const deciding = ref(false)
const minimized = ref(false)

watch(() => pendingApproval.value?.approvalId, () => { deciding.value = false; minimized.value = false })

const items = computed<any[]>(() => pendingApproval.value?.items || [])
const reasons = computed<string[]>(() => {
  const rs = (pendingApproval.value?.reasons || []).map(translateGateReason)
  return Array.from(new Set(rs.filter(Boolean)))
})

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

async function decide(decision: 'approve' | 'reject', remember = false) {
  const pa = pendingApproval.value
  if (!pa || deciding.value) return
  deciding.value = true
  try {
    await api.approval({ approvalId: pa.approvalId, decision, remember: remember || undefined })
    store.serverApproval = null
  } catch (e: any) { toast('提交确认失败：' + e.message, true) }
  finally { deciding.value = false }
}
defineExpose({ decide })

function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.defaultPrevented) return
  const pa = pendingApproval.value
  if (!pa) return
  // 有其它模态框打开时不拦截快捷键
  if (document.querySelector('.ui-dialog__overlay')) return
  if (document.querySelector('.menu, .slash-menu')) return
  const el = e.target as HTMLElement | null
  const tag = el?.tagName
  const inText = tag === 'TEXTAREA' || (el as any)?.isContentEditable
  if (inText && ((el as HTMLTextAreaElement).value || '').trim()) return

  if (e.key === 'Enter') {
    e.preventDefault()
    e.stopPropagation()
    decide('approve', e.metaKey || e.ctrlKey)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    decide('reject')
  }
}

onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <div v-if="pendingApproval" class="appr" :class="{ minimized }" @click.stop>
    <div class="ah" :class="{ clickable: minimized }" @click="minimized && (minimized = false)">
      <span class="adot" aria-hidden="true"></span>
      <span class="akind">{{ title }}</span>
      <span v-if="minimized" class="apeek">{{ argSummary(items[0]?.tool, items[0]?.argv) }}</span>
      <button class="icon-btn xs amin" type="button" :title="minimized ? '展开' : '最小化'" @click.stop="minimized = !minimized">
        <Icon :name="minimized ? 'chevron-up' : 'minus'" size="sm" />
      </button>
    </div>

    <div v-if="!minimized" class="ab">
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
          <div v-if="(it.resourceKeys || []).length" class="res mono">{{ it.resourceKeys.slice(0, 4).join('、') }}{{ it.resourceKeys.length > 4 ? ` 等 ${it.resourceKeys.length} 项` : '' }}</div>
        </template>
      </div>
    </div>

    <div class="af">
      <div class="abtns">
        <button v-if="items.length > 0" class="btn sec" type="button" :disabled="deciding" title="本次会话内记住此类授权（Ctrl/⌘+Enter）" @click="decide('approve', true)">
          本会话内批准
        </button>
        <button class="btn sec" type="button" :disabled="deciding" @click="decide('reject')">
          拒绝 <span class="btn-cap">Esc</span>
        </button>
        <button class="btn pri" type="button" :disabled="deciding" @click="decide('approve', false)">
          允许 <span class="btn-cap">↵</span>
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
.apeek { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-faint); font-size: var(--text-xs); font-family: var(--font-mono); margin-left: var(--space-2); }
.amin { margin-left: auto; }

.ab { display: flex; flex-direction: column; flex: 1; min-height: 0; padding: var(--space-2) var(--space-4) 0; gap: var(--space-2); }
.appr-reasons { display: flex; flex-direction: column; gap: 2px; }
.appr-reason { color: var(--color-warning); font-size: var(--text-xs); line-height: var(--leading-normal); }
.appr-item { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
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

.af { display: flex; align-items: center; margin-top: 10px; padding: 0 var(--space-4) var(--space-4); flex: none; }
.abtns { display: flex; justify-content: flex-end; gap: var(--space-2); width: 100%; flex-wrap: wrap; }

@container (max-width: 480px) {
  .abtns { display: grid; grid-template-columns: 1fr 1fr; }
  .abtns .btn:first-child:last-child, .abtns .btn { min-width: 0; }
}
</style>
