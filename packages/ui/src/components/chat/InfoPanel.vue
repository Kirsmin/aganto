<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { store, sessionUsage, todos, toast, type UsageSum } from '../../store'
import { todoSummaryOf } from '../../todoSummary'
import { api } from '../../api'
import { retireSession, restoreSession, deleteSession, setSessionCwdLocal, refreshContextEstimate, openSession } from '../../actions'
import { exportSessionById } from '../../sessionExport'
import { fmtTok, fmtCompact, permissionLabel, fmtDate } from '../../utils'
import { resolveAgentStatus } from '../../agentStatus'
import { resolveEffectiveModelSelection } from '../../modelOptions'
import { providerModels } from '@aganto/schema'
import { copyTextSafe } from '../../clipboard'
import Icon from '../Icon.vue'
import ContextRing from '../ui/ContextRing.vue'
import ConfirmDialog from '../ui/ConfirmDialog.vue'
import Dialog from '../ui/Dialog.vue'
import FolderPicker from '../FolderPicker.vue'
import Spinner from '../ui/Spinner.vue'
import StatusDot from '../ui/StatusDot.vue'

const emit = defineEmits<{ close: [] }>()

const prof = computed(() => store.profiles.find(p => p.id === (store.session?.profileId || store.profileId)))
const curModelSel = computed(() => resolveEffectiveModelSelection(
  store.providers,
  store.modelSelectionBySession[store.sessionId || ''] ?? null,
  store.session ? { providerId: store.session.modelProviderId || '', model: store.session.modelName || '' } : null,
))
const modelContextWindow = computed(() => {
  const sel = curModelSel.value
  if (!sel) return 0
  const prov = store.providers.find(x => x.id === sel.providerId)
  if (!prov) return 0
  return providerModels(prov).find(m => m.model === sel.model)?.contextWindow ?? prov.contextWindow ?? 0
})
const ctxWindow = computed(() => store.ctxWindow || modelContextWindow.value || 0)
const ctxPct = computed(() => ctxWindow.value ? Math.min(100, Math.max(0, store.ctxTokens / ctxWindow.value * 100)) : 0)

const cwdPickOpen = ref(false)
const cwdPickerCreating = ref(false)
const cwdBusy = ref(false)
const sessionBusy = computed(() => store.run?.status === 'running' || store.run?.status === 'waiting-approval')
async function applyCwd(paths: string[]) {
  const p = paths[0]
  if (!p || !store.sessionId || cwdBusy.value) return
  cwdBusy.value = true
  try {
    const r = await api.setSessionCwd(store.sessionId, p)
    if (r?.cwd) {
      setSessionCwdLocal(store.sessionId, r.cwd)
      void refreshContextEstimate()
      cwdPickOpen.value = false
      toast('已更新工作目录')
    }
  } catch (e: any) { toast('修改工作目录失败：' + e.message, true) }
  finally { cwdBusy.value = false }
}
const ctxPctText = computed(() => ctxPct.value.toFixed(1) + '%')
const cachePctText = computed(() => {
  if (!sessionUsage.value.inputTokens) return '0%'
  return ((sessionUsage.value.cacheHitTokens / sessionUsage.value.inputTokens) * 100).toFixed(1) + '%'
})

const profileName = computed(() => prof.value?.name || store.session?.profileId || '—')
const curModelDisplayText = computed(() => curModelSel.value?.model || '—')
const isRetired = computed(() => !!store.session?.retiredAt)

// ---------- 子代理列表（状态环 + 上下文小环；点击跳转子会话） ----------
const subagents = computed(() => {
  const list: Array<{ id: string; name: string; status: string; retired: boolean; ctxPct: number; hasCtx: boolean; usage: UsageSum | null }> = []
  const seen = new Set<string>()
  for (const a of store.agents || []) {
    const id = a.id || a.childId
    if (!id || seen.has(id)) continue
    seen.add(id)
    const retired = a.status === 'retired' || !!a.retired
    const status = resolveAgentStatus(store.sessionRuns[id]?.status, a.status, { retired })
    const ctx = store.agentCtx[id]
    list.push({
      id, name: a.name || id, status, retired,
      ctxPct: ctx?.window ? Math.min(100, Math.max(0, ctx.tokens / ctx.window * 100)) : 0,
      hasCtx: !!ctx?.window,
      usage: store.agentUsage[id] || null,
    })
  }
  return list
})
const subagentsWithUsage = computed(() => subagents.value.filter(a => a.usage))
// 有 Todo 或子代理时用量改为单行紧凑格式
const compactUsage = computed(() => todos.value.length > 0 || subagents.value.length > 0)
function usageLine(u: UsageSum): string {
  const pct = u.inputTokens ? (u.cacheHitTokens / u.inputTokens * 100).toFixed(1) + '%' : '0%'
  return `↑ ${fmtCompact(u.inputTokens)} ↓ ${fmtCompact(u.outputTokens)} ${pct}`
}

