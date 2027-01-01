<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted } from 'vue'
import { BUILTIN_TOOL_NAMES, DEFAULT_SYSTEM_PROMPT, BUILTIN_PROFILES } from '@aganto/schema'
import { copyTextSafe } from '../clipboard'
import { store, toast } from '../store'
import { api } from '../api'
import {
  fmtDate, PERMISSION_OPTIONS, MESSAGE_MODE_OPTIONS, THINKING_OPTIONS, PASSBACK_OPTIONS,
  REVIEW_MODE_OPTIONS, RULE_KIND_OPTIONS, TOOL_HINTS, TOOL_GROUPS, API_STYLE_OPTIONS,
  sortDevicesForDisplay,
} from '../utils'
import {
  parseKeyValueLines, formatKeyValueLines, parseJsonObject, formatJsonObject, normTiers, serializeTiers, tierErrors,
  normModelRows, serializeModelRows, modelRowErrors, normLevelsMap, LEVEL_KEYS, applyAssistedPatch,
  type TierRow, type ModelFormRow, type LevelKey, type AssistedModelPatch,
} from '../providerForm'
import { listModelOptions, modelSelectionKey, parseModelSelectionKey } from '../modelOptions'
import { fontPrefs, type FontTarget } from '../fontPrefs'
import { inputPrefs, setSendKey, type SendKeyMode } from '../inputPrefs'
import ProviderModelsEditor from '../components/settings/ProviderModelsEditor.vue'
import AssistedConfigPage from '../components/settings/AssistedConfigPage.vue'
import RulesAssistedPage from '../components/settings/RulesAssistedPage.vue'
import FontSettingsPage from '../components/settings/FontSettingsPage.vue'
import { pluginToolNames, splitArgs, formatArgs, parseEnvText, formatEnvText, withoutPlugin } from '../pluginForm'
import { applyRulesAssisted, type AssistedRule } from '../rulesAssisted'
import { mcpToolNames } from '../mcpForm'
import { colorScheme, applyScheme, fontScale, applyFontScale, type ColorScheme, type FontScale } from '../theme'
import Icon from '../components/Icon.vue'
import Dialog from '../components/ui/Dialog.vue'
import ConfirmDialog from '../components/ui/ConfirmDialog.vue'
import Switch from '../components/ui/Switch.vue'
import SegmentedControl from '../components/ui/SegmentedControl.vue'
import StatusDot from '../components/ui/StatusDot.vue'

const emit = defineEmits<{ close: [] }>()

const SEND_KEY_OPTIONS: Array<{ value: SendKeyMode; label: string }> = [
  { value: 'mod-enter', label: 'Shift/Ctrl+Enter 发送' },
  { value: 'enter', label: 'Enter 发送' },
]

const SECTIONS = [
  { id: 'general', label: '通用', icon: 'sliders' },
  { id: 'providers', label: '模型服务', icon: 'cpu' },
  { id: 'profiles', label: '工作模式', icon: 'layers' },
  { id: 'approval', label: '审批与安全', icon: 'shield-check' },
  { id: 'rules', label: '敏感规则', icon: 'alert-triangle' },
  { id: 'devices', label: '设备管理', icon: 'monitor' },
  { id: 'plugins', label: '插件', icon: 'box' },
  { id: 'mcp', label: 'MCP 服务', icon: 'globe' },
] as const
type SectionId = typeof SECTIONS[number]['id']

const active = ref<SectionId>((SECTIONS.some(s => s.id === store.settingsTab) ? store.settingsTab : 'general') as SectionId)
if (!store.settingsTab) store.settingsTab = ''
const loaded = ref(false)
const busy = ref('')

interface PRow {
  id: string; baseURL: string; apiKey: string; model: string; models: ModelFormRow[]
  thinking: string; thinkingLevels: Record<LevelKey, string>
  reasoningPassback: string; supportsTools: boolean; vision: boolean
  cacheUsageFields: string; apiStyle: string
  contextWindow: any; defaultMaxTokens: any
  ignored: string
  headers: string; query: string
  extraBody: string; thinkingOn: string; thinkingOff: string; maxTokensParam: string
  tiers: TierRow[]
  _new: boolean; _open: boolean; _probe: { ok: boolean; report: string } | null
  /** 服务端回传的掩码（****xxxx），仅用于占位显示，不作为输入值绑回 */
  _keyMask: string
  /** 用户是否真的改过密钥；没改过就保持原样提交（服务端按掩码回填） */
  _keyDirty: boolean
}
interface ProfRow {
  id: string; name: string; systemPrompt: string; tools: string[]
  injectAgentsMd: boolean
  _new: boolean
}

function normProf(p: any): ProfRow {
  return {
    id: String(p.id ?? ''), name: String(p.name ?? ''), systemPrompt: String(p.systemPrompt ?? ''),
    tools: [...(p.tools || [])], injectAgentsMd: p.injectAgentsMd !== false, _new: false,
  }
}

// ---------- 二级界面（辅助配置 / 规则辅助配置 / 字体设置） ----------
type Subpage = '' | 'assisted' | 'rules-assisted' | 'fonts'
const subpage = ref<Subpage>('')
const assistedProviderId = ref('')
const fontInitialTarget = ref<FontTarget>('ui')

function openAssisted(providerId = '') {
  assistedProviderId.value = providerId || providers.value[0]?.id || ''
  subpage.value = 'assisted'
}
function openRulesAssisted() { subpage.value = 'rules-assisted' }
function openFonts(t: FontTarget) {
  fontInitialTarget.value = t
  subpage.value = 'fonts'
}
function closeSubpage() { subpage.value = '' }
function onRootKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && subpage.value && !e.defaultPrevented) {
    e.preventDefault()
    e.stopPropagation()
    closeSubpage()
  }
}
watch(active, () => { if (subpage.value) subpage.value = '' })

function fontSummary(t: FontTarget): string {
  const pref = fontPrefs.value[t]
  if (pref.mode !== 'custom' || !pref.families.length) return '默认字体'
  const first = pref.families[0]
  return pref.families.length > 1 ? `${first} 等 ${pref.families.length} 个` : first
}

const providers = ref<PRow[]>([])
const profiles = ref<ProfRow[]>([])
const settings = ref<any>(null)
const devices = ref<any[]>([])
const plugins = ref<any[]>([])
const selProfile = ref('')
const linkUrl = ref('')

// 插件分区不参与 dirty：上传/删除/重载均即时生效
const snap = reactive({ providers: '', profiles: '', settings: '' })
const confirmClose = ref(false)
const confirmRevokeAll = ref(false)

// ---------- 规范化与序列化（不含 _ui 字段） ----------
function normProvider(p: any): PRow {
  const key = String(p.apiKey ?? '')
  return {
    id: p.id ?? '', baseURL: p.baseURL ?? '', apiKey: key, model: p.model ?? '', models: normModelRows(p),
    thinking: p.thinking ?? 'off', thinkingLevels: normLevelsMap(p.thinkingLevels), reasoningPassback: p.reasoningPassback ?? 'always',
    supportsTools: p.supportsTools ?? true, vision: p.vision ?? false, cacheUsageFields: 'default',
    apiStyle: p.apiStyle ?? 'chat',
    contextWindow: p.contextWindow ?? '', defaultMaxTokens: p.defaultMaxTokens ?? '',
    ignored: [...(p.ignoredParams || [])].join(', '),
    headers: formatKeyValueLines(p.headers && typeof p.headers === 'object' ? p.headers : {}),
    query: formatKeyValueLines(p.query && typeof p.query === 'object' ? p.query : {}),
    extraBody: formatJsonObject(p.extraBody), thinkingOn: formatJsonObject(p.thinkingOn), thinkingOff: formatJsonObject(p.thinkingOff),
    maxTokensParam: p.maxTokensParam ?? '',
    tiers: normTiers(p.tiers),
    _new: false, _open: false, _probe: null,
    _keyMask: /^\*\*\*\*/.test(key) ? key : (key ? `****${key.slice(-4)}` : ''),
    _keyDirty: !/^\*\*\*\*/.test(key),
  }
}
function serializeLevels(levels: Record<LevelKey, string>): Record<string, Record<string, any>> | undefined {
  const out: Record<string, Record<string, any>> = {}
  for (const k of LEVEL_KEYS) {
    const txt = (levels?.[k] ?? '').trim()
    if (!txt) continue
    const r = parseJsonObject(txt)
    if (r.ok && r.value) out[k] = r.value
  }
  return Object.keys(out).length ? out : undefined
}

