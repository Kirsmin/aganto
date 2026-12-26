// 新功能 E2E：模型列表批量/自动拉取、辅助配置复制与校验应用、子代理模型、去跟随/去温度、工作模式剥离模型、字体 fallback 与持久化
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

  // ---------- 1. 初始模型选择菜单无「跟随模式」 ----------
  await page.click('.model-pill')
  await page.waitForSelector('.model-menu')
  const initialMenuText = await page.locator('.model-menu').textContent()
  ok('model menu has no follow-work-mode item', !initialMenuText.includes('跟随'))
  ok('model menu initially offers configured model', await page.locator('.model-menu [data-provider-id="mock"][data-model="mock-model"]').count() === 1)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)

  // ---------- 2. 设置：模型列表拉取 + 批量添加 + 独立思考档位 ----------
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForSelector('.sd', { timeout: 5000 })
  await page.locator('.st-tab', { hasText: '模型服务' }).click()
  await page.locator('.prov-head .lnk', { hasText: '编辑' }).first().click()
  await page.waitForTimeout(200)
  ok('provider model list starts with 1 row', await page.locator('.pm-row').count() === 1)
  ok('deepseek cache option removed', !(await page.locator('.sd').textContent()).includes('DeepSeek 格式'))

  await page.click('[data-testid="fetch-models-btn"]')
  await page.waitForSelector('[data-testid="fetch-models-panel"]', { timeout: 8000 })
  const fetchedText = await page.locator('[data-testid="fetch-models-panel"]').textContent()
  ok('auto fetched models from /models endpoint', fetchedText.includes('mock-fast') && fetchedText.includes('mock-think') && fetchedText.includes('mock-model'))
  await shot(page, '40-fetch-models-picker')
  await page.click('[data-testid="add-picked-models"]')
  await page.waitForTimeout(200)
  ok('picked new models appended (3 rows now)', await page.locator('.pm-row').count() === 3)

  await page.fill('[data-testid="model-batch-input"]', 'batch-one, batch-two\nbatch-three')
  await page.locator('.pm-batch-row .btn', { hasText: '批量添加' }).click()
  await page.waitForTimeout(200)
  ok('batch add adds 3 more models (6 rows)', await page.locator('.pm-row').count() === 6)

  // 展开 mock-fast 的参数，设置思考档位与 high 档位独立 JSON
  const fastItem = page.locator('.pm-item').nth(1)
  await fastItem.locator('.pm-row .btn', { hasText: '参数' }).click()
  await fastItem.locator('.pm-detail select').first().selectOption('high')
  await fastItem.locator('.pm-level-row input').nth(3).fill('{"reasoning_effort":"high","custom_flag":1}')
  await shot(page, '41-provider-models-expanded')
  await page.locator('.save-bar .btn.pri').click()
  await page.waitForFunction(() => !document.querySelector('.save-bar'), null, { timeout: 8000 })

  const provAfterSave = await page.evaluate(async () => {
    const r = await (await fetch('/api/providers')).json()
    return r.providers.find(p => p.id === 'mock')
  })
  ok('saved provider has 6 models and default cacheUsageFields=default', provAfterSave.models?.length === 6 && provAfterSave.cacheUsageFields === 'default' && provAfterSave.model === 'mock-model')
  const savedFast = provAfterSave.models?.find(m => m.model === 'mock-fast')
  ok('saved mock-fast has independent thinking and level body mapping', savedFast?.thinking === 'high' && savedFast?.thinkingLevels?.high?.reasoning_effort === 'high' && savedFast?.thinkingLevels?.high?.custom_flag === 1)

  // ---------- 3. 辅助配置模式：提示词动态生成、剪贴板复制、校验拦截、Markdown JSON 回填 ----------
  await page.click('[data-testid="open-assisted-top"]')
  await page.waitForSelector('[data-testid="assisted-config-page"]')
  await page.locator('.assisted-page .tool-links .lnk', { hasText: '清空' }).click()
  await page.locator('.ac-chip[data-model="mock-fast"]').click()
  await page.locator('.ac-chip[data-model="mock-think"]').click()

  const promptVal = await page.inputValue('[data-testid="prompt-preview"]')
  ok('prompt dynamically replaces <> placeholders', promptVal.startsWith('我正在配置模型 mock-fast、mock-think ，需要使用 Json 格式的配置文件') && promptVal.includes('你需要通过联网搜索收集这些模型的具体信息，输出 Json 格式的配置文件，置于 Markdown 代码块中') && !promptVal.includes('<') && !promptVal.includes('>'))
  await page.click('[data-testid="copy-prompt-btn"]')
  await page.waitForTimeout(200)
  const clip = await page.evaluate(() => navigator.clipboard.readText())
  ok('copy button writes generated prompt to clipboard', clip === promptVal && clip.length > 100)

  // 非法 JSON 与含 temperature/未知模型配置校验失败且不应用
  await page.fill('[data-testid="assisted-json-input"]', '{"mock-fast": {"temperature": 0.2}, "not-a-model": {"thinking": "high"}}')
  await page.locator('.assisted-page .btn', { hasText: '校验配置' }).click()
  await page.waitForSelector('[data-testid="assisted-errors"]')
  const errText = await page.locator('[data-testid="assisted-errors"]').textContent()
  ok('validator catches temperature and unknown model', errText.includes('temperature') && errText.includes('not-a-model'))
  await page.click('[data-testid="assisted-apply-save"]')
  await page.waitForTimeout(300)
  ok('invalid config not applied', await page.locator('[data-testid="assisted-config-page"]').count() === 1)

  const aiReply = [
    '我已经联网查询了官方文档，结果如下：',
    '',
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

  // ---------- 4. 设置中独立配置子代理模型 ----------
  await page.locator('.st-tab', { hasText: '通用' }).click()
  await page.waitForSelector('[data-testid="subagent-model-select"]')
  const subOptVal = await page.locator('[data-testid="subagent-model-select"] option', { hasText: 'mock-fast（mock）' }).getAttribute('value')
  await page.selectOption('[data-testid="subagent-model-select"]', subOptVal)
  await page.locator('.save-bar .btn.pri').click()
  await page.waitForFunction(() => !document.querySelector('.save-bar'), null, { timeout: 8000 })
  const subSettings = await page.evaluate(async () => (await (await fetch('/api/settings')).json()).settings.subagent)
  ok('subagent model saved independently in settings', subSettings.providerId === 'mock' && subSettings.model === 'mock-fast')

  // ---------- 5. 工作模式剥离模型配置与温度 ----------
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

  // ---------- 6. 字体配置：导入/添加、优先级调整、ESC 二级页返回、持久化 ----------
  await page.locator('.st-tab', { hasText: '通用' }).click()
  await page.click('[data-testid="open-ui-font-settings"]')
  await page.waitForSelector('[data-testid="font-settings-page"]')
  await page.fill('[data-testid="font-add-input"]', 'ZZ Custom Alpha')
  await page.press('[data-testid="font-add-input"]', 'Enter')
  await page.fill('[data-testid="font-add-input"]', 'ZZ Custom Beta')
  await page.press('[data-testid="font-add-input"]', 'Enter')
  await page.waitForTimeout(100)
  ok('adding fonts switches to custom and lists them in priority order', await page.locator('.fp-row').count() === 2)
  await page.click('[data-font-move-up="ZZ Custom Beta"]')
  await page.waitForTimeout(100)
  const cssUi1 = await page.evaluate(() => document.documentElement.style.getPropertyValue('--font-ui'))
  const firstFontName = await page.locator('.fp-row .fp-name').first().textContent()
  ok('reordering priority updates fallback CSS stack immediately', firstFontName === 'ZZ Custom Beta' && cssUi1.startsWith('"ZZ Custom Beta", "ZZ Custom Alpha"') && cssUi1.endsWith('sans-serif'))
  await shot(page, '43-font-priority')

  // 第一次 Esc 关闭候选下拉（不关闭二级页），第二次 Esc 返回主设置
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

  // ---------- 7. 多模型下拉与真实请求模型/工具/无温度 ----------
  await page.click('.model-pill')
  await page.waitForSelector('.model-menu')
  ok('composer model menu expands all 6 models of provider', await page.locator('.model-menu [data-model]').count() === 6)
  await page.click('.model-menu [data-provider-id="mock"][data-model="mock-fast"]')
  await page.waitForTimeout(250)
  ok('model pill shows selected model without follow mode', (await page.locator('.model-pill .mp-name').textContent()).trim() === 'mock-fast')

  await page.fill('.ph', '验证所选模型与监督工具')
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
    return {
      model: started[started.length - 1]?.payload?.model,
      providerId: started[started.length - 1]?.payload?.providerId,
      rawModel: reqs[reqs.length - 1]?.payload?.raw?.model,
      temperature: reqs[reqs.length - 1]?.payload?.raw?.temperature,
      tools: (reqs[reqs.length - 1]?.payload?.raw?.tools || []).map(t => t.function?.name),
    }
  })
  ok('actual LLM request uses selected model and NO temperature', runInfo.model === 'mock-fast' && runInfo.rawModel === 'mock-fast' && runInfo.temperature === undefined)
  ok('main agent receives subagent supervision tools in real run', ['subagent', 'list_agents', 'agent_output', 'agent_control', 'send_message'].every(t => runInfo.tools.includes(t)))

  console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrs.slice(0, 10)))
  if (consoleErrs.length) errors.push('console errors')
  console.log(errors.length ? `RESULT: FAIL (${errors.join('; ')})` : 'RESULT: ALL PASS')
  await browser.close()
  process.exit(errors.length ? 1 : 0)
})().catch(e => { console.error('FATAL', e); process.exit(2) })
