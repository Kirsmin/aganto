// E2E：目录浏览选择添加项目 / 执行器工具集 / 计划模式沙箱+按钮批准+拒绝反馈 / @ 提及 / 输入历史 / Ctrl+F / 选中引用
// 断言基于 DOM class/data 属性、input value、接口事件与磁盘文件，不断言 UI 文案。
const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')

const CHROME_CANDIDATES = [process.env.CHROMIUM_PATH, process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean)
const CHROME_EXE = CHROME_CANDIDATES.find((p) => fs.existsSync(p))
const LAUNCH_OPTS = { args: ['--no-sandbox'], ...(CHROME_EXE ? { executablePath: CHROME_EXE } : {}) }

const URL = process.argv[2]
const WS = process.env.WORKSPACE_DIR
const SHOTS = process.env.SHOTS_DIR || '/tmp/aganto-shots-plan'
fs.mkdirSync(SHOTS, { recursive: true })
const errors = []
function ok(name, cond) { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) errors.push(name) }
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png` }); console.log(`SHOT ${name}`) }

async function sessionEvents(page, sessionId) {
  return page.evaluate(async (id) => {
    const r = await fetch(`/api/session/${encodeURIComponent(id)}?cursor=0`, { credentials: 'same-origin' })
    if (!r.ok) throw new Error('session fetch failed ' + r.status)
    return r.json()
  }, sessionId)
}
async function bootstrapProjects(page) {
  return page.evaluate(async () => {
    const r = await fetch('/api/bootstrap-state', { credentials: 'same-origin' })
    return (await r.json()).projects
  })
}
async function currentSessionId(page) {
  await page.waitForFunction(() => document.querySelector('.ch-ses') && !document.querySelector('.ch-ses').textContent.includes('无会话'), null, { timeout: 10000 })
  return page.evaluate(async () => {
    const r = await fetch('/api/sessions', { credentials: 'same-origin' })
    const j = await r.json()
    const active = document.querySelector('.se.on')?.getAttribute('data-sid')
    if (active) return active
    const s = (j.sessions || []).filter((x) => !x.parentSession).sort((a, b) => b.createdAt - a.createdAt)
    return s[0]?.id || ''
  })
}
async function waitRunIdle(page, timeout = 20000) {
  await page.waitForFunction(() => !document.querySelector('.stop-wrap'), null, { timeout })
}

;(async () => {
  const browser = await chromium.launch(LAUNCH_OPTS)
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const consoleErrs = []
  page.on('console', (m) => { if (m.type() === 'error') consoleErrs.push(m.text()) })
  page.on('pageerror', (e) => consoleErrs.push('PAGEERROR: ' + e.message))

  try {
    await page.goto(URL)
    await page.waitForSelector('.app', { timeout: 10000 })
    await page.waitForTimeout(500)

    // ---------- 1. 添加项目目录：浏览、进入、新建文件夹、搜索/路径、多选 ----------
    const pickerParent = path.join(path.dirname(WS), 'picker-parent')
    fs.mkdirSync(path.join(pickerParent, 'sub-alpha'), { recursive: true })
    fs.mkdirSync(path.join(pickerParent, 'sub-beta'), { recursive: true })
    fs.writeFileSync(path.join(pickerParent, 'note.txt'), 'not a dir')

    await page.locator('.side-section .icon-btn[title="添加项目目录"]').click()
    await page.waitForSelector('.fp .fp-path-input', { timeout: 8000 })
    await page.waitForFunction(() => document.querySelector('.fp-path-input')?.value.length > 0, null, { timeout: 8000 })
    await page.fill('.fp .fp-path-input', pickerParent)
    await page.press('.fp .fp-path-input', 'Enter')
    await page.waitForSelector(`.fp-row[data-path="${pickerParent}/sub-alpha"]`, { timeout: 8000 })
    const hasFileRow = await page.locator(`.fp-row[data-path="${pickerParent}/note.txt"]`).count()
    ok('folder picker lists only directories (no note.txt row)', hasFileRow === 0)

    await page.click(`.fp-row[data-path="${pickerParent}/sub-alpha"]`)
    await page.waitForFunction((p) => document.querySelector('.fp-path-input')?.value === p, path.join(pickerParent, 'sub-alpha'), { timeout: 8000 })

    await page.click('.fp-new-btn')
    await page.waitForSelector('.fp-create-input')
    await page.fill('.fp-create-input', 'created-nested')
    await page.press('.fp-create-input', 'Enter')
    const nestedAbs = path.join(pickerParent, 'sub-alpha', 'created-nested')
    await page.waitForFunction((p) => document.querySelector('.fp-path-input')?.value === p, nestedAbs, { timeout: 8000 })
    ok('new folder created on disk and navigated into', fs.existsSync(nestedAbs))
    // 新建条 Esc 只取消条/或已关闭，不能误关外层 Dialog；再开一次新建条按 Esc 验证
    await page.click('.fp-new-btn')
    await page.waitForSelector('.fp-create-input')
    await page.press('.fp-create-input', 'Escape')
    await page.waitForTimeout(150)
    ok('Esc inside create bar cancels bar without closing project dialog', (await page.locator('.fp-create-input').count()) === 0 && (await page.locator('.fp .fp-list').count()) === 1)

    await page.click('.fp-pathbar > button.icon-btn') // 上一级 → sub-alpha
    await page.waitForFunction((p) => document.querySelector('.fp-path-input')?.value === p, path.join(pickerParent, 'sub-alpha'), { timeout: 8000 })
    await page.click('.fp-pathbar > button.icon-btn') // 再上一级 → picker-parent
    await page.waitForFunction((p) => document.querySelector('.fp-path-input')?.value === p, fs.realpathSync(pickerParent), { timeout: 8000 })
    await shot(page, '30-folder-picker')
    // 多选两个子目录
    await page.click(`.fp-row[data-path="${fs.realpathSync(pickerParent)}/sub-beta"] .fp-check`)
    await page.click(`.fp-row[data-path="${fs.realpathSync(pickerParent)}/sub-alpha"] .fp-check`)
    ok('multi select shows 2 checked', (await page.locator('.fp-check:checked').count()) === 2)
    await page.click('.fp-submit')
    await page.waitForSelector('.fp', { state: 'detached', timeout: 10000 })
    const projs = await bootstrapProjects(page)
    const rpParent = fs.realpathSync(pickerParent)
    ok('both selected subdirectories added as projects via API', projs.some((p) => p.path === rpParent + '/sub-alpha') && projs.some((p) => p.path === rpParent + '/sub-beta'))

    // 切回预置 ws 项目草稿（用项目行「在此项目新建会话」按钮）
    const wsRealEarly = fs.realpathSync(WS)
    const wsRow = page.locator(`.ws-row[title="${wsRealEarly}"]`)
    await wsRow.hover()
    await wsRow.locator('.ws-plus').click({ force: true })
    await page.waitForTimeout(500)

    // ---------- 2. 执行器工作模式：pill 选择、不被打开旧会话覆盖默认、4 工具请求 ----------
    await page.fill('.ph', '预热会话消息')
    await page.press('.ph', 'Enter')
    await waitRunIdle(page)
    await page.waitForSelector('.se', { timeout: 10000 })

    await page.click('.btn-new-chat')
    await page.waitForTimeout(300)
    const profileOutsideCard = await page.evaluate(() => {
      const pill = document.querySelector('.profile-pill')
      const card = document.querySelector('.composer-card')
      if (!pill || !card) return false
      return !card.contains(pill) && pill.getBoundingClientRect().bottom <= card.getBoundingClientRect().top + 1
    })
    ok('profile selector is placed above composer card', profileOutsideCard)
    await page.click('.profile-pill')
    await page.waitForSelector('.prof-menu [data-profile-id="executor"]')
    await page.click('.prof-menu [data-profile-id="executor"]')
    ok('profile pill switches draft to executor', (await page.locator('.profile-pill').getAttribute('data-current-profile')) === 'executor')

    // 打开旧会话再回草稿：默认模式不被污染，且查看旧会话时显示旧会话自己的模式
    const oldSid = await page.locator('.se').first().getAttribute('data-sid')
    await page.click(`.se[data-sid="${oldSid}"]`)
    await page.waitForFunction(() => document.querySelector('.profile-pill')?.getAttribute('data-current-profile') === 'default', null, { timeout: 8000 })
    await page.click('.btn-new-chat')
    await page.waitForTimeout(300)
    ok('opening old session shows its profile and keeps draft default executor intact', (await page.locator('.profile-pill').getAttribute('data-current-profile')) === 'executor')

    await page.fill('.ph', '@hello')
    await page.waitForSelector('.mention-menu .mention-item', { timeout: 8000 })
    const helloItem = page.locator('.mention-menu .mention-item', { hasText: 'hello.txt' }).first()
    ok('mention menu finds hello.txt', (await helloItem.count()) === 1)
    await helloItem.dispatchEvent('mousedown')
    await page.waitForSelector('.ref-item[data-ref-path]', { timeout: 5000 })
    await page.type('.ph', ' E2E_EXECUTOR_PROBE')
    await page.click('.send')
    await waitRunIdle(page)
    const execSid = await currentSessionId(page)
    const execState = await sessionEvents(page, execSid)
    const execReq = execState.events.filter((e) => e.t === 'llm.request').pop()
    const execToolNames = (execReq?.payload?.raw?.tools || []).map((t) => t.function?.name).sort()
    ok('executor LLM request has exactly Bash/Edit/git/Read tools', JSON.stringify(execToolNames) === JSON.stringify(['Bash', 'Edit', 'git', 'Read'].sort()))
    const execUserMsg = execState.events.filter((e) => e.t === 'user.msg' && e.payload?.source === 'user').pop()
    ok('mention contextRefs persisted on user.msg event', Array.isArray(execUserMsg?.payload?.contextRefs) && execUserMsg.payload.contextRefs.some((p) => p.includes('hello.txt')))
    ok('mention chip rendered on sent user bubble', (await page.locator('.u-bub .u-ref-chip').count()) >= 1)

    // ---------- 3. 输入历史（↑↓ 召回） ----------
    await page.fill('.ph', 'HIST_MSG_ONE')
    await page.press('.ph', 'Enter')
    await waitRunIdle(page)
    await page.fill('.ph', 'HIST_MSG_TWO')
    await page.press('.ph', 'Enter')
    await waitRunIdle(page)
    await page.click('.ph')
    await page.keyboard.press('ArrowUp')
    const h1 = await page.inputValue('.ph')
    await page.keyboard.press('ArrowUp')
    const h2 = await page.inputValue('.ph')
    await page.keyboard.press('ArrowDown')
    const h3 = await page.inputValue('.ph')
    ok('input history recall older/newer restores values', h1 === 'HIST_MSG_TWO' && h2 === 'HIST_MSG_ONE' && h3 === 'HIST_MSG_TWO')
    // 清掉召回草稿
    await page.fill('.ph', '')

    // ---------- 4. Ctrl+F 会话内查找与 Esc 不误中断 ----------
    await page.keyboard.press('Control+f')
    await page.waitForSelector('.find-bar')
    await page.fill('.find-input', 'HIST_MSG_TWO')
    await page.waitForTimeout(250)
    const fc = (await page.locator('[data-testid="find-count"]').textContent() || '').trim()
    ok('Ctrl+F find shows non-zero match count', fc !== '0/0' && /\d/.test(fc))
    await page.press('.find-input', 'Escape')
    await page.waitForTimeout(150)
    ok('Esc in find input closes find bar and does not start/stop run', (await page.locator('.find-bar').count()) === 0 && (await page.locator('.stop-wrap').count()) === 0)

    // ---------- 5. 选中引用到输入框 ----------
    await page.evaluate(() => {
      const vis = Array.from(document.querySelectorAll('.a-visible'))
      const host = vis.length ? vis[vis.length - 1] : document.querySelector('.a-msg')
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      while (node && !node.textContent.trim()) node = walker.nextNode()
      if (!node) return
      const range = document.createRange()
      range.selectNodeContents(node)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      document.querySelector('.chat-scroll').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    await page.waitForSelector('.quote-pop', { timeout: 5000 })
    await page.click('.quote-pop')
    const quoted = await page.inputValue('.ph')
    ok('selection quote inserts markdown blockquote into composer', quoted.includes('> '))
    await page.fill('.ph', '')

    // ---------- 6. 计划模式：策略拦写 + 按钮拒绝带意见 + 再呈递 + 按钮同意执行（full 档也不绕过） ----------
    // 新建干净草稿，选 default 模式并在草稿预开计划模式；把当前 ws 项目权限设为 full 检验 full 不绕过
    await page.click('.btn-new-chat')
    await page.waitForTimeout(300)
    await page.click('.profile-pill')
    await page.click('.prof-menu [data-profile-id="default"]')
    const wsReal = fs.realpathSync(WS)
    await page.evaluate(async (wsPath) => {
      const b = await (await fetch('/api/bootstrap-state')).json()
      const proj = b.projects.find((p) => p.path === wsPath)
      await fetch('/api/permission', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: proj.id, mode: 'full' }) })
    }, wsReal)
    await page.waitForTimeout(250)

    await page.click('[data-testid="plan-mode-toggle"]')
    await page.waitForFunction(() => document.querySelector('[data-testid="plan-mode-toggle"]')?.getAttribute('aria-pressed') === 'true')
    ok('plan mode enabled without composer notice banner', await page.locator('.plan-active-note').count() === 0)
    await page.fill('.ph', 'E2E_PLAN_FLOW 开始计划任务')
    await page.click('.send')

    await page.waitForSelector('[data-testid="plan-card"]', { timeout: 20000 })
    ok('plan mode Write attempt did not write forbidden file', !fs.existsSync(path.join(WS, 'e2e-forbidden-plan.txt')))
    ok('plan mode Bash policy block could not write canary file', !fs.existsSync(path.join(WS, 'e2e-canary-should-not-exist.txt')))
    ok('plan mode still active while plan card pending', (await page.locator('[data-testid="plan-mode-toggle"]').getAttribute('aria-pressed')) === 'true')
    ok('plan card shows first version content', ((await page.locator('.plan-card .pc-body').textContent()) || '').includes('E2E_PLAN_V1'))
    await shot(page, '31-plan-card-v1')

    await page.fill('.plan-feedback-input', '请加入额外校验步骤')
    await page.click('[data-action="reject-plan"]')
    await page.waitForFunction(() => (document.querySelector('.plan-card .pc-body')?.textContent || '').includes('E2E_PLAN_V2_REVISED'), null, { timeout: 20000 })
    ok('after reject plan mode stays on', (await page.locator('[data-testid="plan-mode-toggle"]').getAttribute('aria-pressed')) === 'true')
    ok('still no forbidden files written during rejected revision', !fs.existsSync(path.join(WS, 'e2e-forbidden-plan.txt')))

    await page.click('[data-action="approve-plan"]')
    await waitRunIdle(page, 20000)
    await page.waitForFunction(() => document.querySelector('[data-testid="plan-mode-toggle"]')?.getAttribute('aria-pressed') === 'false', null, { timeout: 10000 })
    const outFile = path.join(WS, 'e2e-plan-output.txt')
    await page.waitForTimeout(150)
    ok('after approve button model executed Write and target file exists on disk', fs.existsSync(outFile) && fs.readFileSync(outFile, 'utf8') === 'PLAN_APPROVED_DISK_OK')
    ok('forbidden files from pre-approval attempts still never written', !fs.existsSync(path.join(WS, 'e2e-forbidden-plan.txt')))

    const planSess = await page.evaluate(() => document.querySelector('.se.on')?.getAttribute('data-sid') || '')
    if (planSess) {
      const pst = await sessionEvents(page, planSess)
      const decEv = pst.events.find((e) => e.t === 'plan.decided' && e.payload?.decision === 'reject')
      ok('reject feedback persisted in plan.decided event', decEv?.payload?.feedback === '请加入额外校验步骤')
    }

    await shot(page, '32-after-plan-approved')
  } catch (e) {
    console.error('E2E script exception:', e)
    errors.push('exception: ' + (e?.message || e))
  } finally {
    ok('no browser console/page errors', consoleErrs.length === 0)
    if (consoleErrs.length) console.log('CONSOLE_ERRS:', consoleErrs)
    console.log(errors.length ? `RESULT: FAIL (${errors.length})` : 'RESULT: ALL PASS')
    await browser.close()
    process.exit(errors.length ? 1 : 0)
  }
})()
