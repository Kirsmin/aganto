<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted } from 'vue'
import { store, toast } from '../store'
import { api } from '../api'
import { fmtTok, oneLine } from '../utils'
import Icon from '../components/Icon.vue'

const props = defineProps<{ sideCollapsed?: boolean }>()
const emit = defineEmits<{ 'expand-side': [] }>()

const ctx = ref<any>(null)
const loadingCtx = ref(false)
const sel = reactive<Record<number, boolean>>({})
const quote = ref<any>(null)
const quoting = ref(false)
const busy = ref(false)

const showInsert = ref(false)
const insRole = ref('user')
const insContent = ref('')
const insPos = ref<'before' | 'after'>('after')

const history = computed<any[]>(() => ctx.value?.history || [])
const messages = computed<any[]>(() => ctx.value?.messages || [])
const selectedSeqs = computed<number[]>(() => history.value.filter(h => sel[h.seq]).map(h => h.seq))

async function load() {
  if (!store.sessionId) { ctx.value = null; return }
  loadingCtx.value = true
  try {
    ctx.value = await api.context(store.sessionId)
    for (const k of Object.keys(sel)) delete sel[Number(k) as any]
    quote.value = null
  } catch (e: any) { toast('读取上下文失败：' + e.message, true) }
  finally { loadingCtx.value = false }
}

function toggleSel(seq: number) { sel[seq] = !sel[seq] }
function selAll() {
  const all = selectedSeqs.value.length === history.value.length
  for (const h of history.value) sel[h.seq] = !all
}

function msgText(m: any): string {
  const c = m?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c.map((p: any) => {
      if (typeof p === 'string') return p
      if (p?.type === 'text') return p.text ?? ''
      if (p?.type === 'tool_use') return `[调用工具 ${p.name} ${oneLine(JSON.stringify(p.input ?? {}), 80)}]`
      if (p?.type === 'tool_result') return `[工具结果 ${oneLine(typeof p.content === 'string' ? p.content : JSON.stringify(p.content), 100)}]`
      if (p?.type === 'reasoning') return ''
      return oneLine(JSON.stringify(p), 80)
    }).join('\n')
  }
  if (c == null) return ''
  return String(c)
}
function msgReason(m: any): string {
  if (typeof m?.reasoning_content === 'string') return m.reasoning_content
  if (typeof m?.reasoning === 'string') return m.reasoning
  const c = m?.content
  if (Array.isArray(c)) return c.filter((p: any) => p?.type === 'reasoning').map((p: any) => p.reasoning ?? p.text ?? '').join('')
  return ''
}
function roleLabel(role: string): string {
  return ({ system: '系统提示', user: '用户', assistant: '助手', tool: '工具结果' } as Record<string, string>)[role] || role || '未知'
}
function roleCls(role: string): string {
  return ({ system: 'role-system', user: 'role-user', assistant: 'role-assistant', tool: 'role-tool' } as Record<string, string>)[role] || 'role-tool'
}

function anchor(): number | null {
  const s = selectedSeqs.value
  if (s.length) return s[s.length - 1]
  if (history.value.length) return history.value[history.value.length - 1].seq
  return null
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
  if (!s.length) { toast('请先勾选要移除的历史条目', true); return }
  if (!store.sessionId) return
  busy.value = true
  try {
    for (const seq of [...s].sort((a, b) => b - a)) {
      await api.ctxEdit({ sessionId: store.sessionId, op: 'remove', anchorSeq: seq })
    }
    toast(`已移除 ${s.length} 条历史记录`)
    await load()
  } catch (e: any) { toast('移除失败：' + e.message, true) }
  finally { busy.value = false }
}

function doTruncate() {
  const s = selectedSeqs.value
  if (!s.length) { toast('请先勾选要保留到哪一条', true); return }
  runOp({ op: 'truncate', anchorSeq: Math.max(...s) }, '截断')
}

