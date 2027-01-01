// 本机输入偏好（按浏览器/设备 localStorage 持久化，不写入后端全局 Settings，避免手机与电脑互相同步覆盖）
import { ref } from 'vue'

export type SendKeyMode = 'mod-enter' | 'enter'

export interface InputPrefs {
  /** mod-enter（默认）：PC 端 Shift/Ctrl/Cmd+Enter 发送、裸 Enter 换行；enter：PC 端裸 Enter 发送、Shift+Enter 换行 */
  sendKey: SendKeyMode
}

const LS_KEY = 'aganto.inputPrefs'

export function defaultInputPrefs(): InputPrefs {
  return { sendKey: 'mod-enter' }
}

export function normalizeInputPrefs(raw: any): InputPrefs {
  const sendKey: SendKeyMode = raw && raw.sendKey === 'enter' ? 'enter' : 'mod-enter'
  return { sendKey }
}

export function loadInputPrefs(getStorage?: () => Storage | undefined): InputPrefs {
  try {
    const st = getStorage ? getStorage() : (typeof localStorage !== 'undefined' ? localStorage : undefined)
    const raw = st?.getItem(LS_KEY)
    if (!raw) return defaultInputPrefs()
    return normalizeInputPrefs(JSON.parse(raw))
  } catch {
    return defaultInputPrefs()
  }
}

export const inputPrefs = ref<InputPrefs>(loadInputPrefs())

export function saveInputPrefs(next: InputPrefs): void {
  inputPrefs.value = normalizeInputPrefs(next)
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(inputPrefs.value))
  } catch { /* 隐私模式等存储失败仍保持内存生效 */ }
}

export function setSendKey(mode: SendKeyMode): void {
  saveInputPrefs({ ...inputPrefs.value, sendKey: mode })
}

/** 判定触屏手机/移动设备（用于强制「仅点击发送按钮发送」，可注入参数便于纯函数测试） */
export function detectTouchMobile(
  ua?: string,
  coarsePointer?: boolean,
): boolean {
  const userAgent = ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  const coarse = coarsePointer ?? (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(pointer: coarse)').matches
    : false)
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) || (coarse && /Touch|Macintosh/i.test(userAgent))
}
