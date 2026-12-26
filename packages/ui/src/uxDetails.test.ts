import { describe, test, expect } from 'bun:test'
import { derivePlanState, derivePendingQuestion } from './planState'
import {
  loadInputHistory, appendInputHistory, boundHistoryBytes, createHistoryBrowser, INPUT_HISTORY_KEY,
} from './inputHistory'
import { mentionTokenAt, insertMentionAt } from './mention'
import { pathTargetOf, isAbsoluteLikePathInput, isValidFolderNameClient, joinChildPath } from './folderPath'
import { findTranscriptMatches, totalTranscriptMatches, quoteSelectionText } from './transcriptSearch'
import { planKeyAction } from './approvalKeys'
import { slashEnterAction, slashCompletion, commandById } from './commands'
import { buildTurns } from './turns'
import type { UserTurn } from './turns'

function fakeStorage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)) },
    removeItem: (k: string) => { m.delete(k) },
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  } as unknown as Storage
}

describe('计划/提问前端派生状态', () => {
  test('基准快照 + baseSeq 后增量事件：开关覆盖、退回保留、tool.finished 兜底清除', () => {
    const base = { planMode: false, pendingPlan: null, baseSeq: 10 }
    const events = [
      { seq: 5, t: 'session.plan_mode', payload: { enabled: false } }, // baseSeq 前旧事件不覆盖基准
      { seq: 11, t: 'session.plan_mode', payload: { enabled: true } },
      { seq: 12, t: 'plan.presented', payload: { planId: 'p1', callId: 'c1', plan: '计划1' } },
    ]
    const s1 = derivePlanState(events, base)
    expect(s1.planMode).toBe(true)
    expect(s1.pendingPlan?.planId).toBe('p1')

    const s2 = derivePlanState([...events, { seq: 13, t: 'plan.decided', payload: { planId: 'p1', decision: 'reject' } }], base)
    expect(s2.pendingPlan).toBeNull()
    expect(s2.planMode).toBe(true) // reject 不退出计划模式

    const s3 = derivePlanState([...events, { seq: 13, t: 'tool.finished', payload: { callId: 'c1' } }, { seq: 14, t: 'session.plan_mode', payload: { enabled: false } }], base)
    expect(s3.pendingPlan).toBeNull()
    expect(s3.planMode).toBe(false)
  })

  test('提问派生：question.decided / tool.finished 清除待答', () => {
    const base = { pendingQuestion: null, baseSeq: 0 }
    const evs = [{ seq: 1, t: 'question.presented', payload: { questionId: 'q1', callId: 'c1', questions: [] } }]
    expect(derivePendingQuestion(evs, base)?.questionId).toBe('q1')
    expect(derivePendingQuestion([...evs, { seq: 2, t: 'question.decided', payload: { questionId: 'q1', outcome: 'dismissed' } }], base)).toBeNull()
    expect(derivePendingQuestion([...evs, { seq: 2, t: 'tool.finished', payload: { callId: 'c1' } }], base)).toBeNull()
  })
})

describe('输入历史', () => {
  test('相邻去重、按 scope 隔离、上限裁剪与 localStorage 读写', () => {
    const st = fakeStorage()
    let map = loadInputHistory(st)
    map = appendInputHistory(map, 'session:a', '  first  ', { storage: st })
    map = appendInputHistory(map, 'session:a', 'first', { storage: st })
    map = appendInputHistory(map, 'session:b', 'other', { storage: st })
    expect(map['session:a']).toEqual(['first'])
    expect(loadInputHistory(st)['session:a']).toEqual(['first'])

    let many: Record<string, string[]> = {}
    for (let i = 0; i < 130; i++) many = appendInputHistory(many, 's', `cmd-${i}`, { storage: st })
    expect(many['s'].length).toBe(100)
    expect(many['s'][0]).toBe('cmd-30')

    const bounded = boundHistoryBytes({ a: ['x'.repeat(1000)], b: ['y'.repeat(1000)] }, 600)
    expect(JSON.stringify(bounded).length * 2).toBeLessThan(700)
  })

  test('游标召回：上翻保存进入前草稿、下翻回到底部恢复草稿、切 scope 重置', () => {
    const b = createHistoryBrowser()
    const list = ['one', 'two', 'three']
    expect(b.recallOlder(list, 's1', 'draft-x')).toBe('three')
    expect(b.recallOlder(list, 's1', '')).toBe('two')
    expect(b.recallOlder(list, 's1', '')).toBe('one')
    expect(b.recallOlder(list, 's1', '')).toBeNull() // 到顶停住
    expect(b.recallNewer(list, 's1')).toBe('two')
    expect(b.recallNewer(list, 's1')).toBe('three')
    expect(b.recallNewer(list, 's1')).toBe('draft-x')
    expect(b.isBrowsing()).toBe(false)
  })
})