const todoSum = computed(() => todoSummaryOf(todos.value))
const todosExpanded = ref(false)
watch(() => store.sessionId, () => { todosExpanded.value = false })

async function copySessionId() {
  if (!store.sessionId) return
  const ok = await copyTextSafe(store.sessionId)
  toast(ok ? '已复制会话 ID' : '复制失败', !ok)
}

async function copyLink() {
  try {
    const r = await api.link()
    const ok = await copyTextSafe(r.url)
    toast(ok ? '登录链接已复制' : '链接：' + r.url, !ok)
  } catch (e: any) { toast('获取链接失败：' + e.message, true) }
}

async function copyMarkdownAll() {
  if (!store.sessionId) return
  await exportSessionById(store.sessionId, 'markdown', { download: false })
}

const exportMenuOpen = ref(false)
async function runExport(fmt: 'json' | 'markdown') {
  exportMenuOpen.value = false
  await exportSessionById(store.sessionId, fmt, { download: false })
}
async function runDownload(fmt: 'json' | 'markdown') {
  exportMenuOpen.value = false
  await exportSessionById(store.sessionId, fmt, { download: true })
}

const archiveBusy = ref(false)
async function onArchive() {
  if (!store.sessionId || archiveBusy.value) return
  archiveBusy.value = true
  try { await retireSession(store.sessionId) } finally { archiveBusy.value = false }
}
async function onRestore() {
  if (!store.sessionId || archiveBusy.value) return
  archiveBusy.value = true
  try { await restoreSession(store.sessionId) } finally { archiveBusy.value = false }
}

const deleteDlg = ref(false)
async function confirmDelete() {
  deleteDlg.value = false
  const id = store.sessionId
  if (id && await deleteSession(id)) emit('close')
}
</script>

