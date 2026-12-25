<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted } from 'vue'
import { PROVIDER_PRESETS, BUILTIN_TOOL_NAMES, DEFAULT_SYSTEM_PROMPT } from '@aganto/schema'
import { store, toast } from '../store'
import { api } from '../api'
import {
  fmtDate, PERMISSION_OPTIONS, MESSAGE_MODE_OPTIONS, THINKING_OPTIONS, PASSBACK_OPTIONS,
  CACHE_OPTIONS, TIMEOUT_OPTIONS, RULE_KIND_OPTIONS, TOOL_HINTS, TOOL_GROUPS, API_STYLE_OPTIONS,
} from '../utils'
import Icon from '../components/Icon.vue'
import Dialog from '../components/Dialog.vue'

const props = defineProps<{ sideCollapsed?: boolean }>()
const emit = defineEmits<{ 'expand-side': []; back: [] }>()

// ---------- 分区 ----------
const SECTIONS = [
  { id: 'providers', label: '模型服务', icon: 'cpu', desc: '配置兼容 OpenAI Chat Completions / Responses API 的模型提供方' },
  { id: 'profiles', label: '工作模式', icon: 'settings', desc: '定义新建会话时使用的模型、提示词与工具集' },
  { id: 'messaging', label: '消息与队列', icon: 'message', desc: '会话运行中发送新消息时的默认处理方式' },
  { id: 'approval', label: '审批与安全', icon: 'shield-check', desc: '操作确认、授权记忆与系统资源限制' },
  { id: 'rules', label: '敏感规则', icon: 'alert-triangle', desc: '「敏感操作确认」模式下命中以下规则的操作需要你确认' },
  { id: 'devices', label: '设备管理', icon: 'monitor', desc: '已授权的浏览器设备，撤销后立即断开连接' },
  { id: 'plugins', label: '插件', icon: 'box', desc: '独立运行的扩展工具进程' },
] as const
type SectionId = typeof SECTIONS[number]['id']

const active = ref<SectionId>('providers')
const curSection = computed(() => SECTIONS.find(s => s.id === active.value)!)
const loaded = ref(false)
const busy = ref('')

// ---------- 数据 ----------
interface PRow {
  id: string; baseURL: string; apiKey: string; model: string
  thinking: string; reasoningPassback: string; supportsTools: boolean; vision: boolean
  cacheUsageFields: string; apiStyle: string
  contextWindow: any; defaultMaxTokens: any
  ignored: string
  _preset: string
  _new: boolean
  _open: boolean
  _probe: { ok: boolean; report: string } | null
}
interface ProfRow {
  id: string; name: string; systemPrompt: string; tools: string[]; providerId: string
  params: { temperature?: any; maxTokens?: any }
  _new: boolean
}
const providers = ref<PRow[]>([])
const profiles = ref<ProfRow[]>([])
const settings = ref<any>(null)
const devices = ref<any[]>([])
const plugins = ref<any[]>([])
const selProfile = ref('')
const linkUrl = ref('')
const sweepArm = ref(false)
const discardDlg = ref(false)
let pendingSection: SectionId | null = null

// ---------- 规范化与快照（脏状态判定/保存共用同一份序列化） ----------
function normProvider(p: any): PRow {
  return {
    id: p.id ?? '', baseURL: p.baseURL ?? '', apiKey: p.apiKey ?? '', model: p.model ?? '',
    thinking: p.thinking ?? 'off', reasoningPassback: p.reasoningPassback ?? 'always',
    supportsTools: p.supportsTools ?? true, vision: p.vision ?? false, cacheUsageFields: p.cacheUsageFields ?? 'none',
    apiStyle: p.apiStyle ?? 'chat',
    contextWindow: p.contextWindow ?? '', defaultMaxTokens: p.defaultMaxTokens ?? '',
    ignored: [...(p.ignoredParams || [])].join(', '),
    _preset: '', _new: false, _open: false, _probe: null,
  }
}
function serializeProvider(p: PRow) {
  return {
    id: p.id.trim(), baseURL: p.baseURL.trim(), apiKey: p.apiKey, model: p.model.trim(),
    thinking: p.thinking, reasoningPassback: p.reasoningPassback, supportsTools: p.supportsTools, vision: p.vision,
    cacheUsageFields: p.cacheUsageFields, apiStyle: p.apiStyle,
    contextWindow: p.contextWindow === '' || p.contextWindow == null ? undefined : Number(p.contextWindow),
    defaultMaxTokens: p.defaultMaxTokens === '' || p.defaultMaxTokens == null ? undefined : Number(p.defaultMaxTokens),
    ignoredParams: p.ignored.split(',').map(s => s.trim()).filter(Boolean),
  }
}
function forSaveProvider(p: PRow) {
  const { ignoredParams, ...rest } = serializeProvider(p)
  return { ...rest, ignoredParams }
}
function serializeProfiles() {
  return JSON.stringify(profiles.value.map(p => ({
    id: p.id, name: p.name, systemPrompt: p.systemPrompt, tools: p.tools, providerId: p.providerId,
    params: {
      temperature: p.params?.temperature === '' || p.params?.temperature == null ? undefined : Number(p.params.temperature),
      maxTokens: p.params?.maxTokens === '' || p.params?.maxTokens == null ? undefined : Number(p.params.maxTokens),
    },
  })))
}
function serializeProviders() { return JSON.stringify(providers.value.map(serializeProvider)) }
function serializeSettings() { return JSON.stringify(settings.value) }