function serializeProvider(p: PRow) {
  const headers = parseKeyValueLines(p.headers).value
  const query = parseKeyValueLines(p.query).value
  const models = serializeModelRows(p.models).filter(m => m.model)
  const thinkingLevels = serializeLevels(p.thinkingLevels)
  return {
    id: p.id.trim(), baseURL: p.baseURL.trim(),
    // 未改动密钥时原样回传掩码（服务端据此保留旧 key）；改动了才提交明文
    apiKey: p._keyDirty ? p.apiKey : p._keyMask,
    model: models[0]?.model || p.model.trim(),
    models,
    thinking: p.thinking,
    ...(thinkingLevels ? { thinkingLevels } : {}),
    reasoningPassback: p.reasoningPassback, supportsTools: p.supportsTools, vision: p.vision,
    cacheUsageFields: 'default', apiStyle: p.apiStyle,
    contextWindow: intOr(p.contextWindow, { min: 1 }) ?? undefined,
    defaultMaxTokens: intOr(p.defaultMaxTokens, { min: 1 }) ?? undefined,
    ignoredParams: p.ignored.split(',').map(s => s.trim()).filter(Boolean),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(Object.keys(query).length ? { query } : {}),
    ...(parseJsonObject(p.extraBody).ok && Object.keys(parseJsonObject(p.extraBody).value || {}).length ? { extraBody: parseJsonObject(p.extraBody).value } : {}),
    ...(parseJsonObject(p.thinkingOn).ok && Object.keys(parseJsonObject(p.thinkingOn).value || {}).length ? { thinkingOn: parseJsonObject(p.thinkingOn).value } : {}),
    ...(parseJsonObject(p.thinkingOff).ok && Object.keys(parseJsonObject(p.thinkingOff).value || {}).length ? { thinkingOff: parseJsonObject(p.thinkingOff).value } : {}),
    ...(p.maxTokensParam.trim() ? { maxTokensParam: p.maxTokensParam.trim() } : {}),
    ...(p.tiers.length ? { tiers: serializeTiers(p.tiers) } : {}),
  }
}
function forSaveProvider(p: PRow) { return serializeProvider(p) }

/** 输入框数字 → 合法整数（否则返回 null）；避免 NaN / 负数 / 小数被静默保存 */
function intOr(v: any, opts: { min?: number; max?: number } = {}): number | null {
  if (v === '' || v == null) return null
  const n = Number(v)
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null
  if (opts.min != null && n < opts.min) return null
  if (opts.max != null && n > opts.max) return null
  return n
}

function providerErrors(targets: PRow[] = providers.value): string[] {
  const errs: string[] = []
  targets.forEach((p, i) => {
    const tag = `模型服务 #${i + 1}（${p.id || '未命名'}）`
    if (!p.id.trim()) errs.push(`${tag}：服务标识不能为空`)
    if (!p.baseURL.trim()) errs.push(`${tag}：接口地址不能为空`)
    for (const e of modelRowErrors(p.models)) errs.push(`${tag}：${e}`)
    for (const k of LEVEL_KEYS) {
      const txt = (p.thinkingLevels?.[k] ?? '').trim()
      if (!txt) continue
      const r = parseJsonObject(txt)
      if (!r.ok) errs.push(`${tag}：思考档位「${k}」映射 ${r.error}`)
    }
    if (intOr(p.contextWindow, { min: 1 }) === null && p.contextWindow !== '' && p.contextWindow != null) {
      errs.push(`${tag}：上下文窗口必须是正整数`)
    }
    if (intOr(p.defaultMaxTokens, { min: 1 }) === null && p.defaultMaxTokens !== '' && p.defaultMaxTokens != null) {
      errs.push(`${tag}：默认输出上限必须是正整数`)
    }
    const h = parseKeyValueLines(p.headers)
    if (h.errors.length) errs.push(`${tag}：自定义请求头 ${h.errors[0]}`)
    const q = parseKeyValueLines(p.query)
    if (q.errors.length) errs.push(`${tag}：自定义 query ${q.errors[0]}`)
    for (const [label, text] of [['额外请求体', p.extraBody], ['思考开启字段', p.thinkingOn], ['思考关闭字段', p.thinkingOff]] as const) {
      const r = parseJsonObject(text)
      if (!r.ok) errs.push(`${tag}：${label} ${r.error}`)
    }
    for (const e of tierErrors(p.tiers)) errs.push(`${tag}：${e}`)
  })
  return errs
}

/** 保存前校验：返回人类可读的问题列表（空 = 可保存） */
function validateAll(): string[] {
  const errs = providerErrors()
  const ids = new Set<string>()
  profiles.value.forEach((p, i) => {
    const tag = `工作模式 #${i + 1}（${p.id || '未命名'}）`
    if (!p.id.trim()) errs.push(`${tag}：模式标识不能为空`)
    if (ids.has(p.id)) errs.push(`${tag}：模式标识重复`)
    ids.add(p.id)
    if (!p.name.trim()) errs.push(`${tag}：显示名称不能为空`)
  })
  if (settings.value) {
    const num = (v: any) => (v === '' || v == null ? null : Number(v))
    const check = (label: string, v: any, min: number, integer = true) => {
      const n = num(v)
      if (n == null || !Number.isFinite(n) || n < min) { errs.push(`${label}需为不小于 ${min} 的数字`); return }
      if (integer && !Number.isInteger(n)) errs.push(`${label}需为整数`)
    }
    check('授权记忆有效期', settings.value.approvalMemory?.ttlSec, 0)
    check('授权记忆最大次数', settings.value.approvalMemory?.maxUses, 1)
    check('子代理最大层级', settings.value.subagent?.maxDepth, 1)
    check('子代理并发上限', settings.value.subagent?.maxActive, 1)
    check('单文件历史保留', settings.value.journal?.retainPerPath, 1)
    check('修改历史保留时间', settings.value.journal?.ttlDays, 1)
    check('插件闲置关闭时间', settings.value.plugin?.idleKillSec, 10)
    check('插件内存上限', settings.value.plugin?.maxHeapMB, 64)
    check('单次工具执行超时', settings.value.tool?.deadlineSec, 5)
    const mcpIds = new Set<string>()
    ;(settings.value.mcpServers || []).forEach((m: any, i: number) => {
      const tag = `MCP 服务 #${i + 1}（${m.id || '未命名'}）`
      if (!String(m.id ?? '').trim()) errs.push(`${tag}：服务标识不能为空`)
      else if (mcpIds.has(m.id)) errs.push(`${tag}：服务标识重复`)
      mcpIds.add(m.id)
      if (m.transport === 'http' && !String(m.url ?? '').trim()) errs.push(`${tag}：HTTP 服务需要填写 URL`)
      if (m.transport !== 'http' && !String(m.command ?? '').trim()) errs.push(`${tag}：stdio 服务需要填写启动命令`)
      if (m.timeoutSec !== '' && m.timeoutSec != null && (!Number.isFinite(Number(m.timeoutSec)) || Number(m.timeoutSec) <= 0)) errs.push(`${tag}：超时必须为正数`)
    })
  }
  return errs
}

function serializeProfiles() {
  return JSON.stringify(profiles.value.map(p => ({
    id: p.id, name: p.name, systemPrompt: p.systemPrompt, tools: p.tools,
    injectAgentsMd: p.injectAgentsMd !== false,
  })))
}
function serializeProviders() { return JSON.stringify(providers.value.map(serializeProvider)) }
function serializeSettings() { return JSON.stringify(settings.value) }

function ensureSettingsShape(s: any): any {
  if (!s) return s
  s.messaging = { defaultMode: 'queue', ...(s.messaging || {}) }
  s.recovery = { autoResume: false, ...(s.recovery || {}) }
  s.permission = { mode: 'managed', ...(s.permission || {}) }
  s.approval = { ...(s.approval || {}), timeoutSec: 0, onTimeout: 'wait', reviewerProviderId: s.approval?.reviewerProviderId ?? '' }
  s.approvalMemory = { ttlSec: 1800, maxUses: 20, ...(s.approvalMemory || {}) }
  s.subagent = { maxDepth: 1, maxActive: 8, providerId: '', model: '', ...(s.subagent || {}) }
  s.journal = { retainPerPath: 20, ttlDays: 7, ...(s.journal || {}) }
  s.plugin = { idleKillSec: 300, maxHeapMB: 512, ...(s.plugin || {}) }
  s.tool = { deadlineSec: 120, ...(s.tool || {}) }
  s.sensitiveRules = Array.isArray(s.sensitiveRules) ? s.sensitiveRules : []
  s.planRegionBlacklist = Array.isArray(s.planRegionBlacklist) ? s.planRegionBlacklist : []
  s.mcpServers = Array.isArray(s.mcpServers) ? s.mcpServers : []
  for (const m of s.mcpServers) {
    m.transport = m.transport === 'http' ? 'http' : 'stdio'
    m.args = Array.isArray(m.args) ? m.args : []
    m.env = m.env && typeof m.env === 'object' ? m.env : {}
    m.headers = m.headers && typeof m.headers === 'object' ? m.headers : {}
    if (m.enabled === undefined) m.enabled = true
    if (m.timeoutSec == null) m.timeoutSec = 30
    if (typeof m.description !== 'string') m.description = ''
  }
  return s
}

function onPlanRegionChange(e: Event) {
  if (!settings.value) return
  const v = String((e.target as HTMLTextAreaElement)?.value ?? '')
  settings.value.planRegionBlacklist = v.split('\n').map(s => s.trim()).filter(Boolean)
}

function takeSnapSlice(part: 'providers' | 'profiles' | 'settings') {
  if (part === 'providers') snap.providers = serializeProviders()
  else if (part === 'profiles') snap.profiles = serializeProfiles()
  else snap.settings = serializeSettings()
}
function takeSnap() {
  takeSnapSlice('providers'); takeSnapSlice('profiles'); takeSnapSlice('settings')
}

