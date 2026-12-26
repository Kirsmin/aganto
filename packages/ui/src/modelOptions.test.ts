import { describe, test, expect } from 'bun:test'
import { listModelOptions, resolveEffectiveModelSelection, modelSelectionKey, parseModelSelectionKey } from './modelOptions'

const providers: any[] = [
  { id: 'p1', model: 'm1', models: [{ model: 'm1' }, { model: 'm2' }] },
  { id: 'p2', model: 'x1', models: [{ model: 'x1' }] },
  { id: 'legacy', model: 'old-m' },
]

describe('模型选择（无跟随模式）', () => {
  test('listModelOptions 展开所有 Provider 的所有模型（含旧单模型回退）', () => {
    const opts = listModelOptions(providers)
    expect(opts.map((o) => o.model)).toEqual(['m1', 'm2', 'x1', 'old-m'])
  })

  test('resolveEffectiveModelSelection 优先显式选择，其次会话记录，再回退首个 Provider 首模型；失效时回退而非返回跟随', () => {
    expect(resolveEffectiveModelSelection(providers, { providerId: 'p2', model: 'x1' })).toEqual({ providerId: 'p2', model: 'x1' })
    expect(resolveEffectiveModelSelection(providers, null, { providerId: 'p1', model: 'm2' })).toEqual({ providerId: 'p1', model: 'm2' })
    expect(resolveEffectiveModelSelection(providers, { providerId: 'gone', model: 'm' }, { providerId: 'p1', model: 'm2' })).toEqual({ providerId: 'p1', model: 'm2' })
    expect(resolveEffectiveModelSelection(providers, null, null)).toEqual({ providerId: 'p1', model: 'm1' })
    expect(resolveEffectiveModelSelection([], null, null)).toBeNull()
  })

  test('key 编解码往返（模型名含 / 与 : 也不冲突）', () => {
    const key = modelSelectionKey('prov/a', 'org/model:free')
    expect(parseModelSelectionKey(key)).toEqual({ providerId: 'prov/a', model: 'org/model:free' })
    expect(parseModelSelectionKey('bad')).toBeNull()
  })
})
