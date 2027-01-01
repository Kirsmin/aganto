<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { store, toast } from '../store'
import { api } from '../api'
import { fmtTok, blobImageSrc, TOOL_OUTCOME_LABELS } from '../utils'
import { toolIcon } from '../toolsMeta'
import {
  ROLE_FILTERS, roleLabel, roleTagClass, filterByRole, countByRole,
  toolCallSummary, previewText, buildRangeTruncateOps, moveFocusSeq, type RoleFilter, type FocusNavAction,
} from '../contextItems'
import { isEditableTarget } from '../approvalKeys'
import { dialogStack } from '../dialogStack'
import Icon from '../components/Icon.vue'
import Dialog from '../components/ui/Dialog.vue'
import SegmentedControl from '../components/ui/SegmentedControl.vue'
import ContextAssistedPage from '../components/context/ContextAssistedPage.vue'
import type { CtxEditOpPayload } from '../contextAssisted'

const emit = defineEmits<{ close: [] }>()

const VIEW_OPTS = [
  { value: 'edit', label: '裁切列表' },
  { value: 'model', label: '模型视图' },
]

const ctx = ref<any>(null)
const loadingCtx = ref(false)
const sel = reactive<Record<number, boolean>>({})
const quote = ref<any>(null)
const quoting = ref(false)
const busy = ref(false)
const roleFilter = ref<RoleFilter>('all')
const viewMode = ref<'edit' | 'model'>('edit')
const subpage = ref<'' | 'assisted'>('')
const focusSeq = ref<number | null>(null)
const listEl = ref<HTMLElement | null>(null)

const expandedText = reactive<Record<string, boolean>>({})
const expandedArgs = reactive<Record<string, boolean>>({})
const expandedReason = reactive<Record<string, boolean>>({})

const showInsert = ref(false)
const insRole = ref('user')
const insContent = ref('')
const insPos = ref<'before' | 'after'>('after')

const items = computed<any[]>(() => ctx.value?.items || [])
const messages = computed<any[]>(() => ctx.value?.messages || [])
const filteredItems = computed(() => filterByRole(items.value, roleFilter.value))
const filteredMessages = computed(() => filterByRole(messages.value, roleFilter.value))
const roleCounts = computed(() => countByRole(items.value))
const selectedSeqs = computed<number[]>(() => items.value.filter(h => sel[h.seq] && !h.isCompaction).map(h => h.seq))

async function load() {
  const sid = store.sessionId
  if (!sid) { ctx.value = null; return }
  loadingCtx.value = true
  try {
    const r = await api.context(sid)
    if (store.sessionId !== sid) return
    ctx.value = r
    if (typeof r?.estimateTokens === 'number') store.ctxTokens = r.estimateTokens
    if (typeof r?.contextWindow === 'number') store.ctxWindow = r.contextWindow
    const alive = new Set<number>((r?.items || []).map((h: any) => h.seq))
    for (const k of Object.keys(sel)) {
      if (!alive.has(Number(k))) delete sel[Number(k)]
    }
    if (focusSeq.value != null && !alive.has(focusSeq.value)) focusSeq.value = null
    quote.value = null
  } catch (e: any) { toast('读取上下文失败：' + e.message, true) }
  finally { if (store.sessionId === sid) loadingCtx.value = false }
}

function setFilter(f: RoleFilter) {
  roleFilter.value = f
  if (focusSeq.value != null && !filteredItems.value.some(h => h.seq === focusSeq.value)) focusSeq.value = null
}
function toggleSel(seq: number) {
  const item = items.value.find(h => h.seq === seq)
  if (item?.isCompaction) return
  sel[seq] = !sel[seq]
}
function onRowClick(seq: number) {
  focusSeq.value = seq
  toggleSel(seq)
}

const NAV_KEY_ACTION: Record<string, FocusNavAction> = { u: 'up', d: 'down', t: 'start', b: 'end' }
function navFocus(action: FocusNavAction) {
  if (viewMode.value !== 'edit') return
  const next = moveFocusSeq(filteredItems.value, focusSeq.value, action)
  focusSeq.value = next
  if (next == null) return
  void nextTick(() => {
    const root = listEl.value
    if (!root) return
    const el = Array.from(root.querySelectorAll<HTMLElement>('.ctx-row')).find(r => Number(r.dataset.seq) === next)
    if (!el) return
    el.focus({ preventScroll: true })
    el.scrollIntoView({ block: 'nearest' })
  })
}

