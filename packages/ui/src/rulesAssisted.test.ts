import { describe, test, expect } from 'bun:test'
import { buildRulesAssistedPrompt, parseRulesAssistedInput, validateRulesAssisted, applyRulesAssisted } from './rulesAssisted'
import { RULE_KIND_OPTIONS } from './utils'

describe('parseRulesAssistedInput', () => {
  test('直接粘贴 JSON 数组', () => {
    const r = parseRulesAssistedInput('[{"id":"ssh","kind":"path-glob","pattern":"**/.ssh/**","enabled":true}]')
    expect(r.ok).toBe(true)
    expect(r.value).toEqual([{ id: 'ssh', kind: 'path-glob', pattern: '**/.ssh/**', enabled: true }])
  })

  test('支持 AI 回复中的 ```json 代码块包裹', () => {
    const text = '好的，以下是配置：\n```json\n[{"kind":"destructive","enabled":false}]\n```\n以上。'
    const r = parseRulesAssistedInput(text)
    expect(r.ok).toBe(true)
    expect(r.value[0].kind).toBe('destructive')
    expect(r.value[0].enabled).toBe(false)
    expect(r.value[0].id).toBeTruthy()
  })

  test('兼容 { rules: [...] } 包裹', () => {
    const r = parseRulesAssistedInput('{"rules":[{"kind":"exec-bit"}]}')
    expect(r.ok).toBe(true)
    expect(r.value).toHaveLength(1)
  })

  test('空文本与非法 JSON 返回错误且不产出值', () => {
    for (const text of ['', '   ', 'not json at all']) {
      const r = parseRulesAssistedInput(text)
      expect(r.ok).toBe(false)
      expect(r.errors.length).toBeGreaterThan(0)
      expect(r.value).toEqual([])
    }
  })
})

describe('validateRulesAssisted', () => {
  test('顶层必须是数组（或 rules 包裹），否则失败', () => {
    for (const input of [null, 'x', 42, { kind: 'destructive' }, { rules: 'nope' }]) {
      const r = validateRulesAssisted(input)
      expect(r.ok).toBe(false)
      expect(r.value).toEqual([])
    }
  })

  test('空数组合法（清空规则）', () => {
    const r = validateRulesAssisted([])
    expect(r.ok).toBe(true)
    expect(r.value).toEqual([])
  })

  test('kind 必须在选项内', () => {
    const r = validateRulesAssisted([{ kind: 'made-up-kind' }])
    expect(r.ok).toBe(false)
    expect(r.errors.length).toBe(1)
  })

  test('所有 RULE_KIND_OPTIONS 的 kind 均被接受', () => {
    const list = RULE_KIND_OPTIONS.map((o) => ({ kind: o.id, ...(o.needsPattern ? { pattern: '**/x/**' } : {}) }))
    const r = validateRulesAssisted(list)
    expect(r.ok).toBe(true)
    expect(r.value.map((v) => v.kind)).toEqual(RULE_KIND_OPTIONS.map((o) => o.id))
  })

  test('path-glob 必须提供非空 pattern', () => {
    expect(validateRulesAssisted([{ kind: 'path-glob' }]).ok).toBe(false)
    expect(validateRulesAssisted([{ kind: 'path-glob', pattern: '   ' }]).ok).toBe(false)
    expect(validateRulesAssisted([{ kind: 'path-glob', pattern: 42 }]).ok).toBe(false)
    const ok = validateRulesAssisted([{ kind: 'path-glob', pattern: ' **/.ssh/** ' }])
    expect(ok.ok).toBe(true)
    expect(ok.value[0].pattern).toBe('**/.ssh/**')
  })

  test('非 path-glob 类型不接受 pattern 字段', () => {
    const r = validateRulesAssisted([{ kind: 'destructive', pattern: '**/x/**' }])
    expect(r.ok).toBe(false)
  })

  test('id 重复报错；缺省 id 自动生成且避让显式 id', () => {
    const dup = validateRulesAssisted([{ id: 'a', kind: 'exec-bit' }, { id: 'a', kind: 'destructive' }])
    expect(dup.ok).toBe(false)
    const r = validateRulesAssisted([
      { kind: 'exec-bit' },
      { id: 'rule-1', kind: 'destructive' },
      { kind: 'path-outside-workspace' },
    ])
    expect(r.ok).toBe(true)
    const ids = r.value.map((v) => v.id)
    expect(new Set(ids).size).toBe(3)
    expect(ids).toContain('rule-1')
    expect(ids.filter((x) => x !== 'rule-1').every((x) => x.length > 0)).toBe(true)
  })

  test('id 必须是非空字符串', () => {
    expect(validateRulesAssisted([{ id: '', kind: 'exec-bit' }]).ok).toBe(false)
    expect(validateRulesAssisted([{ id: 7, kind: 'exec-bit' }]).ok).toBe(false)
  })

  test('enabled 缺省为 true；非布尔报错', () => {
    const r = validateRulesAssisted([{ kind: 'exec-bit' }])
    expect(r.ok).toBe(true)
    expect(r.value[0].enabled).toBe(true)
    expect(validateRulesAssisted([{ kind: 'exec-bit', enabled: 'true' }]).ok).toBe(false)
    expect(validateRulesAssisted([{ kind: 'exec-bit', enabled: 1 }]).ok).toBe(false)
  })

  test('未知字段报错', () => {
    const r = validateRulesAssisted([{ kind: 'exec-bit', foo: 1 }])
    expect(r.ok).toBe(false)
  })

  test('多条错误逐条收集，出错时不产出部分值', () => {
    const r = validateRulesAssisted([{ kind: 'exec-bit' }, { kind: 'bad' }, { kind: 'path-glob' }])
    expect(r.ok).toBe(false)
    expect(r.errors.length).toBe(2)
    expect(r.value).toEqual([])
  })
})

describe('applyRulesAssisted', () => {
  test('整体替换 settings.sensitiveRules', () => {
    const settings: any = { sensitiveRules: [{ id: 'old', kind: 'destructive', enabled: true }] }
    const rules = [{ id: 'new', kind: 'exec-bit', enabled: false }]
    expect(applyRulesAssisted(settings, rules)).toBe(true)
    expect(settings.sensitiveRules).toEqual(rules)
  })

  test('替换为拷贝：后续修改源数组不影响已应用结果', () => {
    const settings: any = {}
    const rules = [{ id: 'a', kind: 'exec-bit', enabled: true }]
    applyRulesAssisted(settings, rules)
    rules[0].enabled = false
    expect(settings.sensitiveRules[0].enabled).toBe(true)
  })

  test('settings 为空时返回 false', () => {
    expect(applyRulesAssisted(null, [])).toBe(false)
    expect(applyRulesAssisted(undefined, [])).toBe(false)
  })
})

describe('buildRulesAssistedPrompt', () => {
  test('提示词包含全部规则类型 id 与现有规则数据', () => {
    const rules = [{ id: 'ssh', kind: 'path-glob', pattern: '**/.ssh/**', enabled: true }]
    const prompt = buildRulesAssistedPrompt(rules)
    for (const o of RULE_KIND_OPTIONS) expect(prompt).toContain(o.id)
    expect(prompt).toContain('**/.ssh/**')
    expect(prompt).toContain('"ssh"')
  })

  test('无现有规则时嵌入空数组', () => {
    const prompt = buildRulesAssistedPrompt(undefined)
    expect(prompt).toContain('[]')
  })
})