const providersDirty = computed(() => loaded.value && serializeProviders() !== snap.providers)
const profilesDirty = computed(() => loaded.value && serializeProfiles() !== snap.profiles)
const settingsDirty = computed(() => loaded.value && serializeSettings() !== snap.settings)
const dirty = computed(() => providersDirty.value || profilesDirty.value || settingsDirty.value)
const saving = computed(() => busy.value === 'save')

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
    selProviderIdx.value = Math.min(selProviderIdx.value, Math.max(0, providers.value.length - 1))
    profiles.value = (pf.profiles || []).map(normProf)
    settings.value = st.settings ? ensureSettingsShape(JSON.parse(JSON.stringify(st.settings))) : null
    devices.value = dv.devices || []
    plugins.value = pl.plugins || []
    if (!selProfile.value || !profiles.value.some(p => p.id === selProfile.value)) selProfile.value = profiles.value[0]?.id || ''
    loaded.value = true
    takeSnap()
  } catch (e: any) { toast('加载设置失败：' + e.message, true) }
  finally { busy.value = '' }
}
onMounted(load)

function requestClose() {
  if (saving.value) return
  if (dirty.value) confirmClose.value = true
  else emit('close')
}

async function saveProvidersInner() {
  const prev = providers.value.map(p => ({ id: p.id, models: p.models.map(m => !!m._open) }))
  const list = providers.value.map(forSaveProvider)
  const r = await api.putProviders(list)
  const saved = r.providers || list
  providers.value = saved.map((p: any, i: number) => {
    const row = normProvider(p)
    const old = prev[i]?.id === row.id ? prev[i] : prev.find(x => x.id === row.id)
    if (old) row.models.forEach((m, mi) => { m._open = !!old.models[mi] })
    return row
  })
  if (selProviderIdx.value >= providers.value.length) selProviderIdx.value = Math.max(0, providers.value.length - 1)
  store.providers = saved
  takeSnapSlice('providers')
}
async function saveProfilesInner() {
  const body = JSON.parse(serializeProfiles())
  const r = await api.putProfiles(body)
  store.profiles = r.profiles || body
  profiles.value = (r.profiles || body).map(normProf)
  if (!store.profiles.some(p => p.id === store.profileId)) {
    store.profileId = store.profiles[0]?.id || ''
    try { localStorage.setItem('aganto.profileId', store.profileId) } catch { /* ignore */ }
  }
  takeSnapSlice('profiles')
}
async function saveSettingsInner() {
  const r = await api.putSettings(settings.value)
  store.settings = r.settings || settings.value
  settings.value = ensureSettingsShape(r.settings ? JSON.parse(JSON.stringify(r.settings)) : settings.value)
  store.reviewMode = settings.value.approval?.reviewMode === 'model' ? 'model' : 'rule'
  takeSnapSlice('settings')
}
async function saveAll() {
  if (!dirty.value || saving.value) return
  const errs = validateAll()
  if (errs.length) {
    toast(errs[0] + (errs.length > 1 ? ` 等 ${errs.length} 处` : ''), true)
    return
  }
  busy.value = 'save'
  let ok = true
  try {
    if (providersDirty.value) await saveProvidersInner().catch(e => { ok = false; toast('模型服务保存失败：' + e.message, true) })
    if (profilesDirty.value) await saveProfilesInner().catch(e => { ok = false; toast('工作模式保存失败：' + e.message, true) })
    if (settingsDirty.value) await saveSettingsInner().catch(e => { ok = false; toast('设置保存失败：' + e.message, true) })
    if (ok) toast('已保存')
  } finally { busy.value = '' }
}

const selProviderIdx = ref(0)
const curProvider = computed(() => providers.value[selProviderIdx.value] || null)

// ---------- 模型服务 ----------
function addProvider() {
  providers.value.push({ ...normProvider({ id: 'provider-' + (providers.value.length + 1), model: '' }), _new: true, _open: true })
  selProviderIdx.value = providers.value.length - 1
}
function addTier(p: PRow) { p.tiers.push({ name: '', model: '', thinking: '', maxTokens: '' }) }
function delProvider(i: number) {
  providers.value.splice(i, 1)
  if (selProviderIdx.value > i) selProviderIdx.value--
  if (selProviderIdx.value >= providers.value.length) selProviderIdx.value = Math.max(0, providers.value.length - 1)
}

async function onAssistedApply(payload: { providerId: string; patches: Record<string, AssistedModelPatch>; autoSave: boolean }) {
  const pIdx = providers.value.findIndex(x => x.id === payload.providerId)
  const p = pIdx >= 0 ? providers.value[pIdx] : null
  if (!p) { toast('模型服务不存在', true); return }
  selProviderIdx.value = pIdx
  let updated = 0
  for (const [modelName, patch] of Object.entries(payload.patches)) {
    const row = p.models.find(r => r.model.trim() === modelName)
    if (row) { applyAssistedPatch(row, patch); updated++ }
  }
  if (!updated) { toast('没有可更新的模型', true); return }
  if (!payload.autoSave) {
    active.value = 'providers'
    subpage.value = ''
    toast(`已应用 ${updated} 个模型`)
    return
  }
  const errs = providerErrors([p])
  if (errs.length) { toast(errs[0], true); return }
  busy.value = 'save'
  try {
    await saveProvidersInner()
    subpage.value = ''
    active.value = 'providers'
    selProviderIdx.value = Math.min(pIdx, Math.max(0, providers.value.length - 1))
    toast('已保存')
  } catch (e: any) {
    toast('保存失败：' + e.message, true)
  } finally { busy.value = '' }
}
function onKeyInput(p: PRow, e: Event) {
  p.apiKey = (e.target as HTMLInputElement).value
  p._keyDirty = true
}
async function probe(row: PRow) {
  row._probe = { ok: true, report: '测试中…' }
  try {
    const r = await api.probeProvider(forSaveProvider(row))
    row._probe = { ok: !!r.ok, report: r.report || (r.ok ? '连接正常' : '连接失败') }
  } catch (e: any) { row._probe = { ok: false, report: e.message } }
}

// ---------- 工作模式 ----------
const curProfile = computed(() => profiles.value.find(p => p.id === selProfile.value) || null)
const pluginToolChips = computed(() => pluginToolNames(plugins.value))
const mcpToolChips = computed(() => mcpToolNames(store.mcp || []))
function addMcpServer() {
  if (!settings.value) return
  settings.value.mcpServers.push({
    id: 'mcp-' + (settings.value.mcpServers.length + 1), transport: 'stdio', command: '', args: [], env: {}, cwd: '',
    url: '', headers: {}, enabled: true, timeoutSec: 30, description: '',
  })
}
function delMcpServer(i: number) { settings.value.mcpServers.splice(i, 1) }
function setMcpArgs(m: any, e: Event) { m.args = splitArgs((e.target as HTMLTextAreaElement).value) }
function setMcpEnv(m: any, e: Event) { m.env = parseEnvText((e.target as HTMLTextAreaElement).value).env }
function setMcpHeaders(m: any, e: Event) { m.headers = parseKeyValueLines((e.target as HTMLTextAreaElement).value).value }
function addProfile() {
  const id = 'profile-' + (profiles.value.length + 1)
  profiles.value.push({
    id, name: '新模式', systemPrompt: DEFAULT_SYSTEM_PROMPT, tools: [...BUILTIN_TOOL_NAMES],
    injectAgentsMd: true, _new: true,
  })
  selProfile.value = id
}
function delProfile(i: number) {
  const id = profiles.value[i].id
  const usedBySession = (store.allSessions || []).some((s: any) => s.profileId === id)
  if (usedBySession) { toast(`工作模式「${id}」仍被现有会话引用，不能删除`, true); return }
  profiles.value.splice(i, 1)
  if (selProfile.value === id) selProfile.value = profiles.value[0]?.id ?? ''
}
function toggleTool(p: ProfRow, t: string) {
  const i = p.tools.indexOf(t)
  if (i >= 0) p.tools.splice(i, 1); else p.tools.push(t)
}
function resetProfileDefaults(p: ProfRow) {
  const builtin = BUILTIN_PROFILES.find(b => b.id === p.id)
  if (builtin) {
    p.systemPrompt = builtin.systemPrompt
    if (p.id === 'executor') {
      p.tools = [...builtin.tools]
      p.injectAgentsMd = builtin.injectAgentsMd
    }
  } else {
    p.systemPrompt = DEFAULT_SYSTEM_PROMPT
  }
}
async function restoreBuiltinProfiles() {
  if (profilesDirty.value) { toast('请先保存当前工作模式修改，或撤销后再恢复内置模式', true); return }
  try {
    const r = await api.ensureBuiltinProfiles()
    const list = r.profiles || []
    store.profiles = list
    profiles.value = list.map(normProf)
    if (!profiles.value.some(p => p.id === selProfile.value)) selProfile.value = profiles.value[0]?.id || ''
    takeSnapSlice('profiles')
    toast('已补全内置工作模式')
  } catch (e: any) { toast('恢复内置模式失败：' + e.message, true) }
}

// ---------- 规则 ----------
function addRule() {
  if (!settings.value) return
  settings.value.sensitiveRules.push({ id: 'rule-' + Date.now().toString(36), kind: 'path-glob', pattern: '', enabled: true })
}
function delRule(i: number) { settings.value.sensitiveRules.splice(i, 1) }
function ruleHint(kind: string): string { return RULE_KIND_OPTIONS.find(r => r.id === kind)?.hint || '' }