<template>
  <aside class="panel-right" @click.stop>
    <div class="pr-head">
      <span class="pr-title">会话详情</span>
      <span v-if="isRetired" class="tag">已归档</span>
      <span class="sp"></span>
      <button class="icon-btn" type="button" title="关闭" @click="emit('close')"><Icon name="close" size="sm" /></button>
    </div>
    <div class="pr-body">
      <section class="sec">
        <h3 class="sec-title">上下文占用</h3>
        <div class="ctx-usage-box">
          <div class="ctx-pct-line">
            <span v-if="ctxWindow" class="ctx-pct">{{ ctxPctText }}</span>
            <span v-else class="ctx-pct" style="font-size:20px">≈{{ fmtTok(store.ctxTokens) }} Token</span>
            <span class="ctx-sub"><template v-if="ctxWindow">≈{{ fmtTok(store.ctxTokens) }} / {{ fmtTok(ctxWindow) }} Token</template><template v-else>未设置窗口上限</template></span>
          </div>
          <div class="ctx-ring-line">
            <ContextRing :pct="ctxPct" :size="32" :stroke="2.8" class="ctx-panel-ring" />
            <span class="ctx-ring-label"><template v-if="ctxWindow">剩余约 {{ fmtTok(Math.max(0, ctxWindow - store.ctxTokens)) }} Token</template><template v-else>未设置窗口上限</template></span>
          </div>
        </div>
      </section>

      <section class="sec">
        <h3 class="sec-title">用量</h3>
        <div class="settings-group">
          <template v-if="compactUsage">
            <div class="sg-row compact"><span class="rlabel">本会话</span><span class="v mono usage-compact">{{ usageLine(sessionUsage) }}</span></div>
            <div v-for="a in subagentsWithUsage" :key="a.id" class="sg-row compact">
              <span class="rlabel usage-agent-name" :title="a.name">{{ a.name }}</span>
              <span class="v mono usage-compact">{{ usageLine(a.usage!) }}</span>
            </div>
          </template>
          <template v-else>
            <div class="sg-row compact"><span class="rlabel">输入 Token</span><span class="v mono">{{ fmtTok(sessionUsage.inputTokens) }}</span></div>
            <div class="sg-row compact"><span class="rlabel">输出 Token</span><span class="v mono">{{ fmtTok(sessionUsage.outputTokens) }}</span></div>
            <div class="sg-row compact">
              <span class="rlabel">缓存命中</span>
              <span class="v mono">{{ fmtTok(sessionUsage.cacheHitTokens) }}<span class="v-sub">（{{ cachePctText }}）</span></span>
            </div>
          </template>
        </div>
      </section>

      <section v-if="todos.length" class="sec todo-sec">
        <h3 class="sec-title">任务清单</h3>
        <div class="todo-card">
          <button type="button" class="todo-progress-btn" :aria-expanded="todosExpanded" :title="todosExpanded ? '点击收起任务清单' : todoSum.text + '（点击展开任务清单）'" @click="todosExpanded = !todosExpanded">
            <span class="tp-text">{{ todoSum.text }}</span>
            <Icon name="chevron-down" size="sm" class="tp-car" :class="{ open: todosExpanded }" />
          </button>
          <div v-if="todosExpanded" class="todo-list">
            <div v-for="(td, i) in todos" :key="i" class="todo-row" :class="`s-${td.status}`">
              <span class="tr-ic">
                <Spinner v-if="td.status === 'in_progress'" size="xs" />
                <Icon v-else-if="td.status === 'completed'" name="circle-check-filled" size="sm" />
                <Icon v-else name="circle-empty" size="sm" />
              </span>
              <span class="tr-text">{{ td.content || td.activeForm }}</span>
            </div>
          </div>
        </div>
      </section>

      <section v-if="subagents.length" class="sec">
        <h3 class="sec-title">子代理</h3>
        <div class="settings-group">
          <button v-for="a in subagents" :key="a.id" type="button" class="sg-row compact sg-btn agent-row" :title="a.name + '（点击进入子会话）'" @click="openSession(a.id)">
            <span class="agent-status">
              <Spinner v-if="a.status === 'running'" size="xs" />
              <StatusDot v-else :status="a.status === 'waiting-approval' ? 'warn' : 'idle'" size="sm" />
            </span>
            <span class="agent-name">{{ a.name }}</span>
            <ContextRing v-if="a.hasCtx" :pct="a.ctxPct" :size="14" :stroke="2.5" class="agent-ctx-ring" />
          </button>
        </div>
      </section>

      <section class="sec">
        <h3 class="sec-title">会话</h3>
        <div class="settings-group">
          <div class="sg-row compact"><span class="rlabel">工作模式</span><span class="v">{{ profileName }}</span></div>
          <div class="sg-row compact model-row"><span class="rlabel">当前模型<span class="v mono model-val" :title="curModelSel?.model || ''">{{ curModelDisplayText }}</span></span></div>
          <div class="sg-row compact"><span class="rlabel">确认方式</span><span class="v">{{ permissionLabel(store.permission) }}</span></div>
          <div class="sg-row compact cwd-row">
            <span class="rlabel">工作目录<span class="v-sub block-sub" :title="store.session?.cwd">{{ store.session?.cwd || '—' }}</span></span>
            <button class="btn xs outline" type="button" :disabled="sessionBusy || isRetired || cwdBusy" :title="sessionBusy ? '运行中不可修改工作目录' : '浏览并更换会话工作目录'" @click="cwdPickOpen = true">更改</button>
          </div>
          <button class="sg-row compact sg-btn" type="button" title="点击复制会话 ID" @click="copySessionId">
            <span class="rlabel">会话 ID</span>
            <span class="v mono ellip">{{ store.sessionId || '—' }}</span>
          </button>
          <div v-if="isRetired && store.session?.retiredAt" class="sg-row compact">
            <span class="rlabel">归档时间</span><span class="v">{{ fmtDate(store.session.retiredAt) }}</span>
          </div>
        </div>
      </section>

      <section class="sec">
        <h3 class="sec-title">操作</h3>
        <div class="settings-group">
          <button class="sg-row compact sg-btn" type="button" @click="copyMarkdownAll">
            <span class="rlabel row-label"><Icon name="copy" size="sm" />复制对话</span>
          </button>
          <div class="exp-wrap">
            <button class="sg-row compact sg-btn" type="button" :aria-expanded="exportMenuOpen" @click="exportMenuOpen = !exportMenuOpen">
              <span class="rlabel row-label"><Icon name="download" size="sm" />导出数据</span>
              <span class="row-tail"><Icon :name="exportMenuOpen ? 'chevron-down' : 'chevron-right'" size="sm" /></span>
            </button>
            <div v-if="exportMenuOpen" class="exp-sub" @click.stop>
              <div class="exp-sub-title">复制</div>
              <div class="exp-sub-row">
                <button type="button" class="btn xs sec" @click="runExport('json')">JSON</button>
                <button type="button" class="btn xs sec" @click="runExport('markdown')">Markdown</button>
              </div>
              <div class="exp-sub-title">下载</div>
              <div class="exp-sub-row">
                <button type="button" class="btn xs outline" @click="runDownload('json')">JSON</button>
                <button type="button" class="btn xs outline" @click="runDownload('markdown')">Markdown</button>
              </div>
            </div>
          </div>
          <button class="sg-row compact sg-btn" type="button" @click="store.modal = 'context'; emit('close')">
            <span class="rlabel row-label"><Icon name="layers" size="sm" />上下文裁切</span>
            <span class="row-tail"><Icon name="chevron-right" size="sm" /></span>
          </button>
          <button v-if="isRetired" class="sg-row compact sg-btn" type="button" @click="onRestore">
            <span class="rlabel row-label"><Icon name="undo" size="sm" />恢复会话</span>
          </button>
          <button v-else class="sg-row compact sg-btn" type="button" :disabled="archiveBusy" @click="onArchive">
            <span class="rlabel row-label"><Icon name="archive" size="sm" />归档会话</span>
          </button>
          <button class="sg-row compact sg-btn" type="button" @click="copyLink">
            <span class="rlabel row-label"><Icon name="link" size="sm" />复制登录链接</span>
          </button>
          <button class="sg-row compact sg-btn danger-row" type="button" @click="deleteDlg = true">
            <span class="rlabel row-label"><Icon name="trash" size="sm" />删除会话</span>
          </button>
        </div>
      </section>
    </div>

    <Dialog
      v-if="cwdPickOpen"
      title="选择会话工作目录"
      :desc="`当前项目：${store.projects.find(p => p.id === store.projectId)?.name || ''}`"
      size="lg"
      :close-on-esc="!cwdPickerCreating"
      :close-on-overlay="!cwdPickerCreating"
      @close="cwdPickOpen = false"
    >
      <FolderPicker
        :default-path="store.session?.cwd || ''"
        primary-label="使用此文件夹"
        @select="applyCwd"
        @cancel="cwdPickOpen = false"
        @creating-change="cwdPickerCreating = $event"
      />
    </Dialog>

    <ConfirmDialog
      v-if="deleteDlg"
      title="删除会话"
      :desc="`永久删除「${store.session?.name || '无会话'}」的记录，不影响项目文件。`"
      confirm-text="永久删除"
      cancel-text="取消"
      danger
      @cancel="deleteDlg = false"
      @confirm="confirmDelete"
    />
  </aside>