function onCtxKeydown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  if (dialogStack.count > 1 || viewMode.value !== 'edit' || subpage.value !== '') return
  const t = e.target as HTMLElement | null
  if (isEditableTarget(t?.tagName, !!t?.isContentEditable)) return
  const action = NAV_KEY_ACTION[String(e.key || '').toLowerCase()]
  if (!action) return
  e.preventDefault()
  navFocus(action)
}

const selectableItems = computed(() => items.value.filter(h => !h.isCompaction))
const allVisibleSelected = computed(() => filteredItems.value.some(h => !h.isCompaction) && filteredItems.value.filter(h => !h.isCompaction).every(h => sel[h.seq]))
function selAll() {
  const visible = filteredItems.value.filter(h => !h.isCompaction)
  if (!visible.length) return
  const next = !allVisibleSelected.value
  for (const h of visible) sel[h.seq] = next
}

function anchor(): number | null {
  const s = selectedSeqs.value
  if (s.length) return s[s.length - 1]
  const real = selectableItems.value
  if (real.length) return real[real.length - 1].seq
  return 0
}

async function runOp(op: any, label: string) {
  if (!store.sessionId) { toast('请先选择会话', true); return }
  busy.value = true
  try {
    await api.ctxEdit({ sessionId: store.sessionId, ...op })
    toast(label + '成功')
    await load()
  } catch (e: any) { toast(label + '失败：' + e.message, true) }
  finally { busy.value = false }
}

async function doRemove() {
  const s = selectedSeqs.value
  if (!s.length || !store.sessionId) { if (!s.length) toast('请先勾选要移除的条目', true); return }
  busy.value = true
  try {
    // 批量移除：一次请求、一个事务、一次广播
    await api.ctxEditMany(store.sessionId, s.map(seq => ({ op: 'remove', anchorSeq: seq })))
    toast(`已移除 ${s.length} 条记录`)
    await load()
  } catch (e: any) { toast('移除失败：' + e.message, true) }
  finally { busy.value = false }
}

async function doTruncateRange() {
  const ops = buildRangeTruncateOps(filteredItems.value, selectedSeqs.value)
  if (ops.length < 2) { if (selectedSeqs.value.length < 2) toast('请至少勾选两条以截断此范围', true); return }
  if (!store.sessionId || busy.value) return
  busy.value = true
  try {
    // 删除当前可见列表中首个与末个所选位置之间的整段（含未勾选项），一次事务提交
    await api.ctxEditMany(store.sessionId, ops)
    toast(`已截断 ${ops.length} 条记录`)
    await load()
  } catch (e: any) { toast('截断失败：' + e.message, true) }
  finally { busy.value = false }
}

function openAssisted() {
  if (!store.sessionId) return
  subpage.value = 'assisted'
  void load()
}

async function doAssistedApply(ops: CtxEditOpPayload[]) {
  if (!store.sessionId || !ops.length || busy.value) return
  busy.value = true
  try {
    await api.ctxEditMany(store.sessionId, ops.map((o) => ({ ...o })))
    toast('辅助裁切已应用')
    subpage.value = ''
    viewMode.value = 'edit'
    await load()
  } catch (e: any) { toast('辅助裁切失败：' + e.message, true) }
  finally { busy.value = false }
}

function doInsert() {
  const a = anchor()
  if (a == null) { toast('当前没有可插入的位置', true); return }
  // 不再自动 JSON.parse：粘贴进去的文本原样作为纯文本内容插入（结构化内容需要后端协议支持）
  const content = insContent.value
  showInsert.value = false
  insContent.value = ''
  runOp({ op: 'insert', anchorSeq: a, position: insPos.value, message: { role: insRole.value, content } }, '插入')
}

function buildOrder(dir: -1 | 1): number[] | null {
  const order = items.value.map(h => h.seq)
  const selSet = new Set(selectedSeqs.value)
  const idxs = order.map((s, i) => selSet.has(s) ? i : -1).filter(i => i >= 0)
  if (!idxs.length) return null
  const visit = dir === -1 ? idxs : [...idxs].reverse()
  for (const i of visit) {
    const j = i + dir
    if (j < 0 || j >= order.length || selSet.has(order[j])) continue
    const tmp = order[i]; order[i] = order[j]; order[j] = tmp
  }
  return order
}
function doReorder(dir: -1 | 1) {
  const order = buildOrder(dir)
  if (!order) { toast('请先勾选要移动的条目', true); return }
  runOp({ op: 'reorder', anchorSeq: order[0], order }, dir === -1 ? '上移' : '下移')
}

