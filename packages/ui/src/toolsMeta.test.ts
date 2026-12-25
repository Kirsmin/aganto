import { describe, expect, test } from 'bun:test'
import {
  localDiffRows, diffRowsStats, parseUnifiedDiff, previewRows, toolChips, parseReadRows, toolStatus,
} from './toolsMeta'

describe('本地 diff 与统一 diff 解析', () => {
  test('localDiffRows 与 diffRowsStats 统计增删行并折叠远端上下文', () => {
    const oldT = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12'].join('\n')
    const newT = ['l1', 'l2', 'l3', 'l4', 'l5X', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12'].join('\n')
    const rows = localDiffRows(oldT, newT, 2)
    const s = diffRowsStats(rows)
    expect(s).toEqual({ added: 1, removed: 1 })
    expect(rows.some(r => r.type === 'hunk')).toBe(true)
  })

  test('parseUnifiedDiff 过滤 git 元信息头并保留 hunk / 增删行', () => {
    const u = ['diff --git a/a.txt b/a.txt', 'index 111..222 100644', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new', ' ctx'].join('\n')
    const rows = parseUnifiedDiff(u)
    expect(rows).toEqual([
      { type: 'hunk', text: '@@ -1 +1 @@' },
      { type: 'del', text: 'old' },
      { type: 'add', text: 'new' },
      { type: 'context', text: 'ctx' },
    ])
  })

  test('previewRows 支持 Edit old/new 即时预览与 it.preview 优先', () => {
    const rows = previewRows({ tool: 'Edit', argv: { old_string: 'a\nb', new_string: 'a\nc' } })
    expect(rows.some(r => r.type === 'del' && r.text === 'b')).toBe(true)
    expect(rows.some(r => r.type === 'add' && r.text === 'c')).toBe(true)
  })
})

describe('工具行 chip 与状态', () => {
  test('Edit 未加载完整 diff 时即可从 argv 得出 +A −D chip', () => {
    const t = { callId: 'c1', tool: 'Edit', started: { payload: { argv: { file_path: 'a.txt', old_string: 'x\ny', new_string: 'z' } } }, finished: { payload: { outcome: 'ok' } } }
    expect(toolChips('Edit', t)).toEqual([{ text: '+1', tone: 'add' }, { text: '−2', tone: 'del' }])
  })

  test('Grep 无匹配显示「无匹配」，Read 行数 chip 统计非空行', () => {
    const g = { callId: 'g', tool: 'Grep', started: { payload: { argv: {} } }, finished: { payload: { outcome: 'ok', result: 'no matches' } } }
    expect(toolChips('Grep', g)).toEqual([{ text: '无匹配', tone: 'faint' }])
    const r = { callId: 'r', tool: 'Read', started: { payload: { argv: {} } }, finished: { payload: { outcome: 'ok', result: '     1→a\n     2→b' } } }
    expect(toolChips('Read', r)).toEqual([{ text: '2 行', tone: 'faint' }])
  })

  test('工具状态机：running / ok / error / cancelled', () => {
    const base = { callId: '1', tool: 'Bash', started: { payload: {} } }
    expect(toolStatus({ ...base, finished: null })).toBe('running')
    expect(toolStatus({ ...base, finished: { payload: { outcome: 'ok' } } })).toBe('ok')
    expect(toolStatus({ ...base, finished: { payload: { outcome: 'indeterminate' } } })).toBe('error')
    expect(toolStatus({ ...base, finished: { payload: { outcome: 'aborted' } } })).toBe('cancelled')
  })

  test('parseReadRows 解析 N→ 行号并容忍尾部非编号说明', () => {
    const rows = parseReadRows('     1→hello\n    12→world\n[PARTIAL] next offset=13')
    expect(rows[0]).toEqual({ no: 1, text: 'hello' })
    expect(rows[1]).toEqual({ no: 12, text: 'world' })
    expect(rows[2]).toEqual({ no: null, text: '[PARTIAL] next offset=13' })
  })
})
