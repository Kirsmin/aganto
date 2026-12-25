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