let quoteTimer: any = null
let quoteReq = 0
async function doQuote() {
  const sid = store.sessionId
  if (!sid || !selectedSeqs.value.length) { quote.value = null; return }
  const reqId = ++quoteReq
  quoting.value = true
  try {
    const ops = selectedSeqs.value.map(seq => ({ sessionId: sid, op: 'remove' as const, anchorSeq: seq }))
    const r = await api.ctxQuote({ sessionId: sid, ops })
    if (reqId === quoteReq) quote.value = r
  } catch { if (reqId === quoteReq) quote.value = null }
  finally { if (reqId === quoteReq) quoting.value = false }
}
watch(() => selectedSeqs.value.slice().sort((a, b) => a - b).join(','), () => {
  clearTimeout(quoteTimer)
  quoteTimer = setTimeout(doQuote, 120)
})

const deltaCls = computed(() => ((quote.value?.deltaTokens ?? 0) < 0 ? 'good' : (quote.value?.deltaTokens ?? 0) > 0 ? 'bad' : ''))
const deltaText = computed(() => {
  if (!quote.value) return ''
  const d = quote.value.deltaTokens ?? 0
  const sign = d > 0 ? '+' : ''
  const pct = quote.value.baseTokens > 0 ? `（${sign}${((d / quote.value.baseTokens) * 100).toFixed(1)}%）` : ''
  return `${sign}${fmtTok(d)}${pct}`
})

// ---------- 内容 / 工具展示辅助 ----------
function callSum(tc: any) { return toolCallSummary(tc.name, tc.arguments) }
function itemKey(prefix: string, k: string | number) { return `${prefix}:${k}` }

function itemPreview(it: any, scope = 'ctx', idx = 0) {
  const key = itemKey(scope, scope === 'ctx' ? it.seq : idx)
  const limit = it.role === 'tool' ? 2000 : 1600
  return previewText(it.text, !!expandedText[key], limit)
}
function toggleText(prefix: string, k: string | number) {
  const key = itemKey(prefix, k)
  expandedText[key] = !expandedText[key]
}
function toggleArgs(key: string) { expandedArgs[key] = !expandedArgs[key] }
function toggleReason(key: string) { expandedReason[key] = !expandedReason[key] }

function outcomeTagClass(o: string) {
  return o === 'ok' ? 'tag ok' : o === 'error' ? 'tag err' : o === 'aborted' ? 'tag warn' : 'tag'
}

function msgTextParts(m: any): { text: string; images: Array<{ blobRef: string; mediaType: string }> } {
  const c = m?.content
  if (typeof c === 'string') return { text: c, images: [] }
  if (Array.isArray(c)) {
    const texts: string[] = []
    const images: Array<{ blobRef: string; mediaType: string }> = []
    for (const p of c) {
      if (p?.type === 'text') texts.push(p.text ?? '')
      else if (p?.type === 'image_url' && typeof p.image_url?.url === 'string') {
        const u = p.image_url.url
        if (u.startsWith('aganto-blob:')) {
          const rest = u.slice('aganto-blob:'.length)
          const colon = rest.indexOf(':')
          if (colon > 0) images.push({ blobRef: rest.slice(0, colon), mediaType: rest.slice(colon + 1) })
        }
      }
    }
    return { text: texts.join('\n'), images }
  }
  return { text: c == null ? '' : String(c), images: [] }
}
function msgReason(m: any): string {
  if (typeof m?.reasoning_content === 'string') return m.reasoning_content
  if (typeof m?.reasoning === 'string') return m.reasoning
  return ''
}
function mItemPreview(m: any, i: number) {
  const t = msgTextParts(m).text
  return previewText(t, !!expandedText[`m:${i}`], m.role === 'tool' ? 2000 : 1600)
}
function mToolCalls(m: any): any[] {
  return Array.isArray(m?.tool_calls) ? m.tool_calls.map((tc: any) => ({ name: tc.function?.name || tc.name || 'tool', arguments: tc.function?.arguments ?? '' })) : []
}

onMounted(() => {
  load()
  window.addEventListener('keydown', onCtxKeydown)
})
onUnmounted(() => {
  clearTimeout(quoteTimer)
  window.removeEventListener('keydown', onCtxKeydown)
})
</script>

