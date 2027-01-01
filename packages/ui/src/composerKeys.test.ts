import { describe, test, expect } from 'bun:test'
import { composerKeyAction, type ComposerKeyInput } from './composerKeys'
import { defaultInputPrefs, normalizeInputPrefs, loadInputPrefs, detectTouchMobile } from './inputPrefs'

const base = (patch: Partial<ComposerKeyInput> = {}): ComposerKeyInput => ({
  key: 'Enter', sendKey: 'mod-enter', isMobile: false, ...patch,
})

describe('composerKeyAction：手机端防误发', () => {
  test('手机端任何 Enter（含输入法非 composing 回车、Ctrl+Enter、菜单打开）都不触发发送或命令', () => {
    expect(composerKeyAction(base({ isMobile: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ isMobile: true, sendKey: 'enter' }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ isMobile: true, ctrlKey: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ isMobile: true, shiftKey: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ isMobile: true, slashOpen: true, hasSlashItems: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ isMobile: true, mentionOpen: true, hasMentionItems: true }))).toEqual({ kind: 'none' })
  })
})

describe('composerKeyAction：PC 默认与经典发送快捷键', () => {
  test('PC 默认 mod-enter：裸 Enter 换行（none），Shift/Ctrl/Cmd+Enter 均发送', () => {
    expect(composerKeyAction(base())).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ shiftKey: true }))).toEqual({ kind: 'send' })
    expect(composerKeyAction(base({ ctrlKey: true }))).toEqual({ kind: 'send' })
    expect(composerKeyAction(base({ metaKey: true }))).toEqual({ kind: 'send' })
    expect(composerKeyAction(base({ altKey: true }))).toEqual({ kind: 'none' })
  })

  test('PC 切到 enter 模式：裸 Enter 发送、Shift+Enter 换行、Ctrl/Cmd+Enter 仍可发送', () => {
    expect(composerKeyAction(base({ sendKey: 'enter' }))).toEqual({ kind: 'send' })
    expect(composerKeyAction(base({ sendKey: 'enter', shiftKey: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ sendKey: 'enter', ctrlKey: true }))).toEqual({ kind: 'send' })
    expect(composerKeyAction(base({ sendKey: 'enter', metaKey: true }))).toEqual({ kind: 'send' })
  })

  test('IME 组字中（isComposing 或 keyCode 229）一律不发送不确认菜单', () => {
    expect(composerKeyAction(base({ sendKey: 'enter', isComposing: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ isComposing: true, ctrlKey: true }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ keyCode: 229 }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ keyCode: 229, slashOpen: true, hasSlashItems: true }))).toEqual({ kind: 'none' })
  })

  test('非 Enter 键不处理', () => {
    expect(composerKeyAction(base({ key: 'Tab' }))).toEqual({ kind: 'none' })
    expect(composerKeyAction(base({ key: 'Escape' }))).toEqual({ kind: 'none' })
  })
})

describe('composerKeyAction：PC 菜单打开时 Enter 确定，Esc 关闭后恢复换行', () => {
  test('菜单打开时裸 Enter 确认当前菜单项，确认优先级 mention/slash，关闭后裸 Enter 换行', () => {
    expect(composerKeyAction(base({ slashOpen: true, hasSlashItems: true }))).toEqual({ kind: 'confirm-slash' })
    expect(composerKeyAction(base({ mentionOpen: true, hasMentionItems: true, slashOpen: true, hasSlashItems: true }))).toEqual({ kind: 'confirm-mention' })
    // 模拟 Esc 关闭后（slashOpen=false）：裸 Enter 回到默认换行
    expect(composerKeyAction(base({ slashOpen: false, hasSlashItems: true }))).toEqual({ kind: 'none' })
    // 菜单开着但无匹配项时不吞回车，交原生换行
    expect(composerKeyAction(base({ slashOpen: true, hasSlashItems: false }))).toEqual({ kind: 'none' })
    // 菜单打开但用户按 Shift+Enter（非裸 Enter）：按发送快捷键规则走
    expect(composerKeyAction(base({ slashOpen: true, hasSlashItems: true, shiftKey: true }))).toEqual({ kind: 'send' })
  })
})

describe('inputPrefs 本地存储与移动端检测', () => {
  test('默认 mod-enter，非法值归一化，localStorage 往返保持', () => {
    expect(defaultInputPrefs().sendKey).toBe('mod-enter')
    expect(normalizeInputPrefs({ sendKey: 'bogus' }).sendKey).toBe('mod-enter')
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    } as unknown as Storage
    expect(loadInputPrefs(() => fakeStorage).sendKey).toBe('mod-enter')
    fakeStorage.setItem('aganto.inputPrefs', JSON.stringify({ sendKey: 'enter' }))
    expect(loadInputPrefs(() => fakeStorage).sendKey).toBe('enter')
  })

  test('detectTouchMobile：安卓/iPhone UA 或粗指针触屏识别为移动端，普通桌面 UA 不识别', () => {
    expect(detectTouchMobile('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile', false)).toBe(true)
    expect(detectTouchMobile('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', false)).toBe(true)
    expect(detectTouchMobile('Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0', false)).toBe(false)
  })
})
