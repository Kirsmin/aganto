<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue'
import { PROVIDER_PRESETS, BUILTIN_TOOL_NAMES } from '@aganto/schema'
import { store, toast } from '../store'
import { api } from '../api'
import {
  fmtDate, PERMISSION_OPTIONS, MESSAGE_MODE_OPTIONS, THINKING_OPTIONS, PASSBACK_OPTIONS,
  CACHE_OPTIONS, TIMEOUT_OPTIONS, RULE_KIND_OPTIONS,
} from '../utils'
import Icon from '../components/Icon.vue'

const props = defineProps<{ sideCollapsed?: boolean }>()
const emit = defineEmits<{ 'expand-side': [] }>()

const providers = ref<any[]>([])
const profiles = ref<any[]>([])
const settings = ref<any>(null)
const devices = ref<any[]>([])
const plugins = ref<any[]>([])
const loaded = ref(false)
const busy = ref('')

const probeReports = reactive<Record<string, { ok: boolean; report: string } | null>>({})
const editingProvider = ref<number | null>(null)
const selProfile = ref('')
const linkUrl = ref('')
const revokeAllArm = ref(false)
const activeSection = ref('providers')

const SECTIONS = [
  { id: 'providers', label: '模型服务', icon: 'cpu' },
  { id: 'profiles', label: '工作模式', icon: 'settings' },
  { id: 'messaging', label: '消息与队列', icon: 'message' },
  { id: 'approval', label: '审批与安全', icon: 'shield-check' },
  { id: 'rules', label: '敏感规则', icon: 'alert-triangle' },
  { id: 'devices', label: '设备管理', icon: 'monitor' },
  { id: 'plugins', label: '插件', icon: 'box' },
]

function normProvider(p: any): any {
  return {
    id: p.id ?? '', baseURL: p.baseURL ?? '', apiKey: p.apiKey ?? '', model: p.model ?? '',
    thinking: p.thinking ?? 'off', reasoningPassback: p.reasoningPassback ?? 'always',
    supportsTools: p.supportsTools ?? true, cacheUsageFields: p.cacheUsageFields ?? 'none',
    ignoredParams: [...(p.ignoredParams || [])], toolChoiceRestricted: p.toolChoiceRestricted ?? false,
    price: { input: p.price?.input ?? 0, output: p.price?.output ?? 0, cacheHit: p.price?.cacheHit ?? 0 },
    _preset: '',
  }
}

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
    profiles.value = (pf.profiles || []).map((p: any) => ({ ...p, tools: [...(p.tools || [])], params: { ...(p.params || {}) } }))
    settings.value = st.settings ? JSON.parse(JSON.stringify(st.settings)) : null
    if (settings.value && !settings.value.messaging) settings.value.messaging = { defaultMode: 'queue' }
    devices.value = dv.devices || []
    plugins.value = pl.plugins || []
    if (!selProfile.value && profiles.value.length) selProfile.value = profiles.value[0].id
    loaded.value = true
  } catch (e: any) { toast('加载设置失败：' + e.message, true) }
  finally { busy.value = '' }
}
onMounted(load)