<template>
  <Dialog headless width="min(1080px, calc(100vw - 32px))" height="min(780px, calc(100dvh - 40px))" class="ctx-dialog" aria-label="上下文裁切" @close="emit('close')">
    <div class="cm">
      <header class="cm-head">
        <template v-if="subpage === 'assisted'">
          <button class="icon-btn" type="button" title="返回列表" data-testid="ctx-assisted-back" @click="subpage = ''"><Icon name="arrow-left" size="md" /></button>
          <span class="cm-title">辅助裁切</span>
          <span v-if="ctx" class="cm-sub">≈{{ fmtTok(ctx.estimateTokens) }} Token · {{ items.length }} 条</span>
        </template>
        <template v-else>
          <Icon name="layers" size="md" class="cm-ic" />
          <span class="cm-title">上下文裁切</span>
          <span v-if="ctx" class="cm-sub">
            ≈{{ fmtTok(ctx.estimateTokens) }} Token · {{ items.length }} 条上下文条目
            <template v-if="ctx.removedCount"> · 已移除 {{ ctx.removedCount }} 条</template>
          </span>
        </template>
        <span class="sp"></span>
        <button v-if="subpage !== 'assisted' && store.sessionId" class="btn xs outline ca-entry" type="button" data-testid="open-context-assisted" @click="openAssisted"><Icon name="sparkles" size="xs" />辅助配置</button>
        <button class="icon-btn" type="button" title="刷新" :disabled="loadingCtx" @click="load"><Icon name="refresh" size="sm" /></button>
        <button class="icon-btn" type="button" title="关闭" @click="emit('close')"><Icon name="close" size="sm" /></button>
      </header>

      <div v-if="!store.sessionId" class="cm-empty">
        <div class="empty-state">
          <Icon name="layers" />
          <span>发送第一条消息创建会话后，即可查看和裁切上下文。</span>
          <button class="btn sm sec" type="button" @click="emit('close')">返回会话</button>
        </div>
      </div>

      <ContextAssistedPage
        v-else-if="subpage === 'assisted'"
        :items="items" :estimate-tokens="ctx?.estimateTokens" :session-id="store.sessionId" :busy="busy"
        @back="subpage = ''" @apply="doAssistedApply"
      />

      <template v-else>
        <div class="cm-controls">
          <div class="ctx-filters" role="tablist" aria-label="按角色筛选">
            <button
              v-for="f in ROLE_FILTERS" :key="f.id" type="button" role="tab"
              class="ctx-filter" :class="{ on: roleFilter === f.id }" :data-role="f.id" :aria-selected="roleFilter === f.id"
              @click="setFilter(f.id)"
            >
              <span class="cf-dot" :class="`d-${f.id}`"></span>
              <span>{{ f.label }}</span>
              <span class="cf-count mono">{{ roleCounts[f.id] }}</span>
            </button>
          </div>
          <span class="sp"></span>
          <SegmentedControl :model-value="viewMode" size="sm" :options="VIEW_OPTS" @update:model-value="v => viewMode = (v as 'edit' | 'model')" />
        </div>

        <!-- 裁切列表 -->
        <div v-if="viewMode === 'edit'" class="ctx-pane">
          <div class="ctx-tools">
            <button class="lnk muted" type="button" @click="selAll">{{ allVisibleSelected ? '取消全选' : (roleFilter === 'all' ? '全选' : '全选当前筛选') }}</button>
            <span class="ctx-nav" role="group" aria-label="焦点导航">
              <span class="nav-pair nav-pair-first">
                <button class="nav-btn" type="button" title="焦点上一条 (U)" data-testid="ctx-nav-up" :disabled="!filteredItems.length" @click="navFocus('up')">↑</button><button class="nav-btn" type="button" title="焦点下一条 (D)" data-testid="ctx-nav-down" :disabled="!filteredItems.length" @click="navFocus('down')">↓</button>
              </span>
              <span class="nav-pair">
                <button class="nav-btn" type="button" title="跳到首条 (T)" data-testid="ctx-nav-start" :disabled="!filteredItems.length" @click="navFocus('start')">始</button><button class="nav-btn" type="button" title="跳到末条 (B)" data-testid="ctx-nav-end" :disabled="!filteredItems.length" @click="navFocus('end')">末</button>
              </span>
            </span>
            <span class="sel-count">{{ selectedSeqs.length ? `已选 ${selectedSeqs.length}` : '' }}</span>
            <span class="sp"></span>
            <button class="btn xs sec" type="button" :disabled="busy || !selectedSeqs.length" @click="doRemove">移除</button>
            <button class="btn xs sec" type="button" :disabled="busy || selectedSeqs.length < 2" title="截断所选起止位置之间的范围（含区间内未勾选项）" data-testid="ctx-truncate-range" @click="doTruncateRange">截断此范围</button>
            <button class="icon-btn xs" type="button" title="所选条目上移" :disabled="busy || !selectedSeqs.length" @click="doReorder(-1)"><Icon name="arrow-up" size="sm" /></button>
            <button class="icon-btn xs" type="button" title="所选条目下移" :disabled="busy || !selectedSeqs.length" @click="doReorder(1)"><Icon name="arrow-down" size="sm" /></button>
            <button class="btn xs" :class="showInsert ? 'sec' : 'outline'" type="button" :disabled="busy" @click="showInsert = !showInsert">{{ showInsert ? '取消插入' : '插入' }}</button>
          </div>

          <div v-if="selectedSeqs.length" class="impact-bar">
            <span class="mut">移除所选后 Token：</span>
            <template v-if="quote">
              <span class="mono">{{ fmtTok(quote.baseTokens) }} → <b>{{ fmtTok(quote.estimateTokens) }}</b></span>
              <span class="delta-pill mono" :class="deltaCls">{{ deltaText }}</span>
            </template>
            <span v-else class="mut">{{ quoting ? '正在计算影响…' : '计算中…' }}</span>
          </div>

          <div v-if="showInsert" class="inline-editor" @click.stop>
            <div class="ie-row">
              <select v-model="insRole" aria-label="角色">
                <option value="user">用户</option>
                <option value="assistant">助手</option>
                <option value="system">系统提示</option>
                <!-- TODO(后端): tool 角色需要同时提供 tool_call_id 配对与多段 content，
                     当前 ctx.edit 协议只支持纯文本 message，先禁用该选项避免插入非法上下文 -->
                <option value="tool" disabled>工具结果（需后端支持）</option>
              </select>
              <select v-model="insPos" aria-label="插入位置">
                <option value="after">在所选之后</option>
                <option value="before">在所选之前</option>
              </select>
            </div>
            <textarea v-model="insContent" rows="3" placeholder="输入要插入的纯文本内容（原样发送，不会解析为 JSON）"></textarea>
            <div class="ie-foot">
              <span class="dim">锚点：#{{ anchor() ?? 0 }}</span>
              <span class="sp"></span>
              <button class="btn xs sec" type="button" @click="showInsert = false">取消</button>
              <button class="btn xs pri" type="button" :disabled="busy || !insContent.trim()" @click="doInsert">确认插入</button>
            </div>
          </div>

          <div ref="listEl" class="ctx-list">
            <div
              v-for="h in filteredItems" :key="h.seq"
              class="ctx-row" :class="{ sel: sel[h.seq] && !h.isCompaction, focused: focusSeq === h.seq, 'ctx-row-compact': !!h.isCompaction }"
              :data-seq="h.seq" :data-role="h.role" :data-compaction="h.isCompaction ? '1' : undefined"
              tabindex="-1"
              @click="onRowClick(h.seq)"
            >
              <div class="ctx-row-head">
                <input type="checkbox" :checked="!!sel[h.seq]" :disabled="!!h.isCompaction" aria-label="选择该条上下文" @click.stop="onRowClick(h.seq)" />
                <span class="seq mono">#{{ h.seq }}</span>
                <span class="role-tag" :class="h.isCompaction ? 'rt-compact' : roleTagClass(h.role)">{{ h.isCompaction ? '压缩摘要' : roleLabel(h.role) }}</span>
                <span v-if="h.isCompaction" class="tag warn">不可单独移除</span>
                <template v-if="h.role === 'tool'">
                  <span class="tool-name">{{ h.toolName || '工具' }}</span>
                  <span v-if="h.toolOutcome" :class="outcomeTagClass(h.toolOutcome)">{{ TOOL_OUTCOME_LABELS[h.toolOutcome] || h.toolOutcome }}</span>
                </template>
                <span class="sp"></span>
                <span v-if="h.toolCalls.length" class="h-meta">{{ h.toolCalls.length }} 个工具调用</span>
                <span v-else class="h-meta">{{ h.text.length }} 字</span>
              </div>

              <div class="ctx-body">
                <div v-if="h.reasoning" class="reason-wrap">
                  <button type="button" class="mini-toggle" @click.stop="toggleReason('ctx:' + h.seq)">
                    <Icon :name="expandedReason['ctx:' + h.seq] ? 'chevron-down' : 'chevron-right'" size="xs" />思考过程
                  </button>
                  <pre v-if="expandedReason['ctx:' + h.seq]" class="ctx-pre rzn">{{ h.reasoning }}</pre>
                </div>

                <div v-if="h.toolCalls.length" class="tc-list">
                  <div v-for="(tc, ti) in h.toolCalls" :key="ti" class="tc-item">
                    <button type="button" class="tc-summary" :title="'点击展开/收起完整参数 JSON'" @click.stop="toggleArgs(`ctx:${h.seq}:${ti}`)">
                      <Icon :name="toolIcon(tc.name)" size="sm" class="tc-ic" />
                      <span class="tc-label">{{ callSum(tc).label }}</span>
                      <span class="tc-detail">{{ callSum(tc).detail || '工具调用' }}</span>
                      <Icon class="tc-car" :class="{ open: expandedArgs[`ctx:${h.seq}:${ti}`] }" name="chevron-right" size="xs" />
                    </button>
                    <pre v-if="expandedArgs[`ctx:${h.seq}:${ti}`]" class="ctx-pre args">{{ callSum(tc).pretty }}</pre>
                  </div>
                </div>

                <template v-if="h.text">
                  <pre class="ctx-pre">{{ itemPreview(h).text }}</pre>
                  <button v-if="itemPreview(h).truncated || expandedText[`ctx:${h.seq}`]" type="button" class="text-more" @click.stop="toggleText('ctx', h.seq)">
                    {{ expandedText[`ctx:${h.seq}`] ? '收起内容' : `展开完整内容（共 ${itemPreview(h).total} 字）` }}
                  </button>
                </template>

                <div v-if="h.images?.length" class="ctx-imgs" @click.stop>
                  <a v-for="(img, ii) in h.images" :key="ii" :href="blobImageSrc(img)" target="_blank" rel="noopener" title="查看原图">
                    <img :src="blobImageSrc(img)" alt="上下文图片" />
                  </a>
                </div>
              </div>
            </div>

            <div v-if="!filteredItems.length" class="empty-state">
              <Icon name="list" />
              <span>{{ items.length ? '当前角色筛选下暂无条目' : '暂无上下文记录' }}</span>
              <button v-if="items.length" class="btn xs sec" type="button" @click="setFilter('all')">查看全部</button>
            </div>
          </div>
        </div>

        <!-- 模型视图 -->
        <div v-else class="ctx-pane">
          <div class="model-hint">共 {{ filteredMessages.length }} 条</div>
          <div class="model-list">
            <div v-for="(m, i) in filteredMessages" :key="i" class="m-block">
              <div class="m-head">
                <span class="role-tag" :class="roleTagClass(m.role)">{{ roleLabel(m.role) }}</span>
                <span v-if="m.tool_call_id" class="m-call mono">{{ m.tool_call_id }}</span>
                <span class="sp"></span>
                <span class="h-meta">第 {{ i + 1 }} 条</span>
              </div>
              <div class="m-body">
                <div v-if="msgReason(m)" class="reason-wrap">
                  <button type="button" class="mini-toggle" @click="toggleReason(`m:${i}`)">
                    <Icon :name="expandedReason[`m:${i}`] ? 'chevron-down' : 'chevron-right'" size="xs" />思考过程
                  </button>
                  <pre v-if="expandedReason[`m:${i}`]" class="ctx-pre rzn">{{ msgReason(m) }}</pre>
                </div>
                <div v-if="mToolCalls(m).length" class="tc-list">
                  <div v-for="(tc, ti) in mToolCalls(m)" :key="ti" class="tc-item">
                    <button type="button" class="tc-summary" @click.stop="toggleArgs(`m:${i}:${ti}`)">
                      <Icon :name="toolIcon(tc.name)" size="sm" class="tc-ic" />
                      <span class="tc-label">{{ callSum(tc).label }}</span>
                      <span class="tc-detail">{{ callSum(tc).detail || '工具调用' }}</span>
                      <Icon class="tc-car" :class="{ open: expandedArgs[`m:${i}:${ti}`] }" name="chevron-right" size="xs" />
                    </button>
                    <pre v-if="expandedArgs[`m:${i}:${ti}`]" class="ctx-pre args">{{ callSum(tc).pretty }}</pre>
                  </div>
                </div>
                <template v-if="mItemPreview(m, i).text || !mToolCalls(m).length">
                  <pre class="ctx-pre">{{ mItemPreview(m, i).text || '（空内容）' }}</pre>
                  <button v-if="mItemPreview(m, i).truncated || expandedText[`m:${i}`]" type="button" class="text-more" @click="toggleText('m', i)">
                    {{ expandedText[`m:${i}`] ? '收起内容' : `展开完整内容（共 ${mItemPreview(m, i).total} 字）` }}
                  </button>
                </template>
                <div v-if="msgTextParts(m).images.length" class="ctx-imgs">
                  <a v-for="(img, ii) in msgTextParts(m).images" :key="ii" :href="blobImageSrc(img)" target="_blank" rel="noopener" title="查看原图">
                    <img :src="blobImageSrc(img)" alt="上下文图片" />
                  </a>
                </div>
              </div>
            </div>
            <div v-if="!filteredMessages.length" class="empty-state"><Icon name="message" />当前筛选下暂无消息</div>
          </div>
        </div>
      </template>
    </div>
  </Dialog>