const snap = reactive({ providers: '', profiles: '', settings: '' })
function takeSnap() {
  snap.providers = serializeProviders()
  snap.profiles = serializeProfiles()
  snap.settings = serializeSettings()
}

const dirty = computed(() => {
  if (!loaded.value) return false
  if (active.value === 'providers') return serializeProviders() !== snap.providers
  if (active.value === 'profiles') return serializeProfiles() !== snap.profiles
  if (active.value === 'messaging' || active.value === 'approval' || active.value === 'rules') return serializeSettings() !== snap.settings
  return false
})
watch(dirty, (v) => { store.unsaved = v }, { immediate: true })
onUnmounted(() => { store.unsaved = false })

// ---------- 加载 ----------
async function load() {
  busy.value = 'load'
  try {
    const [pv, pf, st, dv, pl] = await Promise.all([
      api.getProviders().catch(() => ({ providers: store.providers })),
      api.getProfiles().catch(() => ({ profiles: store.profiles })),
      api.getSettings().catch(() => ({ settings: store.settings })),
      api.devices().catch(() => ({ devices: [] })),
      api.plugins().catch(() => ({ plugins: store.plugins })),
    ])
    providers.value = (pv.providers || []).map(normProvider)
    profiles.value = (pf.profiles || []).map((p: any) => ({ ...p, tools: [...(p.tools || [])], params: { ...(p.params || {}) }, _new: false }))
    settings.value = st.settings ? JSON.parse(JSON.stringify(st.settings)) : null
    if (settings.value && !settings.value.messaging) settings.value.messaging = { defaultMode: 'queue' }
    if (settings.value && !settings.value.recovery) settings.value.recovery = { autoResume: false }
    devices.value = dv.devices || []
    plugins.value = pl.plugins || []
    if (!selProfile.value || !profiles.value.some(p => p.id === selProfile.value)) selProfile.value = profiles.value[0]?.id || ''
    loaded.value = true
    takeSnap()
  } catch (e: any) { toast('加载设置失败：' + e.message, true) }
  finally { busy.value = '' }
}
onMounted(load)

// ---------- 分区切换 + 未保存守卫 ----------
function switchSection(id: SectionId) {
  if (id === active.value) return
  if (dirty.value) { pendingSection = id; discardDlg.value = true; return }
  active.value = id
}
async function discardAndSwitch() {
  discardDlg.value = false
  const target = pendingSection
  pendingSection = null
  await load()
  if (target) active.value = target
}
function onBack() {
  if (dirty.value) { discardDlg.value = true; pendingSection = null; return }
  emit('back')
}
async function discardAndBack() {
  discardDlg.value = false
  pendingSection = null
  await load()
  emit('back')
}

