import { describe, test, expect, afterEach } from 'bun:test'
import * as path from 'node:path'
import { Store } from '@aganto/store'
import { DEFAULT_PROFILE, DEFAULT_SYSTEM_PROMPT, LEGACY_DEFAULT_SYSTEM_PROMPT } from '@aganto/schema'
import { mkTmpDir } from './test-utils.js'
import { Config } from './settings.js'
import { Host } from './host.js'
import { TODO_PROMPT, SUBAGENT_PROMPT } from './runloop.js'

const cleanups: Array<() => void> = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function profileRow(id: string, systemPrompt: string) {
  return { id, name: id, systemPrompt, tools: [], providerId: '', injectAgentsMd: false, params: {} }
}

describe('默认系统提示词精简与子代理特性注入', () => {
  test('新默认提示词显著短于旧版默认提示词', () => {
    expect(DEFAULT_SYSTEM_PROMPT.length).toBeLessThan(LEGACY_DEFAULT_SYSTEM_PROMPT.length * 0.8)
    expect(DEFAULT_SYSTEM_PROMPT).not.toBe(LEGACY_DEFAULT_SYSTEM_PROMPT)
  })

  test('存量 default 工作模式仅在对齐旧默认原文时一次性升级落盘，自定义文案与迁移后修改不被覆盖', () => {
    const dir = mkTmpDir('aganto-sysprompt-mig-')
    const store = new Store(dir)
    cleanups.push(() => { try { store.close() } catch {} })
    store.kvSet('profiles', [
      { ...DEFAULT_PROFILE, systemPrompt: LEGACY_DEFAULT_SYSTEM_PROMPT },
      profileRow('custom-default-like', LEGACY_DEFAULT_SYSTEM_PROMPT + '\n自定义追加规则'),
      profileRow('custom', '用户完全自定义的提示词'),
    ])

    const cfg = new Config(store)
    expect(cfg.profile('default')?.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT)
    expect(cfg.profile('custom-default-like')?.systemPrompt).toBe(LEGACY_DEFAULT_SYSTEM_PROMPT + '\n自定义追加规则')
    expect(cfg.profile('custom')?.systemPrompt).toBe('用户完全自定义的提示词')
    // 真实写入 SQLite（绕过 Config 缓存直接读 store）
    const raw = store.kvGet<any[]>('profiles', [])
    expect(raw.find((p) => p.id === 'default')?.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT)

    // 迁移完成后用户再次修改 default，重新构造 Config（重启 Host）不得回滚
    cfg.saveProfiles(cfg.profiles.map((p) => (p.id === 'default' ? { ...p, systemPrompt: '迁移后用户改的新提示词' } : p)))
    const cfg2 = new Config(store)
    expect(cfg2.profile('default')?.systemPrompt).toBe('迁移后用户改的新提示词')
  })

  test('新建库默认工作模式即为新精简提示词；子代理与 Todo 提示段按启用工具挂载', () => {
    const dir = mkTmpDir('aganto-sysprompt-host-')
    const host = new Host({ dataDir: path.join(dir, 'data') })
    cleanups.push(() => { try { host.close() } catch {} })
    expect(host.config.profile('default')?.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT)

    const ws = mkTmpDir('aganto-sysprompt-ws-')
    host.store.putProject({ id: 'p1', path: ws, name: 'w', permission: 'full', createdAt: Date.now() })
    host.store.putSession({
      id: 's1', projectId: 'p1', cwd: ws, parentSession: null, origin: 'user', delegationDepth: 0,
      isSeeded: false, profileId: 'default', name: '', branchId: 'main', createdAt: Date.now(),
    })

    const fullProfile = { ...host.profileFor('s1'), systemPrompt: DEFAULT_SYSTEM_PROMPT, tools: ['subagent', 'TodoWrite'] }
    const sysFull = host.systemPromptFor('s1', fullProfile)
    expect(sysFull).toContain(SUBAGENT_PROMPT)
    expect(sysFull).toContain(TODO_PROMPT)

    const noToolsProfile = { ...fullProfile, tools: ['Read'] }
    const sysPlain = host.systemPromptFor('s1', noToolsProfile)
    expect(sysPlain).not.toContain(SUBAGENT_PROMPT)
    expect(sysPlain).not.toContain(TODO_PROMPT)
  })
})
