// 审批卡快捷键判定（纯函数，便于 bun test）
// 参考 _ref/kimi-code ApprovalCard.handleKeydown：IME / repeat / 修饰键 / 焦点位置都要判掉，
// 否则焦点在「拒绝」按钮或输入框里时，全局 capture 的 Enter 会误批准。

export type ApprovalKeyAction = 'approve' | 'approve-remember' | 'reject' | 'none'

export interface ApprovalKeyInput {
  key: string
  /** KeyboardEvent.isComposing */
  isComposing?: boolean
  /** 旧 WebKit 下 IME 组字期间 keyCode === 229 */
  keyCode?: number
  repeat?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  defaultPrevented?: boolean
  /** 当前 document.activeElement 的 tagName（大小写不敏感） */
  activeTag?: string
  /** activeElement 是否 contentEditable */
  activeContentEditable?: boolean
  /** activeElement 是否命中 button, a[href], select, summary, [role="button"] */
  activeIsActivatable?: boolean
  /** 有其它全屏 dialog 打开 */
  dialogOpen?: boolean
  /** 有菜单（上下文菜单 / 斜杠菜单）打开 */
  menuOpen?: boolean
  /** 当前有待审审批 */
  hasPending?: boolean
  /** 正在提交决策 */
  busy?: boolean
  /** 审批卡被最小化 */
  minimized?: boolean
  /** Apple 平台（Cmd+Enter 记住；其它平台 Ctrl+Enter） */
  apple?: boolean
}

/** IME 组字期间的按键（Enter 用于确认候选词，不能被当成批准） */
export function isImeKeyInput(e: { isComposing?: boolean; keyCode?: number }): boolean {
  return !!e.isComposing || e.keyCode === 229
}

/** 焦点落在可输入的地方就不该抢快捷键（input/textarea/select/contentEditable） */
export function isEditableTarget(tag?: string, contentEditable?: boolean): boolean {
  if (contentEditable) return true
  const t = String(tag || '').toLowerCase()
  return t === 'input' || t === 'textarea' || t === 'select' || t === 'search' || t === 'combobox'
}

/** 焦点在“可激活控件”上时，Enter/Space 属于该控件自身的语义 */
export const ACTIVATABLE_SELECTOR = 'button, a[href], select, summary, [role="button"], [role="menuitem"]'

export function isApplePlatform(ua?: string): boolean {
  const s = String(ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '') ?? '')
  return /Mac|iPhone|iPad|iPod/i.test(s)
}

/**
 * 把一次 keydown 映射成审批动作。返回 'none' 表示完全不拦截。
 */
export function approvalKeyAction(i: ApprovalKeyInput): ApprovalKeyAction {
  if (!i.hasPending) return 'none'
  if (i.busy || i.minimized) return 'none'
  if (i.dialogOpen || i.menuOpen) return 'none'
  if (i.defaultPrevented) return 'none'
  if (isImeKeyInput(i) || i.repeat) return 'none'
  if (i.altKey || i.shiftKey) return 'none'

  const tag = String(i.activeTag || '')
  // 输入框里（含 contentEditable）一律让位：Enter 是换行/候选确认，Esc 是退出输入
  if (isEditableTarget(tag, i.activeContentEditable)) return 'none'

  const plain = !i.metaKey && !i.ctrlKey
  // Cmd+Enter / Ctrl+Enter 都算「记住」；同时按下两个修饰键视为误触，不处理
  const modEnter = i.key === 'Enter' && (i.metaKey || i.ctrlKey) && !(i.metaKey && i.ctrlKey)
  if (i.key === 'Enter' && plain) {
    // 焦点在按钮/链接上时 Enter 属于该控件（可能正是「拒绝」按钮）
    return i.activeIsActivatable ? 'none' : 'approve'
  }
  if (modEnter) return 'approve-remember'
  if (i.key === 'Escape' && plain) return 'reject'
  return 'none'
}

export type PlanKeyAction = 'approve' | 'reject' | 'none'

/** 计划卡片键盘映射：复用审批防误触规则；Ctrl/⌘+Enter 不触发「记住」语义（忽略） */
export function planKeyAction(i: ApprovalKeyInput): PlanKeyAction {
  const a = approvalKeyAction(i)
  if (a === 'approve') return 'approve'
  if (a === 'reject') return 'reject'
  return 'none'
}
