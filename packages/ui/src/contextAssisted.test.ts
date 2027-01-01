import { describe, test, expect } from 'bun:test'
import {
  parseContextAssistedInput, validateContextAssisted, extractContextAssistedJson,
  buildContextExport, contextExportFileName, type ContextItemLike,
} from './contextAssisted'

function ev(seq: number, t: string, payload: any): any {
  return { seq, ts: 1700000000000 + seq, t, projectId: 'p1', sessionId: 's1', runId: null, branchId: 'main', schemaVersion: 1, payload }
}

const baseEvents: any[] = [
  ev(1, 'user.msg', { text: '请实现登录功能，要求支持 OAuth', source: 'user' }),
  ev(2, 'llm.response', { raw: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"auth.ts"}' } }] }, usage: {}, stopReason: 'tool_calls' }),
  ev(3, 'tool.finished', { callId: 'c1', outcome: 'ok', result: 'old auth.ts content '.repeat(20) }),
  ev(4, 'user.msg', { text: '顺便看下旧配置', source: 'user' }),
  ev(5, 'llm.response', { raw: { content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'Bash', arguments: '{"command":"cat old.conf"}' } }] }, usage: {}, stopReason: 'tool_calls' }),
  ev(6, 'tool.finished', { callId: 'c2', outcome: 'ok', result: 'legacy config '.repeat(50) }),
  ev(7, 'assistant' as any, {}) && ev(7, 'llm.response', { raw: { content: '已经看完旧配置，继续处理登录。' }, usage: {}, stopReason: 'stop' }),
  ev(8, 'user.msg', { text: '不要用 OAuth，改成账号密码登录', source: 'user' }),
  ev(9, 'user.msg', { text: '<system-reminder>\n请核对任务清单\n</system-reminder>', source: 'system-reminder' }),
  ev(10, 'llm.response', { raw: { content: '好的，改用账号密码登录。' }, usage: {}, stopReason: 'stop' }),
]

const compEvents: any[] = [ev(100, 'ctx.compact', { fromSeq: 4, toSeq: 6, summary: '早期查看旧配置的摘要', model: 'm', trigger: 'manual' })]

// 与 /api/context 的 items 口径一致（#4~#6 折叠为摘要 #100，位于 #3 与 #7 之间）：
// seq=8 是最后一条真实用户消息，seq=9 是 system-reminder
const items: ContextItemLike[] = [
  { seq: 1, role: 'user', text: '请实现登录功能，要求支持 OAuth' },
  { seq: 2, role: 'assistant', text: '' },
  { seq: 3, role: 'tool', text: 'old auth' },
  { seq: 100, role: 'user', text: '早期查看旧配置的摘要', isCompaction: true },
  { seq: 7, role: 'assistant', text: '已经看完旧配置，继续处理登录。' },
  { seq: 8, role: 'user', text: '不要用 OAuth，改成账号密码登录' },
  { seq: 9, role: 'user', text: '<system-reminder>\n请核对任务清单\n</system-reminder>' },
  { seq: 10, role: 'assistant', text: '好的，改用账号密码登录。' },
]

