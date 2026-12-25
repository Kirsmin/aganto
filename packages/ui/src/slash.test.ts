import { describe, expect, test } from 'bun:test'
import { SLASH_COMMANDS, matchCommands, slashQuery, commandById, slashEnterAction, slashWord, slashCompletion } from './commands'
import { fmtRelative, TOOL_GROUPS, TOOL_HINTS, respText } from './utils'
import { TOOL_LABELS } from './toolsMeta'
import { sysKind } from './turns'
import { BUILTIN_TOOL_NAMES } from '@aganto/schema'

describe('斜杠命令', () => {
  test('只有以 / 开头且未输入空格时才算命令态', () => {
    expect(slashQuery('/')).toBe('')
    expect(slashQuery('/con')).toBe('con')
    expect(slashQuery('/context 请帮我')).toBeNull()
    expect(slashQuery('普通文本 / 不是命令')).toBeNull()
    expect(slashQuery('')).toBeNull()
    expect(slashQuery('/new\n第二行')).toBe('new')
  })

  test('按 scope 过滤：无会话时不给会话级命令，未运行时不给停止命令', () => {
    const idle = matchCommands('', { session: false, running: false }).map(c => c.id)
    expect(idle).not.toContain('usage')
    expect(idle).not.toContain('stop')
    expect(idle).toContain('new')
    const running = matchCommands('', { session: true, running: true }).map(c => c.id)
    expect(running).toContain('stop')
    expect(running).toContain('archive')
  })

  test('按 id / 标题 / 说明匹配', () => {
    expect(matchCommands('sto', { session: true, running: true }).map(c => c.id)).toContain('stop')
    expect(matchCommands('停止', { session: true, running: true }).map(c => c.id)).toContain('stop')
    // 新增 /compact 后「上下文」会同时命中裁切与压缩两个命令
    expect(matchCommands('上下文', { session: true, running: false }).map(c => c.id)).toEqual(['context', 'compact'])
    expect(matchCommands('__nope__', { session: true, running: true })).toEqual([])
  })

  test('/compact 在有会话时可用', () => {
    expect(matchCommands('compact', { session: true, running: false }).map(c => c.id)).toContain('compact')
    expect(matchCommands('compact', { session: false, running: false }).map(c => c.id)).not.toContain('compact')
  })

  test('Enter 只在完全等于命令名（或命令名+参数）时执行，不劫持 /u 这类路径输入', () => {
    const st = { session: true, running: true }
    expect(slashEnterAction('/usage', st).kind).toBe('run')
    expect(slashEnterAction('/usage ', st).kind).toBe('run')
    expect(slashEnterAction('/USAGE', st).kind).toBe('run')
    expect(slashEnterAction('/u', st).kind).toBe('send')       // 前缀不是命令 → 当普通消息发出去
    expect(slashEnterAction('/usr/local/bin', st).kind).toBe('send')
    expect(slashEnterAction('/notacmd', st).kind).toBe('send')
    expect(slashEnterAction('/', st).kind).toBe('send')
    expect(slashEnterAction('普通消息', st).kind).toBe('send')
    // scope 不满足时不执行（避免空闲时 /stop 吞掉输入）
    expect(slashEnterAction('/stop', { session: true, running: false }).kind).toBe('send')
    expect(slashEnterAction('/new\n第二行', st).kind).toBe('send')
  })

  test('Tab 补全只填命令名，不执行', () => {
    expect(slashCompletion({ id: 'usage', title: '', hint: '', icon: '', scope: 'session' })).toBe('/usage')
    expect(slashWord('/context 帮我裁')).toBe('context')
    expect(slashWord('/usr/bin/node')).toBe('')
    expect(slashWord('普通 /x')).toBe('')
  })

  test('命令表无重复 id 且都能查到', () => {
    const ids = SLASH_COMMANDS.map(c => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const c of SLASH_COMMANDS) expect(commandById(c.id)?.title).toBeTruthy()
  })
})

describe('系统事件分类（Kimi 降噪规则）', () => {
  test('常规过程事件不进分隔线，稀有结构性事件才走分隔线', () => {
    expect(sysKind('run.started')).toBe('hidden')
    expect(sysKind('run.finished')).toBe('hidden')
    expect(sysKind('plan.proposed')).toBe('hidden')
    expect(sysKind('approval.requested')).toBe('hidden')
    expect(sysKind('permission.change')).toBe('divider')
    expect(sysKind('ctx.edit')).toBe('divider')
  })
})

describe('侧栏相对时间', () => {
  const now = new Date(2025, 5, 10, 15, 30).getTime()
  test('刚刚 / 分钟 / 当天时刻 / 昨天 / 更早', () => {
    expect(fmtRelative(now - 10_000, now)).toBe('刚刚')
    expect(fmtRelative(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(fmtRelative(new Date(2025, 5, 10, 9, 5).getTime(), now)).toBe('09:05')
    expect(fmtRelative(new Date(2025, 5, 9, 9, 5).getTime(), now)).toBe('昨天')
    expect(fmtRelative(new Date(2025, 5, 1, 9, 5).getTime(), now)).toBe('6-01')
    expect(fmtRelative(new Date(2024, 11, 31, 9, 5).getTime(), now)).toBe('2024-12-31')
    expect(fmtRelative(0, now)).toBe('')
  })
})

describe('工具与回复文本提取', () => {
  test('分组覆盖全部内置工具且每个工具都有中文说明与短动词', () => {
    const grouped = TOOL_GROUPS.flatMap(g => g.tools)
    expect(new Set(grouped).size).toBe(grouped.length)
    for (const t of BUILTIN_TOOL_NAMES) {
      expect(grouped).toContain(t)
      expect(TOOL_HINTS[t]).toBeTruthy()
      expect(TOOL_LABELS[t]).toBeTruthy()
    }
  })

  test('respText 不把 tool_use 块拼成正文噪音', () => {
    const raw = { content: [{ type: 'text', text: '好的' }, { type: 'tool_use', name: 'Read', input: {} }] }
    expect(respText(raw)).toBe('好的')
    expect(respText({ choices: [{ message: { content: '', tool_calls: [{ id: '1' }] } }] })).toBe('')
  })
})
