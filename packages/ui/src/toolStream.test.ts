import { describe, test, expect } from 'bun:test'
import {
  applyToolSlotDelta, createLiveToolSlot, tokenRatePerSec, estimateDeltaTokens,
  extractEditFields, extractMultiEditFields, extractWriteFields,
  predictToolName, streamingDiffStats, buildLiveToolView, type LiveToolSlot,
} from './toolStream'

describe('流式 JSON 容错提取（未闭合、转义与假键名干扰）', () => {
  test('未闭合字符串可提取 file_path/old_string/new_string，末尾半截转义安全丢弃', () => {
    const f = extractEditFields('{"file_path":"src/comp.ts","old_string":"line1\\nline2')
    expect(f.file_path).toBe('src/comp.ts')
    expect(f.old_string).toBe('line1\nline2')

    expect(extractEditFields('{"file_path":"abc\\').file_path).toBe('abc')
    expect(extractEditFields('{"file_path":"abc\\u4e').file_path).toBe('abc')
    expect(extractEditFields('{"file_path":"\\u4e2d\\u6587"').file_path).toBe('中文')
    expect(extractEditFields('{"file_path":"目录/新文件').file_path).toBe('目录/新文件')
  })

  test('字符串值里含有字面量 "new_string": 与括号不会误判为下一个字段；字段乱序也能提取', () => {
    const oldS = 'const cfg = { "new_string": "fake" };\nconsole.log("}")'
    const partial = JSON.stringify({ old_string: oldS, new_string: 'new content' }).slice(0, -12) // 截掉结尾模拟未完成
    // 直接拼接 file_path 在后的合法未闭合片段
    const raw = `{"old_string":${JSON.stringify(oldS)},"new_string":"行1\\n行2`
    const r = extractEditFields(raw)
    expect(r.old_string).toBe(oldS)
    expect(r.new_string).toBe('行1\n行2')
    expect(partial.length).toBeGreaterThan(0)

    const late = extractEditFields('{"old_string":"a","new_string":"b","file_path":"late/path.ts"')
    expect(late.file_path).toBe('late/path.ts')
    expect(late.new_string).toBe('b')
  })

  test('MultiEdit：file_path 未等 edits 即可读；多条目部分完成与第 N 条流式中途都准确提取', () => {
    // 仅 file_path 刚输出一半时就能显示文件名
    const early = extractMultiEditFields('{"file_path":"src/big.ts')
    expect(early.file_path).toBe('src/big.ts')
    expect(early.edits.length).toBe(0)

    const full1 = JSON.stringify({ old_string: 'a\nb', new_string: 'x\ny\nz', replace_all: false })
    const partial2 = '{"old_string":"q","new_string":"r1\\nr2'
    const raw = `{"edits":[${full1},${partial2},"file_path":"ignored-in-array"],"file_path":"src/big.ts"}`
    // 构造合法且只含 edits + file_path（file_path 在后的乱序）的输入：
    const validOrder = `{"file_path":"src/big.ts","edits":[${full1},${partial2}`
    const m = extractMultiEditFields(validOrder)
    expect(m.file_path).toBe('src/big.ts')
    expect(m.edits.length).toBe(2)
    expect(m.edits[0]).toEqual({ old_string: 'a\nb', new_string: 'x\ny\nz' })
    expect(m.edits[1]).toEqual({ old_string: 'q', new_string: 'r1\nr2' })
    expect(raw.length).toBeGreaterThan(0)

    const afterEdits = extractMultiEditFields('{"edits":[{"old_string":"a","new_string":"b"}],"file_path":"after.ts"}')
    expect(afterEdits.file_path).toBe('after.ts')
    expect(afterEdits.edits.length).toBe(1)
  })

  test('Write 部分 content 提取', () => {
    const w = extractWriteFields('{"file_path":"out.txt","content":"第一行\\n第二行')
    expect(w.file_path).toBe('out.txt')
    expect(w.content).toBe('第一行\n第二行')
  })
})