function scrollTo(id: string) {
  activeSection.value = id
  document.getElementById('sec-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

// ---------- 模型服务 ----------
function addProvider() {
  providers.value.push(normProvider({ id: 'provider-' + (providers.value.length + 1) }))
  editingProvider.value = providers.value.length - 1
}
function delProvider(i: number) {
  providers.value.splice(i, 1)
  if (editingProvider.value === i) editingProvider.value = null
  else if (editingProvider.value != null && editingProvider.value > i) editingProvider.value--
}
function applyPreset(row: any, name: string) {
  const pre = (PROVIDER_PRESETS as any)[name]
  row._preset = name
  if (!pre) return
  if (pre.baseURL != null) row.baseURL = pre.baseURL
  if (pre.model != null) row.model = pre.model
  if (pre.cacheUsageFields != null) row.cacheUsageFields = pre.cacheUsageFields
  if (pre.reasoningPassback != null) row.reasoningPassback = pre.reasoningPassback
  if (pre.price != null) row.price = { ...pre.price }
}
function onPreset(row: any, e: any) { applyPreset(row, e?.target?.value || '') }
function selectTarget(e: any) { try { e?.target?.select?.() } catch { /* ignore */ } }
async function probe(row: any) {
  probeReports[row.id] = { ok: true, report: '正在测试连接…' }
  try {
    const r = await api.probeProvider(stripPreset(row))
    probeReports[row.id] = { ok: !!r.ok, report: r.report || (r.ok ? '连接成功，模型可用。' : '连接失败') }
  } catch (e: any) { probeReports[row.id] = { ok: false, report: e.message } }
}
function stripPreset(p: any) { const { _preset, ...rest } = p; return rest }
async function saveProviders() {
  busy.value = 'prov'
  try {
    const r = await api.putProviders(providers.value.map(stripPreset))
    store.providers = r.providers || providers.value.map(stripPreset)
    toast('模型服务已保存')
  } catch (e: any) { toast('保存失败：' + e.message, true) }
  finally { busy.value = '' }
}

// ---------- 工作模式 ----------
const curProfile = computed(() => profiles.value.find(p => p.id === selProfile.value) || null)
function addProfile() {
  const id = 'profile-' + (profiles.value.length + 1)
  profiles.value.push({ id, name: '新模式', systemPrompt: '', tools: [...BUILTIN_TOOL_NAMES], providerId: providers.value[0]?.id ?? '', params: {} })
  selProfile.value = id
}
function delProfile(i: number) {
  const id = profiles.value[i].id
  profiles.value.splice(i, 1)
  if (selProfile.value === id) selProfile.value = profiles.value[0]?.id ?? ''
}
function toggleTool(p: any, t: string) {
  const i = p.tools.indexOf(t)
  if (i >= 0) p.tools.splice(i, 1); else p.tools.push(t)
}
async function saveProfiles() {
  busy.value = 'prof'
  try {
    const body = profiles.value.map(p => ({
      ...p,
      params: {
        temperature: p.params?.temperature === '' || p.params?.temperature == null ? undefined : Number(p.params.temperature),
        maxTokens: p.params?.maxTokens === '' || p.params?.maxTokens == null ? undefined : Number(p.params.maxTokens),
      },
    }))
    const r = await api.putProfiles(body)
    store.profiles = r.profiles || body
    toast('工作模式已保存')
  } catch (e: any) { toast('保存失败：' + e.message, true) }
  finally { busy.value = '' }
}

// ---------- 审批与运行参数 ----------
async function saveSettings() {
  busy.value = 'sett'
  try {
    const r = await api.putSettings(settings.value)
    store.settings = r.settings || settings.value
    settings.value = r.settings ? JSON.parse(JSON.stringify(r.settings)) : settings.value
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
function ruleHint(kind: string): string {
  return RULE_KIND_OPTIONS.find(r => r.id === kind)?.hint || ''
}

// ---------- 设备 ----------
async function revokeDevice(id: string) {
  try { await api.revokeDevice(id); devices.value = devices.value.filter(d => d.id !== id); toast('已撤销该设备') }
  catch (e: any) { toast('撤销失败：' + e.message, true) }
}
async function revokeAll() {
  if (!revokeAllArm.value) { revokeAllArm.value = true; setTimeout(() => revokeAllArm.value = false, 3000); return }
  revokeAllArm.value = false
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
</script>

<template>
  <section class="page-view">
    <header class="page-head">
      <button v-if="props.sideCollapsed" class="icon-btn" title="展开侧边栏" @click="emit('expand-side')">
        <Icon name="panel-left" size="sm" />
      </button>
      <button class="icon-btn" title="返回会话" @click="store.tab = 'chat'"><Icon name="arrow-left" size="sm" /></button>
      <span class="page-title">设置</span>
      <span class="page-sub dim">配置模型服务、工作模式与安全策略</span>
    </header>

    <div v-if="!loaded" class="empty-state" style="margin-top:80px"><Icon name="settings" />正在加载设置…</div>

    <div v-else class="settings-layout">
      <nav class="settings-nav">
        <button v-for="s in SECTIONS" :key="s.id" :class="{ on: activeSection === s.id }" @click="scrollTo(s.id)">
          <Icon :name="s.icon" size="sm" />{{ s.label }}
        </button>
      </nav>

      <div class="settings-body">
        <div class="settings-col">
          <!-- ============ 模型服务 ============ -->
          <section id="sec-providers" class="settings-section">
            <h3 class="sec-title">模型服务</h3>
            <div class="sec-sub">配置兼容 OpenAI Chat Completions 接口的模型提供方</div>
            <div class="sec-actions">
              <button class="btn sm sec" @click="addProvider"><Icon name="plus" size="sm" />添加服务</button>
              <button class="btn sm pri" :disabled="busy === 'prov'" @click="saveProviders">{{ busy === 'prov' ? '保存中…' : '保存模型服务' }}</button>
            </div>

            <div v-if="!providers.length" class="empty-state card"><Icon name="cpu" />还没有配置模型服务，点击「添加服务」开始。</div>

            <div v-for="(p, i) in providers" :key="i" class="settings-group">
              <div class="sg-head">
                <b>{{ p.id || '未命名服务' }}</b>
                <span class="mono dim" style="font-size:13px">{{ p.model || '未指定模型' }}</span>
                <span v-if="probeReports[p.id]" class="tag" :class="probeReports[p.id]?.ok ? 'ok' : 'err'">
                  {{ probeReports[p.id]?.ok ? '✓ 连接正常' : '✗ 连接异常' }}
                </span>
                <span class="sp"></span>
                <button class="lnk" @click="probe(p)">测试连接</button>
                <button class="lnk" @click="editingProvider = editingProvider === i ? null : i">{{ editingProvider === i ? '收起配置' : '编辑配置' }}</button>
                <button class="lnk danger" @click="delProvider(i)">删除</button>
              </div>
              <pre v-if="probeReports[p.id] && probeReports[p.id]?.report !== '正在测试连接…'" class="probe-out" :class="probeReports[p.id]?.ok ? 'okc' : 'errc'">{{ probeReports[p.id]?.report }}</pre>

              <div v-if="editingProvider === i" class="sg-edit">
                <div class="form-grid">
                  <div class="form-row"><label>服务标识</label><input type="text" v-model="p.id" placeholder="例如 deepseek" /></div>
                  <div class="form-row"><label>快速填入预设</label>
                    <select :value="p._preset" @change="onPreset(p, $event)">
                      <option value="">选择常用服务…</option>
                      <option v-for="k in Object.keys(PROVIDER_PRESETS)" :key="k" :value="k">{{ k }}</option>
                    </select>
                  </div>
                  <div class="form-row"><label>接口地址</label><input type="text" v-model="p.baseURL" placeholder="https://api.example.com/v1" /></div>
                  <div class="form-row"><label>API 密钥</label><input type="password" v-model="p.apiKey" placeholder="sk-…" /></div>
                  <div class="form-row"><label>模型名称</label><input type="text" v-model="p.model" placeholder="例如 deepseek-chat" /></div>
                  <div class="form-row"><label>思考强度</label>
                    <select v-model="p.thinking"><option v-for="o in THINKING_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                  </div>
                  <div class="form-row"><label>思考内容回传</label>
                    <select v-model="p.reasoningPassback"><option v-for="o in PASSBACK_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                  </div>
                  <div class="form-row"><label>缓存用量统计</label>
                    <select v-model="p.cacheUsageFields"><option v-for="o in CACHE_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                  </div>
                  <div class="form-row"><label>支持工具调用</label>
                    <label class="chk" @click.prevent="p.supportsTools = !p.supportsTools">
                      <i class="sq" :class="{ f: p.supportsTools }"></i>{{ p.supportsTools ? '已启用' : '未启用' }}
                    </label>
                  </div>
                </div>
                <div class="dim" style="font-size:13px;margin-top:6px">计费单价（用于估算费用，单位：¥ / 百万 Token）</div>
                <div class="form-grid">
                  <div class="form-row"><label>输入单价</label><input type="number" step="0.1" min="0" v-model.number="p.price.input" /><span class="unit">¥ / 1M</span></div>
                  <div class="form-row"><label>输出单价</label><input type="number" step="0.1" min="0" v-model.number="p.price.output" /><span class="unit">¥ / 1M</span></div>
                  <div class="form-row"><label>缓存命中单价</label><input type="number" step="0.1" min="0" v-model.number="p.price.cacheHit" /><span class="unit">¥ / 1M</span></div>
                </div>
              </div>
            </div>
          </section>

          <!-- ============ 工作模式 ============ -->
          <section id="sec-profiles" class="settings-section">
            <h3 class="sec-title">工作模式</h3>
            <div class="sec-sub">定义新建会话时使用的模型、提示词与工具集</div>
            <div class="sec-actions">
              <button class="btn sm sec" @click="addProfile"><Icon name="plus" size="sm" />新建模式</button>
              <button class="btn sm pri" :disabled="busy === 'prof'" @click="saveProfiles">{{ busy === 'prof' ? '保存中…' : '保存工作模式' }}</button>
            </div>
            <div class="profile-layout">
              <div class="profile-list">
                <div v-for="(p, i) in profiles" :key="p.id" class="profile-item" :class="{ on: p.id === selProfile }" @click="selProfile = p.id">
                  <span class="sp" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ p.name || p.id }}</span>
                  <button class="lnk danger" @click.stop="delProfile(i)">删除</button>
                </div>
                <div v-if="!profiles.length" class="empty-state">暂无模式</div>
              </div>
              <div class="profile-editor settings-group" v-if="curProfile">
                <div class="form-grid">
                  <div class="form-row"><label>显示名称</label><input type="text" v-model="curProfile.name" /></div>
                  <div class="form-row"><label>模式标识</label><input type="text" v-model="curProfile.id" /></div>
                  <div class="form-row" style="grid-column:1 / -1"><label>模型服务</label>
                    <select v-model="curProfile.providerId">
                      <option value="">（未指定）</option>
                      <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.id }}（{{ p.model }}）</option>
                    </select>
                  </div>
                </div>
                <div class="form-row" style="align-items:flex-start">
                  <label style="padding-top:6px">系统提示词</label>
                  <textarea v-model="curProfile.systemPrompt" rows="7"></textarea>
                </div>
                <div class="row">
                  <span class="dim" style="font-size:13px">可用工具（已选 {{ curProfile.tools.length }} 个）</span>
                  <button class="lnk" @click="curProfile.tools = [...BUILTIN_TOOL_NAMES]">全选</button>
                  <button class="lnk muted" @click="curProfile.tools = []">清空</button>
                </div>
                <div class="tool-checks">
                  <label v-for="t in BUILTIN_TOOL_NAMES" :key="t" class="chk" @click.prevent="toggleTool(curProfile, t)">
                    <i class="sq" :class="{ f: curProfile.tools.includes(t) }"></i>
                    <span class="mono" style="font-size:12.5px">{{ t }}</span>
                  </label>
                </div>
                <div class="form-grid">
                  <div class="form-row"><label>随机性（温度）</label><input type="number" step="0.1" min="0" max="2" v-model="curProfile.params.temperature" placeholder="默认" /></div>
                  <div class="form-row"><label>最大输出 Token</label><input type="number" step="256" min="0" v-model="curProfile.params.maxTokens" placeholder="默认" /></div>
                </div>
              </div>
              <div v-else class="empty-state card" style="flex:1">请选择或新建一个工作模式</div>
            </div>
          </section>

          <!-- ============ 消息与队列 ============ -->
          <section v-if="settings" id="sec-messaging" class="settings-section">
            <h3 class="sec-title">消息与队列</h3>
            <div class="sec-sub">配置会话运行中发送新消息时的默认处理方式</div>
            <div class="sec-actions">
              <button class="btn sm pri" :disabled="busy === 'sett'" @click="saveSettings">{{ busy === 'sett' ? '保存中…' : '保存设置' }}</button>
            </div>
            <div class="settings-group">
              <div class="sg-row sg-col">
                <span class="rlabel">运行中发送消息的处理方式<span class="hint">排队消息会显示在输入框上方，可单独点击「立即发送」</span></span>
                <div class="mode-options">
                  <label v-for="o in MESSAGE_MODE_OPTIONS" :key="o.id" class="mode-option" :class="{ on: (settings.messaging?.defaultMode || 'queue') === o.id }"
                         @click.prevent="settings.messaging = { ...(settings.messaging || {}), defaultMode: o.id }">
                    <i class="sq" :class="{ f: (settings.messaging?.defaultMode || 'queue') === o.id }"></i>
                    <span class="mo-main">
                      <span class="mo-name">{{ o.label }}</span>
                      <span class="mo-desc">{{ o.desc }}</span>
                    </span>
                  </label>
                </div>
              </div>
            </div>
          </section>

          <!-- ============ 审批与安全 ============ -->
          <section v-if="settings" id="sec-approval" class="settings-section">
            <h3 class="sec-title">审批与运行参数</h3>
            <div class="sec-sub">控制操作确认、授权记忆与系统资源限制</div>
            <div class="sec-actions">
              <button class="btn sm pri" :disabled="busy === 'sett'" @click="saveSettings">{{ busy === 'sett' ? '保存中…' : '保存设置' }}</button>
            </div>
            <div class="settings-group">
              <div class="sg-row">
                <span class="rlabel">默认确认方式<span class="hint">新项目默认的操作确认策略</span></span>
                <select v-model="settings.permission.mode"><option v-for="p in PERMISSION_OPTIONS" :key="p.id" :value="p.id">{{ p.label }}</option></select>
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
                <span class="rlabel">辅助审核服务<span class="hint">超时可交由辅助模型审核</span></span>
                <select v-model="settings.approval.reviewerProviderId">
                  <option value="">不使用辅助审核</option>
                  <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.id }}（{{ p.model }}）</option>
                </select>
              </div>
              <div class="sg-row">
                <span class="rlabel">授权记忆有效期</span>
                <input type="number" min="0" v-model.number="settings.approvalMemory.ttlSec" style="width:120px;min-width:0" /><span class="unit">秒</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">授权记忆最大次数</span>
                <input type="number" min="1" v-model.number="settings.approvalMemory.maxUses" style="width:120px;min-width:0" /><span class="unit">次</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">子代理最大层级</span>
                <input type="number" min="1" v-model.number="settings.subagent.maxDepth" style="width:120px;min-width:0" /><span class="unit">层</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">子代理并发上限</span>
                <input type="number" min="1" v-model.number="settings.subagent.maxActive" style="width:120px;min-width:0" /><span class="unit">个</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">单文件历史保留</span>
                <input type="number" min="1" v-model.number="settings.journal.retainPerPath" style="width:120px;min-width:0" /><span class="unit">份</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">修改历史保留时间</span>
                <input type="number" min="1" v-model.number="settings.journal.ttlDays" style="width:120px;min-width:0" /><span class="unit">天</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">插件闲置关闭时间</span>
                <input type="number" min="10" v-model.number="settings.plugin.idleKillSec" style="width:120px;min-width:0" /><span class="unit">秒</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">插件内存上限</span>
                <input type="number" min="64" v-model.number="settings.plugin.maxHeapMB" style="width:120px;min-width:0" /><span class="unit">MB</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">单次工具执行超时</span>
                <input type="number" min="5" v-model.number="settings.tool.deadlineSec" style="width:120px;min-width:0" /><span class="unit">秒</span>
              </div>
              <div class="sg-row">
                <span class="rlabel">监听地址<span class="hint">由启动参数决定</span></span>
                <span class="mono dim">{{ settings.bind }}:{{ settings.port }}</span>
              </div>
            </div>
          </section>

          <!-- ============ 敏感规则 ============ -->
          <section v-if="settings" id="sec-rules" class="settings-section">
            <h3 class="sec-title">敏感操作规则</h3>
            <div class="sec-sub">在「敏感操作确认」模式下，命中以下规则的操作需要你确认</div>
            <div class="sec-actions">
              <button class="btn sm sec" @click="addRule"><Icon name="plus" size="sm" />添加规则</button>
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
                    <td class="c"><i class="sq" :class="{ f: r.enabled }" @click="r.enabled = !r.enabled"></i></td>
                    <td><button class="lnk danger" @click="delRule(i)">删除</button></td>
                  </tr>
                  <tr v-if="!settings.sensitiveRules?.length" class="empty-row"><td colspan="5">暂无敏感规则</td></tr>
                </tbody>
              </table>
            </div>
            <div class="dim" style="font-size:13px">修改规则后，请点击上方「保存设置」统一生效。</div>
          </section>

          <!-- ============ 设备管理 ============ -->
          <section id="sec-devices" class="settings-section">
            <h3 class="sec-title">设备管理</h3>
            <div class="sec-sub">已授权的浏览器设备，撤销后将立即断开连接</div>
            <div class="sec-actions">
              <button class="btn sm sec" @click="copyLink"><Icon name="link" size="sm" />复制新设备登录链接</button>
              <button class="btn sm danger" :class="{ armed: revokeAllArm }" @click="revokeAll">{{ revokeAllArm ? '确认撤销全部设备？' : '全部撤销' }}</button>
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
          <section id="sec-plugins" class="settings-section">
            <h3 class="sec-title">工具插件</h3>
            <div class="sec-sub">独立运行的扩展工具进程</div>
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
          </section>
        </div>
      </div>
    </div>
  </section>
</template>