async function onRulesAssistedApply(payload: { rules: AssistedRule[]; autoSave: boolean }) {
  if (!settings.value) { toast('设置尚未加载', true); return }
  if (!applyRulesAssisted(settings.value, payload.rules)) { toast('应用失败', true); return }
  if (!payload.autoSave) {
    subpage.value = ''
    active.value = 'rules'
    toast(`已应用 ${payload.rules.length} 条规则`)
    return
  }
  busy.value = 'save'
  try {
    await saveSettingsInner()
    subpage.value = ''
    active.value = 'rules'
    toast('已保存')
  } catch (e: any) {
    toast('保存失败：' + e.message, true)
  } finally { busy.value = '' }
}

// ---------- 设备 ----------
async function revokeDevice(id: string) {
  try { await api.revokeDevice(id); devices.value = devices.value.filter(d => d.id !== id); toast('已撤销该设备') }
  catch (e: any) { toast('撤销失败：' + e.message, true) }
}
const sortedDevices = computed(() => sortDevicesForDisplay(devices.value))
async function revokeOthers() {
  confirmRevokeAll.value = false
  try {
    const r = await api.revokeAllDevices()
    devices.value = Array.isArray(r?.devices) ? r.devices : devices.value.filter(d => d.isCurrent)
    toast('已撤销其他设备')
  } catch (e: any) { toast('撤销失败：' + e.message, true) }
}
async function copyLink() {
  try {
    const r = await api.link()
    linkUrl.value = r.url || ''
    try { await copyTextSafe(r.url); toast('登录链接已复制') }
    catch { toast('已生成链接，请手动复制') }
  } catch (e: any) { toast('获取链接失败：' + e.message, true) }
}

// ---------- 插件（上传 / 删除 / 重载均即时生效，不参与 dirty） ----------
const pluginFileInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
function pickPluginFile() { if (!uploading.value) pluginFileInput.value?.click() }
async function onPluginFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || uploading.value) return
  uploading.value = true
  try {
    const r = await api.uploadPlugin(file)
    if (Array.isArray(r?.plugins)) { plugins.value = r.plugins; store.plugins = r.plugins }
    else await refreshPlugins()
    toast('插件已上传')
  } catch (err: any) { toast('上传插件失败：' + err.message, true) }
  finally { uploading.value = false }
}
async function removePlugin(id: string) {
  try {
    await api.putPlugins(withoutPlugin(plugins.value, id))
    await refreshPlugins()
    toast('已删除插件「' + id + '」')
  } catch (e: any) { toast('删除插件失败：' + e.message, true) }
}
async function reloadPlugin(id: string) {
  try {
    await api.reloadPlugin(id)
    toast('插件「' + id + '」已重新加载')
    await refreshPlugins()
  } catch (e: any) { toast('重新加载失败：' + e.message, true) }
}
async function refreshPlugins() {
  const pl = await api.plugins().catch(() => null)
  if (pl?.plugins) {
    plugins.value = pl.plugins
    store.plugins = pl.plugins
  }
}
function pluginStatus(p: any): string { return p.status ?? p.state ?? 'unknown' }
function pluginDot(p: any): string {
  const s = pluginStatus(p)
  return s === 'running' ? 'ok' : s === 'crashed' ? 'error' : 'warn'
}
function pluginStatusLabel(s: string): string {
  return ({ running: '运行中', stopped: '未运行', crashed: '异常退出', starting: '启动中', idle: '空闲' } as Record<string, string>)[s] || s
}
function pluginRestarts(p: any): number { return p.restarts ?? p.restartCount ?? 0 }

const allModelOptions = computed(() => listModelOptions(providers.value.map(p => ({
  id: p.id, model: p.model, models: serializeModelRows(p.models).filter(m => m.model),
}))))
const subagentModelKey = computed<string>({
  get: () => {
    const sub = settings.value?.subagent
    if (sub?.providerId && sub?.model) return modelSelectionKey(sub.providerId, sub.model)
    return ''
  },
  set: (v: string) => {
    if (!settings.value?.subagent) return
    if (!v) { settings.value.subagent.providerId = ''; settings.value.subagent.model = ''; return }
    const sel = parseModelSelectionKey(v)
    if (sel) { settings.value.subagent.providerId = sel.providerId; settings.value.subagent.model = sel.model }
  },
})

const subagentOptionsWithMissing = computed(() => {
  const opts = allModelOptions.value
  const key = subagentModelKey.value
  if (key && !opts.some(o => o.key === key)) {
    const sub = settings.value?.subagent
    if (sub?.providerId && sub?.model) return [...opts, { key, providerId: sub.providerId, model: sub.model, label: sub.model, providerName: sub.providerId }]
  }
  return opts
})

const THEME_OPTS = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
  { value: 'system', label: '跟随系统', icon: 'monitor' },
]
const FONT_OPTS = [
  { value: 'small', label: '紧凑' },
  { value: 'medium', label: '标准' },
  { value: 'large', label: '大号' },
]
</script>