</template>

<style scoped>
.ctx-dialog { background: var(--color-bg); }
.cm { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--color-bg); border-radius: var(--radius-xl); overflow: hidden; }
.cm-head {
  flex: none; display: flex; align-items: center; gap: var(--space-2);
  height: 52px; padding: 0 var(--space-5); border-bottom: var(--p-hairline) solid var(--color-line);
}
.cm-ic { color: var(--color-text-muted); }
.ca-entry { flex: none; display: inline-flex; align-items: center; gap: 4px; }
.cm-title { font-size: var(--text-lg); font-weight: var(--weight-medium); color: var(--color-text); }
.cm-sub { font-size: var(--text-xs); color: var(--color-text-faint); margin-left: var(--space-2); }
.cm-empty { flex: 1; display: flex; align-items: center; justify-content: center; }

.cm-controls {
  flex: none; display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap;
  padding: var(--space-2-5, 10px) var(--space-5); border-bottom: var(--p-hairline) solid var(--color-subtle);
  background: var(--color-sidebar-bg);
}
.ctx-filters { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.ctx-filter {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
  border: var(--p-hairline) solid transparent; border-radius: var(--radius-full); background: transparent;
  color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); cursor: pointer;
  transition: background var(--duration-fast), color var(--duration-fast);
}
.ctx-filter:hover { background: var(--color-hover); color: var(--color-text); }
.ctx-filter.on { background: var(--color-selected); color: var(--color-text); border-color: var(--color-line); }
.cf-dot { width: 6px; height: 6px; border-radius: var(--radius-full); background: var(--color-text-faint); }
.cf-dot.d-user { background: var(--color-link); }
.cf-dot.d-assistant { background: var(--color-context-assistant); }
.cf-dot.d-tool { background: var(--color-orange); }
.cf-count { font-size: var(--text-2xs); color: var(--color-text-faint); font-variant-numeric: tabular-nums; }
.ctx-filter.on .cf-count { color: var(--color-text-muted); }

