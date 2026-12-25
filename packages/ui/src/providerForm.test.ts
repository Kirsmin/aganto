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
