// 手机端输入框折叠状态纯逻辑：只有显式 collapse / expand 动作改变状态，外部事件恒不改变
export const COMPOSER_COLLAPSE_KEY = 'aganto.composerCollapsedMobile'

export type CollapseAction = 'collapse' | 'expand' | 'external'

export function applyCollapseAction(current: boolean, action: CollapseAction): boolean {
  if (action === 'collapse') return true
  if (action === 'expand') return false
  return current
}

function defaultStorage(): Storage | undefined {
  try { return typeof localStorage !== 'undefined' ? localStorage : undefined } catch { return undefined }
}

export function loadComposerCollapsed(getStorage: () => Storage | undefined = defaultStorage): boolean {
  try { return getStorage()?.getItem(COMPOSER_COLLAPSE_KEY) === '1' } catch { return false }
}

export function saveComposerCollapsed(val: boolean, getStorage: () => Storage | undefined = defaultStorage): void {
  try { getStorage()?.setItem(COMPOSER_COLLAPSE_KEY, val ? '1' : '0') } catch { /* 隐私模式下忽略 */ }
}