.ctx-pane { flex: 1; min-height: 0; display: flex; flex-direction: column; }

.ctx-tools {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  padding: 8px var(--space-5); border-bottom: var(--p-hairline) solid var(--color-subtle);
}
.sel-count { font-size: var(--text-2xs); color: var(--color-text-faint); }
.ctx-nav { display: inline-flex; align-items: center; gap: 2px; margin-left: 4px; }
.nav-pair { display: inline-flex; align-items: center; }
.nav-pair-first { margin-right: 4px; }
.nav-pair .nav-btn:first-child { border-top-right-radius: 0; border-bottom-right-radius: 0; }
.nav-pair .nav-btn:last-child { border-top-left-radius: 0; border-bottom-left-radius: 0; margin-left: -1px; }
.nav-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 24px; height: 24px; padding: 0 6px; box-sizing: border-box;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-xs);
  background: transparent; color: var(--color-text-muted); font-size: var(--text-xs); line-height: 1; cursor: pointer;
}
.nav-btn:hover:not(:disabled) { background: var(--color-hover); color: var(--color-text); }
.nav-btn:disabled { opacity: 0.45; cursor: default; }

.impact-bar {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2);
  margin: var(--space-2) var(--space-5) 0; padding: 6px 10px;
  background: var(--color-surface); border-radius: var(--radius-md); font-size: var(--text-xs);
}
.delta-pill { padding: 1px 6px; border-radius: var(--radius-xs); font-weight: var(--weight-medium); background: var(--color-fill-2); color: var(--color-text-muted); }
.delta-pill.good { background: var(--color-success-soft); color: var(--color-success); }
.delta-pill.bad { background: var(--color-warning-soft); color: var(--color-warning); }