function doInsert() {
  const a = anchor()
  if (a == null) { toast('当前没有可插入的位置', true); return }
  let content: any = insContent.value
  const trimmed = insContent.value.trim()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { content = JSON.parse(trimmed) } catch { /* 保留字符串 */ }
  }
  const message = { role: insRole.value, content }
  showInsert.value = false
  insContent.value = ''
  runOp({ op: 'insert', anchorSeq: a, position: insPos.value, message }, '插入')
}

function buildOrder(dir: -1 | 1): number[] | null {
  const order = history.value.map(h => h.seq)
  const selIdx = order.map((s, i) => sel[s] ? i : -1).filter(i => i >= 0)
  if (!selIdx.length) return null
  const idxs = dir === -1 ? selIdx : [...selIdx].reverse()
  for (const i of idxs) {
    const j = i + dir
    if (j < 0 || j >= order.length) continue
    if (sel[order[j]]) continue
    const tmp = order[i]; order[i] = order[j]; order[j] = tmp
  }
  return order
}
function doReorder(dir: -1 | 1) {
  const order = buildOrder(dir)
  if (!order) { toast('请先勾选要移动的条目', true); return }
  runOp({ op: 'reorder', anchorSeq: order[0], order }, dir === -1 ? '上移' : '下移')
}

async function doQuote() {
  if (!store.sessionId) return
  if (!selectedSeqs.value.length) { quote.value = null; return }
  quoting.value = true
  try {
    const ops = selectedSeqs.value.map(seq => ({ sessionId: store.sessionId, op: 'remove' as const, anchorSeq: seq }))
    quote.value = await api.ctxQuote({ sessionId: store.sessionId, ops })
  } catch (e: any) { quote.value = null }
  finally { quoting.value = false }
}

const deltaCls = computed(() => {
  const d = quote.value?.deltaTokens ?? 0
  return d > 0 ? 'errc' : (d < 0 ? 'okc' : '')
})

onMounted(load)
watch(() => store.sessionId, load)
watch(() => selectedSeqs.value.length, () => { doQuote() })
</script>

