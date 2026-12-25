import { describe, expect, test } from 'bun:test'
import {
  approvalKeyAction, isEditableTarget, isImeKeyInput, type ApprovalKeyInput,
} from './approvalKeys'

const base: ApprovalKeyInput = {
  key: 'Enter', hasPending: true, apple: false,
  metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
}
const ev = (over: Partial<ApprovalKeyInput>) => approvalKeyAction({ ...base, ...over })

describe('审批卡键盘判定', () => {
  test('焦点在按钮（如「拒绝」）上时纯 Enter 不劫持', () => {
    expect(ev({ activeTag: 'BUTTON', activeIsActivatable: true })).toBe('none')
    expect(ev({ activeTag: 'A', activeIsActivatable: true })).toBe('none')
    expect(ev({ activeTag: 'SUMMARY', activeIsActivatable: true })).toBe('none')
    expect(ev({ activeIsActivatable: true })).toBe('none')
  })

  test('焦点在输入框 / contentEditable 时 Enter 与 Esc 都放行', () => {
    expect(ev({ activeTag: 'TEXTAREA' })).toBe('none')
    expect(ev({ activeTag: 'INPUT' })).toBe('none')
    expect(ev({ activeTag: 'SELECT' })).toBe('none')
    expect(ev({ key: 'Escape', activeTag: 'TEXTAREA' })).toBe('none')
    expect(ev({ activeContentEditable: true })).toBe('none')
    expect(isEditableTarget('TEXTAREA')).toBe(true)
    expect(isEditableTarget('BUTTON')).toBe(false)
  })

  test('纯 Enter 批准；Ctrl/⌘+Enter 才是「记住」批准', () => {
    expect(ev({})).toBe('approve')
    expect(ev({ activeTag: 'BODY' })).toBe('approve')
    expect(ev({ ctrlKey: true })).toBe('approve-remember')
    expect(ev({ ctrlKey: true, apple: true })).toBe('approve-remember')
    expect(ev({ metaKey: true })).toBe('approve-remember')
    expect(ev({ metaKey: true, apple: true })).toBe('approve-remember')
    expect(ev({ metaKey: true, ctrlKey: true, apple: true })).toBe('none') // 同时按两个修饰键视为误触
  })

  test('Esc 拒绝；有 dialog / 菜单 / 最小化 / 提交中时不动作', () => {
    expect(ev({ key: 'Escape' })).toBe('reject')
    expect(ev({ key: 'Escape', dialogOpen: true })).toBe('none')
    expect(ev({ key: 'Escape', menuOpen: true })).toBe('none')
    expect(ev({ key: 'Escape', minimized: true })).toBe('none')
    expect(ev({ key: 'Enter', busy: true })).toBe('none')
    expect(ev({ key: 'Enter', hasPending: false })).toBe('none')
  })

  test('IME 组字、重复按键、alt/shift、已被 preventDefault 的一律忽略', () => {
    expect(ev({ isComposing: true })).toBe('none')
    expect(ev({ keyCode: 229 })).toBe('none')
    expect(ev({ repeat: true })).toBe('none')
    expect(ev({ altKey: true })).toBe('none')
    expect(ev({ shiftKey: true })).toBe('none')
    expect(ev({ defaultPrevented: true })).toBe('none')
    expect(isImeKeyInput({ isComposing: true })).toBe(true)
    expect(isImeKeyInput({ keyCode: 229 })).toBe(true)
    expect(isImeKeyInput({ keyCode: 13 })).toBe(false)
  })

  test('其它按键不干预', () => {
    expect(ev({ key: 'a' })).toBe('none')
    expect(ev({ key: 'Tab' })).toBe('none')
  })
})