</template>

<style scoped>
.panel-right {
  flex: none; width: 336px; min-height: 0; display: flex; flex-direction: column;
  border-left: var(--p-hairline) solid var(--color-line);
  background: var(--color-bg); overflow: hidden;
  animation: fade-in var(--duration-base) var(--ease-out);
}
.pr-head {
  flex: none; display: flex; align-items: center; gap: var(--space-2);
  height: var(--panel-head-h); padding: 0 var(--space-4);
  border-bottom: var(--p-hairline) solid var(--color-line);
}
.pr-title { font-size: var(--text-base); font-weight: var(--weight-medium); color: var(--color-text); }
.pr-body { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-1) var(--space-4) var(--space-6); }
.sec { padding: var(--space-3) 0; }
.sec-title { font-size: var(--text-xs); font-weight: var(--weight-section-label); color: var(--color-text-muted); margin-bottom: var(--space-2); }

.ctx-usage-box { border-radius: var(--radius-lg); background: var(--color-surface); padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.ctx-pct-line { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ctx-pct { font-size: 24px; font-weight: var(--weight-medium); color: var(--color-text); font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
.ctx-sub { font-size: var(--text-xs); color: var(--color-text-muted); font-variant-numeric: tabular-nums; }
.ctx-ring-line { display: flex; align-items: center; gap: 10px; }
.ctx-ring-label { font-size: var(--text-xs); color: var(--color-text-muted); font-variant-numeric: tabular-nums; }

.todo-card { border-radius: var(--radius-lg); background: var(--color-surface); overflow: hidden; border: var(--p-hairline) solid var(--color-subtle); }
.todo-progress-btn {
  width: 100%; display: flex; align-items: center; gap: 8px; padding: 10px 12px;
  border: none; background: transparent; cursor: pointer; text-align: left; color: var(--color-text);
}
.todo-progress-btn:hover { background: var(--color-hover); }
.tp-text { flex: 1; min-width: 0; font-size: var(--text-xs); font-weight: var(--weight-medium); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tp-car { color: var(--color-text-faint); transition: transform var(--duration-base); }
.tp-car.open { transform: rotate(180deg); }
.todo-list { padding: 2px 12px 10px; border-top: var(--p-hairline) solid var(--color-subtle); display: flex; flex-direction: column; gap: 6px; }
.todo-row { display: flex; align-items: flex-start; gap: 8px; font-size: var(--text-xs); line-height: 1.45; color: var(--color-text); }
.tr-ic { flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; margin-top: 1px; color: var(--color-fill-4); }
.todo-row.s-in_progress .tr-ic { color: var(--color-accent); }
.todo-row.s-in_progress .tr-text { font-weight: var(--weight-medium); }
.todo-row.s-completed .tr-ic { color: var(--color-fill-3); }
.todo-row.s-completed .tr-text { color: var(--color-text-faint); }
.tr-text { min-width: 0; overflow-wrap: anywhere; }

.sg-row.compact { min-height: 38px; padding: 8px var(--space-3); border-top: var(--p-hairline) solid var(--color-subtle); }
.sg-row.compact:first-child { border-top: none; }
.sg-row.compact .rlabel { font-size: var(--text-xs); font-weight: var(--weight-regular); color: var(--color-text-muted); flex: none; white-space: nowrap; }
.v { font-size: var(--text-xs); color: var(--color-text); }
.model-row { display: block; }
.model-row .rlabel { display: block; white-space: normal; }
.model-row .model-val { display: block; margin-top: 2px; max-width: 100%; white-space: normal; overflow-wrap: anywhere; text-align: left; }
.usage-compact { font-variant-numeric: tabular-nums; white-space: nowrap; }
.usage-agent-name { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-row { width: 100%; text-align: left; background: transparent; gap: 8px; }
.agent-status { flex: none; width: 14px; display: inline-flex; align-items: center; justify-content: center; }
.agent-name { flex: 1; min-width: 0; font-size: var(--text-xs); color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-ctx-ring { flex: none; }
.v-sub { color: var(--color-text-faint); margin-left: 2px; }
.ellip { max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.block-sub { display: block; margin-left: 0; margin-top: 2px; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); }
.cwd-row { justify-content: space-between; }
.sg-btn { width: 100%; text-align: left; background: transparent; transition: background var(--duration-fast); }
.sg-btn:hover { background: var(--color-hover); }
.row-label { flex-direction: row; align-items: center; gap: var(--space-2); color: var(--color-text); font-size: var(--text-sm); font-weight: var(--weight-regular); }
.row-label :deep(.kw-icon) { color: var(--color-text-faint); }
.row-tail { color: var(--color-text-faint); display: inline-flex; }
.danger-row .row-label, .danger-row .row-label :deep(.kw-icon) { color: var(--color-danger); }
.danger-row:hover { background: var(--color-danger-soft); }

.exp-wrap { border-top: var(--p-hairline) solid var(--color-subtle); }
.exp-wrap .sg-btn { border-top: none; }
.exp-sub { padding: 4px var(--space-3) 10px; background: var(--color-surface); display: flex; flex-direction: column; gap: 6px; }
.exp-sub-title { font-size: var(--text-2xs); color: var(--color-text-faint); margin-top: 2px; }
.exp-sub-row { display: flex; flex-wrap: wrap; gap: 6px; }

@media (max-width: 1180px) {
  .panel-right {
    position: absolute; top: 0; right: 0; bottom: 0; z-index: var(--z-overlay);
    width: min(360px, 100%); box-shadow: var(--shadow-lg);
  }
}
</style>