.inline-editor {
  margin: var(--space-2) var(--space-5) 0; padding: var(--space-3);
  border-radius: var(--radius-lg); background: var(--color-surface);
  display: flex; flex-direction: column; gap: var(--space-2);
}
.ie-row { display: flex; gap: var(--space-2); }
.ie-row select { flex: 1; height: 30px; font-size: var(--text-xs); }
.inline-editor textarea { font-size: var(--text-xs); }
.ie-foot { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-xs); }

.ctx-list { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-2-5, 10px) var(--space-5) var(--space-5); display: flex; flex-direction: column; gap: var(--space-2); }
.ctx-row {
  flex: none; border: var(--p-hairline) solid var(--color-subtle); border-radius: var(--radius-md);
  background: var(--color-surface); cursor: pointer; user-select: none;
  transition: border-color var(--duration-fast), background var(--duration-fast);
}
.ctx-row:hover { border-color: var(--color-line-strong); }
.ctx-row.sel { border-color: var(--color-accent-bd); background: var(--color-accent-soft); }
.ctx-row.focused { outline: 2px solid var(--color-accent-bd); outline-offset: -1px; }
.ctx-row:focus { outline: 2px solid var(--color-accent-bd); outline-offset: -1px; }
.ctx-row-head { display: flex; align-items: center; gap: var(--space-2); padding: 8px 12px 0; }
.ctx-row.sel .ctx-row-head :deep(input) { accent-color: var(--color-accent); }
.seq { color: var(--color-text-faint); font-size: var(--text-2xs); flex: none; }
.role-tag {
  display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: var(--radius-xs);
  font-size: var(--text-2xs); font-weight: var(--weight-medium); flex: none; line-height: 1;
}
.rt-user { background: var(--color-accent-soft); color: var(--color-link); }
.rt-assistant { background: color-mix(in srgb, var(--color-context-assistant) 14%, transparent); color: var(--color-context-assistant); }
.rt-tool { background: color-mix(in srgb, var(--color-orange) 14%, transparent); color: var(--color-orange); }
.rt-compact { background: color-mix(in srgb, var(--color-context-compaction) 14%, transparent); color: var(--color-context-compaction); }
.ctx-row-compact { opacity: 0.85; }
.rt-system, .rt-other { background: var(--color-fill-2); color: var(--color-text-muted); }
.tool-name { font-size: var(--text-xs); font-weight: var(--weight-medium); color: var(--color-text); }
.h-meta { font-size: var(--text-2xs); color: var(--color-text-faint); font-variant-numeric: tabular-nums; }

