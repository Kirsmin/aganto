// UI 冒烟测试（Kimi 风格重构版）：系统 chromium + playwright
// 用法：node scripts/ui-e2e-smoke.cjs <tokenURL>（Playwright 本地依赖；可用 CHROMIUM_PATH 指定浏览器）

const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')
// 可移植：优先 CHROMIUM_PATH/CHROME_PATH，其次常见系统路径，否则交给 Playwright 自带浏览器
const CHROME_CANDIDATES = [process.env.CHROMIUM_PATH, process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean)
const CHROME_EXE = CHROME_CANDIDATES.find((p) => fs.existsSync(p))
const LAUNCH_OPTS = { args: ['--no-sandbox'], ...(CHROME_EXE ? { executablePath: CHROME_EXE } : {}) }

const URL = process.argv[2]
const SHOTS = process.env.SHOTS_DIR || '/tmp/aganto-shots'
fs.mkdirSync(SHOTS, { recursive: true })

const errors = []
async function shot(page, name) {
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
  console.log(`SHOT ${name}`)
}
function ok(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (!cond) errors.push(name)
}

;(async () => {
  const browser = await chromium.launch(LAUNCH_OPTS)
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const consoleErrs = []
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text()) })
  page.on('pageerror', e => consoleErrs.push('PAGEERROR: ' + e.message))

  await page.goto(URL)
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(700)

  ok('brand visible', (await page.locator('.brand-name').textContent()) === 'Aganto')
  ok('project group header', (await page.locator('.ws-row .ws-name').first().textContent()).includes('ws'))
  ok('draft new session shown', (await page.locator('.ch-ses').textContent()).includes('无会话'))
  ok('composer card', await page.locator('.composer-card').isVisible())
  ok('native placeholder hint', ((await page.locator('.ph').getAttribute('placeholder')) || '').includes('/'))
  ok('no bottom dock status bar', await page.locator('.dock-bar').count() === 0)
  await shot(page, '01-initial-light')

  // 斜杠命令：Esc 关闭菜单但不清空草稿
  await page.fill('.ph', '/')
  await page.waitForTimeout(200)
  ok('slash menu items', await page.locator('.slash-menu .slash-item').count() >= 5)
  ok('slash hints', await page.locator('.composer-menu-hints').isVisible())
  await shot(page, '01b-slash')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)
  ok('slash closed on Esc', await page.locator('.slash-menu').count() === 0)
  ok('draft preserved after Esc', (await page.inputValue('.ph')) === '/')

  // 无匹配命令提示
  await page.fill('.ph', '/zzzznotfound')
  await page.waitForTimeout(150)
  ok('slash empty state', (await page.locator('.slash-empty').textContent()).includes('无匹配'))
  await page.fill('.ph', '')

  // 简单回合：结束后过程折叠成一行，无 run.finished 噪音分隔线
  await page.fill('.ph', '你好')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.a-msg .md', { timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('.stop'), null, { timeout: 15000 })
  await page.waitForTimeout(300)
  ok('user bubble', (await page.locator('.u-bub').first().textContent()).includes('你好'))
  ok('assistant final reply', (await page.locator('.a-msg .md').first().textContent()).includes('Aganto 助手'))
  ok('turn fold collapsed after settle', await page.locator('.turn-fold').count() >= 1 && await page.locator('.turn-fold.open').count() === 0)
  const dividerText = await page.locator('.compact-divider').allTextContents()
  ok('no noisy run.finished divider', !dividerText.some(t => t.includes('处理结束') || t.includes('开始处理')))
  await shot(page, '02-chat-clean-folded')

  // 展开回合过程 → 思考块
  await page.locator('.turn-fold .tf-head').first().click()
  await page.waitForTimeout(250)
  ok('turn fold opens', await page.locator('.turn-fold.open').count() === 1)
  const thinkHead = page.locator('.turn-fold.open .think-head').first()
  if (await thinkHead.count()) {
    await thinkHead.click()
    await page.waitForTimeout(200)
    ok('thinking block opens with dashed leader', await page.locator('.turn-fold.open .think.open').count() >= 1)
  }
  await shot(page, '03-turn-process-expanded')
  await page.locator('.turn-fold .tf-head').first().click()
  await page.waitForTimeout(200)

  // Markdown 长回复
  await page.fill('.ph', '长文')
  await page.press('.ph', 'Enter')
  await page.waitForFunction(() => document.querySelectorAll('.md-code').length >= 1 && document.querySelectorAll('.md table').length >= 1, null, { timeout: 15000 })
  await page.waitForTimeout(400)
  ok('md code/table/blockquote', await page.locator('.md-code').count() >= 1 && await page.locator('.md table').count() >= 1 && await page.locator('.md blockquote').count() >= 1)
  await shot(page, '04-markdown')

  // 任务清单 → chip-trigger + dock-panel
  await page.fill('.ph', '任务清单')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.workbar .chip-trigger', { timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('.stop'), null, { timeout: 15000 })
  await page.waitForTimeout(300)
  await page.locator('.workbar .chip-trigger').first().click()
  await page.waitForTimeout(250)
  ok('todo dock panel rows', await page.locator('.dock-panel .td-row').count() >= 3)
  ok('multi-tool turn grouped in fold', await page.locator('.turn-fold').count() >= 2)
  await shot(page, '05-todos-panel')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  ok('Esc closes dock panel', await page.locator('.dock-panel').count() === 0)

  // 工具折叠链：TurnFold → ActivityRun → ToolLine → diff 自动加载
  await page.fill('.ph', '改文件')
  await page.press('.ph', 'Enter')
  await page.waitForFunction(() => !document.querySelector('.stop'), null, { timeout: 20000 })
  await page.waitForTimeout(500)
  const lastFold = page.locator('.turn-fold').last()
  await lastFold.locator('.tf-head').click()
  await page.waitForTimeout(250)
  const arHead = lastFold.locator('.ar-head').first()
  if (await arHead.count()) {
    const arText = await arHead.textContent()
    ok('activity summary chinese clauses', arText.includes('读取') || arText.includes('运行') || arText.includes('工具'))
    await arHead.click()
    await page.waitForTimeout(250)
  }
  const editLine = lastFold.locator('.tool-line').filter({ hasText: '编辑' }).last()
  ok('tool line inside activity run', await editLine.count() === 1)
  await editLine.locator('.tl-head').click()
  await page.waitForSelector('.tl-body.open .diff-view .row-add', { timeout: 8000 })
  ok('edit diff auto-loaded with +A −D chip', (await editLine.locator('.tl-add').first().textContent()).startsWith('+'))
  await shot(page, '06-tool-diff-open')

  // 审批卡：manual 档位 Enter 允许快捷键
  await page.locator('.perm-pill').click()
  await page.waitForTimeout(150)
  await page.locator('.menu-item', { hasText: '逐步确认' }).click()
  await page.waitForTimeout(300)
  await page.fill('.ph', '编辑文件')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.appr', { timeout: 15000 })
  ok('approval card clean header', ((await page.locator('.appr .akind').textContent()) || '').length > 0)
  ok('no old remember checkbox', await page.locator('.appr input[type="checkbox"]').count() === 0)
  ok('remember-in-project approve button', await page.locator('.appr .abtns', { hasText: '在本项目中记住' }).count() === 1)
  ok('approval keyboard hints Esc/Enter', (await page.locator('.appr .abtns').textContent()).includes('Esc') && (await page.locator('.appr .abtns').textContent()).includes('↵'))
  await shot(page, '07-approval-card')
  await page.keyboard.press('Enter') // 快捷键允许第一次
  await page.waitForTimeout(1200)
  for (let i = 0; i < 6 && await page.locator('.appr').count() > 0; i++) {
    await page.locator('.appr .abtns .btn.pri').click()
    await page.waitForTimeout(1500)
  }
  ok('approval resolved', await page.locator('.appr').count() === 0)

  // 恢复 auto 权限
  await page.locator('.perm-pill').click()
  await page.locator('.menu-item', { hasText: '敏感操作确认' }).click()
  await page.waitForTimeout(250)

  // 运行中流式 + 队列气泡（编辑 / 立即插入 / 移除）+ Esc 两次中断
  await page.fill('.ph', '慢速输出')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.stop', { timeout: 10000 })
  await page.waitForTimeout(1200)
  ok('at most one working indicator while running', await page.locator('.working-indicator').count() <= 1)
  ok('stream visible', await page.locator('.a-msg .md, .msg-standalone').last().isVisible())
  await shot(page, '08-running-stream')

  await page.fill('.ph', '排队A')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(350)
  await page.fill('.ph', '排队B')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(500)
  ok('queue bubbles count 2', await page.locator('.q-stack .q-turn').count() === 2)
  await shot(page, '09-queue-bubbles')

  await page.locator('.q-text').first().click()
  await page.locator('.q-input').first().fill('排队A改')
  await page.locator('.q-input').first().press('Tab')
  await page.waitForTimeout(400)
  ok('queue item inline edited', (await page.locator('.q-text').first().textContent()).includes('排队A改'))

  await page.locator('.q-turn .q-send').first().click()
  await page.waitForTimeout(600)
  ok('queue send-now promotes to insert tag', (await page.locator('.q-stack').textContent()).includes('立即插入'))

  const beforeRm = await page.locator('.q-turn').count()
  await page.locator('.q-turn .q-rm').last().click()
  await page.waitForTimeout(400)
  ok('queue item removed', (await page.locator('.q-turn').count()) === beforeRm - 1)

  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  ok('esc first arms stop button', await page.locator('.stop.is-armed').count() === 1 && (await page.locator('.composer-tip').textContent()).includes('再按一次 Esc'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('.stop'), null, { timeout: 10000 })
  await page.waitForTimeout(300)
  ok('second Esc hard-stops run', await page.locator('.stop').count() === 0)
  // 硬停后队列暂停（queueHold）→ UI 提供继续队列按钮
  await page.waitForTimeout(300)
  ok('queue paused after hard stop', await page.locator('.q-hold').count() === 1)
  await page.locator('.q-hold .lnk').click()
  await page.waitForTimeout(1200)
  ok('queue resumed after clicking continue', await page.locator('.q-hold').count() === 0)

  // 右侧详情面板（轻量 label-value 分组 + 上下文占用百分比与小圆环，无回放功能）
  await page.locator('.chat-header .icon-btn[title*="会话详情"]').click()
  await page.waitForTimeout(300)
  ok('info panel shows usage rows', (await page.locator('.panel-right').textContent()).includes('输入 Token'))
  ok('no trajectory lanes clutter', await page.locator('.traj-lane').count() === 0)
  ok('no replay feature in info panel', !(await page.locator('.panel-right').textContent()).includes('回放') && await page.locator('.replay-step').count() === 0)
  ok('ctx usage pct text', /%$/.test((await page.locator('.panel-right .ctx-pct').textContent()).trim()))
  ok('ctx usage ring below pct', await page.locator('.panel-right .ctx-panel-ring').count() === 1)
  const cacheRowText = await page.locator('.panel-right .sg-row', { hasText: '缓存命中' }).textContent()
  const cacheHead = (cacheRowText.split('（')[0] || '').replace(/[^0-9.]/g, '')
  ok('cache hit tokens > 0 in info panel', parseFloat(cacheHead || '0') > 0 && !(await page.locator('.panel-right').textContent()).includes('缓存命中0（'))
  // 任务清单：当前进度 X/Y <进度标题>，右侧栏点击展开
  if (await page.locator('.panel-right .todo-progress-btn').count()) {
    const tpText = (await page.locator('.panel-right .todo-progress-btn .tp-text').textContent()).trim()
    ok('right panel todo progress format 当前进度 X/Y title', /^当前进度 \d+\/\d+\s+\S+/.test(tpText))
    await page.locator('.panel-right .todo-progress-btn').click()
    await page.waitForTimeout(200)
    ok('right panel todo click expands list', await page.locator('.panel-right .todo-row').count() >= 3)
    await shot(page, '10b-right-panel-todos')
    await page.locator('.panel-right .todo-progress-btn').click()
    await page.waitForTimeout(150)
    ok('right panel todo click again collapses', await page.locator('.panel-right .todo-row').count() === 0)
  }
  await shot(page, '10-info-panel')
  await page.locator('.pr-head .icon-btn[title="关闭"]').click()
  await page.waitForTimeout(150)

  // ContextRing 点击打开上下文裁切弹窗：角色标签/筛选、工具摘要、内容完整度
  await page.locator('.ctx-btn').click()
  await page.waitForSelector('.cm', { timeout: 5000 })
  await page.waitForTimeout(500)
  ok('context modal rows', await page.locator('.ctx-row').count() >= 3)
  ok('context role tags present', await page.locator('.ctx-row .role-tag').count() >= 3)
  ok('context role filters 4', await page.locator('.ctx-filter').count() === 4)
  await page.locator('.ctx-filter[data-role="tool"]').click()
  await page.waitForTimeout(150)
  const visibleRoles = await page.locator('.ctx-row').evaluateAll(els => els.map(e => e.getAttribute('data-role')))
  ok('filter tool shows only tool rows', visibleRoles.length >= 1 && visibleRoles.every(r => r === 'tool'))
  await page.locator('.ctx-filter[data-role="assistant"]').click()
  await page.waitForTimeout(150)
  const asstRoles = await page.locator('.ctx-row').evaluateAll(els => els.map(e => e.getAttribute('data-role')))
  ok('filter assistant shows only assistant rows', asstRoles.length >= 1 && asstRoles.every(r => r === 'assistant'))
  const tcCount = await page.locator('.tc-summary').count()
  ok('tool call summary rows shown', tcCount >= 1)
  if (tcCount) {
    await page.locator('.tc-summary').first().click()
    await page.waitForTimeout(150)
    ok('tool args expandable', await page.locator('.ctx-pre.args').count() >= 1)
  }
  await shot(page, '11b-context-filter-assistant')
  await page.locator('.ctx-filter[data-role="all"]').click()
  await page.waitForTimeout(150)
  await page.locator('.ctx-row').nth(1).click()
  await page.waitForTimeout(600)
  ok('context token quote impact', await page.locator('.impact-bar').isVisible())
  await shot(page, '11-context-modal')
  await page.locator('.cm-head .icon-btn[title="关闭"]').click()
  await page.waitForTimeout(200)
  ok('context modal closed', await page.locator('.cm').count() === 0)

  // 工作模式 AGENTS.md 注入开关（Settings → 工作模式）：切换后 save-bar 出现，再切回恢复干净
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForSelector('.sd', { timeout: 5000 })
  await page.locator('.st-tab', { hasText: '工作模式' }).click()
  await page.waitForTimeout(200)
  ok('profile AGENTS.md switch visible', (await page.locator('.prof-agents-md').textContent()).includes('注入 AGENTS.md'))
  const swBtn = page.locator('.prof-agents-md .ui-switch')
  const beforeChecked = await swBtn.getAttribute('aria-checked')
  await swBtn.click()
  await page.waitForTimeout(200)
  const afterChecked = await swBtn.getAttribute('aria-checked')
  ok('AGENTS.md switch toggles & marks dirty', beforeChecked !== afterChecked && await page.locator('.save-bar').isVisible())
  await shot(page, '11c-settings-profile-agentsmd')
  await swBtn.click()
  await page.waitForTimeout(200)
  await page.locator('.region-header .icon-btn[title="关闭设置"]').click()
  await page.waitForTimeout(250)
  ok('settings closed cleanly after AGENTS.md toggle back', await page.locator('.sd').count() === 0)

  // 设置弹窗：外观 SegmentedControl、模型服务编辑/探测、全局保存与关闭守卫
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForSelector('.sd', { timeout: 5000 })
  await page.waitForTimeout(500)
  ok('settings modal 8 tabs', await page.locator('.settings-tabs .st-tab').count() === 8)
  ok('settings general switches/segmented', await page.locator('.settings-tabs').isVisible() && await page.locator('.ui-seg').count() >= 2)
  await shot(page, '12-settings-general')

  await page.locator('.st-tab', { hasText: '模型服务' }).click()
  await page.locator('.prov-head .lnk', { hasText: '编辑' }).first().click()
  await page.waitForTimeout(200)
  ok('provider id readonly', (await page.locator('.prov-edit input[placeholder="例如 deepseek"]').getAttribute('readonly')) !== null)
  const keyInput = page.locator('.prov-edit input[type="password"]').first()
  ok('settings masks api key (empty input + **** placeholder)', (await keyInput.inputValue()) === '' && ((await keyInput.getAttribute('placeholder')) || '').startsWith('****'))
  await page.locator('.prov-head .lnk', { hasText: '测试' }).first().click()
  await page.waitForSelector('.tag.ok', { timeout: 8000 })
  await shot(page, '13-settings-providers')
  ok('probe ok', await page.locator('.tag.ok', { hasText: '连接正常' }).count() >= 1)
  ok('save bar hidden when clean', await page.locator('.save-bar').count() === 0)

  await page.locator('.prov-edit input[placeholder="例如 deepseek-chat"]').first().fill('mock-model-2')
  await page.waitForTimeout(150)
  ok('save bar appears when dirty', await page.locator('.save-bar').isVisible())
  await page.locator('.save-bar .btn.pri').click()
  await page.waitForTimeout(700)
  ok('saved → save bar hidden', await page.locator('.save-bar').count() === 0)

  // 脏状态关闭守卫
  await page.locator('.prov-edit input[placeholder="例如 deepseek-chat"]').first().fill('mock-model-dirty')
  await page.waitForTimeout(150)
  await page.locator('.region-header .icon-btn[title="关闭设置"]').click()
  await page.waitForTimeout(200)
  ok('unsaved guard dialog on close', (await page.locator('.ui-dialog__title').last().textContent()).includes('未保存'))
  await shot(page, '13b-settings-dirty-guard')
  await page.locator('.ui-dialog__foot .btn.pri.danger').click()
  await page.waitForTimeout(250)
  ok('discard closes settings', await page.locator('.sd').count() === 0)

  // 深色主题
  await page.locator('.side-footer .icon-btn[title*="外观"]').click()
  await page.waitForTimeout(150)
  await page.locator('.side-footer .menu-item', { hasText: '深色' }).click()
  await page.waitForTimeout(300)
  ok('dark scheme applied', (await page.getAttribute('html', 'data-color-scheme')) === 'dark')
  await shot(page, '14-chat-dark')
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForTimeout(600)
  await page.locator('.st-tab', { hasText: '模型服务' }).click()
  await page.locator('.prov-head .lnk', { hasText: '编辑' }).first().click()
  await page.waitForTimeout(200)
  await shot(page, '15-settings-dark')
  await page.locator('.region-header .icon-btn[title="关闭设置"]').click()
  await page.waitForTimeout(200)

  // 移动端视口
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(500)
  ok('mobile sidebar auto-collapsed', await page.locator('.side.collapsed').count() === 1)
  await shot(page, '16-mobile-dark')

  console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrs.slice(0, 10)))
  console.log(errors.length ? `RESULT: FAIL (${errors.length})` : 'RESULT: ALL PASS')
  await browser.close()
  process.exit(errors.length ? 1 : 0)
})().catch(e => { console.error('FATAL', e); process.exit(2) })
