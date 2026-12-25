// UI 深度测试（重构版）：重命名 / 分支 / 右侧上下文占用与任务进度 / 新建草稿防跳回 / 复制下载二级菜单 / 搜索 / 归档导出恢复删除 / 认证墙 / 移动端抽屉
const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')
// 可移植：优先 CHROMIUM_PATH/CHROME_PATH，其次常见系统路径，否则交给 Playwright 自带浏览器
const CHROME_CANDIDATES = [process.env.CHROMIUM_PATH, process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean)
const CHROME_EXE = CHROME_CANDIDATES.find((p) => fs.existsSync(p))
const LAUNCH_OPTS = { args: ['--no-sandbox'], ...(CHROME_EXE ? { executablePath: CHROME_EXE } : {}) }

const BASE_URL = process.argv[2]
const SHOTS = process.env.SHOTS_DIR || '/tmp/aganto-shots-deep'
fs.mkdirSync(SHOTS, { recursive: true })
const errors = []
function ok(name, cond) { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) errors.push(name) }
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png` }); console.log(`SHOT ${name}`) }

;(async () => {
  const browser = await chromium.launch(LAUNCH_OPTS)
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const consoleErrs = []
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text()) })
  page.on('pageerror', e => consoleErrs.push('PAGEERROR: ' + e.message))

  await page.goto(BASE_URL)
  await page.waitForSelector('.app', { timeout: 10000 })
  await page.waitForTimeout(500)

  // 权限菜单
  await page.locator('.perm-pill').click()
  await page.waitForTimeout(200)
  ok('perm menu 3 options', await page.locator('.menu .menu-item').count() === 3)
  await shot(page, '20-perm-menu')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)
  ok('perm menu closed by Esc', await page.locator('.menu').count() === 0)

  // + 菜单：附件入口与运行中发送方式
  await page.locator('.icon-btn[title="添加附件 / 发送方式"]').click()
  await page.waitForTimeout(200)
  ok('add menu with send modes', (await page.locator('.add-menu').textContent()).includes('运行中发送消息时'))
  await page.locator('.add-menu .menu-item', { hasText: '立即插入' }).click()
  await page.waitForTimeout(150)
  await page.locator('.icon-btn[title="添加附件 / 发送方式"]').click()
  await page.waitForTimeout(150)
  ok('send mode persists in menu selection', await page.locator('.add-menu .menu-item.sel', { hasText: '立即插入' }).count() === 1)
  await page.keyboard.press('Escape')

  // 新建会话草稿：发送前不创建会话
  const beforeCount = await page.locator('.se').count()
  await page.locator('.btn-new-chat').click()
  await page.waitForTimeout(400)
  ok('no session created before send', (await page.locator('.se').count()) === beforeCount)
  ok('draft shows 无会话', (await page.locator('.ch-ses').textContent()).includes('无会话'))

  // 发消息创建会话
  await page.fill('.ph', '你好')
  await page.press('.ph', 'Enter')
  await page.waitForSelector('.a-msg .md', { timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('.stop'), null, { timeout: 15000 })
  await page.waitForTimeout(800) // 等待自动标题与列表刷新

  // 顶栏双击重命名会话
  await page.locator('.ch-ses').dblclick()
  await page.waitForSelector('.ch-rename')
  await page.locator('.ch-rename').fill('深度测试会话')
  await page.locator('.ch-rename').press('Enter')
  await page.waitForTimeout(600)
  ok('renamed in header', (await page.locator('.ch-ses').textContent()).includes('深度测试会话'))
  ok('renamed in sidebar', (await page.locator('.se.on .t').textContent()).includes('深度测试会话'))

  // 右侧详情面板：上下文占用百分比与小圆环；回放功能已移除
  await page.locator('.chat-header .icon-btn[title*="会话详情"]').click()
  await page.waitForTimeout(250)
  ok('info panel no replay entry', (await page.locator('.panel-right').textContent()).includes('上下文占用') && !(await page.locator('.panel-right').textContent()).includes('运行回放'))
  ok('info panel ctx pct + ring', (await page.locator('.panel-right .ctx-pct').textContent()).includes('%') && await page.locator('.panel-right .ctx-panel-ring').count() === 1)
  await shot(page, '22-info-panel-ctx')
  await page.locator('.pr-head .icon-btn[title="关闭"]').click()
  await page.waitForTimeout(200)

  // 从最新处分叉（带完整回合）
  const origName = await page.locator('.ch-ses').textContent()
  await page.locator('.chat-header .icon-btn[title="更多操作"]').click()
  await page.waitForTimeout(150)
  await page.locator('.menu-item', { hasText: '从最新处分叉会话' }).click()
  await page.waitForTimeout(1200)
  ok('fork latest opened', (await page.locator('.ch-ses').textContent()).includes('fork'))
  ok('fork latest keeps assistant reply', await page.locator('.a-msg .md').count() >= 1)
  ok('fork divider notice', (await page.locator('.compact-divider').allTextContents()).some(t => t.includes('分叉')))

  // 回到原会话，再从单条用户消息分叉
  await page.locator('.se', { hasText: origName.trim() }).first().click()
  await page.waitForTimeout(800)
  await page.locator('.u-turn').first().hover()
  await page.locator('.u-meta .u-op[title*="从此处分支"]').first().click()
  await page.waitForTimeout(1200)
  ok('fork from user opened', (await page.locator('.ch-ses').textContent()).includes('fork'))
  ok('fork from user prefilled original message (no bubble)', await page.locator('.u-bub').count() === 0 && (await page.inputValue('.ph')).trim().length > 0)

  // 会话右键 → 发消息弹窗
  const firstSe = page.locator('.se').first()
  await firstSe.click({ button: 'right' })
  await page.waitForTimeout(200)
  ok('context menu visible', await page.locator('.ctx-menu').isVisible())
  await shot(page, '23-ctx-menu')
  await page.locator('.ctx-menu .menu-item', { hasText: '发消息' }).click()
  await page.waitForSelector('.ui-dialog .msg-textarea', { timeout: 5000 })
  await page.locator('.ui-dialog .msg-textarea').fill('来自 UI 测试的代理消息')
  await shot(page, '23b-message-dialog')
  await page.locator('.ui-dialog__foot .btn.pri').click()
  await page.waitForTimeout(800)
  ok('message dialog sent & closed', await page.locator('.ui-dialog .msg-textarea').count() === 0)

  // 搜索会话：快捷键 / 聚焦、标题匹配、上下键导航 + Enter 打开、Esc 清空/关闭
  await page.click('.ch-id')
  await page.keyboard.press('/')
  await page.waitForSelector('.side-search input', { timeout: 3000 })
  await page.fill('.side-search input', '深度测试')
  await page.waitForTimeout(250)
  ok('search finds named session', await page.locator('.se').count() >= 1 && (await page.locator('.se .t').first().textContent()).includes('深度测试'))
  await page.locator('.side-search input').press('ArrowDown')
  await page.waitForTimeout(100)
  ok('search keyboard highlight', await page.locator('.se.kb').count() === 1)
  // 通过方向键移到精确标题为「深度测试会话」的结果（避开 fork 子项）
  for (let i = 0; i < 12; i++) {
    const kbText = (await page.locator('.se.kb .t').textContent().catch(() => '')).trim()
    if (kbText === '深度测试会话') break
    await page.locator('.side-search input').press('ArrowUp')
    await page.waitForTimeout(60)
  }
  await page.locator('.side-search input').press('Enter')
  await page.waitForTimeout(800)
  ok('search Enter opens session', (await page.locator('.ch-ses').textContent()).trim() === '深度测试会话')
  await page.keyboard.press('/')
  await page.waitForTimeout(150)
  await page.fill('.side-search input', 'zzz-完全不存在的会话-999')
  await page.waitForTimeout(200)
  ok('search no results hint', (await page.locator('.side-no-match').textContent()).includes('没有匹配的会话或项目'))
  await shot(page, '23d-search-empty')
  await page.locator('.side-search input').press('Escape')
  await page.waitForTimeout(100)
  ok('search Esc clears query first', (await page.inputValue('.side-search input')) === '')
  await page.locator('.side-search input').press('Escape')
  await page.waitForTimeout(150)
  ok('search Esc second time closes box', await page.locator('.side-search').count() === 0)

  // 新建会话草稿防跳回：点击 + 后点击输入框不加载旧会话，刷新后仍保持草稿
  await page.locator('.se:has(.t:text-is("深度测试会话"))').first().click()
  await page.waitForSelector('.u-bub', { timeout: 8000 })
  await page.waitForTimeout(500)
  await page.hover('.ws-row')
  await page.click('.ws-plus')
  await page.waitForTimeout(500)
  await page.click('.ph')
  await page.keyboard.type('草稿输入不应跳回旧会话')
  await page.waitForTimeout(500)
  ok('after ws-plus + click input: still draft', (await page.locator('.ch-ses').textContent()).includes('无会话'))
  ok('after ws-plus + click input: no old bubbles', await page.locator('.u-bub').count() === 0 && await page.locator('.se.on').count() === 0)
  const draftLs = await page.evaluate(() => localStorage.getItem('aganto.session.p1'))
  ok('explicit draft marker saved in localStorage', draftLs === '')
  await shot(page, '23e-new-draft-clean')

  // 顶部“新建会话”按钮同样不跳回
  await page.locator('.se:has(.t:text-is("深度测试会话"))').first().click()
  await page.waitForTimeout(600)
  await page.locator('.btn-new-chat').click()
  await page.click('.ph')
  await page.waitForTimeout(400)
  ok('top new-chat + click input stays draft', (await page.locator('.ch-ses').textContent()).includes('无会话') && await page.locator('.u-bub').count() === 0)

  // 复制/下载会话数据 二级菜单：JSON 与 Markdown（小会话复制到剪贴板）
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.locator('.se:has(.t:text-is("深度测试会话"))').first().click()
  await page.waitForTimeout(700)
  await page.locator('.chat-header .icon-btn[title="更多操作"]').click()
  await page.waitForTimeout(150)
  await page.locator('.header-kebab .sub-trigger').click()
  await page.waitForTimeout(150)
  ok('export submenu JSON & Markdown visible', await page.locator('.header-kebab .sub-menu .sub-opt').count() === 2)
  await shot(page, '23f-export-submenu')
  await page.locator('.header-kebab .sub-menu .sub-opt', { hasText: 'JSON' }).click()
  await page.waitForTimeout(700)
  const clipJson = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '')
  let parsedClip = null
  try { parsedClip = JSON.parse(clipJson) } catch {}
  ok('JSON copied to clipboard is session export', parsedClip?.format === 'aganto.session' && Array.isArray(parsedClip.events) && parsedClip.events.length > 0)

  await page.locator('.se:has(.t:text-is("深度测试会话"))').first().click({ button: 'right' })
  await page.waitForTimeout(150)
  await page.locator('.ctx-menu .sub-trigger').click()
  await page.waitForTimeout(120)
  await page.locator('.ctx-menu .sub-menu .sub-opt', { hasText: 'Markdown' }).click()
  await page.waitForTimeout(700)
  const clipMd = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '')
  ok('Markdown copied from sidebar ctx submenu', clipMd.startsWith('# ') && clipMd.includes('## 用户'))

  // 侧栏归档：即时归档（带撤销 Toast），从活动列表消失，Undo 可恢复
  await page.locator('.se:has(.t:text-is("深度测试会话"))').first().click({ button: 'right' })
  await page.waitForTimeout(150)
  await page.locator('.ctx-menu .ctx-archive').click()
  await page.waitForTimeout(700)
  ok('archived session removed from active sidebar', await page.locator('.se:has(.t:text-is("深度测试会话"))').count() === 0)
  ok('archive toast has Undo action', await page.locator('#toast .toast-act').isVisible() && (await page.locator('#toast .toast-act').textContent()) === '撤销')
  await shot(page, '23g-archive-undo-toast')
  await page.locator('#toast .toast-act').click()
  await page.waitForTimeout(700)
  ok('Undo toast restores archived session', await page.locator('.se:has(.t:text-is("深度测试会话"))').count() >= 1)

  // 再次归档并进入「已归档会话」面板管理：搜索、导出 JSON/Markdown 下载、恢复
  await page.locator('.se:has(.t:text-is("深度测试会话"))').first().click({ button: 'right' })
  await page.waitForTimeout(150)
  await page.locator('.ctx-menu .ctx-archive').click()
  await page.waitForTimeout(700)
  await page.locator('.archived-entry').click()
  await page.waitForSelector('.am', { timeout: 5000 })
  await page.waitForTimeout(300)
  ok('archived panel lists archived session', await page.locator('.am .archive-row', { hasText: '深度测试会话' }).count() === 1)
  await page.fill('.archive-search input', '不匹配的关键词abc')
  await page.waitForTimeout(150)
  ok('archived panel search filters empty', await page.locator('.am .archive-row').count() === 0)
  await page.fill('.archive-search input', '深度测试')
  await page.waitForTimeout(150)
  ok('archived panel search matches', await page.locator('.am .archive-row', { hasText: '深度测试会话' }).count() === 1)

  // 导出 Markdown 文件下载并校验内容
  await page.locator('.am .archive-row .exp-btn').click()
  await page.waitForTimeout(150)
  const [dlMd] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.locator('.export-pop .exp-md').click(),
  ])
  const mdPath = await dlMd.path()
  const mdContent = fs.readFileSync(mdPath, 'utf8')
  ok('archived export Markdown downloads file', dlMd.suggestedFilename().endsWith('.md') && mdContent.includes('# '))

  // 导出 JSON 文件下载并校验内容
  await page.locator('.am .archive-row .exp-btn').click()
  await page.waitForTimeout(150)
  const [dlJson] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.locator('.export-pop .exp-json').click(),
  ])
  const jsonContent = JSON.parse(fs.readFileSync(await dlJson.path(), 'utf8'))
  ok('archived export JSON downloads valid file', dlJson.suggestedFilename().endsWith('.json') && jsonContent.format === 'aganto.session')
  await shot(page, '23h-archived-panel')

  // 恢复归档会话：从归档面板消失并回到侧边栏活动列表
  await page.locator('.am .archive-row .restore-btn').click()
  await page.waitForTimeout(700)
  ok('restore removes row from archived panel', await page.locator('.am .archive-row').count() === 0)
  await page.locator('.am-head .icon-btn[title="关闭"]').click()
  await page.waitForTimeout(300)
  ok('restored session back in sidebar', await page.locator('.se:has(.t:text-is("深度测试会话"))').count() >= 1)

  // 超出剪切板容量上限（2MiB）自动下载：通过侧边栏右键二级菜单选择 JSON，触发真实下载而非复制
  const bigInfo = await page.evaluate(async () => {
    const headers = { 'content-type': 'application/json' }
    const r = await fetch('/api/sessions', { method: 'POST', headers, body: JSON.stringify({ projectId: 'p1', profileId: 'default', name: '超大导出测试会话' }) })
    const { session } = await r.json()
    const bigText = 'OVERFLOW_' + 'x'.repeat(2.5 * 1024 * 1024)
    await fetch('/api/run', { method: 'POST', headers, body: JSON.stringify({ sessionId: session.id, text: bigText, mode: 'queue' }) })
    for (let i = 0; i < 100; i++) {
      const st = await (await fetch(`/api/session/${session.id}`)).json()
      if (st.run?.status === 'idle' && st.events?.some(e => e.t === 'run.finished')) break
      await new Promise(res => setTimeout(res, 100))
    }
    window.dispatchEvent(new Event('aganto:sessions-changed'))
    return { id: session.id }
  })
  await page.waitForTimeout(1200)
  const bigSe = page.locator(`.se[data-sid="${bigInfo.id}"]`)
  await bigSe.waitFor({ timeout: 8000 })
  await bigSe.click({ button: 'right' })
  await page.waitForTimeout(200)
  await page.locator('.ctx-menu .sub-trigger').click()
  await page.waitForTimeout(150)
  const [bigDl] = await Promise.all([
    page.waitForEvent('download', { timeout: 20000 }),
    page.locator('.ctx-menu .sub-menu .sub-opt', { hasText: 'JSON' }).click(),
  ])
  const bigJsonSize = fs.statSync(await bigDl.path()).size
  ok('overflow session (>2MiB) auto-downloads JSON file', bigDl.suggestedFilename().endsWith('.json') && bigJsonSize > 2 * 1024 * 1024)
  ok('overflow download toast explains large size', (await page.locator('#toast').textContent()).includes('已下载'))

  // 永久删除会话（带确认对话框；文件代码不受影响文案）
  const forkRow = page.locator('.se', { hasText: 'fork' }).first()
  const forkSid = await forkRow.getAttribute('data-sid')
  const seCountBeforeDel = await page.locator('.se').count()
  await forkRow.click({ button: 'right' })
  await page.waitForTimeout(150)
  await page.locator('.ctx-menu .ctx-delete').click()
  await page.waitForSelector('.ui-dialog', { timeout: 5000 })
  ok('delete confirm dialog mentions permanent delete', (await page.locator('.ui-dialog').textContent()).includes('永久删除'))
  await page.locator('.ui-dialog__foot .btn.pri.danger').click()
  await page.waitForTimeout(800)
  ok('deleted session gone from sidebar & store', await page.locator(`.se[data-sid="${forkSid}"]`).count() === 0 && (await page.locator('.se').count()) < seCountBeforeDel)

  // 项目右键菜单：在此新建会话 / 添加项目入口
  await page.locator('.ws-row').first().click({ button: 'right' })
  await page.waitForTimeout(150)
  ok('project ctx menu', (await page.locator('.ctx-menu').textContent()).includes('添加项目目录'))
  await shot(page, '23c-project-ctx-menu')
  await page.keyboard.press('Escape')

  // 认证墙（无 cookie 新上下文）
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const p2 = await ctx2.newPage()
  const port = new (globalThis.URL)(BASE_URL).port || '7990'
  await p2.goto(`http://127.0.0.1:${port}/`)
  await p2.waitForTimeout(1200)
  ok('auth wall visible', await p2.locator('.auth-wall').isVisible())
  await shot(p2, '24-auth-wall')
  await ctx2.close()

  // 移动端：自动收起 + 抽屉展开 + scrim 关闭
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(500)
  ok('mobile sidebar auto-collapsed', await page.locator('.side.collapsed').count() === 1)
  await page.locator('.chat-header .icon-btn[title="展开侧边栏"]').click()
  await page.waitForTimeout(350)
  ok('mobile sidebar drawer open', await page.locator('.side.collapsed').count() === 0)
  await shot(page, '25-mobile-drawer')
  await page.locator('.side-scrim').click({ position: { x: 300, y: 400 } })
  await page.waitForTimeout(350)
  ok('mobile scrim closes drawer', await page.locator('.side.collapsed').count() === 1)

  console.log('CONSOLE_ERRORS:', JSON.stringify(consoleErrs.slice(0, 10)))
  console.log(errors.length ? `RESULT: FAIL (${errors.length})` : 'RESULT: ALL PASS')
  await browser.close()
  process.exit(errors.length ? 1 : 0)
})().catch(e => { console.error('FATAL', e); process.exit(2) })