// ---------- 模型服务 ----------
const PRESET_LABELS: Record<string, string> = { deepseek: 'DeepSeek', openai: 'OpenAI', kimi: 'Kimi', qwen: '通义千问' }
const presetNames = Object.keys(PROVIDER_PRESETS)
function addProvider() {
  providers.value.push({
    ...normProvider({ id: 'provider-' + (providers.value.length + 1) }),
    _new: true, _open: true,
  })
}
function delProvider(i: number) { providers.value.splice(i, 1) }
function applyPreset(row: PRow, name: string) {
  const pre = (PROVIDER_PRESETS as any)[name]
  row._preset = name
  if (!pre) return
  if (pre.baseURL != null) row.baseURL = pre.baseURL
  if (pre.model != null) row.model = pre.model
  if (pre.cacheUsageFields != null) row.cacheUsageFields = pre.cacheUsageFields
  if (pre.reasoningPassback != null) row.reasoningPassback = pre.reasoningPassback
  if (pre.contextWindow != null) row.contextWindow = pre.contextWindow
  if (pre.defaultMaxTokens != null) row.defaultMaxTokens = pre.defaultMaxTokens
  if (pre.apiStyle != null) row.apiStyle = pre.apiStyle
  if (row._new && /^provider-/.test(row.id)) row.id = name
}
async function probe(row: PRow) {
  row._probe = { ok: true, report: '正在测试连接…' }
  try {
    const r = await api.probeProvider(forSaveProvider(row))
    row._probe = { ok: !!r.ok, report: r.report || (r.ok ? '连接成功，模型可用。' : '连接失败') }
  } catch (e: any) { row._probe = { ok: false, report: e.message } }
}
async function saveProviders() {
  busy.value = 'prov'
  try {
    const list = providers.value.map(forSaveProvider)
    const r = await api.putProviders(list)
    const saved = r.providers || list
    const open = new Set(providers.value.filter(p => p._open).map(p => p.id))
    providers.value = saved.map((p: any) => ({ ...normProvider(p), _open: open.has(p.id) }))
    store.providers = saved
    takeSnap()
    toast('模型服务已保存')
  } catch (e: any) { toast('保存失败：' + e.message, true) }
  finally { busy.value = '' }
}

// ---------- 工作模式 ----------
const curProfile = computed(() => profiles.value.find(p => p.id === selProfile.value) || null)
function addProfile() {
  const id = 'profile-' + (profiles.value.length + 1)
  profiles.value.push({
    id, name: '新模式', systemPrompt: '', tools: [...BUILTIN_TOOL_NAMES],
    providerId: providers.value[0]?.id ?? '', params: {}, _new: true,
  })
  selProfile.value = id
}
function delProfile(i: number) {
  const id = profiles.value[i].id
  profiles.value.splice(i, 1)
  if (selProfile.value === id) selProfile.value = profiles.value[0]?.id ?? ''
}
function toggleTool(p: ProfRow, t: string) {
  const i = p.tools.indexOf(t)
  if (i >= 0) p.tools.splice(i, 1); else p.tools.push(t)
}
async function saveProfiles() {
  busy.value = 'prof'
  try {
    const body = JSON.parse(serializeProfiles())
    const r = await api.putProfiles(body)
    store.profiles = r.profiles || body
    profiles.value = (r.profiles || body).map((p: any) => ({ ...p, tools: [...(p.tools || [])], params: { ...(p.params || {}) }, _new: false }))
    takeSnap()
    toast('工作模式已保存')
  } catch (e: any) { toast('保存失败：' + e.message, true) }
  finally { busy.value = '' }
}

// ---------- 设置（消息 / 审批 / 规则共用同一份 settings） ----------
async function saveSettings() {
  busy.value = 'sett'
  try {
    const r = await api.putSettings(settings.value)
    store.settings = r.settings || settings.value
    settings.value = r.settings ? JSON.parse(JSON.stringify(r.settings)) : settings.value
    takeSnap()
    toast('设置已保存')
  } catch (e: any) { toast('保存失败：' + e.message, true) }
  finally { busy.value = '' }
}
function addRule() {
  if (!settings.value) return
  settings.value.sensitiveRules = settings.value.sensitiveRules || []
  settings.value.sensitiveRules.push({ id: 'rule-' + Date.now().toString(36), kind: 'path-glob', pattern: '', enabled: true })
}
function delRule(i: number) { settings.value.sensitiveRules.splice(i, 1) }
function ruleHint(kind: string): string { return RULE_KIND_OPTIONS.find(r => r.id === kind)?.hint || '' }

