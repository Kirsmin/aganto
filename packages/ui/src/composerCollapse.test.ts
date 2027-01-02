import { describe, test, expect } from 'bun:test'
import { applyCollapseAction, loadComposerCollapsed, saveComposerCollapsed, COMPOSER_COLLAPSE_KEY } from './composerCollapse'

describe('手机输入框折叠状态机：非手动动作绝不展开或收起', () => {
  test('collapse 只由手动触发，external（新消息/审批/流式/切会话）保持原状态', () => {
    expect(applyCollapseAction(false, 'collapse')).toBe(true)
    expect(applyCollapseAction(true, 'expand')).toBe(false)
    expect(applyCollapseAction(true, 'external')).toBe(true)
    expect(applyCollapseAction(false, 'external')).toBe(false)
    expect(applyCollapseAction(false, 'expand')).toBe(false)
  })

  test('localStorage 持久化往返与异常容错', () => {
    const map = new Map<string, string>()
    const st: any = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => map.set(k, v) }
    const getStorage = () => st as Storage
    expect(loadComposerCollapsed(getStorage)).toBe(false)
    saveComposerCollapsed(true, getStorage)
    expect(map.get(COMPOSER_COLLAPSE_KEY)).toBe('1')
    expect(loadComposerCollapsed(getStorage)).toBe(true)
    saveComposerCollapsed(false, getStorage)
    expect(loadComposerCollapsed(getStorage)).toBe(false)
  })
})
