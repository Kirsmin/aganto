// 全屏 Dialog 计数 + 背景 inert 管理
// 供审批卡等全局快捷键判断「当前是否有对话框打开」；同时把背景层 inert 掉，
// 这样即使焦点陷阱被绕过（浏览器插件、动态插入的节点），Tab 也逃不到背后的内容上。
// 兼容性：保留 .ui-dialog__overlay 的 DOM 检测路径，二者取并集。

export const dialogStack = { count: 0 }

export function dialogOpened(): void { dialogStack.count++ }
export function dialogClosed(): void { dialogStack.count = Math.max(0, dialogStack.count - 1) }
export function isDialogOpen(): boolean {
  if (dialogStack.count > 0) return true
  // 兜底：不使用 Dialog 组件的全屏遮罩
  return typeof document !== 'undefined' && !!document.querySelector('.ui-dialog__overlay')
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'TEMPLATE', 'NOSCRIPT'])
/** toast / tip 需要始终可点（例如归档后的「撤销」） */
const KEEP_IDS = new Set(['toast', 'tip'])

let depth = 0
let inerted: HTMLElement[] = []

/** 返回本次是否真正修改了 DOM（嵌套 dialog 不重复 inert） */
export function setBackgroundInert(keep: Element | null): boolean {
  depth++
  // 返回 true 表示「已登记 depth」：即使内层 dialog 不重复修改 DOM，卸载时也必须 release 以配对递减 depth
  if (depth > 1 || typeof document === 'undefined') return true
  const out: HTMLElement[] = []
  for (const el of Array.from(document.body.children) as HTMLElement[]) {
    if (el === keep || SKIP_TAGS.has(el.tagName)) continue
    if (KEEP_IDS.has(el.id)) continue
    if (el.getAttribute('inert') != null) continue
    el.setAttribute('inert', 'true')
    out.push(el)
  }
  inerted = out
  return true
}

export function releaseBackgroundInert(): void {
  depth = Math.max(0, depth - 1)
  if (depth > 0) return
  for (const el of inerted) el.removeAttribute('inert')
  inerted = []
}

export function resetDialogStack(): void {
  depth = 0
  for (const el of inerted) el.removeAttribute('inert')
  inerted = []
}