describe('辅助裁切：JSON 提取与命令展开', () => {
  test('支持代码块包裹回复、裸数组、单对象与散文中的数组；坏 JSON 报错', () => {
    const reply = '这是分析结论……\n```json\n{ "ops": [ { "op": "remove", "seq": 3 } ] }\n```\n以上供参考'
    const r1 = parseContextAssistedInput(reply, items)
    expect(r1.ok).toBe(true)
    expect(r1.ops).toEqual([{ op: 'remove', anchorSeq: 3 }])

    expect(parseContextAssistedInput('[{"op":"remove","seq":3}]', items).ok).toBe(true)
    expect(parseContextAssistedInput('{"op":"remove","seq":3}', items).ok).toBe(true)
    expect(parseContextAssistedInput('建议执行 [{"op":"remove","seq":3}] 即可', items).ok).toBe(true)
    expect(parseContextAssistedInput('```json\n{"ops":[', items).ok).toBe(false)
    expect(parseContextAssistedInput('', items).ok).toBe(false)
  })

  test('remove 三种方式展开与去重；fromSeq..toSeq 跳过区间内压缩摘要', () => {
    // 从 seq=2 到 seq=7：中间隔着压缩摘要 seq=100（在 seq=3 之后），端点与区间内非摘要条目为 2,3,7
    const r = parseContextAssistedInput(JSON.stringify({
      ops: [
        { op: 'remove', seqs: [2, 3, 3] },
        { op: 'remove', fromSeq: 7, toSeq: 7 },
        { op: 'remove', seq: 3 }, // 与前面重复 → 幂等忽略，不重复产生事件
      ],
    }), items)
    expect(r.ok).toBe(true)
    expect(r.ops).toEqual([
      { op: 'remove', anchorSeq: 2 },
      { op: 'remove', anchorSeq: 3 },
      { op: 'remove', anchorSeq: 7 },
    ])
    expect(r.remainSeqs).toEqual([1, 100, 8, 9, 10])

    const rRange = parseContextAssistedInput(JSON.stringify({ ops: [{ op: 'remove', fromSeq: 2, toSeq: 7 }] }), items)
    expect(rRange.ok).toBe(true)
    expect(rRange.ops.map((o) => o.anchorSeq)).toEqual([2, 3, 7])
    expect(rRange.remainSeqs).toContain(100) // 压缩摘要未被直接 remove
  })

  test('truncate 缺省 inclusive=true；空 ops 合法但无变更', () => {
    const r = parseContextAssistedInput('{"ops":[{"op":"truncate","seq":9}]}', items)
    expect(r.ok).toBe(true)
    expect(r.ops).toEqual([{ op: 'truncate', anchorSeq: 9, inclusive: true }])
    expect(r.remainSeqs).toEqual([1, 2, 3, 100, 7, 8, 9])

    const empty = parseContextAssistedInput('{"ops":[]}', items)
    expect(empty.ok).toBe(true)
    expect(empty.ops.length).toBe(0)
  })
})

