// 模型列表/编辑器、思考档位、辅助配置、子代理模型、工作模式与字体配置 E2E
// 用法：node scripts/ui-e2e-models-fonts.cjs <tokenURL>（由 scripts/ui-e2e.cjs 统一调度，也可 E2E_ONLY=models 单跑）

const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')
const CHROME_CANDIDATES = [process.env.CHROMIUM_PATH, process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean)
const CHROME_EXE = CHROME_CANDIDATES.find((p) => fs.existsSync(p))
const LAUNCH_OPTS = { args: ['--no-sandbox'], ...(CHROME_EXE ? { executablePath: CHROME_EXE } : {}) }

const URL = process.argv[2]
const SHOTS = process.env.SHOTS_DIR || '/tmp/aganto-shots'
fs.mkdirSync(SHOTS, { recursive: true })

const errors = []
function ok(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (!cond) errors.push(name)
}
async function shot(page, name) {
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

;(async () => {
  const browser = await chromium.launch(LAUNCH_OPTS)
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await context.newPage()
  const consoleErrs = []
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text()) })
  page.on('pageerror', e => consoleErrs.push('PAGEERROR: ' + e.message))

  await page.goto(URL)
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(500)

  // ---------- 1. 输入框外置工作模式、置顶提供商模型菜单与思考档位 ----------
  await page.locator('.btn-new-chat').click()
  await page.waitForTimeout(300)
  const pfLayout = await page.evaluate(() => {
    const bar = document.querySelector('.composer-context-bar')
    const pill = document.querySelector('.profile-pill')
    const card = document.querySelector('.composer-card')
    if (!bar || !pill || !card) return false
    return bar.contains(pill) && !card.contains(pill) && bar.getBoundingClientRect().bottom <= card.getBoundingClientRect().top + 1
  })
  ok('new session profile pill is outside and above composer card', pfLayout)

  await page.click('.model-pill')
  await page.waitForSelector('.model-menu')
  ok('provider selector is first row in model menu', await page.evaluate(() => document.querySelector('.model-menu')?.firstElementChild?.classList.contains('mm-provider-row')))
  ok('model menu offers configured model', await page.locator('.model-menu [data-provider-id="mock"][data-model="mock-model"]').count() === 1)
  ok('model options have no sub-line provider', await page.locator('.model-menu .model-option .mi-sub').count() === 0)

  await page.click('[data-testid="thinking-high"]')
  ok('thinking high selected without closing menu', await page.locator('.model-menu').isVisible() && await page.locator('[data-testid="thinking-high"].on').count() === 1)
  ok('thinking badge shown for non-off level', await page.locator('.model-pill .mp-thinking').count() === 1 && await page.locator('.model-pill').getAttribute('data-thinking') === 'high')
  await shot(page, '44-model-menu-thinking')
  await page.click('[data-testid="thinking-off"]')
  ok('thinking off hides badge', await page.locator('.model-pill .mp-thinking').count() === 0)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)

  // ---------- 2. 设置：模型行内卡片添加/编辑、拉取、批量添加、本地保存与取消还原 ----------
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForSelector('.sd', { timeout: 5000 })
  await page.locator('.st-tab', { hasText: '模型服务' }).click()
  await page.waitForTimeout(200)
  ok('provider tabs shown at top and editor open without extra click', await page.locator('.prov-tabs .prov-tab').count() >= 1 && await page.locator('.prov-edit').isVisible())
  ok('provider model list starts with 1 single-line row', await page.locator('.pm-row').count() === 1 && await page.locator('.pm-row input').count() === 0)

  await page.click('[data-testid="fetch-models-btn"]')
  await page.waitForSelector('[data-testid="fetch-models-panel"]', { timeout: 8000 })
  const fetchedText = await page.locator('[data-testid="fetch-models-panel"]').textContent()
  ok('auto fetched models from /models endpoint', fetchedText.includes('mock-fast') && fetchedText.includes('mock-think') && fetchedText.includes('mock-model'))
  await shot(page, '40-fetch-models-picker')
  await page.click('[data-testid="add-picked-models"]')
  await page.waitForTimeout(150)
  ok('picked new models appended (3 rows)', await page.locator('.pm-row').count() === 3)

  await page.locator('details.pm-batch > summary').click()
  await page.fill('[data-testid="model-batch-input"]', 'batch-one, batch-two\nbatch-three')
  await page.locator('.pm-batch-row .btn').click()
  await page.waitForTimeout(150)
  ok('batch add adds 3 more models (6 rows)', await page.locator('.pm-row').count() === 6)

  await page.click('[data-testid="add-model-row"]')
  await page.fill('[data-testid="new-model-id"]', 'inline-model')
  await page.fill('[data-testid="new-model-label"]', 'Inline Label')
  await page.fill('[data-testid="new-model-context"]', '64000')
  await page.check('[data-testid="new-model-vision"]')
  await shot(page, '40b-inline-model-card')
  await page.click('[data-testid="confirm-add-model"]')
  await page.waitForTimeout(150)
  ok('inline model card adds model row and closes editor card', await page.locator('.pm-row').count() === 7 && await page.locator('[data-testid="new-model-card"]').count() === 0)

  const fastItem = page.locator('.pm-item').filter({ hasText: 'mock-fast' }).first()
  await fastItem.locator('.pm-expand').click()
  await fastItem.locator('.pm-detail select').first().selectOption('high')
  await fastItem.locator('details.pm-more > summary').click()
  await fastItem.locator('.pm-level-row input').nth(3).fill('{"reasoning_effort":"high","custom_flag":1}')

  await page.locator('.prov-edit details.adv > summary').click()
  await page.locator('.prov-edit .p-level-row input').nth(4).fill('{"reasoning_effort":"max","tier":"max"}')
  await shot(page, '41-provider-models-expanded')

  await page.locator('.save-bar .btn.pri').click()
  await page.waitForFunction(() => document.querySelector('.save-bar .btn.pri')?.disabled, null, { timeout: 8000 })

  const provAfterSave = await page.evaluate(async () => {
    const r = await (await fetch('/api/providers')).json()
    return r.providers.find(p => p.id === 'mock')
  })
  ok('saved provider has 7 models and default model synced', provAfterSave.models?.length === 7 && provAfterSave.model === 'mock-model')
  const savedFast = provAfterSave.models?.find(m => m.model === 'mock-fast')
  ok('saved mock-fast keeps thinking and level mapping', savedFast?.thinking === 'high' && savedFast?.thinkingLevels?.high?.reasoning_effort === 'high' && savedFast?.thinkingLevels?.high?.custom_flag === 1)
  const inlineModel = provAfterSave.models?.find(m => m.model === 'inline-model')
  ok('inline added model persists label/window/vision', inlineModel?.label === 'Inline Label' && inlineModel?.contextWindow === 64000 && inlineModel?.vision === true)
  ok('service thinking max mapping saved', provAfterSave.thinkingLevels?.max?.tier === 'max')

  const firstItem = page.locator('.prov-edit .pm-item').first()
  await firstItem.locator('.pm-expand').click()
  await firstItem.locator('.pm-model-input').fill('discard-me-model')
  await page.waitForFunction(() => !document.querySelector('.save-bar .btn.pri')?.disabled, null, { timeout: 5000 })
  await page.locator('.save-bar .btn.sec').click()
  await page.waitForSelector('.ui-dialog__foot .btn.pri.danger', { timeout: 5000 })
  await page.locator('.ui-dialog__foot .btn.pri.danger').click()
  await page.waitForSelector('.sd', { state: 'detached', timeout: 5000 })
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForSelector('.sd', { timeout: 5000 })
  await page.locator('.st-tab', { hasText: '模型服务' }).click()
  await page.waitForTimeout(200)
  ok('cancel discards unsaved edit without saving to server', (await page.locator('.prov-edit .pm-item .pm-id').first().textContent()).trim() === 'mock-model')

  // ---------- 3. 辅助配置：紧凑宽度、提示词默认折叠、复制、校验与保存 ----------
  await page.click('[data-testid="open-assisted-top"]')
  await page.waitForSelector('[data-testid="assisted-config-page"]')
  const assistedBox = await page.locator('.assisted-page').boundingBox()
  ok('assisted page width is compact', !!assistedBox && assistedBox.width <= 540)
  ok('prompt preview collapsed by default', !(await page.locator('[data-testid="prompt-preview"]').isVisible()))

  await page.locator('.assisted-page .tool-links .lnk', { hasText: '清空' }).click()
  await page.locator('.ac-chip[data-model="mock-fast"]').click()
  await page.locator('.ac-chip[data-model="mock-think"]').click()

  const promptVal = await page.locator('[data-testid="prompt-preview"]').evaluate(el => el.value)
  ok('prompt includes selected model names and no placeholders', promptVal.includes('mock-fast') && promptVal.includes('mock-think') && !promptVal.includes('mock-model') && !promptVal.includes('<') && !promptVal.includes('>'))
  await page.click('[data-testid="copy-prompt-btn"]')
  await page.waitForTimeout(200)
  const clip = await page.evaluate(() => navigator.clipboard.readText())
  ok('copy button writes generated prompt to clipboard', clip === promptVal && clip.length > 100)

  await page.click('[data-testid="toggle-prompt-preview"]')
  ok('prompt preview expands on toggle', await page.locator('[data-testid="prompt-preview"]').isVisible())
  await page.click('[data-testid="toggle-prompt-preview"]')
  ok('prompt preview collapses on second toggle', !(await page.locator('[data-testid="prompt-preview"]').isVisible()))

  await page.fill('[data-testid="assisted-json-input"]', '{"mock-fast": {"temperature": 0.2}, "not-a-model": {"thinking": "high"}}')
  await page.click('[data-testid="validate-assisted-btn"]')
  await page.waitForSelector('[data-testid="assisted-errors"]')
  const errText = await page.locator('[data-testid="assisted-errors"]').textContent()
  ok('validator catches temperature and unknown model', errText.includes('temperature') && errText.includes('not-a-model'))
  await page.click('[data-testid="assisted-apply-save"]')
  await page.waitForTimeout(300)
  ok('invalid config not applied', await page.locator('[data-testid="assisted-config-page"]').count() === 1)

  const aiReply = [
    '```json',
    JSON.stringify({
      'mock-fast': {
        thinking: 'medium',
        thinkingLevels: { medium: { reasoning_effort: 'medium' } },
        contextWindow: 256000,
        defaultMaxTokens: 12000,
        vision: true,
      },
    }, null, 2),
    '```',
  ].join('\n')
  await page.fill('[data-testid="assisted-json-input"]', aiReply)
  await shot(page, '42-assisted-paste')
  await page.click('[data-testid="assisted-apply-save"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="assisted-config-page"]'), null, { timeout: 10000 })
  const provAfterAssist = await page.evaluate(async () => {
    const r = await (await fetch('/api/providers')).json()
    return r.providers.find(p => p.id === 'mock')
  })
  const mf = provAfterAssist.models?.find(m => m.model === 'mock-fast')
  const mt = provAfterAssist.models?.find(m => m.model === 'mock-think')
  ok('assisted valid JSON applied and persisted (merge per level, other models untouched)',
    mf?.thinking === 'medium' && mf?.contextWindow === 256000 && mf?.defaultMaxTokens === 12000 && mf?.vision === true
    && mf?.thinkingLevels?.medium?.reasoning_effort === 'medium' && mf?.thinkingLevels?.high?.reasoning_effort === 'high'
    && mt && mt.contextWindow === undefined)

  // ---------- 4. 子代理模型与工作模式解耦 ----------
  await page.locator('.st-tab', { hasText: '通用' }).click()
  await page.waitForSelector('[data-testid="subagent-model-select"]')
  const subOptVal = await page.locator('[data-testid="subagent-model-select"] option', { hasText: 'mock-fast（mock）' }).getAttribute('value')
  await page.selectOption('[data-testid="subagent-model-select"]', subOptVal)
  await page.locator('.save-bar .btn.pri').click()
  await page.waitForFunction(() => !document.querySelector('.save-bar'), null, { timeout: 8000 })
  const subSettings = await page.evaluate(async () => (await (await fetch('/api/settings')).json()).settings.subagent)
  ok('subagent model saved independently in settings', subSettings.providerId === 'mock' && subSettings.model === 'mock-fast')

  await page.locator('.st-tab', { hasText: '工作模式' }).click()
  await page.waitForSelector('.profile-editor')
  ok('work profile editor has no model select and no temperature input', await page.locator('.profile-editor select').count() === 0 && !(await page.locator('.profile-editor').textContent()).includes('随机性'))
  const promptTa = page.locator('.profile-editor .prompt-ta')
  await promptTa.fill('你是 E2E 自定义工作模式提示词。')
  await page.locator('.save-bar .btn.pri').click()
  await page.waitForFunction(() => !document.querySelector('.save-bar'), null, { timeout: 8000 })
  const profs = await page.evaluate(async () => (await (await fetch('/api/profiles')).json()).profiles)
  const dp = profs.find(p => p.id === 'default')
  ok('work profile saved without model config fields', dp?.systemPrompt.includes('E2E 自定义工作模式') && !dp.providerId && dp?.params?.temperature === undefined)

  // ---------- 5. 字体配置：紧凑卡片、顺序调整、Esc 返回与持久化 ----------
  await page.locator('.st-tab', { hasText: '通用' }).click()
  await page.click('[data-testid="open-ui-font-settings"]')
  await page.waitForSelector('[data-testid="font-settings-page"]')
  const backBox = await page.locator('[data-testid="subpage-back"]').boundingBox()
  ok('subpage back button is single-line compact control', !!backBox && backBox.height <= 32 && backBox.width > 50)
  await shot(page, '43a-font-default')
  await page.click('[data-testid="font-mode-custom"]')
  await page.waitForSelector('[data-testid="font-add-input"]')
  if (await page.locator('[data-testid="clear-fonts"]').count()) await page.click('[data-testid="clear-fonts"]')
  ok('custom mode stays open after clearing all fonts', await page.locator('.font-page .fp-chip').count() === 0 && await page.locator('[data-testid="font-add-input"]').isVisible())

  await page.fill('[data-testid="font-add-input"]', 'ZZ Custom Alpha')
  await page.press('[data-testid="font-add-input"]', 'Enter')
  await page.fill('[data-testid="font-add-input"]', 'ZZ Custom Beta')
  await page.press('[data-testid="font-add-input"]', 'Enter')
  await page.waitForTimeout(100)
  ok('adding fonts switches to custom and renders chips in order', await page.locator('.font-page .fp-chip').count() === 2)
  await page.click('[data-font-move-up="ZZ Custom Beta"]')
  await page.waitForTimeout(100)
  const cssUi1 = await page.evaluate(() => document.documentElement.style.getPropertyValue('--font-ui'))
  const firstFontName = await page.locator('.font-page .fp-chip .fp-name').first().textContent()
  ok('reordering priority updates fallback CSS stack immediately', firstFontName === 'ZZ Custom Beta' && cssUi1.startsWith('"ZZ Custom Beta", "ZZ Custom Alpha"') && cssUi1.endsWith('sans-serif'))
  await shot(page, '43b-font-custom-chips')

  await page.focus('[data-testid="font-add-input"]')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(80)
  ok('first Esc closes combo only, stays in font page', await page.locator('[data-testid="font-settings-page"]').count() === 1 && await page.locator('.fp-menu').count() === 0)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)
  ok('second Esc returns from font subpage without closing settings', await page.locator('[data-testid="font-settings-page"]').count() === 0 && await page.locator('.sd').count() === 1)

  await page.locator('.region-header .icon-btn[title="关闭设置"]').click()
  await page.waitForTimeout(250)
  ok('closing settings after font edit needs no dirty guard', await page.locator('.sd').count() === 0)

  await page.reload()
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(500)
  const cssUiAfterReload = await page.evaluate(() => document.documentElement.style.getPropertyValue('--font-ui'))
  ok('font fallback stack persists across page reload', cssUiAfterReload.startsWith('"ZZ Custom Beta", "ZZ Custom Alpha"'))

  // ---------- 6. 多模型下拉（提供商置顶）、思考档位持久化与真实请求体 ----------
  await page.click('.model-pill')
  await page.waitForSelector('.model-menu')
  await page.selectOption('[data-testid="model-provider-select"]', 'mock')
  ok('composer model menu shows selected provider models one per row', await page.locator('.model-menu [data-model]').count() === 7)
  await page.click('.model-menu [data-provider-id="mock"][data-model="mock-fast"]')
  await page.waitForTimeout(200)
  ok('selected model recorded on model pill state attribute', await page.locator('.model-pill').getAttribute('data-model') === 'mock-fast')

  await page.click('.model-pill')
  await page.click('[data-testid="thinking-max"]')
  await page.keyboard.press('Escape')
  ok('thinking max recorded on model pill state attribute', await page.locator('.model-pill').getAttribute('data-thinking') === 'max' && await page.locator('.mp-thinking').count() === 1)
  await shot(page, '44b-model-thinking-max')

  await page.fill('.ph', '验证所选模型与思考档位')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.a-msg .md', { timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('.stop'), null, { timeout: 15000 })
  await page.waitForTimeout(300)

  const runInfo = await page.evaluate(async () => {
    const list = (await (await fetch('/api/sessions')).json()).sessions || []
    const roots = list.filter(s => !s.parentSession)
    const sid = roots.sort((a, b) => b.createdAt - a.createdAt)[0]?.id
    const st = await (await fetch(`/api/session/${encodeURIComponent(sid)}`)).json()
    const started = st.events.filter(e => e.t === 'run.started')
    const reqs = st.events.filter(e => e.t === 'llm.request')
    const raw = reqs[reqs.length - 1]?.payload?.raw || {}
    return {
      model: started[started.length - 1]?.payload?.model,
      providerId: started[started.length - 1]?.payload?.providerId,
      rawModel: raw.model,
      temperature: raw.temperature,
      reasoningEffort: raw.reasoning_effort,
      tier: raw.tier,
      tools: (raw.tools || []).map(t => t.function?.name),
    }
  })
  ok('actual LLM request uses selected model and NO temperature', runInfo.model === 'mock-fast' && runInfo.rawModel === 'mock-fast' && runInfo.temperature === undefined)
  ok('composer thinking override reaches actual LLM request body mapping', runInfo.reasoningEffort === 'max' && runInfo.tier === 'max')
  ok('main agent receives subagent supervision tools in real run', ['subagent', 'list_agents', 'agent_output', 'agent_control', 'send_message'].every(t => runInfo.tools.includes(t)))

  await page.reload()
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(500)
  ok('model and thinking selection persist across reload for session', await page.locator('.model-pill').getAttribute('data-model') === 'mock-fast' && await page.locator('.model-pill').getAttribute('data-thinking') === 'max')

  console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrs.slice(0, 10)))
  if (consoleErrs.length) errors.push('console errors')
  console.log(errors.length ? `RESULT: FAIL (${errors.join('; ')})` : 'RESULT: ALL PASS')
  await browser.close()
  process.exit(errors.length ? 1 : 0)
})().catch(e => { console.error('FATAL', e); process.exit(2) })