<template>
  <section class="page-view">
    <header class="page-head">
      <button v-if="props.sideCollapsed" class="icon-btn" title="展开侧边栏" @click="emit('expand-side')">
        <Icon name="panel-left" size="sm" />
      </button>
      <button class="icon-btn" title="返回会话" @click="store.tab = 'chat'"><Icon name="arrow-left" size="sm" /></button>
      <span class="page-title">上下文管理</span>
      <span class="page-sub dim">调整历史记录，控制下一次发送给模型的内容</span>
      <span class="sp"></span>
      <span v-if="ctx" class="page-meta dim">
        约 <b class="mono">{{ fmtTok(ctx.estimateTokens) }}</b> Token · {{ history.length }} 条历史 · {{ messages.length }} 条消息
      </span>
      <button class="btn sm sec" :disabled="loadingCtx" @click="load">
        <Icon name="refresh" size="sm" />{{ loadingCtx ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <div v-if="!store.sessionId" class="empty-state" style="margin-top:80px">
      <Icon name="layers" />发送第一条消息创建会话后，即可查看和管理上下文。
    </div>

    <div v-else class="ctx-grid">
      <!-- 左：历史编辑 -->
      <div class="ctx-col">
        <div class="ctx-panel-head">
          <h3>历史记录</h3>
          <span class="sub">勾选后可移除、移动或截断</span>
          <span class="sp"></span>
          <button class="lnk muted" @click="selAll">{{ selectedSeqs.length === history.length && history.length ? '取消全选' : '全选' }}</button>
        </div>

        <div class="ctx-toolbar">
          <button class="btn sm sec" :disabled="busy || !selectedSeqs.length" @click="doRemove">移除所选</button>
          <button class="btn sm sec" :disabled="busy" @click="showInsert = !showInsert">{{ showInsert ? '取消插入' : '插入内容' }}</button>
          <button class="btn sm sec" :disabled="busy || !selectedSeqs.length" @click="doTruncate" title="仅保留到所选的最后一条">截断至此</button>
          <button class="btn sm sec" :disabled="busy || !selectedSeqs.length" @click="doReorder(-1)">上移</button>
          <button class="btn sm sec" :disabled="busy || !selectedSeqs.length" @click="doReorder(1)">下移</button>
          <button class="btn sm sec" :disabled="quoting || !selectedSeqs.length" @click="doQuote">{{ quoting ? '计算中…' : '预估影响' }}</button>
          <span class="sp"></span>
          <span class="sec-count">{{ selectedSeqs.length ? `已选 ${selectedSeqs.length} 条` : '勾选条目后可操作' }}</span>
        </div>

        <div v-if="showInsert" class="inline-editor">
          <div class="row">
            <label class="chk">角色
              <select v-model="insRole">
                <option value="user">用户</option>
                <option value="assistant">助手</option>
                <option value="system">系统提示</option>
                <option value="tool">工具结果</option>
              </select>
            </label>
            <label class="chk">插入位置
              <select v-model="insPos">
                <option value="after">在所选条目之后</option>
                <option value="before">在所选条目之前</option>
              </select>
            </label>
          </div>
          <textarea v-model="insContent" placeholder="输入文本内容，或粘贴 JSON 格式的多段内容"></textarea>
          <div class="foot">
            <span class="dim" style="font-size:13px">锚点：第 {{ anchor() ?? '末尾' }} 条</span>
            <span class="sp"></span>
            <button class="btn sm sec" @click="showInsert = false">取消</button>
            <button class="btn sm pri" :disabled="busy || !insContent" @click="doInsert">确认插入</button>
          </div>
        </div>

        <div v-if="quote" class="impact-bar">
          <span class="mut">若移除所选（{{ selectedSeqs.length }} 条）：</span>
          <span class="mono">{{ fmtTok(quote.baseTokens) }} → <b>{{ fmtTok(quote.estimateTokens) }}</b> Token</span>
          <span class="mono" :class="deltaCls">{{ quote.deltaTokens > 0 ? '+' : '' }}{{ fmtTok(quote.deltaTokens) }}</span>
        </div>

        <div class="ctx-list">
          <div v-for="h in history" :key="h.seq" class="ctx-row" :class="{ sel: sel[h.seq] }" @click="toggleSel(h.seq)">
            <input type="checkbox" class="ctx-check" :checked="!!sel[h.seq]" @click.stop="toggleSel(h.seq)" aria-label="选择该条历史" />
            <span class="seq">#{{ h.seq }}</span>
            <span class="type">{{ h.t }}</span>
            <span class="sum" :title="h.summary">{{ h.summary }}</span>
          </div>
          <div v-if="!history.length" class="empty-state"><Icon name="list" />暂无历史记录</div>
        </div>
      </div>

      <!-- 右：模型消息预览 -->
      <div class="ctx-col">
        <div class="ctx-panel-head">
          <h3>模型实际收到的内容</h3>
          <span class="sub">经过裁剪与格式整理后的最终消息</span>
        </div>
        <div class="msg-preview-list">
          <div v-for="(m, i) in messages" :key="i" class="msg-card" :class="roleCls(m.role)">
            <div class="msg-card-head">
              <b>{{ roleLabel(m.role) }}</b>
              <span v-if="m.name" class="mono">{{ m.name }}</span>
              <span class="sp"></span>
              <span>第 {{ i + 1 }} 条</span>
            </div>
            <pre v-if="msgReason(m)" class="rzn">{{ msgReason(m) }}</pre>
            <pre>{{ msgText(m) || '（空内容）' }}</pre>
          </div>
          <div v-if="!messages.length" class="empty-state"><Icon name="message" />暂无消息</div>
        </div>
      </div>
    </div>
  </section>
</template>