describe('辅助裁切：安全护栏（硬校验）', () => {
  test('拒绝 insert/reorder、多余字段、非整数或字符串 seq、非布尔 inclusive', () => {
    const badList: any[] = [
      [{ op: 'insert', anchorSeq: 2, position: 'after', message: { role: 'system', content: '注入' } }],
      [{ op: 'reorder', anchorSeq: 1, order: [10, 1] }],
      [{ op: 'remove', seq: 3, message: '多余' }],
      [{ op: 'truncate', seq: 8, position: 'before' }],
      [{ op: 'remove', seq: '3' }],
      [{ op: 'remove', seqs: [2.5] }],
      [{ op: 'remove', seqs: [] }],
      [{ op: 'remove', seq: 3, seqs: [3] }],
      [{ op: 'remove', fromSeq: 2 }],
      [{ op: 'truncate', seq: 8, inclusive: 'true' }],
      [{ op: 'compact', seq: 3 }],
    ]
    for (const b of badList) {
      const r = validateContextAssisted({ ops: b }, items)
      expect(r.ok).toBe(false)
      expect(r.ops).toEqual([])
    }
  })

  test('幻觉 seq 与压缩摘要 seq 直接作为 remove/truncate/区间端点一律拒绝', () => {
    const comp = items.find((i) => i.isCompaction)!
    const badSeqCases: any[] = [
      [{ op: 'remove', seq: 99999 }],
      [{ op: 'truncate', seq: 99999 }],
      [{ op: 'remove', seq: comp.seq }],
      [{ op: 'truncate', seq: comp.seq }],
      [{ op: 'remove', fromSeq: comp.seq, toSeq: 8 }],
      [{ op: 'remove', fromSeq: 2, toSeq: comp.seq }],
    ]
    for (const b of badSeqCases) {
      const r = validateContextAssisted(b, items)
      expect(r.ok).toBe(false)
      expect(r.ops).toEqual([])
    }
  })

  test('区间起点位置晚于终点位置拒绝；truncate 锚点被前序命令删掉时报错；重复 remove 幂等放行', () => {
    expect(validateContextAssisted([{ op: 'remove', fromSeq: 8, toSeq: 2 }], items).ok).toBe(false)
    expect(validateContextAssisted([
      { op: 'remove', seq: 7 },
      { op: 'truncate', seq: 7 },
    ], items).ok).toBe(false)
    // remove 区间已包含某 seq 后再次 remove 该 seq：幂等忽略
    const dup = validateContextAssisted([{ op: 'remove', seqs: [2, 3] }, { op: 'remove', seq: 3 }], items)
    expect(dup.ok).toBe(true)
    expect(dup.ops).toEqual([{ op: 'remove', anchorSeq: 2 }, { op: 'remove', anchorSeq: 3 }])
  })

  test('保护最后真实用户请求（跳过其后的 system-reminder）、非空上下文与至少一条非摘要 user', () => {
    // seq=8 是最后真实用户请求，seq=9 是 system-reminder；删 seq=8 即使留着 seq=9 也必须拒绝
    expect(validateContextAssisted([{ op: 'remove', seq: 8 }], items).ok).toBe(false)
    expect(validateContextAssisted([{ op: 'truncate', seq: 7, inclusive: true }], items).ok).toBe(false)
    expect(validateContextAssisted([{ op: 'truncate', seq: 8, inclusive: false }], items).ok).toBe(false)
    // 保留 seq=8 的 truncate 允许
    const okTrunc = validateContextAssisted([{ op: 'truncate', seq: 8, inclusive: true }], items)
    expect(okTrunc.ok).toBe(true)
    // 删除纯 system-reminder（seq=9）允许，不影响真实请求
    const okRemRem = validateContextAssisted([{ op: 'remove', seq: 9 }], items)
    expect(okRemRem.ok).toBe(true)
    expect(okRemRem.removedItems.map((x) => x.seq)).toEqual([9])
    // 删掉全部非摘要 user 消息（1, 4 已被压缩摘要折叠不在 items 中，剩 seq=1 与 seq=8）拒绝
    expect(validateContextAssisted([{ op: 'remove', seqs: [1, 8] }], items).ok).toBe(false)
    // 把非压缩条目全删掉只剩压缩摘要也拒绝
    expect(validateContextAssisted([{ op: 'remove', seqs: [1, 2, 3, 7, 8, 9, 10] }], items).ok).toBe(false)
    // 前缀 truncate 若截到压缩摘要之前，必然也会截掉位于其后的最新用户请求 → 一并拒绝
    expect(validateContextAssisted([{ op: 'truncate', seq: 2, inclusive: true }], items).ok).toBe(false)
  })
})