describe('@ 提及解析与插入', () => {
  test('触发与排除：邮箱/路径不触发，中文后触发，全角＠支持', () => {
    expect(mentionTokenAt('看 @src/fo', 9)).toMatchObject({ query: 'src/fo', start: 2 })
    expect(mentionTokenAt('中文＠src', 6)?.query).toBe('src')
    expect(mentionTokenAt('发邮件给 foo@bar.com', 16)).toBeNull()
    expect(mentionTokenAt('路径 ./@x', 7)).toBeNull()
    expect(mentionTokenAt('邮箱 a@b', 4)).toBeNull()
    // 光标在词中间时只取光标前部分
    const t = mentionTokenAt('@hello world', 4)
    expect(t?.query).toBe('hel')
  })

  test('选中替换词元并插入引用标签', () => {
    const r = insertMentionAt('请看 @comp 实现', { start: 3, end: 8 }, 'Composer.vue', 'src/components/Composer.vue')
    expect(r.text).toBe('请看 @Composer.vue  实现')
    expect(r.cursor).toBeGreaterThan(3)
  })
})

describe('目录选择路径工具', () => {
  test('路径态解析 directory/prefix 与搜索态区分', () => {
    expect(isAbsoluteLikePathInput('/home/u/pr')).toBe(true)
    expect(isAbsoluteLikePathInput('~/pro')).toBe(true)
    expect(isAbsoluteLikePathInput('aganto')).toBe(false)
    const t = pathTargetOf('/home/u/ag', '/home/u')
    expect(t).toEqual({ directory: '/home/u/', prefix: 'ag' })
    const t2 = pathTargetOf('/home/u/proj/', '/home/u')
    expect(t2).toEqual({ directory: '/home/u/proj/', prefix: '' })
    expect(isValidFolderNameClient('valid-dir')).toBe(true)
    expect(isValidFolderNameClient('..')).toBe(false)
    expect(isValidFolderNameClient('a/b')).toBe(false)
    expect(joinChildPath('/tmp/a', 'b')).toBe('/tmp/a/b')
    expect(joinChildPath('/', 'b')).toBe('/b')
  })
})

describe('会话内查找 / 选中引用 / 计划快捷键 / 新斜杠命令', () => {
  test('findTranscriptMatches 命中用户与工具文本并统计次数；quoteSelectionText 加引用前缀', () => {
    const items: any[] = [
      { kind: 'user', key: 'u1', text: 'Alpha beta alpha', source: 'user', attachments: [] },
      { kind: 'assistant', key: 'a1', blocks: [
        { kind: 'text', key: 't1', text: 'ALPHA answer' },
        { kind: 'tool', key: 'k1', tool: { callId: 'c', tool: 'Bash', started: { payload: { argv: { command: 'ls alpha' } } }, finished: { payload: { outcome: 'ok', result: 'alpha.txt' } } } },
      ] },
    ]
    const m = findTranscriptMatches(items, 'alpha')
    expect(m.map((x) => x.itemKey)).toEqual(['u1', 'a1'])
    expect(totalTranscriptMatches(m)).toBeGreaterThanOrEqual(4)
    expect(findTranscriptMatches(items, '')).toEqual([])
    expect(quoteSelectionText('line1\nline2')).toBe('> line1\n> line2')
  })

  test('planKeyAction 遵循不劫持输入框/按钮/IME 规则', () => {
    const base = { hasPending: true, activeTag: 'DIV' }
    expect(planKeyAction({ ...base, key: 'Enter' })).toBe('approve')
    expect(planKeyAction({ ...base, key: 'Enter', ctrlKey: true })).toBe('none')
    expect(planKeyAction({ ...base, key: 'Enter', activeTag: 'INPUT' })).toBe('none')
    expect(planKeyAction({ ...base, key: 'Enter', activeIsActivatable: true })).toBe('none')
    expect(planKeyAction({ ...base, key: 'Escape' })).toBe('reject')
    expect(planKeyAction({ ...base, key: 'Escape', activeTag: 'TEXTAREA' })).toBe('none')
    expect(planKeyAction({ ...base, key: 'Enter', isComposing: true })).toBe('none')
    expect(planKeyAction({ ...base, key: 'Enter', dialogOpen: true })).toBe('none')
  })

  test('新斜杠命令：/plan /fork /undo 精确执行，/export json 带参执行，/compact 参数执行', () => {
    const st = { session: true, running: false }
    expect(slashEnterAction('/plan', st).cmd?.id).toBe('plan')
    expect(slashEnterAction('/fork', st).kind).toBe('run')
    expect(slashEnterAction('/undo', st).kind).toBe('run')
    expect(slashEnterAction('/export', st).kind).toBe('run')
    expect(slashEnterAction('/export json', st).kind).toBe('run')
    expect(commandById('compact')?.takesArgs).toBe(true)
    expect(slashCompletion(commandById('export')!)).toBe('/export ')
  })

  test('system-reminder 的 user.msg 不进时间线气泡或提示条，contextRefs 进入 UserTurn', () => {
    const items = buildTurns([
      { seq: 1, ts: 1, t: 'user.msg', payload: { text: '真用户消息', source: 'user', contextRefs: ['src/a.ts'] } },
      { seq: 2, ts: 2, t: 'user.msg', payload: { text: '隐藏提醒', source: 'system-reminder' } },
      { seq: 3, ts: 3, t: 'user.msg', payload: { text: '子代理结果', source: 'subagent-settled' } },
    ] as any, false)
    const userTurns = items.filter((i): i is UserTurn => i.kind === 'user')
    expect(userTurns.length).toBe(1)
    expect(userTurns[0].contextRefs).toEqual(['src/a.ts'])
    const serialized = JSON.stringify(items)
    expect(serialized).not.toContain('隐藏提醒')
    expect(serialized).toContain('子代理结果') // 代理结果仍作为 cue/notice 可见
  })
})