.ctx-body { padding: 6px 12px 10px 34px; display: flex; flex-direction: column; gap: 6px; }
.ctx-pre {
  margin: 0; font-family: var(--font-mono); font-size: var(--text-xs); line-height: 1.6;
  white-space: pre-wrap; overflow-wrap: anywhere; color: var(--color-text);
  max-height: 360px; overflow-y: auto; user-select: text;
}
.ctx-pre.args { background: var(--color-surface-sunken); border-radius: var(--radius-sm); padding: 8px 10px; color: var(--color-text-muted); margin-top: 4px; }
.ctx-pre.rzn { color: var(--color-text-faint); border-left: 2px dashed var(--color-line-strong); padding-left: 10px; margin-top: 4px; }

.tc-list { display: flex; flex-direction: column; gap: 4px; }
.tc-item { display: flex; flex-direction: column; }
.tc-summary {
  display: flex; align-items: center; gap: 6px; padding: 5px 8px; border: none; border-radius: var(--radius-sm);
  background: var(--color-surface-sunken); color: var(--color-text); text-align: left; cursor: pointer; min-width: 0;
}
.tc-summary:hover { background: var(--color-hover); }
.tc-ic { color: var(--color-text-faint); flex: none; }
.tc-label { font-size: var(--text-xs); font-weight: var(--weight-medium); flex: none; }
.tc-detail { flex: 1; min-width: 0; font-size: var(--text-xs); color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); }
.tc-car { color: var(--color-text-faint); transition: transform var(--duration-fast); }
.tc-car.open { transform: rotate(90deg); }

.text-more, .mini-toggle {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 4px;
  border: none; background: transparent; padding: 2px 0; color: var(--color-accent); font-size: var(--text-2xs); cursor: pointer;
}
.text-more:hover, .mini-toggle:hover { text-decoration: underline; }
.mini-toggle { color: var(--color-text-faint); }

.ctx-imgs { display: flex; flex-wrap: wrap; gap: 6px; }
.ctx-imgs img { max-width: 180px; max-height: 120px; object-fit: contain; border-radius: var(--radius-sm); border: var(--p-hairline) solid var(--color-line); }

.model-hint { flex: none; padding: 8px var(--space-5); font-size: var(--text-xs); color: var(--color-text-faint); border-bottom: var(--p-hairline) solid var(--color-subtle); }
.model-list { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-3) var(--space-5) var(--space-5); display: flex; flex-direction: column; gap: var(--space-2-5, 10px); }
.m-block { flex: none; border: var(--p-hairline) solid var(--color-subtle); border-radius: var(--radius-md); background: var(--color-surface); }
.m-head { display: flex; align-items: center; gap: var(--space-2); padding: 8px 12px 0; }
.m-call { font-size: var(--text-2xs); color: var(--color-text-faint); }
.m-body { padding: 6px 12px 10px 12px; display: flex; flex-direction: column; gap: 6px; }

@media (max-width: 720px) {
  .cm-sub { display: none; }
  .ctx-body { padding-left: 12px; }
}
</style>
