// UI 深度测试：分支 / 撤销 / 回放 / 队列编辑 / 新建会话 / 认证墙 / 菜单截图
const { chromium } = require('playwright')
const fs = require('fs')
const URL = process.argv[2]
const SHOTS = '/tmp/aganto-shots'
fs.mkdirSync(SHOTS, { recursive: true })
const errors = []
function ok(name, cond) { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) errors.push(name) }
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png` }); console.log(`SHOT ${name}`) }

;(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const consoleErrs = []
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text()) })
  page.on('pageerror', e => consoleErrs.push('PAGEERROR: ' + e.message))

  await page.goto(URL)
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(500)

  // 权限菜单展开截图
  await page.locator('.ctl-pill').first().click()
  await page.waitForTimeout(250)
  await shot(page, '20-perm-menu')
  ok('perm menu 3 options', await page.locator('.menu .menu-item').count() === 3)
  await page.keyboard.press('Escape')

  // 项目菜单
  await page.locator('.proj-chip').click()
  await page.waitForTimeout(250)
  await shot(page, '21-project-menu')
  ok('project menu', await page.locator('.menu-form input').isVisible())
  await page.keyboard.press('Escape')

  // 新建会话（草稿态：发送首条消息前不创建会话）
  const beforeCount = await page.locator('.side-item').count()
  await page.locator('.btn-new-chat').click()
  await page.waitForTimeout(500)
  ok('no session created before send', await page.locator('.side-item').count() === beforeCount)
  ok('draft shows 新会话', (await page.locator('.ch-ses').textContent()).includes('新会话'))
  ok('no logo mark', await page.locator('.brand-mark').count() === 0)
  ok('no mode pill in toolbar', !(await page.locator('.toolbar').textContent()).includes('排队发送'))

  // 发消息 → 分支
  await page.fill('.ph', '你好')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.a-msg .md', { timeout: 15000 })
  await page.locator('.u-turn').first().hover()
  await page.waitForTimeout(200)
  await page.locator('.u-meta .lnk', { hasText: '从此处分支' }).click()
  await page.waitForTimeout(1000)
  ok('fork created', (await page.locator('.ch-ses').textContent()).includes('fork'))
  ok('fork has user msg', await page.locator('.u-bub').count() >= 1)

  // 改文件 → 撤销
  await page.fill('.ph', '改文件')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(3500)
  const file = '/tmp/aganto-ui-e2e/ws/hello.txt'
  const afterEdit = fs.readFileSync(file, 'utf8')
  ok('file edited', afterEdit.includes('你好'))
  await page.locator('.chat-header .icon-btn[title="更多操作"]').click()
  await page.waitForTimeout(200)
  await page.locator('.menu-item', { hasText: '撤销上次修改' }).click()
  await page.waitForTimeout(1200)
  const afterUndo = fs.readFileSync(file, 'utf8')
  ok('file restored by undo', afterUndo.includes('hello') && !afterUndo.includes('你好'))
  ok('undo toast', (await page.locator('#toast').textContent()).includes('撤销'))

  // 回放
  await page.locator('.chat-header .icon-btn[title="更多操作"]').click()
  await page.waitForTimeout(200)
  await page.locator('.menu-item', { hasText: '运行回放' }).click()
  await page.waitForTimeout(800)
  ok('replay steps', await page.locator('.replay-step').count() >= 2)
  await shot(page, '22-replay')
  await page.locator('.chat-header .icon-btn[title*="会话信息"]').click()

  // 队列：慢速运行中排队 + 编辑 + 删除
  await page.fill('.ph', '慢速输出')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.stop', { timeout: 10000 })
  await page.fill('.ph', '排队A')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(400)
  await page.fill('.ph', '排队B')
  await page.press('.ph', 'Enter')
  await page.waitForTimeout(400)
  ok('inline queue 2 items', await page.locator('.queue-inline .queue-item').count() === 2)
  await shot(page, '23-queue-inline')
  await page.locator('.queue-item .q-text').first().click()
  await page.locator('.queue-item input').first().fill('排队A改')
  await page.locator('.queue-item input').first().press('Tab')
  await page.waitForTimeout(400)
  ok('queue item edited', (await page.locator('.queue-item .q-text').first().textContent()).includes('排队A改'))
  await page.locator('.queue-item .q-send-now').first().click()
  await page.waitForTimeout(500)
  ok('queue send-now promotes to insert', (await page.locator('.queue-inline').textContent()).includes('立即插入'))
  await page.locator('.queue-item .icon-btn.danger').last().click()
  await page.waitForTimeout(400)
  ok('queue item removed', await page.locator('.queue-inline .queue-item').count() === 1)
  // 停止并撤销（菜单 → 确认对话框）
  await page.locator('.stop-caret').click()
  await page.waitForTimeout(200)
  await page.locator('.menu-item', { hasText: '停止并撤销' }).click()
  await page.waitForTimeout(250)
  ok('rewind dialog', await page.locator('.ui-dialog').isVisible())
  await shot(page, '23c-rewind-dialog')
  await page.locator('.ui-dialog .btn.pri').click()
  await page.waitForTimeout(1500)
  ok('rewind stopped', await page.locator('.stop').count() === 0)

  // 思考块展开
  const think = page.locator('.think').first()
  if (await think.count()) {
    await think.locator('.think-head').click()
    await page.waitForTimeout(250)
    ok('think body', await think.locator('.think-body').isVisible())
  }

  // 右键菜单归档会话
  await page.locator('.side-item').first().click({ button: 'right' })
  await page.waitForTimeout(250)
  ok('ctx menu visible', await page.locator('.ctx-menu').isVisible())
  await shot(page, '23b-ctx-menu')
  await page.locator('.ctx-menu .ctx-danger').click()
  await page.waitForTimeout(200)
  await page.locator('.ctx-menu .ctx-danger').click()
  await page.waitForTimeout(600)
  ok('session retired via ctx menu', (await page.locator('.side-item').first().textContent()).includes('已归档'))

  // 认证墙（无 token 新上下文）
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const p2 = await ctx2.newPage()
  await p2.goto('http://127.0.0.1:7990/')
  await p2.waitForTimeout(1200)
  ok('auth wall', await p2.locator('.auth-wall').isVisible())
  await shot(p2, '24-auth-wall')
  await ctx2.close()

  // 移动端：切视口验证 resize 自动收起
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(500)
  ok('mobile sidebar auto-collapsed', await page.locator('.side.collapsed').count() === 1)
  await shot(page, '25-mobile-collapsed')
  await page.locator('.chat-header .icon-btn[title="展开侧边栏"]').click()
  await page.waitForTimeout(400)
  await shot(page, '26-mobile-sidebar')

  console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrs.slice(0, 10)))
  console.log(errors.length ? `RESULT: FAIL (${errors.length})` : 'RESULT: ALL PASS')
  await browser.close()
  process.exit(errors.length ? 1 : 0)
})().catch(e => { console.error('FATAL', e); process.exit(2) })