<template>
  <Dialog
    headless
    width="min(960px, calc(100vw - 32px))"
    height="min(700px, calc(100dvh - 48px))"
    class="sd-dialog"
    :close-on-esc="!confirmClose && !confirmRevokeAll && !subpage"
    :close-on-overlay="false"
    aria-label="设置"
    @close="requestClose"
  >
    <div class="sd" @keydown="onRootKeydown">
      <nav class="settings-tabs" role="tablist" aria-label="设置分区">
        <header class="st-head"><h2 class="st-title">设置</h2></header>
        <div class="st-list">
          <button
            v-for="s in SECTIONS" :key="s.id" type="button" role="tab"
            class="st-tab" :class="{ on: active === s.id }" :aria-selected="active === s.id"
            @click="active = s.id"
          >
            <Icon :name="s.icon" size="md" /><span>{{ s.label }}</span>
          </button>
        </div>
      </nav>

      <section class="settings-region">
        <header class="region-header">
          <template v-if="subpage">
            <button class="sub-back-btn" type="button" title="返回设置" data-testid="subpage-back" @click="closeSubpage">
              <Icon name="arrow-left" size="sm" /><span>返回</span>
            </button>
            <span class="region-crumb">{{ subpage === 'fonts' ? '字体设置' : '辅助配置' }}</span>
          </template>
          <button class="icon-btn region-close" type="button" title="关闭设置" @click="requestClose"><Icon name="close" size="md" /></button>
        </header>

        <div v-if="!loaded" class="empty-state" style="margin-top:60px"><Icon name="settings" />加载中…</div>

        <div v-else-if="!subpage" class="body">
          <div class="panel">
            <!-- ============ 通用 ============ -->
            <section v-if="active === 'general'" class="panel-root">
              <div class="sec">
                <h3 class="sec-title">外观</h3>
                <div class="settings-group">
                  <div class="sg-row">
                    <span class="rlabel">主题</span>
                    <SegmentedControl :model-value="colorScheme" :options="THEME_OPTS" size="sm" @update:model-value="v => applyScheme(v as ColorScheme)" />
                  </div>
                  <div class="sg-row">
                    <span class="rlabel">界面字号</span>
                    <SegmentedControl :model-value="fontScale" :options="FONT_OPTS" size="sm" @update:model-value="v => applyFontScale(v as FontScale)" />
                  </div>
                  <button type="button" class="sg-row font-open-row" data-testid="open-ui-font-settings" @click="openFonts('ui')">
                    <span class="rlabel">界面与正文字体</span>
                    <span class="row-ctl font-row-val"><span class="font-sum">{{ fontSummary('ui') }}</span><Icon name="chevron-right" size="sm" /></span>
                  </button>
                  <button type="button" class="sg-row font-open-row" data-testid="open-mono-font-settings" @click="openFonts('mono')">
                    <span class="rlabel">代码与等宽字体</span>
                    <span class="row-ctl font-row-val"><span class="font-sum">{{ fontSummary('mono') }}</span><Icon name="chevron-right" size="sm" /></span>
                  </button>
                </div>
              </div>

              <div class="sec">
                <h3 class="sec-title">输入</h3>
                <div class="settings-group">
                  <div class="sg-row">
                    <span class="rlabel">发送快捷键</span>
                    <SegmentedControl
                      :model-value="inputPrefs.sendKey"
                      :options="SEND_KEY_OPTIONS"
                      size="sm"
                      @update:model-value="v => setSendKey(v as SendKeyMode)"
                    />
                  </div>
                  <div class="sg-row">
                    <span class="dim">仅作用于当前设备键盘；手机/触屏端输入法回车始终换行，仅点击发送按钮才发送。菜单打开时电脑端回车确定当前项、Esc 关闭菜单。</span>
                  </div>
                </div>
              </div>

              <div v-if="settings" class="sec">
                <h3 class="sec-title">消息</h3>
                <div class="settings-group">
                  <div class="sg-row">
                    <span class="rlabel">运行中发送</span>
                    <SegmentedControl
                      :model-value="settings.messaging.defaultMode"
                      :options="MESSAGE_MODE_OPTIONS.map(o => ({ value: o.id, label: o.short }))"
                      size="sm"
                      @update:model-value="v => settings.messaging.defaultMode = v"
                    />
                  </div>
                  <div class="sg-row">
                    <span class="rlabel">重启后续跑</span>
                    <Switch v-model="settings.recovery.autoResume" label="重启后续跑" />
                  </div>
                </div>
              </div>

              <div v-if="settings" class="sec" data-testid="subagent-settings-section">
                <h3 class="sec-title">子代理</h3>
                <div class="settings-group">
                  <div class="sg-row">
                    <span class="rlabel">模型</span>
                    <select v-model="subagentModelKey" class="ctl-select" data-testid="subagent-model-select">
                      <option value="">跟随会话模型</option>
                      <option v-for="o in subagentOptionsWithMissing" :key="o.key" :value="o.key">{{ o.model }}（{{ o.providerId }}）</option>
                    </select>
                  </div>
                  <div class="sg-row"><span class="rlabel">最大层级</span><span class="row-ctl"><input type="number" min="1" v-model.number="settings.subagent.maxDepth" class="ctl-num" /><span class="dim unit">层</span></span></div>
                  <div class="sg-row"><span class="rlabel">并发上限</span><span class="row-ctl"><input type="number" min="1" v-model.number="settings.subagent.maxActive" class="ctl-num" /><span class="dim unit">个</span></span></div>
                </div>
              </div>
            </section>

            <!-- ============ 模型服务 ============ -->
            <section v-else-if="active === 'providers'" class="panel-root">
              <div class="panel-head">
                <div class="panel-title">模型服务</div>
                <div class="row-ctl">
                  <button class="btn sm outline" type="button" data-testid="open-assisted-top" @click="openAssisted(curProvider?.id || '')"><Icon name="sparkles" size="sm" />辅助配置</button>
                  <button class="btn sm sec" type="button" @click="addProvider"><Icon name="plus" size="sm" />添加服务</button>
                </div>
              </div>

              <div v-if="providers.length" class="prov-tabs" role="tablist" aria-label="提供商">
                <button
                  v-for="(p, i) in providers" :key="i" type="button" role="tab" class="prov-tab"
                  :class="{ on: selProviderIdx === i }" :aria-selected="selProviderIdx === i"
                  :data-provider-tab="p.id" @click="selProviderIdx = i"
                >
                  <span class="prov-tab-name">{{ p.id || '未命名服务' }}</span>
                  <span class="prov-tab-count">{{ p.models.filter(m => m.model.trim()).length }}</span>
                </button>
              </div>

              <div v-if="!providers.length" class="empty-state">暂无模型服务</div>

              <div v-else-if="curProvider" class="prov-list">
                <div class="settings-group prov-group" :key="selProviderIdx">
                  <div class="prov-head">
                    <span class="prov-title">{{ curProvider.id || '未命名服务' }}</span>
                    <span v-if="curProvider._probe && curProvider._probe.report !== '测试中…'" class="tag" :class="curProvider._probe.ok ? 'ok' : 'err'">
                      {{ curProvider._probe.ok ? '连接正常' : '连接异常' }}
                    </span>
                    <span class="sp"></span>
                    <button class="lnk muted" type="button" @click="probe(curProvider)">测试</button>
                    <button class="icon-btn xs danger" type="button" title="删除服务" @click="delProvider(selProviderIdx)"><Icon name="trash" size="sm" /></button>
                  </div>

                  <div v-if="curProvider._probe && !curProvider._probe.ok && curProvider._probe.report !== '测试中…'" class="probe-box">
                    <StatusDot status="error" size="sm" />
                    <span>{{ curProvider._probe.report.split('\n').filter(Boolean).slice(0, 2).join(' ') }}</span>
                  </div>

                  <div class="prov-edit">
                    <div class="field-grid">
                      <div class="field">
                        <label>服务标识</label>
                        <input type="text" v-model="curProvider.id" :readonly="!curProvider._new" :title="curProvider._new ? '唯一标识' : '保存后不可修改'" placeholder="例如 deepseek" />
                      </div>
                      <div class="field">
                        <label>API 密钥</label>
                        <input type="password" :value="curProvider._keyDirty ? curProvider.apiKey : ''" :placeholder="curProvider._keyMask || 'sk-…'" autocomplete="new-password" @input="onKeyInput(curProvider, $event)" />
                      </div>
                      <div class="field span2"><label>接口地址</label><input type="text" v-model="curProvider.baseURL" placeholder="https://api.example.com/v1" /></div>
                    </div>

                    <ProviderModelsEditor
                      :key="selProviderIdx" :p="curProvider" :to-payload="forSaveProvider"
                      @open-assisted="openAssisted(curProvider.id)"
                    />

                    <details class="adv">
                      <summary>高级设置</summary>
                      <div class="adv-grid field-grid">
                        <div class="field"><label>默认思考档位</label>
                          <select v-model="curProvider.thinking"><option v-for="o in THINKING_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                        </div>
                        <div class="field"><label>思考回传</label>
                          <select v-model="curProvider.reasoningPassback"><option v-for="o in PASSBACK_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                        </div>
                        <div class="field"><label>接口格式</label>
                          <select v-model="curProvider.apiStyle"><option v-for="o in API_STYLE_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                        </div>
                        <div class="field"><label>忽略参数</label><input type="text" v-model="curProvider.ignored" placeholder="temperature, top_p" /></div>
                        <div class="field"><label>上下文窗口</label><input type="number" min="0" v-model="curProvider.contextWindow" placeholder="128000" /></div>
                        <div class="field"><label>默认输出上限</label><input type="number" min="0" v-model="curProvider.defaultMaxTokens" placeholder="8192" /></div>
                        <div class="field span2"><label>请求头</label><textarea v-model="curProvider.headers" rows="2" class="kv-ta mono" placeholder="Key: value"></textarea></div>
                        <div class="field span2"><label>URL 参数</label><textarea v-model="curProvider.query" rows="2" class="kv-ta mono" placeholder="api-version: 2024-06-01"></textarea></div>
                        <div class="field"><label>上限字段名</label><input type="text" v-model="curProvider.maxTokensParam" class="mono" placeholder="max_tokens" /></div>
                        <div class="field"><label>能力</label>
                          <div class="chk-row">
                            <label class="chk"><input type="checkbox" v-model="curProvider.supportsTools" /><span>工具</span></label>
                            <label class="chk"><input type="checkbox" v-model="curProvider.vision" /><span>图片</span></label>
                          </div>
                        </div>
                        <div class="field span2"><label>额外请求体</label><textarea v-model="curProvider.extraBody" rows="2" class="kv-ta mono" placeholder='{"top_p": 0.9}'></textarea></div>
                        <div class="field span2">
                          <label>思考映射</label>
                          <div class="p-levels">
                            <div v-for="k in LEVEL_KEYS" :key="k" class="p-level-row">
                              <span class="p-level-name mono">{{ k }}</span>
                              <input type="text" v-model="curProvider.thinkingLevels[k]" class="mono" :placeholder="k === 'off' ? '{&quot;thinking&quot;:{&quot;type&quot;:&quot;disabled&quot;}}' : '{&quot;reasoning_effort&quot;:&quot;' + k + '&quot;}'" />
                            </div>
                          </div>
                        </div>
                        <div class="field span2"><label>兼容开启字段</label><textarea v-model="curProvider.thinkingOn" rows="2" class="kv-ta mono" placeholder='{"reasoning_effort": "high"}'></textarea></div>
                        <div class="field span2"><label>兼容关闭字段</label><textarea v-model="curProvider.thinkingOff" rows="2" class="kv-ta mono" placeholder='{"enable_thinking": false}'></textarea></div>
                        <div class="field span2">
                          <label class="sp-between"><span>自定义档位</span><button class="lnk" type="button" @click="addTier(curProvider)">添加</button></label>
                          <div v-for="(t, ti) in curProvider.tiers" :key="ti" class="tier-row">
                            <input type="text" v-model="t.name" placeholder="档位名" />
                            <input type="text" v-model="t.model" class="mono" placeholder="模型名" />
                            <select v-model="t.thinking"><option value="">沿用默认</option><option v-for="o in THINKING_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option></select>
                            <input type="number" min="1" v-model="t.maxTokens" placeholder="Token" />
                            <button class="icon-btn xs danger" type="button" title="删除档位" @click="curProvider.tiers.splice(ti, 1)"><Icon name="trash" size="sm" /></button>
                          </div>
                        </div>
                      </div>
                    </details>
                  </div>
                </div>
              </div>
            </section>

            <!-- ============ 工作模式 ============ -->
            <section v-else-if="active === 'profiles'" class="panel-root">
              <div class="panel-head">
                <div class="panel-title">工作模式</div>
                <button class="btn sm outline" type="button" @click="restoreBuiltinProfiles">恢复内置</button>
              </div>
              <div class="profile-layout">
                <div class="profile-list">
                  <button class="btn sm outline new-prof-btn" type="button" @click="addProfile"><Icon name="plus" size="sm" />新建模式</button>
                  <button v-for="(p, i) in profiles" :key="p.id + i" type="button" class="profile-item" :class="{ on: p.id === selProfile }" @click="selProfile = p.id">
                    <span class="pi-main"><span class="pi-name">{{ p.name || p.id }}</span></span>
                    <span class="icon-btn xs danger pi-del" title="删除模式" @click.stop="delProfile(i)"><Icon name="trash" size="sm" /></span>
                  </button>
                </div>

                <div v-if="curProfile" class="profile-editor">
                  <div class="settings-group prof-card">
                    <div class="field-grid">
                      <div class="field"><label>显示名称</label><input type="text" v-model="curProfile.name" /></div>
                      <div class="field"><label>模式标识</label><input type="text" v-model="curProfile.id" :readonly="!curProfile._new" /></div>
                    </div>

                    <div class="field">
                      <label class="sp-between">系统提示词<button class="lnk muted" type="button" @click="resetProfileDefaults(curProfile)">恢复默认</button></label>
                      <textarea v-model="curProfile.systemPrompt" rows="6" class="prompt-ta"></textarea>
                    </div>

                    <div class="sg-row prof-agents-md">
                      <span class="rlabel">注入 AGENTS.md</span>
                      <Switch v-model="curProfile.injectAgentsMd" label="注入 AGENTS.md" />
                    </div>

                    <div class="field">
                      <label class="sp-between">
                        <span>工具（{{ curProfile.tools.filter(t => t !== '*').length }}）</span>
                        <span class="tool-links"><button class="lnk" type="button" @click="curProfile.tools = [...BUILTIN_TOOL_NAMES]">全选</button><button class="lnk muted" type="button" @click="curProfile.tools = []">清空</button></span>
                      </label>
                      <div class="tool-groups">
                        <div v-for="g in TOOL_GROUPS" :key="g.label" class="tool-group">
                          <div class="tg-label">{{ g.label }}</div>
                          <div class="tool-chip-grid">
                            <button
                              v-for="t in g.tools" :key="t" type="button" class="tool-chip"
                              :class="{ on: curProfile.tools.includes(t) }" :title="TOOL_HINTS[t] || t"
                              @click="toggleTool(curProfile, t)"
                            >{{ t }}</button>
                          </div>
                        </div>
                        <div v-if="pluginToolChips.length || mcpToolChips.length" class="tool-group">
                          <div class="tg-label">插件 / MCP</div>
                          <div class="tool-chip-grid">
                            <button type="button" class="tool-chip" :class="{ on: curProfile.tools.includes('*') }" title="全部扩展工具" @click="toggleTool(curProfile, '*')">* 全部</button>
                            <button
                              v-for="t in pluginToolChips" :key="t" type="button" class="tool-chip"
                              :class="{ on: curProfile.tools.includes('*') || curProfile.tools.includes(t) }" :title="'插件工具 ' + t"
                              @click="toggleTool(curProfile, t)"
                            >{{ t }}</button>
                            <button
                              v-for="t in mcpToolChips" :key="t" type="button" class="tool-chip"
                              :class="{ on: curProfile.tools.includes('*') || curProfile.tools.includes(t) }" :title="'MCP 工具 ' + t"
                              @click="toggleTool(curProfile, t)"
                            >{{ t }}</button>
                          </div>
                        </div>
                      </div>
                    </div>

                  </div>
                </div>
                <div v-else class="empty-state" style="flex:1">选择工作模式</div>
              </div>
            </section>

            <!-- ============ 审批与安全 ============ -->
            <section v-else-if="active === 'approval' && settings" class="panel-root">
              <div class="sec">
                <h3 class="sec-title">审批</h3>
                <div class="settings-group">
                  <div class="sg-row">
                    <span class="rlabel">新项目默认权限</span>
                    <select v-model="settings.permission.mode" class="ctl-select">
                      <option v-for="p in PERMISSION_OPTIONS" :key="p.id" :value="p.id">{{ p.label }}</option>
                    </select>
                  </div>
                  <div class="sg-row">
                    <span class="rlabel">审核方式</span>
                    <SegmentedControl
                      :model-value="settings.approval.reviewMode"
                      :options="REVIEW_MODE_OPTIONS.map(o => ({ value: o.value, label: o.label }))"
                      size="sm"
                      @update:model-value="v => settings.approval.reviewMode = v"
                    />
                  </div>
                  <div class="sg-row">
                    <span class="rlabel">辅助审核模型</span>
                    <select v-model="settings.approval.reviewerProviderId" class="ctl-select">
                      <option value="">不启用</option>
                      <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.id }}（{{ p.model }}）</option>
                    </select>
                  </div>
                </div>
              </div>

              <div class="sec">
                <h3 class="sec-title">授权记忆</h3>
                <div class="settings-group">
                  <div class="sg-row">
                    <span class="rlabel">有效期</span>
                    <span class="row-ctl"><input type="number" min="0" v-model.number="settings.approvalMemory.ttlSec" class="ctl-num" /><span class="dim unit">秒</span></span>
                  </div>
                  <div class="sg-row">
                    <span class="rlabel">最大次数</span>
                    <span class="row-ctl"><input type="number" min="1" v-model.number="settings.approvalMemory.maxUses" class="ctl-num" /><span class="dim unit">次</span></span>
                  </div>
                </div>
              </div>

              <div class="sec">
                <h3 class="sec-title">计划模式保护路径</h3>
                <div class="settings-group" style="padding: 8px 12px">
                  <p class="meta-line" style="margin-bottom: 6px">计划模式下 Bash 均在只读沙箱执行、不限制网络。每行填写一个秘密文件/目录路径或 glob（支持绝对路径、~/ 与相对工作区路径），命中后挂起等你批准；批准后也仅在只读沙箱运行。留空则不额外拦截（默认不注入规则）。</p>
                  <textarea
                    :value="(settings.planRegionBlacklist || []).join('\n')"
                    rows="4"
                    class="kv-ta mono"
                    data-testid="plan-region-blacklist-input"
                    placeholder="例如：/home/me/.ssh&#10;~/.config/my-app/token.json"
                    @change="onPlanRegionChange"
                  ></textarea>
                </div>
              </div>

              <details class="adv adv-block">
                <summary>高级限制</summary>
                <div class="settings-group adv-group">
                  <div class="sg-row"><span class="rlabel">单文件历史保留</span><span class="row-ctl"><input type="number" min="1" v-model.number="settings.journal.retainPerPath" class="ctl-num" /><span class="dim unit">份</span></span></div>
                  <div class="sg-row"><span class="rlabel">修改历史保留</span><span class="row-ctl"><input type="number" min="1" v-model.number="settings.journal.ttlDays" class="ctl-num" /><span class="dim unit">天</span></span></div>
                  <div class="sg-row"><span class="rlabel">插件闲置关闭</span><span class="row-ctl"><input type="number" min="10" v-model.number="settings.plugin.idleKillSec" class="ctl-num" /><span class="dim unit">秒</span></span></div>
                  <div class="sg-row"><span class="rlabel">插件内存上限</span><span class="row-ctl"><input type="number" min="64" v-model.number="settings.plugin.maxHeapMB" class="ctl-num" /><span class="dim unit">MB</span></span></div>
                  <div class="sg-row"><span class="rlabel">工具超时</span><span class="row-ctl"><input type="number" min="5" v-model.number="settings.tool.deadlineSec" class="ctl-num" /><span class="dim unit">秒</span></span></div>
                </div>
              </details>

              <p class="meta-line bind-line"><span class="mono">{{ store.runtime?.bind || settings.bind }}:{{ store.runtime?.port || settings.port }}</span></p>
            </section>

            <!-- ============ 敏感规则 ============ -->
            <section v-else-if="active === 'rules' && settings" class="panel-root">
              <div class="panel-head">
                <div class="panel-title">敏感规则</div>
                <div class="row-ctl">
                  <button class="btn sm outline" type="button" data-testid="open-rules-assisted" @click="openRulesAssisted"><Icon name="sparkles" size="sm" />辅助配置</button>
                  <button class="btn sm sec add-rule-btn" type="button" @click="addRule"><Icon name="plus" size="sm" />添加规则</button>
                </div>
              </div>
              <div class="settings-group">
                <div v-for="(r, i) in settings.sensitiveRules" :key="r.id || i" class="rule-row">
                  <select v-model="r.kind" class="rule-kind" :title="ruleHint(r.kind)">
                    <option v-for="o in RULE_KIND_OPTIONS" :key="o.id" :value="o.id">{{ o.label }}</option>
                  </select>
                  <input type="text" class="rule-pat mono" v-model="r.pattern" :disabled="r.kind !== 'path-glob'" :placeholder="r.kind === 'path-glob' ? '**/.ssh/**' : ''" />
                  <Switch v-model="r.enabled" label="启用规则" />
                  <button class="icon-btn xs danger" type="button" title="删除规则" @click="delRule(Number(i))"><Icon name="trash" size="sm" /></button>
                </div>
                <div v-if="!settings.sensitiveRules.length" class="empty-state">暂无敏感规则</div>
              </div>
            </section>

            <!-- ============ 设备管理 ============ -->
            <section v-else-if="active === 'devices'" class="panel-root">
              <div class="panel-head">
                <div class="panel-title">设备管理</div>
                <div class="row-ctl">
                  <button class="btn sm sec login-link-btn" type="button" @click="copyLink"><Icon name="link" size="sm" />登录链接</button>
                  <button class="btn sm danger revoke-others-btn" type="button" :disabled="!devices.some(d => !d.isCurrent)" @click="confirmRevokeAll = true">撤销其他设备</button>
                </div>
              </div>
              <div v-if="linkUrl" class="field link-field">
                <label>登录链接</label>
                <input type="text" readonly :value="linkUrl" class="mono" @click="(e: any) => e.target.select()" />
              </div>
              <div class="settings-group">
                <div v-for="d in sortedDevices" :key="d.id" class="sg-row">
                  <span class="rlabel">{{ d.label || d.id }}<span class="hint mono"> · {{ fmtDate(d.createdAt) }}</span></span>
                  <span v-if="d.isCurrent" class="cur-device">当前设备</span>
                  <button v-else class="btn xs danger" type="button" @click="revokeDevice(d.id)">撤销</button>
                </div>
                <div v-if="!devices.length" class="empty-state">暂无设备</div>
              </div>
            </section>

            <!-- ============ 插件 ============ -->
            <section v-else-if="active === 'plugins'" class="panel-root">
              <div class="panel-head">
                <div class="panel-title">插件</div>
                <div class="row-ctl">
                  <button class="btn sm sec refresh-plugins-btn" type="button" @click="refreshPlugins"><Icon name="refresh" size="sm" />刷新</button>
                  <button class="btn pri upload-plugin-btn" type="button" :disabled="uploading" data-testid="upload-plugin-btn" @click="pickPluginFile">
                    <Icon name="arrow-up" size="sm" />{{ uploading ? '上传中' : '上传插件' }}
                  </button>
                </div>
              </div>
              <input ref="pluginFileInput" type="file" accept=".ts,.js" class="plugin-file-input" data-testid="plugin-file-input" @change="onPluginFile" />
              <div class="settings-group">
                <div v-for="p in plugins" :key="p.id" class="plugin-card">
                  <div class="sg-row pl-head">
                    <span class="pl-label">
                      <StatusDot :status="pluginDot(p)" size="sm" />
                      <span class="mono pl-id">{{ p.id }}</span>
                      <span class="pl-status">{{ pluginStatusLabel(pluginStatus(p)) }}</span>
                      <span class="pl-restarts">重启 {{ pluginRestarts(p) }}</span>
                    </span>
                    <span class="row-ctl">
                      <button class="btn xs sec" type="button" @click="reloadPlugin(p.id)">重载</button>
                      <button class="icon-btn xs danger" type="button" title="删除插件" @click="removePlugin(p.id)"><Icon name="trash" size="sm" /></button>
                    </span>
                  </div>
                </div>
                <div v-if="!plugins.length" class="empty-state">暂无插件</div>
              </div>
            </section>

            <!-- ============ MCP 服务 ============ -->
            <section v-else-if="active === 'mcp' && settings" class="panel-root">
              <div class="panel-head">
                <div class="panel-title">MCP 服务</div>
                <button class="btn sm sec" type="button" @click="addMcpServer"><Icon name="plus" size="sm" />添加服务</button>
              </div>
              <div class="settings-group">
                <div v-for="(m, i) in settings.mcpServers" :key="i" class="plugin-card">
                  <div class="sg-row pl-head">
                    <span class="pl-label"><span class="mono pl-id">{{ m.id || '未命名服务' }}</span><span class="pl-status">{{ m.transport === 'http' ? 'HTTP' : 'stdio' }}</span></span>
                    <span class="row-ctl">
                      <label class="chk"><input type="checkbox" v-model="m.enabled" /><span>启用</span></label>
                      <button class="icon-btn xs danger" type="button" title="删除服务" @click="delMcpServer(Number(i))"><Icon name="trash" size="sm" /></button>
                    </span>
                  </div>
                  <div class="plugin-edit field-grid">
                    <div class="field"><label>服务标识</label><input type="text" v-model="m.id" placeholder="fs" /></div>
                    <div class="field"><label>传输方式</label>
                      <select v-model="m.transport"><option value="stdio">stdio</option><option value="http">streamable HTTP</option></select>
                    </div>
                    <template v-if="m.transport !== 'http'">
                      <div class="field"><label>启动命令</label><input type="text" v-model="m.command" class="mono" placeholder="npx / bun / 绝对路径" /></div>
                      <div class="field"><label>工作目录</label><input type="text" v-model="m.cwd" class="mono" placeholder="可选" /></div>
                      <div class="field span2"><label>参数</label><textarea rows="2" class="kv-ta mono" placeholder="每行一个参数" :value="formatArgs(m.args)" @change="setMcpArgs(m, $event)"></textarea></div>
                      <div class="field span2"><label>环境变量</label><textarea rows="2" class="kv-ta mono" :value="formatEnvText(m.env)" @change="setMcpEnv(m, $event)" placeholder="KEY=VALUE"></textarea></div>
                    </template>
                    <template v-else>
                      <div class="field span2"><label>URL</label><input type="text" v-model="m.url" class="mono" placeholder="https://example.com/mcp" /></div>
                      <div class="field span2"><label>请求头</label><textarea rows="2" class="kv-ta mono" :value="formatKeyValueLines(m.headers)" @change="setMcpHeaders(m, $event)" placeholder="Key: value"></textarea></div>
                    </template>
                    <div class="field"><label>超时（秒）</label><input type="number" min="1" v-model.number="m.timeoutSec" /></div>
                    <div class="field span2">
                      <label>补充描述</label>
                      <textarea v-model="m.description" rows="2" class="kv-ta" data-testid="mcp-description-input" placeholder="补充描述 MCP 服务"></textarea>
                    </div>
                  </div>
                </div>
                <div v-if="!settings.mcpServers.length" class="empty-state">暂无 MCP 服务</div>
              </div>
              <p v-if="store.mcp.length" class="meta-line bind-line"><span v-for="s in store.mcp" :key="s.id" class="mono mcp-stat">{{ s.id }}={{ s.status }}</span></p>
            </section>
          </div>
        </div>

        <div v-else class="body sub-body">
          <div class="sub-panel" :class="{ 'is-assisted': subpage === 'assisted' || subpage === 'rules-assisted' }">
            <AssistedConfigPage
              v-if="subpage === 'assisted'" :providers="providers" :initial-provider-id="assistedProviderId"
              @back="closeSubpage" @apply="onAssistedApply"
            />
            <RulesAssistedPage
              v-else-if="subpage === 'rules-assisted'" :rules="settings?.sensitiveRules || []"
              @back="closeSubpage" @apply="onRulesAssistedApply"
            />
            <FontSettingsPage v-else-if="subpage === 'fonts'" :key="fontInitialTarget" :initial-target="fontInitialTarget" @back="closeSubpage" />
          </div>
        </div>

        <div v-if="loaded && (dirty || (active === 'providers' && !subpage))" class="save-bar">
          <template v-if="dirty"><span class="sb-dot"></span><span class="sb-text">未保存</span></template>
          <span class="sp"></span>
          <button class="btn sm sec" type="button" :disabled="saving" @click="requestClose">取消</button>
          <button class="btn sm pri" type="button" :disabled="saving || !dirty" @click="saveAll">{{ saving ? '保存中' : '保存' }}</button>
        </div>
      </section>
    </div>
  </Dialog>

  <ConfirmDialog
    v-if="confirmClose"
    title="放弃未保存的修改？"
    confirm-text="放弃"
    cancel-text="继续编辑"
    danger
    @cancel="confirmClose = false"
    @confirm="confirmClose = false; emit('close')"
  />
  <ConfirmDialog
    v-if="confirmRevokeAll"
    title="撤销其他已授权设备？"
    confirm-text="撤销其他设备"
    cancel-text="取消"
    danger
    @cancel="confirmRevokeAll = false"
    @confirm="revokeOthers"
  />
