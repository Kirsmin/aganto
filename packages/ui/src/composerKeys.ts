// Composer 输入框 Enter 行为决策（纯函数，便于 bun test）：
// - 手机端：只有点击发送按钮才发送；任何 Enter 都不触发发送/菜单执行，交原生换行；
// - PC 默认（mod-enter）：裸 Enter 换行，Shift/Ctrl/Cmd+Enter 发送；
// - PC 可选经典（enter）：裸 Enter 发送，Shift+Enter 换行（Ctrl/Cmd+Enter 仍可发送）；
// - PC 菜单打开（未按 Esc 关闭）时：裸 Enter = 确定当前菜单项；Esc 关闭菜单后按上述普通规则；
// - IME 组字期间（isComposing / keyCode 229）：任何 Enter 一律交给输入法，绝不发送或确认菜单。
import type { SendKeyMode } from './inputPrefs'

export interface ComposerKeyInput {
  key: string
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  keyCode?: number
  sendKey: SendKeyMode
  isMobile: boolean
  slashOpen?: boolean
  hasSlashItems?: boolean
  mentionOpen?: boolean
  hasMentionItems?: boolean
}

export type ComposerKeyAction =
  | { kind: 'none' }
  | { kind: 'send' }
  | { kind: 'confirm-slash' }
  | { kind: 'confirm-mention' }

export function composerKeyAction(input: ComposerKeyInput): ComposerKeyAction {
  if (input.key !== 'Enter') return { kind: 'none' }
  if (input.isComposing || input.keyCode === 229) return { kind: 'none' }

  if (input.isMobile) return { kind: 'none' }

  const plain = !input.shiftKey && !input.ctrlKey && !input.metaKey && !input.altKey
  if (plain) {
    if (input.mentionOpen && input.hasMentionItems) return { kind: 'confirm-mention' }
    if (input.slashOpen && input.hasSlashItems) return { kind: 'confirm-slash' }
  }

  const sendModifier = !input.altKey && (input.ctrlKey || input.metaKey || input.shiftKey)
  if (input.sendKey === 'enter') {
    if (plain || (!input.shiftKey && sendModifier)) return { kind: 'send' }
    return { kind: 'none' }
  }
  if (sendModifier) return { kind: 'send' }
  return { kind: 'none' }
}