describe('工具类型预测', () => {
  test('精确名优先、唯一前缀补全、多候选前缀不盲猜', () => {
    expect(predictToolName('Edit', '')).toBe('Edit')
    expect(predictToolName('Multi', '')).toBe('MultiEdit')
    expect(predictToolName('Ed', '')).toBe('Edit')
    expect(predictToolName('Writ', '')).toBe('Write')
    expect(predictToolName('agent_', '')).toBe('')
    expect(predictToolName('mcp_server_custom_tool', '{"x":')).toBe('mcp_server_custom_tool')
  })

  test('无名时按已出现的参数键特征预测（含半键名前缀与 TodoWrite 区分）', () => {
    expect(predictToolName('', '')).toBe('')
    expect(predictToolName('', '{"file_path":"a.ts","old_string":"x')).toBe('Edit')
    expect(predictToolName('', '{"file_path":"a.ts","edits":[')).toBe('MultiEdit')
    expect(predictToolName('', '{"file_path":"a.ts","edits":[{"old_str')).toBe('MultiEdit')
    expect(predictToolName('', '{"file_path":"a.ts","content":"hello')).toBe('Write')
    expect(predictToolName('', '{"command":"ls -la')).toBe('Bash')
    expect(predictToolName('', '{"url":"https://exa')).toBe('web_fetch')
    expect(predictToolName('', '{"action":"revise","edits":[{"index":1')).toBe('TodoWrite')
  })
})

