import { describe, test, expect } from 'bun:test'
import { parseKeyValueLines, formatKeyValueLines, parseJsonObject, formatJsonObject } from './providerForm'

describe('模型服务自定义 headers / query 表单', () => {
  test('key: value 行解析与格式化往返', () => {
    const parsed = parseKeyValueLines('X-Custom: abc\n\n# comment\napi-version: 2024-06-01\nX-URL: https://a/b:c')
    expect(parsed.errors).toEqual([])
    expect(parsed.value).toEqual({ 'X-Custom': 'abc', 'api-version': '2024-06-01', 'X-URL': 'https://a/b:c' })
    expect(parseKeyValueLines(formatKeyValueLines(parsed.value))).toEqual({ value: parsed.value, errors: [] })
  })

  test('非法行给出明确错误', () => {
    const bad = parseKeyValueLines('no-colon\n: empty-key')
    expect(bad.errors.length).toBe(2)
    expect(bad.value).toEqual({})
  })

  test('JSON 对象编辑：空=空对象，数组/null 拒绝', () => {
    expect(parseJsonObject('')).toEqual({ ok: true, value: {} })
    expect(parseJsonObject('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseJsonObject('[]').ok).toBe(false)
    expect(parseJsonObject('null').ok).toBe(false)
    expect(parseJsonObject('{bad').ok).toBe(false)
    expect(formatJsonObject({})).toBe('')
    expect(JSON.parse(formatJsonObject({ a: 1 }))).toEqual({ a: 1 })
  })
})

import { normTiers, serializeTiers, tierErrors } from './providerForm'

describe('用户自定义模型档位表单', () => {
  test('norm/serialize 往返；空 thinking / maxTokens 不写入', () => {
    const rows = normTiers([
      { name: 'fast', model: 'small', thinking: 'off', maxTokens: 512 },
      { name: 'deep', model: 'big' },
    ])
    expect(rows[1]).toEqual({ name: 'deep', model: 'big', thinking: '', maxTokens: '' })
    expect(serializeTiers(rows)).toEqual([
      { name: 'fast', model: 'small', thinking: 'off', maxTokens: 512 },
      { name: 'deep', model: 'big' },
    ])
  })

  test('校验：空名/重名/空模型/非法 maxTokens', () => {
    expect(tierErrors([{ name: 'a', model: 'm', thinking: '', maxTokens: '' }])).toEqual([])
    const errs = tierErrors([
      { name: '', model: 'm', thinking: '', maxTokens: '' },
      { name: 'a', model: '', thinking: '', maxTokens: '' },
      { name: 'a', model: 'm', thinking: '', maxTokens: 1.5 },
    ])
    expect(errs.length).toBe(4)
  })
})

import {
  normModelRow, normModelRows, serializeModelRows, modelRowErrors, parseModelNamesInput, appendModelNames,
  buildAssistedPrompt, parseAssistedJsonInput, validateAssistedConfig, applyAssistedPatch,
} from './providerForm'

describe('Provider 模型列表表单', () => {
  test('旧单 model 配置回退为列表首项且其余继承 Provider；往返序列化保留独立覆盖', () => {
    const legacy = normModelRows({ model: 'deepseek-chat', thinking: 'high' })
    expect(legacy.length).toBe(1)
    expect(legacy[0].model).toBe('deepseek-chat')
    expect(legacy[0].thinking).toBe('') // 继承 Provider 默认而非复制
    expect(serializeModelRows(legacy)).toEqual([{ model: 'deepseek-chat' }])

    const rows = normModelRows({
      models: [
        { model: 'm-a', thinking: 'high', contextWindow: 128000, thinkingLevels: { high: { reasoning_effort: 'high' } }, vision: true },
        { model: 'm-b' },
      ],
    })
    const ser = serializeModelRows(rows)
    expect(ser[0]).toMatchObject({ model: 'm-a', thinking: 'high', contextWindow: 128000, vision: true, thinkingLevels: { high: { reasoning_effort: 'high' } } })
    expect(ser[1]).toEqual({ model: 'm-b' })

  })

  test('批量输入解析多种分隔符并去重；追加跳过已有模型并统计数量', () => {
    const names = parseModelNamesInput('gpt-4o, gpt-4o-mini\ndeepseek-chat，claude-3.5、qwen-max; llama3 llama3')
    expect(names).toEqual(['gpt-4o', 'gpt-4o-mini', 'deepseek-chat', 'claude-3.5', 'qwen-max', 'llama3'])
    const rows = normModelRows({ model: 'gpt-4o' })
    const r = appendModelNames(rows, [...names, 'gpt-4o'])
    expect(r.added).toBe(5)
    expect(r.skipped).toBe(2)
    expect(rows.length).toBe(6)
  })

  test('模型列表校验捕获空列表/重名/非法窗口与非法档位 JSON', () => {
    expect(modelRowErrors([]).length).toBe(1)
    const rows = normModelRows({
      models: [
        { model: 'a', contextWindow: -5, thinkingLevels: undefined },
        { model: 'a' },
        { model: '' },
      ],
    })
    rows[0].levels.high = '{bad'
    const errs = modelRowErrors(rows)
    expect(errs.length).toBe(4)
    expect(modelRowErrors([normModelRow({ model: 'ok', contextWindow: 128000 })])).toEqual([])
  })
})

describe('辅助配置模式：提示词生成与 JSON 校验', () => {
  test('动态提示词替换所有 <> 占位，模型名正确插入，且自带模板能通过自身校验', () => {
    const p = buildAssistedPrompt(['gpt-4o', 'deepseek-reasoner'])
    expect(p.startsWith('我正在配置模型 gpt-4o、deepseek-reasoner ，需要使用 Json 格式的配置文件，配置文件的要求格式如下')).toBe(true)
    expect(p.endsWith('你需要通过联网搜索收集这些模型的具体信息，输出 Json 格式的配置文件，置于 Markdown 代码块中')).toBe(true)
    expect(p.includes('<')).toBe(false)
    expect(p.includes('>')).toBe(false)
    // 提示词中的 Markdown JSON 代码块可以直接被我们自己的解析器读回并通过校验
    const parsed = parseAssistedJsonInput(p)
    expect(parsed.ok).toBe(true)
    const v = validateAssistedConfig(parsed.value, ['gpt-4o', 'deepseek-reasoner'])
    expect(v.ok).toBe(true)
    expect(Object.keys(v.value).sort()).toEqual(['deepseek-reasoner', 'gpt-4o'])
  })

  test('粘贴支持 Markdown 代码块夹杂说明文字；非 JSON 与校验失败给出错误而不抛异常', () => {
    const reply = '这是你要的配置：\n```json\n{\n  "m1": { "thinking": "high", "thinkingLevels": { "high": { "reasoning_effort": "high" } }, "contextWindow": 200000, "vision": true }\n}\n```\n请查收。'
    const parsed = parseAssistedJsonInput(reply)
    expect(parsed.ok).toBe(true)
    const v = validateAssistedConfig(parsed.value, ['m1'])
    expect(v.ok).toBe(true)
    expect(v.value.m1?.contextWindow).toBe(200000)
    expect(v.value.m1?.vision).toBe(true)

    expect(parseAssistedJsonInput('没有 json').ok).toBe(false)
    expect(parseAssistedJsonInput('```json\n{"m1":').ok).toBe(false)
    expect(validateAssistedConfig([], ['m1']).ok).toBe(false)
    expect(validateAssistedConfig({}, ['m1']).ok).toBe(false)
  })

  test('严格字段与类型校验：拒绝 temperature/未知模型/未知字段/字符串数字/非法档位', () => {
    const bad = {
      unknownModel: { thinking: 'high' },
      m1: { temperature: 0.5, bogusField: 1, thinking: 'ultra', contextWindow: '128000', supportsTools: 'yes' },
      m2: { thinkingLevels: { ultra: {}, high: 'high' } },
      m3: {},
    }
    const r = validateAssistedConfig(bad, ['m1', 'm2', 'm3', 'm4'])
    expect(r.ok).toBe(false)
    // unknownModel + m1(5) + m2(2) + m3(1) = 9 处错误
    expect(r.errors.length).toBe(9)
    const tErr = validateAssistedConfig({ m1: { temperature: 0.3 } }, ['m1'])
    expect(tErr.ok).toBe(false)
    expect(tErr.errors.some((e) => e.includes('temperature'))).toBe(true)
  })

  test('合法局部配置只更新对应字段，其余模型行字段保持不变', () => {
    const rows = normModelRows({ models: [{ model: 'm1', contextWindow: 64000, vision: true }] })
    const v = validateAssistedConfig({ m1: { thinking: 'medium', thinkingLevels: { medium: { reasoning_effort: 'medium' } } } }, ['m1'])
    expect(v.ok).toBe(true)
    applyAssistedPatch(rows[0], v.value.m1)
    expect(rows[0].thinking).toBe('medium')
    expect(rows[0].contextWindow).toBe(64000)
    expect(rows[0].vision).toBe('true')
    const ser = serializeModelRows(rows)
    expect(ser[0]).toEqual({ model: 'm1', thinking: 'medium', contextWindow: 64000, vision: true, thinkingLevels: { medium: { reasoning_effort: 'medium' } } })
  })
})