// ---------- 设备 ----------
async function revokeDevice(id: string) {
  try { await api.revokeDevice(id); devices.value = devices.value.filter(d => d.id !== id); toast('已撤销该设备') }
  catch (e: any) { toast('撤销失败：' + e.message, true) }
}
async function revokeAll() {
  if (!sweepArm.value) { sweepArm.value = true; setTimeout(() => { sweepArm.value = false }, 3000); return }
  sweepArm.value = false
  try { await api.revokeAllDevices(); devices.value = []; toast('已撤销全部设备，当前连接将断开', true) }
  catch (e: any) { toast('撤销失败：' + e.message, true) }
}
async function copyLink() {
  try {
    const r = await api.link()
    linkUrl.value = r.url || ''
    try { await navigator.clipboard.writeText(r.url); toast('登录链接已复制到剪贴板') }
    catch { toast('已生成链接，请手动复制') }
  } catch (e: any) { toast('获取链接失败：' + e.message, true) }
}
function selectTarget(e: any) { try { e?.target?.select?.() } catch { /* ignore */ } }

// ---------- 插件 ----------
async function reloadPlugin(id: string) {
  try {
    await api.reloadPlugin(id)
    toast('插件「' + id + '」已重新加载')
    const pl = await api.plugins().catch(() => null)
    if (pl?.plugins) plugins.value = pl.plugins
  } catch (e: any) { toast('重新加载失败：' + e.message, true) }
}
function pluginStatus(p: any): string { return p.status ?? p.state ?? 'unknown' }
function pluginStatusLabel(s: string): string {
  return ({ running: '运行中', stopped: '未运行', crashed: '异常退出', starting: '启动中', idle: '空闲' } as Record<string, string>)[s] || s
}
function pluginRestarts(p: any): number { return p.restarts ?? p.restartCount ?? 0 }

// ---------- 保存条 ----------
const canSave = computed(() => active.value === 'providers' || active.value === 'profiles' || active.value === 'messaging' || active.value === 'approval' || active.value === 'rules')
const saving = computed(() => busy.value !== '' && busy.value !== 'load')
async function saveCurrent() {
  if (active.value === 'providers') await saveProviders()
  else if (active.value === 'profiles') await saveProfiles()
  else if (canSave.value) await saveSettings()
}
</script>