describe('流式 diff 统计与 token 速率', () => {
  test('streamingDiffStats 增删行计数（含尾换行与纯新增）', () => {
    expect(streamingDiffStats('a\nb\nc', 'a\nb\nc')).toEqual({ added: 0, removed: 0 })
    expect(streamingDiffStats('a\nb\nc', 'a\nx\nc')).toEqual({ added: 1, removed: 1 })
    expect(streamingDiffStats('a\n', 'a\nb\n')).toEqual({ added: 1, removed: 0 })
    expect(streamingDiffStats('', 'x\ny')).toEqual({ added: 2, removed: 0 })
  })

  test('applyToolSlotDelta 按 toolIndex 归并同名/无 callId 分片，name-only 先建槽；并行槽位互不串参数', () => {
    const slots: LiveToolSlot[] = []
    applyToolSlotDelta(slots, { toolIndex: 0, toolName: 'Multi', text: '', callId: 'raw_1' }, 1000)
    expect(slots.length).toBe(1)
    expect(slots[0].args).toBe('') // 名字先于参数到达即已建槽
    applyToolSlotDelta(slots, { toolIndex: 1, toolName: 'Bash', text: '{"command":"ls"}' }, 1010)
    applyToolSlotDelta(slots, { toolIndex: 0, text: '{"file_path":"a.ts"}', callId: 'raw_1' }, 1020)
    expect(slots.length).toBe(2)
    const s0 = slots.find((s) => s.index === 0)!
    const s1 = slots.find((s) => s.index === 1)!
    expect(s0.args).toBe('{"file_path":"a.ts"}')
    expect(s1.args).toBe('{"command":"ls"}')

    // 无 toolIndex 的旧流按 callId 各自归组且 index 不冲突
    const legacy: LiveToolSlot[] = []
    applyToolSlotDelta(legacy, { callId: 'a', text: '{"x":1}' }, 1000)
    applyToolSlotDelta(legacy, { callId: 'b', text: '{"y":2}' }, 1001)
    applyToolSlotDelta(legacy, { callId: 'a', text: '' }, 1002)
    expect(legacy.length).toBe(2)
    expect(legacy[0].index).not.toBe(legacy[1].index)
    expect(legacy[0].args).toBe('{"x":1}')
    expect(legacy[1].args).toBe('{"y":2}')
  })

  test('tokenRatePerSec 滑动窗口计算准确，停顿超阈值后平滑衰减为 0', () => {
    const slot = createLiveToolSlot(0, 0)
    // 每秒 400 token（1600 ASCII 字符）
    applyToolSlotDelta(slot ? [slot] : [], { toolIndex: 0, text: 'a'.repeat(1600) }, 1000)
    applyToolSlotDelta([slot], { toolIndex: 0, text: 'b'.repeat(1600) }, 2000)
    const r = tokenRatePerSec(slot, 2000)
    expect(Math.abs(r - 400)).toBeLessThan(2)
    // 停顿 2 秒 → 衰减到一半附近
    const rMid = tokenRatePerSec(slot, 3200) // idle = 1200ms
    expect(rMid).toBeGreaterThan(r * 0.4)
    expect(rMid).toBeLessThan(r * 0.6)
    // 停顿 2.1 秒（now = 4100）→ 归零
    expect(tokenRatePerSec(slot, 4100)).toBe(0)
    expect(estimateDeltaTokens('abcd中文')).toBe(3) // 4*0.25 + 2*1 = 3
  })

  test('buildLiveToolView：Edit 文件名/速度/+a -d，MultiEdit 未等 file_path 完整 JSON 即显示文件名并跨条目累计', () => {
    const now = 2000
    const eSlots: LiveToolSlot[] = []
    applyToolSlotDelta(eSlots, { toolIndex: 0, toolName: 'Edit', text: '' }, now - 500)
    applyToolSlotDelta(eSlots, { toolIndex: 0, text: '{"file_path":"src/views/Foo.vue","old_string":"let a = 1\\n","new_string":"let a = 2\\nlet b = 3\\nlet c = 4\\n' }, now - 100)
    const ev = buildLiveToolView(eSlots[0], now)
    expect(ev.name).toBe('Edit')
    expect(ev.fileName).toBe('Foo.vue')
    expect(ev.isDiff).toBe(true)
    expect(ev.added).toBe(3)
    expect(ev.removed).toBe(1)
    expect(ev.speedText.endsWith('t/s')).toBe(true)

    const mSlots: LiveToolSlot[] = []
    applyToolSlotDelta(mSlots, { toolIndex: 0, toolName: 'MultiEdit', text: '{"file_path":"src/multi.ts","edits":[{"old_string":"one\\n","new_string":"two\\nthree\\n"},{"old_string":"keep\\nold","new_string":"new1' }, now - 200)
    const mv = buildLiveToolView(mSlots[0], now)
    expect(mv.name).toBe('MultiEdit')
    expect(mv.fileName).toBe('multi.ts')
    expect(mv.editsCount).toBe(2)
    expect(mv.added).toBe(3) // 2 + 1（"new1" 尚未换行也算当前新增行）
    expect(mv.removed).toBe(3) // 1（one 被替换）+ 2（keep/old 两行被替换）

    // 只有半截 file_path 时 MultiEdit 文件名与类型也已显示
    const earlyM: LiveToolSlot[] = []
    applyToolSlotDelta(earlyM, { toolIndex: 0, toolName: 'MultiEdit', text: '{"file_path":"src/half' }, now)
    const emv = buildLiveToolView(earlyM[0], now)
    expect(emv.fileName).toBe('half')
    expect(emv.label).not.toBe('')
  })

  test('输出速度只在编辑文件时显示，其他工具不显示；参数流完成或速度归零时立刻隐藏', () => {
    const t0 = 10_000
    const mkStreaming = (tool: string, chunks: string[]) => {
      const slots: LiveToolSlot[] = []
      chunks.forEach((c, idx) => {
        applyToolSlotDelta(slots, { toolIndex: 0, toolName: idx === 0 ? tool : undefined, text: c }, t0 + idx * 100)
      })
      return slots[0]
    }

    // 非编辑工具（Bash/Read）即使参数正在持续流出也不显示速度
    const bash = mkStreaming('Bash', ['{"command":"echo ', 'hello world ', 'this is a longer command'])
    expect(buildLiveToolView(bash, t0 + 230).speedText).toBe('')
    const read = mkStreaming('Read', ['{"file_path":"src/a/very/long/file/path.ts'])
    expect(buildLiveToolView(read, t0 + 30).speedText).toBe('')

    // 编辑工具（Write/Edit）流式未闭合且速率 > 0 时显示非零速度
    const w = mkStreaming('Write', ['{"file_path":"a.ts","content":"', 'line1\\nline2\\n', 'line3 more text'])
    const wv = buildLiveToolView(w, t0 + 230)
    expect(wv.speedText.endsWith('t/s')).toBe(true)
    expect(wv.speedText.startsWith('0t/')).toBe(false)

    // 参数 JSON 完成（闭合）的那一刻立即隐藏（不等 idle 衰减）
    const completedChunks = ['{"file_path":"a.ts","content":"', 'line1\\nline2\\n', 'more content"']
    const wDoneSlots: LiveToolSlot[] = []
    completedChunks.forEach((c, idx) => applyToolSlotDelta(wDoneSlots, { toolIndex: 0, toolName: idx === 0 ? 'Write' : undefined, text: c }, t0 + idx * 100))
    applyToolSlotDelta(wDoneSlots, { toolIndex: 0, text: '}' }, t0 + 210)
    expect(wDoneSlots[0].args.endsWith('}')).toBe(true)
    expect(buildLiveToolView(wDoneSlots[0], t0 + 215).speedText).toBe('')

    // 长时间无新 token（速度衰减归零）后不显示 0t/s
    const e = mkStreaming('Edit', ['{"file_path":"a.ts","old_string":"x","new_string":"', 'yyyyyyyy'])
    expect(buildLiveToolView(e, t0 + 260).speedText.endsWith('t/s')).toBe(true)
    expect(buildLiveToolView(e, t0 + 6000).speedText).toBe('')
  })
})