</template>

<style scoped>
.sd-dialog { background: var(--color-bg); }
.sd {
  display: grid; grid-template-columns: 184px minmax(0, 1fr);
  height: 100%; min-height: 0; background: var(--color-bg);
}
.sd :is(input, textarea, [contenteditable='true']) { user-select: text; }

.settings-tabs {
  display: flex; flex-direction: column; width: 184px;
  padding: 0 var(--space-2) var(--space-2);
  border-right: var(--p-hairline) solid var(--color-line); overflow-y: auto;
}
.st-head { display: flex; align-items: center; height: 52px; padding-inline: var(--space-3); flex: none; }
.st-title { font-size: var(--text-lg); font-weight: var(--weight-medium); line-height: var(--leading-tight); color: var(--color-text); }
.st-list { display: flex; flex-direction: column; gap: 2px; }
.st-tab {
  display: flex; align-items: center; gap: var(--space-2); text-align: left;
  padding: 8px 10px; border: none; border-radius: var(--radius-md);
  background: transparent; color: var(--color-text-muted);
  font-size: var(--text-sm); font-weight: var(--weight-ui-strong); cursor: pointer;
  transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out);
}
.st-tab:hover { background: var(--color-hover); color: var(--color-text-strong); }
.st-tab.on { background: var(--color-hover); color: var(--color-text); }