<template>
  <section class="page-view">
    <header class="page-head">
      <button v-if="props.sideCollapsed" class="icon-btn" title="展开侧边栏" @click="emit('expand-side')">
        <Icon name="panel-left" size="sm" />
      </button>
      <button class="icon-btn" title="返回会话" @click="onBack"><Icon name="arrow-left" size="sm" /></button>
      <span class="page-title">设置</span>
      <span class="page-sub dim">{{ curSection.desc }}</span>
    </header>

    <div v-if="!loaded" class="empty-state" style="margin-top:80px"><Icon name="settings" />正在加载设置…</div>

    <div v-else class="settings-layout">
      <nav class="settings-nav">
        <button v-for="s in SECTIONS" :key="s.id" :class="{ on: active === s.id }" @click="switchSection(s.id)">
          <Icon :name="s.icon" size="sm" />{{ s.label }}
          <i v-if="active === s.id && dirty" class="dirty-dot" title="未保存"></i>
        </button>
      </nav>

      <div class="settings-body">
        <div class="settings-col">
          <!-- ============ 模型服务 ============ -->
          <section v-if="active === 'providers'" class="settings-section">
            <div class="sec-actions">
              <button class="btn sm sec" @click="addProvider"><Icon name="plus" size="sm" />添加服务</button>
              <span class="sp"></span>
              <span class="sec-count">{{ providers.length }} 个服务</span>
            </div>

            <div v-if="!providers.length" class="empty-state card"><Icon name="cpu" />还没有配置模型服务，点击「添加服务」开始。</div>

            <div v-for="(p, i) in providers" :key="i" class="settings-group">
              <div class="sg-head">
                <b>{{ p.id || '未命名服务' }}</b>
                <span class="mono dim" style="font-size:13px">{{ p.model || '未指定模型' }}</span>
                <span v-if="p._probe && p._probe.report !== '正在测试连接…'" class="tag" :class="p._probe.ok ? 'ok' : 'err'">
                  {{ p._probe.ok ? '✓ 连接正常' : '✗ 连接异常' }}
                </span>
                <span class="sp"></span>
                <button class="lnk" @click="probe(p)">测试连接</button>
                <button class="lnk" @click="p._open = !p._open">{{ p._open ? '收起' : '编辑' }}</button>
                <button class="lnk danger" @click="delProvider(i)">删除</button>
              </div>
              <p v-if="p._probe && p._probe.report !== '正在测试连接…'" class="probe-out" :class="p._probe.ok ? 'okc' : 'errc'">{{ p._probe.report }}</p>
              <div v-if="p._probe && p._probe.report === '正在测试连接…'" class="probe-out dim">正在测试连接…</div>

              <div v-if="p._open" class="sg-edit">
                <div class="preset-row">
                  <span class="preset-label">快速填入预设</span>
                  <button v-for="k in presetNames" :key="k" class="preset-chip" :class="{ on: p._preset === k }" @click="applyPreset(p, k)">
                    {{ PRESET_LABELS[k] || k }}
                  </button>
                </div>

                <div class="form-grid">
                  <div class="form-row">
                    <label>服务标识</label>
                    <input type="text" v-model="p.id" :readonly="!p._new" :title="p._new ? '用于工作模式引用的唯一标识' : '已保存的服务标识不可修改（避免工作模式引用失效）'" placeholder="例如 deepseek" />
                  </div>
                  <div class="form-row"><label>模型名称</label><input type="text" v-model="p.model" placeholder="例如 deepseek-chat" /></div>
                  <div class="form-row span2"><label>接口地址</label><input type="text" v-model="p.baseURL" placeholder="https://api.example.com/v1" /></div>
                  <div class="form-row span2"><label>API 密钥</label><input type="password" v-model="p.apiKey" placeholder="sk-…" /></div>
                </div>

                <details class="adv">
                  <summary>高级设置（思考、回传、缓存、API 方言）</summary>
                  <div class="form-grid">
                    <div class="form-row"><label>思考强度</label>
                      <select v-model="p.thinking"><option v-for="o in THINKING_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                    </div>
                    <div class="form-row"><label>思考内容回传</label>
                      <select v-model="p.reasoningPassback"><option v-for="o in PASSBACK_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                    </div>
                    <div class="form-row"><label>缓存用量统计</label>
                      <select v-model="p.cacheUsageFields"><option v-for="o in CACHE_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                    </div>
                    <div class="form-row"><label>API 方言</label>
                      <select v-model="p.apiStyle"><option v-for="o in API_STYLE_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                    </div>
                    <div class="form-row"><label>忽略的参数</label><input type="text" v-model="p.ignored" placeholder="逗号分隔，如 temperature, top_p" /></div>
                    <div class="form-row"><label>上下文窗口</label><input type="number" min="0" v-model="p.contextWindow" placeholder="如 128000" /><span class="unit">token</span></div>
                    <div class="form-row"><label>默认输出上限</label><input type="number" min="0" v-model="p.defaultMaxTokens" placeholder="如 8192" /><span class="unit">token</span></div>
                    <div class="form-row"><label>能力开关</label>
                      <div class="chk-row">
                        <label class="chk"><input type="checkbox" v-model="p.supportsTools" /><span>支持工具调用</span></label>
                        <label class="chk"><input type="checkbox" v-model="p.vision" /><span>支持图片输入（视觉）</span></label>
                      </div>
                    </div>
                  </div>
                </details>
              </div>
            </div>
          </section>

          <!-- ============ 工作模式 ============ -->
          <section v-if="active === 'profiles'" class="settings-section">
            <div class="sec-actions">
              <button class="btn sm sec" @click="addProfile"><Icon name="plus" size="sm" />新建模式</button>
              <span class="sp"></span>
              <span class="sec-count">{{ profiles.length }} 个模式</span>
            </div>
            <div class="profile-layout">
              <div class="profile-list">
                <div v-for="(p, i) in profiles" :key="p.id + i" class="profile-item" :class="{ on: p.id === selProfile }" @click="selProfile = p.id">
                  <span class="pi-main">
                    <span class="pi-name">{{ p.name || p.id }}</span>
                    <span class="pi-sub">{{ p.tools.length }} 个工具</span>
                  </span>
                  <button class="icon-btn danger" title="删除模式" @click.stop="delProfile(i)"><Icon name="trash" size="sm" /></button>
                </div>
                <div v-if="!profiles.length" class="empty-state">暂无模式</div>
              </div>
              <div class="profile-editor settings-group" v-if="curProfile">
                <div class="form-grid">
                  <div class="form-row"><label>显示名称</label><input type="text" v-model="curProfile.name" /></div>
                  <div class="form-row">
                    <label>模式标识</label>
                    <input type="text" v-model="curProfile.id" :readonly="!curProfile._new" :title="curProfile._new ? '模式唯一标识' : '已保存的模式标识不可修改'" />
                  </div>
                  <div class="form-row span2"><label>模型服务</label>
                    <select v-model="curProfile.providerId">
                      <option value="">（未指定）</option>
                      <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.id }}（{{ p.model }}）</option>
                    </select>
                  </div>
                </div>

                <div class="form-row column">
                  <div class="fr-head">
                    <label>系统提示词</label>
                    <button class="lnk muted" @click="curProfile.systemPrompt = DEFAULT_SYSTEM_PROMPT">恢复默认</button>
                  </div>
                  <textarea v-model="curProfile.systemPrompt" rows="7"></textarea>
                </div>

                <div class="row">
                  <span class="dim" style="font-size:13px">可用工具（已选 {{ curProfile.tools.length }} / {{ BUILTIN_TOOL_NAMES.length }}）</span>
                  <span class="sp"></span>
                  <button class="lnk" @click="curProfile.tools = [...BUILTIN_TOOL_NAMES]">全选</button>
                  <button class="lnk muted" @click="curProfile.tools = []">清空</button>
                </div>
                <div class="tool-groups">
                  <div v-for="g in TOOL_GROUPS" :key="g.label" class="tool-group">
                    <div class="tg-label">{{ g.label }}</div>
                    <div class="tg-items">
                      <label v-for="t in g.tools" :key="t" class="tool-check" :class="{ on: curProfile.tools.includes(t) }">
                        <input type="checkbox" :checked="curProfile.tools.includes(t)" @change="toggleTool(curProfile, t)" />
                        <span class="tc-body">
                          <span class="mono tc-name">{{ t }}</span>
                          <span class="tc-hint">{{ TOOL_HINTS[t] || '' }}</span>
                        </span>
                      </label>
                    </div>
                  </div>
                </div>

                <details class="adv">
                  <summary>高级设置（采样参数）</summary>
                  <div class="form-grid">
                    <div class="form-row"><label>随机性（温度）</label><input type="number" step="0.1" min="0" max="2" v-model="curProfile.params.temperature" placeholder="默认" /></div>
                    <div class="form-row"><label>最大输出 Token</label><input type="number" step="256" min="0" v-model="curProfile.params.maxTokens" placeholder="默认" /></div>
                  </div>
                </details>
              </div>
              <div v-else class="empty-state card" style="flex:1">请选择或新建一个工作模式</div>
            </div>
          </section>

          <!-- ============ 消息与队列 ============ -->
          <section v-if="active === 'messaging' && settings" class="settings-section">
            <div class="settings-group">
              <div class="sg-row sg-col">
                <span class="rlabel">运行中发送消息的处理方式<span class="hint">排队消息会显示在输入框上方，可单独点击「立即发送」</span></span>
                <div class="mode-options">
                  <label v-for="o in MESSAGE_MODE_OPTIONS" :key="o.id" class="mode-option" :class="{ on: (settings.messaging?.defaultMode || 'queue') === o.id }"
                         @click.prevent="settings.messaging = { ...(settings.messaging || {}), defaultMode: o.id }">
                    <input type="radio" name="msgmode" :checked="(settings.messaging?.defaultMode || 'queue') === o.id" @change="settings.messaging = { ...(settings.messaging || {}), defaultMode: o.id }" />
                    <span class="mo-main">
                      <span class="mo-name">{{ o.label }}</span>
                      <span class="mo-desc">{{ o.desc }}</span>
                    </span>
                  </label>
                </div>
              </div>
              <div class="sg-row">
                <span class="rlabel">重启后自动续跑<span class="hint">host 重启后自动继续队列与未投递消息（默认关闭，避免无人值守发起请求）</span></span>
                <label class="chk"><input type="checkbox" v-model="settings.recovery.autoResume" /><span>{{ settings.recovery.autoResume ? '自动续跑' : '等待手动发送' }}</span></label>
              </div>
            </div>
          </section>

          <!-- ============ 审批与安全 ============ -->
          <section v-if="active === 'approval' && settings" class="settings-section">
            <div class="group-title">确认与超时</div>
            <div class="settings-group">
              <div class="sg-row sg-col">
                <span class="rlabel">新项目的默认确认方式</span>
                <div class="mode-options">
                  <label v-for="p in PERMISSION_OPTIONS" :key="p.id" class="mode-option" :class="{ on: settings.permission?.mode === p.id }"
                         @click.prevent="settings.permission.mode = p.id">
                    <input type="radio" name="permmode" :checked="settings.permission?.mode === p.id" @change="settings.permission.mode = p.id" />
                    <span class="mo-main">
                      <span class="mo-name">{{ p.label }}</span>
                      <span class="mo-desc">{{ p.desc }}</span>
                    </span>
                  </label>
                </div>
              </div>
              <div class="sg-row">
                <span class="rlabel">确认超时时间<span class="hint">0 为不超时</span></span>
                <input type="number" min="0" v-model.number="settings.approval.timeoutSec" style="width:120px;min-width:0" /><span class="unit">秒</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">超时后处理</span>
                <select v-model="settings.approval.onTimeout"><option v-for="o in TIMEOUT_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
              </div>
              <div class="sg-row">
                <span class="rlabel">辅助审核服务<span class="hint">超时后可交由辅助模型审核</span></span>
                <select v-model="settings.approval.reviewerProviderId">
                  <option value="">不使用辅助审核</option>
                  <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.id }}（{{ p.model }}）</option>
                </select>
              </div>
            </div>

            <div class="group-title">授权记忆</div>
            <div class="settings-group">
              <div class="sg-row">
                <span class="rlabel">有效期</span>
                <input type="number" min="0" v-model.number="settings.approvalMemory.ttlSec" style="width:120px;min-width:0" /><span class="unit">秒</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">最大次数</span>
                <input type="number" min="1" v-model.number="settings.approvalMemory.maxUses" style="width:120px;min-width:0" /><span class="unit">次</span>
              </div>
            </div>

            <details class="adv card-adv">
              <summary>高级（子代理、历史保留、插件与工具超时）</summary>
              <div class="settings-group" style="margin-top:8px">
                <div class="sg-row"><span class="rlabel">子代理最大层级</span><input type="number" min="1" v-model.number="settings.subagent.maxDepth" style="width:120px;min-width:0" /><span class="unit">层</span></div>
                <div class="sg-row"><span class="rlabel">子代理并发上限</span><input type="number" min="1" v-model.number="settings.subagent.maxActive" style="width:120px;min-width:0" /><span class="unit">个</span></div>
                <div class="sg-row"><span class="rlabel">单文件历史保留</span><input type="number" min="1" v-model.number="settings.journal.retainPerPath" style="width:120px;min-width:0" /><span class="unit">份</span></div>
                <div class="sg-row"><span class="rlabel">修改历史保留时间</span><input type="number" min="1" v-model.number="settings.journal.ttlDays" style="width:120px;min-width:0" /><span class="unit">天</span></div>
                <div class="sg-row"><span class="rlabel">插件闲置关闭时间</span><input type="number" min="10" v-model.number="settings.plugin.idleKillSec" style="width:120px;min-width:0" /><span class="unit">秒</span></div>
                <div class="sg-row"><span class="rlabel">插件内存上限</span><input type="number" min="64" v-model.number="settings.plugin.maxHeapMB" style="width:120px;min-width:0" /><span class="unit">MB</span></div>
                <div class="sg-row"><span class="rlabel">单次工具执行超时</span><input type="number" min="5" v-model.number="settings.tool.deadlineSec" style="width:120px;min-width:0" /><span class="unit">秒</span></div>
              </div>
            </details>

            <div class="meta-line">监听地址由启动参数决定：<span class="mono">{{ settings.bind }}:{{ settings.port }}</span>（只读）</div>
          </section>

          <!-- ============ 敏感规则 ============ -->
          <section v-if="active === 'rules' && settings" class="settings-section">
            <div class="sec-actions">
              <button class="btn sm sec" @click="addRule"><Icon name="plus" size="sm" />添加规则</button>
              <span class="sp"></span>
              <span class="sec-count">{{ settings.sensitiveRules?.length || 0 }} 条规则</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>规则类型</th><th>路径匹配规则</th><th>说明</th><th class="c">启用</th><th></th></tr></thead>
                <tbody>
                  <tr v-for="(r, i) in settings.sensitiveRules" :key="r.id || i">
                    <td>
                      <select v-model="r.kind" style="min-width:160px">
                        <option v-for="o in RULE_KIND_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option>
                      </select>
                    </td>
                    <td><input type="text" class="table-input mono" v-model="r.pattern" :disabled="r.kind !== 'path-glob'" :placeholder="r.kind === 'path-glob' ? '例如 **/.ssh/**' : '无需填写'" /></td>
                    <td class="mut" style="font-size:13px;min-width:200px">{{ ruleHint(r.kind) }}</td>
                    <td class="c"><input type="checkbox" v-model="r.enabled" aria-label="启用该规则" /></td>
                    <td><button class="icon-btn danger" title="删除规则" @click="delRule(i)"><Icon name="trash" size="sm" /></button></td>
                  </tr>
                  <tr v-if="!settings.sensitiveRules?.length" class="empty-row"><td colspan="5">暂无敏感规则</td></tr>
                </tbody>
              </table>
            </div>
          </section>

          <!-- ============ 设备管理 ============ -->
          <section v-if="active === 'devices'" class="settings-section">
            <div class="sec-actions">
              <button class="btn sm sec" @click="copyLink"><Icon name="link" size="sm" />复制新设备登录链接</button>
              <button class="btn sm danger" :class="{ armed: sweepArm }" @click="revokeAll">{{ sweepArm ? '确认撤销全部设备？' : '全部撤销' }}</button>
            </div>
            <div v-if="linkUrl" class="form-row">
              <label>新设备登录链接</label>
              <input type="text" readonly :value="linkUrl" class="mono" style="font-size:13px;flex:1" @click="selectTarget($event)" />
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>设备名称</th><th>授权时间</th><th>最近活跃</th><th></th></tr></thead>
                <tbody>
                  <tr v-for="d in devices" :key="d.id">
                    <td>{{ d.label || d.id }}</td>
                    <td class="mono" style="font-size:13px">{{ fmtDate(d.createdAt) }}</td>
                    <td class="mono" style="font-size:13px">{{ fmtDate(d.lastSeen) }}</td>
                    <td><button class="lnk danger" @click="revokeDevice(d.id)">撤销</button></td>
                  </tr>
                  <tr v-if="!devices.length" class="empty-row"><td colspan="4">暂无已授权设备</td></tr>
                </tbody>
              </table>
            </div>
          </section>

          <!-- ============ 插件 ============ -->
          <section v-if="active === 'plugins'" class="settings-section">
            <div class="sec-actions">
              <button class="btn sm sec" @click="load"><Icon name="refresh" size="sm" />刷新状态</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>插件标识</th><th>运行状态</th><th class="r">异常重启次数</th><th></th></tr></thead>
                <tbody>
                  <tr v-for="p in plugins" :key="p.id">
                    <td class="mono">{{ p.id }}</td>
                    <td>
                      <span class="tag" :class="pluginStatus(p) === 'crashed' ? 'err' : (pluginStatus(p) === 'running' ? 'ok' : '')">
                        {{ pluginStatusLabel(pluginStatus(p)) }}
                      </span>
                    </td>
                    <td class="r mono">{{ pluginRestarts(p) }}</td>
                    <td><button class="lnk" @click="reloadPlugin(p.id)">重新加载</button></td>
                  </tr>
                  <tr v-if="!plugins.length" class="empty-row"><td colspan="4">未安装工具插件</td></tr>
                </tbody>
              </table>
            </div>
            <div class="meta-line">插件目前需要在服务端配置中注册 <span class="mono">{ id, command, args }</span>；这里只列出已注册插件的运行状态。</div>
          </section>
        </div>

        <!-- 保存条：只在有改动时出现 -->
        <div v-if="canSave" class="save-bar" :class="{ on: dirty }">
          <span class="sb-state">
            <template v-if="dirty"><i class="dirty-dot"></i>当前分区有未保存的修改</template>
            <template v-else>已保存</template>
          </span>
          <span class="sp"></span>
          <button class="btn sm sec" :disabled="!dirty || saving" @click="load">放弃修改</button>
          <button class="btn sm pri" :disabled="!dirty || saving" @click="saveCurrent">{{ saving ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>

    <Dialog v-if="discardDlg" title="当前分区有未保存的修改"
            :desc="pendingSection ? '切换分区会丢弃这些修改。' : '离开设置页会丢弃这些修改。'"
            confirm-text="放弃修改并继续" cancel-text="继续编辑" danger
            @confirm="pendingSection ? discardAndSwitch() : discardAndBack()" @cancel="discardDlg = false" />
  </section>
</template>
