// UI 冒烟测试：系统 chromium + playwright
// 用法：NODE_PATH=/usr/lib/node_modules node scripts/ui-e2e-smoke.cjs <tokenURL>
const { chromium } = require('playwright')
const fs = require('fs')

const URL = process.argv[2]
const SHOTS = '/tmp/aganto-shots'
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
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const consoleErrs = []
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text()) })
  page.on('pageerror', e => consoleErrs.push('PAGEERROR: ' + e.message))

  await page.goto(URL)
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(600)

  ok('brand visible', await page.locator('.brand-name').textContent() === 'Aganto')
  ok('project chip', (await page.locator('.proj-chip .pc-name').textContent()).includes('ws'))
  ok('draft new session shown', (await page.locator('.ch-ses').textContent()).includes('无会话'))
  ok('composer', await page.locator('.composer-card').isVisible())
  ok('slash hint overlay', await page.locator('.ph-hint').isVisible())
  await shot(page, '01-initial')

  // 斜杠命令面板
  await page.fill('.ph', '/')
  await page.waitForTimeout(200)
  ok('slash menu', await page.locator('.slash-menu .slash-item').count() >= 5)
  ok('slash hints', await page.locator('.slash-menu .composer-menu-hints').isVisible())
  await shot(page, '01b-slash')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)
  ok('slash closed', await page.locator('.slash-menu').count() === 0)

  // 发送简单消息
  await page.fill('.ph', '你好')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.a-msg .md', { timeout: 15000 })
  await page.waitForTimeout(400)
  ok('user bubble', (await page.locator('.u-bub').first().textContent()).includes('你好'))
  ok('assistant reply', (await page.locator('.a-msg .md').first().textContent()).includes('Aganto 助手'))
  await shot(page, '02-chat')

  // markdown 长回复
  await page.fill('.ph', '长文')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(2500)
  ok('md h2', await page.locator('.md h2').count() >= 1)
  ok('md code block', await page.locator('.md-code').count() >= 1)
  ok('md table', await page.locator('.md table').count() >= 1)
  ok('md blockquote', await page.locator('.md blockquote').count() >= 1)
  await shot(page, '03-markdown')

  // 工具调用 + todos
  await page.fill('.ph', '任务清单')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.workbar .pill', { timeout: 15000 })
  await page.waitForTimeout(2500)
  ok('todos pill', (await page.locator('.workbar').textContent()).includes('任务'))
  await page.locator('.workbar .pill').first().click()
  await page.waitForTimeout(300)
  ok('todo panel', await page.locator('.dock-panel .todo-card').isVisible())
  await shot(page, '04-todos')
  await page.keyboard.press('Escape')

  // 工具行展开 + diff
  await page.fill('.ph', '改文件')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(3500)
  const toolLines = page.locator('.tool-line')
  ok('tool lines', await toolLines.count() >= 2)
  const editLine = toolLines.filter({ hasText: '修改文件' }).last()
  await editLine.locator('.tl-head').click()
  await page.waitForTimeout(400)
  ok('tool body open', await editLine.locator('.tl-body.open').count() === 1)
  await editLine.locator('text=查看变更').click()
  await page.waitForTimeout(600)
  ok('diff rendered', await editLine.locator('.diff-view .add').count() >= 1)
  await shot(page, '05-tool-diff')

  // manual 审批
  await page.locator('.ctl-pill').first().click()
  await page.waitForTimeout(200)
  await page.locator('.menu-item', { hasText: '逐步确认' }).click()
  await page.waitForTimeout(300)
  await page.fill('.ph', '编辑文件')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.appr', { timeout: 15000 })
  await shot(page, '06-approval')
  ok('approval card', (await page.locator('.appr-title').textContent()).includes('确认'))
  await page.keyboard.press('Enter') // 允许
  await page.waitForTimeout(3000)
  ok('approval resolved', await page.locator('.appr').count() === 0)

  // 运行态 + 队列 + 停止
  await page.fill('.ph', '慢速输出')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.stop', { timeout: 10000 })
  await page.waitForTimeout(1200)
  await shot(page, '07-running')
  ok('stream text', await page.locator('.a-msg .md').last().isVisible())
  // 排队一条
  await page.fill('.ph', '排队消息')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(500)
  ok('inline queue', await page.locator('.queue-inline .queue-item').count() >= 1)
  await shot(page, '08-queue')
  // 立即停止
  await page.locator('.stop-caret').click()
  await page.waitForTimeout(200)
  await page.locator('.menu-item', { hasText: '立即停止' }).click()
  await page.waitForTimeout(1500)
  ok('stopped', await page.locator('.stop').count() === 0)

  // 上下文读数（常显在 composer 工具条）
  ok('context meter', (await page.locator('.ctx-meter').textContent()).includes('≈'))

  // 信息面板（右侧抽屉，不再挤占消息流）
  await page.locator('.chat-header .icon-btn[title*="会话信息"]').click()
  await page.waitForTimeout(400)
  ok('info panel', await page.locator('.info-panel').isVisible())
  ok('info drawer', await page.locator('.panel-right').isVisible())
  await shot(page, '09-info')
  await page.locator('.chat-header .icon-btn[title*="会话信息"]').click()
  await page.waitForTimeout(200)
  ok('info drawer closed', await page.locator('.panel-right').count() === 0)

  // 上下文页
  await page.locator('.chat-header .icon-btn[title="上下文管理"]').click()
  await page.waitForTimeout(800)
  ok('context rows', await page.locator('.ctx-row').count() >= 3)
  await page.locator('.ctx-row').nth(1).click()
  await page.waitForTimeout(600)
  await shot(page, '10-context')
  await page.locator('.page-head .icon-btn[title="返回会话"]').click()

  // 设置页
  await page.locator('.side-footer .icon-btn[title="设置"]').click()
  await page.waitForTimeout(800)
  ok('settings nav', await page.locator('.settings-nav button').count() === 7)
  await page.locator('.sg-head .lnk', { hasText: '编辑' }).first().click()
  await page.waitForTimeout(200)
  ok('provider id readonly', (await page.locator('.sg-edit input[placeholder="例如 deepseek"]').getAttribute('readonly')) !== null)
  await page.waitForTimeout(300)
  await page.locator('text=测试连接').first().click()
  await page.waitForTimeout(1500)
  await shot(page, '11-settings')
  ok('probe ok', await page.locator('.tag.ok', { hasText: '连接正常' }).count() >= 1)
  ok('save bar clean', (await page.locator('.save-bar').textContent()).includes('已保存'))

  // 脏状态：改动后保存条亮起，可保存
  await page.locator('.sg-edit input[placeholder="例如 deepseek-chat"]').fill('mock-model-2')
  await page.waitForTimeout(200)
  ok('save bar dirty', (await page.locator('.save-bar.on').count()) === 1)
  await shot(page, '11b-settings-dirty')
  await page.locator('.save-bar .btn.pri').click()
  await page.waitForTimeout(600)
  ok('save bar clean again', (await page.locator('.save-bar.on').count()) === 0)

  // 深色模式
  await page.locator('.side-footer .icon-btn[title*="外观"]').click()
  await page.waitForTimeout(200)
  ok('theme menu 3 options', await page.locator('.side-footer .menu .menu-item').count() === 3)
  await page.locator('.side-footer .menu .menu-item', { hasText: '深色' }).click()
  await page.waitForTimeout(300)
  await shot(page, '12-settings-dark')
  await page.locator('.page-head .icon-btn[title="返回会话"]').click()
  await page.waitForTimeout(400)
  await shot(page, '13-chat-dark')

  // 移动端视口
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(400)
  await shot(page, '14-mobile-dark')

  console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrs.slice(0, 10)))
  console.log(errors.length ? `RESULT: FAIL (${errors.length})` : 'RESULT: ALL PASS')
  await browser.close()
  process.exit(errors.length ? 1 : 0)
})().catch(e => { console.error('FATAL', e); process.exit(2) })