.settings-region { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.region-header { flex: none; display: flex; align-items: center; height: 46px; padding: 0 var(--space-4) 0 var(--space-5); }
.region-close { margin-left: auto; flex: none; }
.sub-back-btn {
  display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; flex: none;
  border: none; border-radius: var(--radius-md); background: transparent;
  color: var(--color-text-muted); font-size: var(--text-xs); white-space: nowrap; cursor: pointer;
}
.sub-back-btn:hover { background: var(--color-hover); color: var(--color-text); }
.region-crumb { margin-left: 6px; font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); white-space: nowrap; }
.sd :deep(.sg-row) { min-height: 42px; padding: 8px 14px; }
.sd .sec { padding: 12px 0; }
.sd .sec-title { margin-bottom: 8px; font-size: var(--text-sm); }
.font-open-row { width: 100%; border: none; background: transparent; text-align: left; cursor: pointer; border-radius: 0; }
.font-open-row:hover { background: var(--color-hover); }
.font-row-val { display: inline-flex; align-items: center; gap: 6px; color: var(--color-text-muted); max-width: 60%; }
.font-sum { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-xs); }
.p-levels { display: flex; flex-direction: column; gap: 5px; }
.p-level-row { display: flex; align-items: center; gap: 8px; }
.p-level-name { width: 52px; flex: none; font-size: var(--text-xs); color: var(--color-text-muted); }
.p-level-row input { flex: 1; min-width: 0; height: 30px; font-size: var(--text-xs); }
.body { flex: 1; min-height: 0; overflow-y: auto; padding: 0 24px 20px; }
.panel { max-width: 680px; width: 100%; margin: 0 auto; }
.sub-body { padding-top: 2px; }
.sub-panel { width: 100%; max-width: 600px; margin: 0 auto; }
.sub-panel.is-assisted { max-width: 520px; }
.panel-root .sec:first-child { padding-top: 0; }