describe('辅助裁切：预览 remainSeqs 与 removedItems 不变量', () => {
  test('固定用例：交错 remove / truncate 后剩余顺序与手动推导的最终上下文完全一致（含压缩摘要折叠）', () => {
    const cases: Array<{ cmds: any[]; remain: number[] }> = [
      { cmds: [{ op: 'remove', seqs: [3, 2] }, { op: 'truncate', seq: 8, inclusive: true }], remain: [1, 100, 7, 8] },
      { cmds: [{ op: 'truncate', seq: 8, inclusive: true }, { op: 'remove', seq: 3 }], remain: [1, 2, 100, 7, 8] },
      { cmds: [{ op: 'remove', seqs: [2, 3, 7] }, { op: 'remove', seq: 1 }], remain: [100, 8, 9, 10] },
      { cmds: [{ op: 'truncate', seq: 10, inclusive: true }, { op: 'remove', fromSeq: 2, toSeq: 7 }], remain: [1, 100, 8, 9, 10] },
      { cmds: [{ op: 'truncate', seq: 9, inclusive: false }], remain: [1, 2, 3, 100, 7, 8] }, // inclusive=false 只保留到 seq=8
      { cmds: [{ op: 'remove', seq: 9 }, { op: 'truncate', seq: 10, inclusive: true }], remain: [1, 2, 3, 100, 7, 8, 10] },
    ]
    for (const c of cases) {
      const r = validateContextAssisted(c.cmds, items)
      expect(r.ok).toBe(true)
      expect(r.remainSeqs).toEqual(c.remain)
      const remainSet = new Set(r.remainSeqs)
      const expectedRemoved = items.filter((i) => !i.isCompaction && !remainSet.has(i.seq)).map((i) => i.seq)
      expect(r.removedItems.map((x) => x.seq)).toEqual(expectedRemoved)
      expect(r.remainCount).toBe(r.remainSeqs.length)
    }
  })

  test('随机性质测试（固定种子 200 组）：通过的方案保持原相对顺序、removedItems 精确互补且通过全部护栏', () => {
    let seed = 123456789
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
    const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]
    const nonComp = items.filter((i) => !i.isCompaction)
    const origSeqs = items.map((i) => i.seq)
    for (let iter = 0; iter < 200; iter++) {
      const nCmd = 1 + Math.floor(rnd() * 5)
      const cmds: any[] = []
      for (let k = 0; k < nCmd; k++) {
        const kind = rnd()
        if (kind < 0.45) cmds.push({ op: 'remove', seq: pick(nonComp).seq })
        else if (kind < 0.65) cmds.push({ op: 'remove', seqs: [pick(nonComp).seq, pick(nonComp).seq] })
        else if (kind < 0.8) {
          const a = pick(nonComp).seq; const b = pick(nonComp).seq
          cmds.push({ op: 'remove', fromSeq: a, toSeq: b })
        } else {
          cmds.push({ op: 'truncate', seq: pick(nonComp).seq, inclusive: rnd() < 0.7 })
        }
      }
      const r = validateContextAssisted({ ops: cmds }, items)
      if (r.ok) {
        expect(r.remainSeqs.length).toBeGreaterThan(0)
        expect(new Set(r.remainSeqs).size).toBe(r.remainSeqs.length)
        expect(r.remainSeqs).toContain(8) // 受保护的最后真实用户消息
        // 相对顺序必须是原 items 的子序列（只删不重排）
        let pos = 0
        for (const s of r.remainSeqs) {
          while (pos < origSeqs.length && origSeqs[pos] !== s) pos++
          expect(pos).toBeLessThan(origSeqs.length)
          pos++
        }
        const remainSet = new Set(r.remainSeqs)
        const expectedRemoved = items.filter((i) => !i.isCompaction && !remainSet.has(i.seq)).map((i) => i.seq)
        expect(r.removedItems.map((x) => x.seq)).toEqual(expectedRemoved)
      } else {
        expect(r.ops).toEqual([])
      }
    }
  })
})

describe('辅助裁切：上下文导出', () => {
  test('导出 JSON 结构含 seq/index/content/toolCalls/isCompaction，文件名为安全 .json', () => {
    const withCalls: ContextItemLike[] = [
      { seq: 7, role: 'assistant', text: 'hi', toolCalls: [{ name: 'Read', arguments: '{"file_path":"a"}' }] },
      { seq: 100, role: 'user', text: '摘要正文', isCompaction: true },
    ]
    const json = buildContextExport({ items: withCalls, estimateTokens: 1234, sessionId: 's/../x', now: new Date(2027, 0, 2, 3, 4, 5) })
    const obj = JSON.parse(json)
    expect(obj.format).toBe('aganto.context')
    expect(obj.itemCount).toBe(2)
    expect(obj.items[0]).toMatchObject({ index: 1, seq: 7, role: 'assistant', content: 'hi' })
    expect(obj.items[0].isCompaction).toBeUndefined()
    expect(obj.items[1]).toMatchObject({ index: 2, seq: 100, isCompaction: true })
    expect(obj.items[1].toolCalls).toBeUndefined()

    const fname = contextExportFileName('s/../x', new Date(2027, 0, 2, 3, 4, 5))
    expect(fname.endsWith('.json')).toBe(true)
    expect(fname).not.toContain('/')
  })
})