/* 头部框加高并让按钮完整落在框内、垂直居中 */
.panel-head {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-3);
  min-height: 52px; padding: 10px 0; margin-bottom: 12px; box-sizing: border-box;
}
.panel-head .row-ctl { display: inline-flex; align-items: center; align-self: center; flex: none; gap: var(--space-2); }
.panel-head .btn {
  height: 32px; min-height: 32px; box-sizing: border-box; padding: 0 14px;
  flex: none; align-items: center; justify-content: center; white-space: nowrap;
}
.panel-head .btn.add-rule-btn, .panel-head .btn.login-link-btn { min-width: 100px; }
.panel-head .btn.refresh-plugins-btn { min-width: 76px; }
.cur-device { font-size: var(--text-xs); color: var(--color-text-muted); white-space: nowrap; }
.panel-title { font-size: var(--text-base); font-weight: var(--weight-medium); color: var(--color-text); flex: none; white-space: nowrap; }

.chg-ok { color: var(--color-text-muted); }
.unit { font-size: var(--text-xs); }
.ctl-select { width: 216px; max-width: 100%; height: 30px; font-size: var(--text-xs); }
.ctl-num { width: 96px; height: 30px; font-size: var(--text-xs); text-align: right; }
.chk-row { display: flex; align-items: center; gap: var(--space-3); min-height: 30px; }

.prov-tabs { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.prov-tab {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; max-width: 220px; padding: 0 10px;
  border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-full);
  background: transparent; color: var(--color-text-muted); cursor: pointer;
}
.prov-tab:hover { background: var(--color-hover); color: var(--color-text); }
.prov-tab.on { background: var(--color-accent-soft); border-color: var(--color-accent-bd); color: var(--color-accent); }
.prov-tab-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-xs); font-weight: var(--weight-medium); }
.prov-tab-count { font-size: var(--text-2xs); color: var(--color-text-faint); font-variant-numeric: tabular-nums; }
.prov-list { display: flex; flex-direction: column; }
.prov-head { display: flex; align-items: center; gap: var(--space-2); padding: 9px 14px; }
.prov-title { font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--color-text); }
.prov-edit {
  border-top: var(--p-hairline) solid var(--color-line);
  padding: 12px 14px 14px;
  display: flex; flex-direction: column; gap: 14px;
  background: var(--color-surface);
}
.probe-box {
  display: flex; align-items: flex-start; gap: var(--space-2);
  margin: 0 var(--space-4) var(--space-3); padding: 8px 10px;
  background: var(--color-fill-1); border-radius: var(--radius-md);
  font-size: var(--text-xs); color: var(--color-text-muted); white-space: pre-wrap; overflow-wrap: anywhere;
}
.probe-box :deep(.kw-dot) { margin-top: 5px; }
.preset-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.preset-label { color: var(--color-text-faint); font-size: var(--text-xs); margin-right: 4px; }
.preset-chip {
  height: 24px; padding: 0 10px; border: var(--p-hairline) solid var(--color-line);
  border-radius: var(--radius-full); background: transparent; color: var(--color-text-muted);
  font-size: var(--text-xs); cursor: pointer;
  transition: background var(--duration-fast), color var(--duration-fast);
}
.preset-chip:hover { background: var(--color-hover); color: var(--color-text); }
.preset-chip.on { background: var(--color-accent-soft); color: var(--color-accent); border-color: var(--color-accent-bd); }
.adv-grid { margin-top: var(--space-2); }
.kv-ta { width: 100%; resize: vertical; font-size: var(--text-xs); line-height: 1.5; }
.tier-row { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.tier-row input { min-width: 0; flex: 1; height: 30px; font-size: var(--text-xs); }
.tier-row select { height: 30px; font-size: var(--text-xs); flex: none; width: 118px; }
.tier-row input[type='number'] { flex: none; width: 100px; }
.plugin-card { border-top: var(--p-hairline) solid var(--color-line); }
.plugin-card:first-child { border-top: none; }
.pl-head { border-top: none; }
.plugin-edit { padding: 0 var(--space-4) var(--space-4); }

/* 工作模式 */
.profile-layout { display: flex; gap: var(--space-4); align-items: flex-start; }
.profile-list { flex: none; width: 172px; display: flex; flex-direction: column; gap: 2px; }
.new-prof-btn { width: 100%; margin-bottom: var(--space-2); }
.profile-item {
  display: flex; align-items: center; gap: var(--space-1); padding: 6px var(--space-2);
  border: none; border-radius: var(--radius-md); cursor: pointer; background: transparent; text-align: left;
}
.profile-item:hover { background: var(--color-hover); }
.profile-item.on { background: var(--color-selected); }
.pi-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.pi-name { font-size: var(--text-sm); color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pi-sub { color: var(--color-text-faint); font-size: var(--text-2xs); }
.pi-del { display: none; }
.profile-item:hover .pi-del, .profile-item.on .pi-del { display: inline-flex; }
.profile-editor { flex: 1; min-width: 0; }
.prof-card { padding: var(--space-4); gap: var(--space-4); }
.sp-between { width: 100%; justify-content: space-between; }
.prompt-ta { font-family: var(--font-mono); font-size: var(--text-xs); line-height: 1.6; }
.prof-agents-md { padding: 4px 0; border-radius: var(--radius-md); }
.prof-agents-md :deep(.ui-switch) { flex: none; }
.prof-agents-md .hint { display: block; margin-top: 2px; }
.tool-links { display: inline-flex; gap: var(--space-3); }
.tool-groups { display: flex; flex-direction: column; gap: var(--space-2); }
.tool-group { display: flex; flex-direction: column; gap: 4px; }
.tg-label { font-size: var(--text-2xs); color: var(--color-text-faint); }
.tool-chip-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 6px; }
.tool-chip {
  height: 28px; padding: 0 8px; border: var(--p-hairline) solid var(--color-line); border-radius: var(--radius-sm);
  background: transparent; color: var(--color-text-muted); font-family: var(--font-mono); font-size: var(--text-xs);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; text-align: center;
  transition: background var(--duration-fast), color var(--duration-fast), border-color var(--duration-fast);
}
.tool-chip:hover { background: var(--color-hover); color: var(--color-text); }
.tool-chip.on { background: var(--color-accent-soft); border-color: var(--color-accent-bd); color: var(--color-accent); }

.adv-block { margin-top: var(--space-2); }
.adv-group { margin-top: var(--space-2); }
.bind-line { margin-top: var(--space-4); }

/* 规则 / 设备 / 插件 */
.rule-row { display: flex; align-items: center; gap: var(--space-2); padding: 10px var(--space-3); border-top: var(--p-hairline) solid var(--color-line); }
.rule-row:first-child { border-top: none; }
.rule-kind { width: 160px; flex: none; height: 32px; font-size: var(--text-xs); }
.rule-pat { flex: 1; min-width: 80px; height: 32px; font-size: var(--text-xs); }
.link-field { margin-bottom: var(--space-3); }

.sd .pl-head { align-items: center; min-height: 48px; padding: 10px 14px; }
.sd .pl-head .row-ctl { align-items: center; align-self: center; }
.pl-label { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); min-width: 0; flex-wrap: wrap; }
.pl-id { color: var(--color-text); }
.pl-status { color: var(--color-text-muted); font-size: var(--text-xs); }
.pl-restarts { color: var(--color-text-faint); font-size: var(--text-2xs); }
.plugin-file-input { display: none; }
.upload-plugin-btn { height: 32px; min-width: 104px; padding: 0 14px; }

.save-bar {
  flex: none; display: flex; align-items: center; gap: var(--space-2);
  height: 52px; padding: 0 var(--space-5); border-top: var(--p-hairline) solid var(--color-line);
  background: var(--color-bg); animation: fade-in var(--duration-base) var(--ease-out);
}
.sb-dot { width: 6px; height: 6px; border-radius: var(--radius-full); background: var(--color-accent); }
.sb-text { font-size: var(--text-xs); color: var(--color-text-muted); }

@media (max-width: 760px) {
  .sd { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
  .settings-tabs { width: 100%; flex-direction: row; border-right: none; border-bottom: var(--p-hairline) solid var(--color-line); overflow-x: auto; padding: var(--space-2); gap: var(--space-1); }
  .st-head { display: none; }
  .st-list { flex-direction: row; gap: var(--space-1); }
  .st-tab { white-space: nowrap; padding: 6px 10px; }
  .region-header { height: 40px; }
  .body { padding: 0 var(--space-3) var(--space-6); }
  .profile-layout { flex-direction: column; }
  .profile-list { width: 100%; }
  .ctl-select { width: 180px; }
}
</style>
