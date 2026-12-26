import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import {
  quoteFontFamily, buildFontStack, moveFamilyInList, removeFamilyFromList, addFamilyToList,
  cleanFamilyList, normalizeFontPrefs, defaultFontPrefs, applyFontPrefsToDocument,
  fontPrefs, initFontPrefs, setFontFamilies, setFontMode, detectCommonFonts, parseFontFamilyList,
} from './fontPrefs'

const prevLocalStorage = (globalThis as any).localStorage

beforeEach(() => {
  const mem = new Map<string, string>()
  ;(globalThis as any).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)) },
    removeItem: (k: string) => { mem.delete(k) },
  }
  fontPrefs.value = defaultFontPrefs()
})
afterEach(() => {
  if (prevLocalStorage === undefined) delete (globalThis as any).localStorage
  else (globalThis as any).localStorage = prevLocalStorage
})

describe('字体 fallback 栈与优先级纯函数', () => {
  test('quoteFontFamily 通用/系统关键字不加引号，含空格字体加双引号并转义', () => {
    expect(quoteFontFamily('monospace')).toBe('monospace')
    expect(quoteFontFamily('system-ui')).toBe('system-ui')
    expect(quoteFontFamily('-apple-system')).toBe('-apple-system')
    expect(quoteFontFamily('PingFang SC')).toBe('"PingFang SC"')
    expect(quoteFontFamily('My "Best" Font')).toBe('"My \\"Best\\" Font"')
  })

  test('buildFontStack 按优先级拼接、大小写去重并补齐通用回退尾', () => {
    expect(buildFontStack(['JetBrains Mono', 'jetbrains mono', 'PingFang SC'], 'mono'))
      .toBe('"JetBrains Mono", "PingFang SC", monospace')
    expect(buildFontStack(['monospace'], 'mono')).toBe('monospace')
    expect(buildFontStack([], 'ui')).toBe('')
  })

  test('优先级移动/删除/添加列表操作返回新数组且不改变入参', () => {
    const base = ['A', 'B', 'C']
    expect(moveFamilyInList(base, 0, 1)).toEqual(['B', 'A', 'C'])
    expect(moveFamilyInList(base, 2, -1)).toEqual(['A', 'C', 'B'])
    expect(moveFamilyInList(base, 0, -1)).toEqual(['A', 'B', 'C'])
    expect(removeFamilyFromList(base, 1)).toEqual(['A', 'C'])
    expect(addFamilyToList(base, 'b')).toEqual(['A', 'B', 'C'])
    expect(addFamilyToList(base, 'D')).toEqual(['A', 'B', 'C', 'D'])
    expect(base).toEqual(['A', 'B', 'C'])
  })

  test('cleanFamilyList 拒绝 CSS 注入字符；normalizeFontPrefs 容忍损坏存储', () => {
    expect(cleanFamilyList(['Inter', 'x; color:red', 'a\nb', '"Quoted"'])).toEqual(['Inter', 'Quoted'])
    const n = normalizeFontPrefs({ ui: { mode: 'custom', families: ['Inter', 'Inter', 'Bad}x'] }, mono: { mode: 'weird' } })
    expect(n.ui).toEqual({ mode: 'custom', families: ['Inter'] })
    expect(n.mono.mode).toBe('default')
    expect(parseFontFamilyList('"SF Mono", monospace, "SF Mono"')).toEqual(['SF Mono', 'monospace'])
  })

  test('CSS 变量应用与 localStorage 持久化往返', () => {
    const props = new Map<string, string>()
    const fakeDoc: any = {
      documentElement: {
        style: {
          setProperty: (k: string, v: string) => { props.set(k, v) },
          removeProperty: (k: string) => { props.delete(k) },
        },
      },
    }
    setFontFamilies('ui', ['LXGW WenKai', 'PingFang SC'])
    expect(fontPrefs.value.ui.mode).toBe('custom')
    applyFontPrefsToDocument(fontPrefs.value, fakeDoc)
    expect(props.get('--font-ui')).toBe('"LXGW WenKai", "PingFang SC", sans-serif')

    // 重新 init（模拟刷新页面从 localStorage 恢复）
    fontPrefs.value = defaultFontPrefs()
    initFontPrefs()
    expect(fontPrefs.value.ui.families).toEqual(['LXGW WenKai', 'PingFang SC'])

    setFontMode('ui', 'default')
    applyFontPrefsToDocument(fontPrefs.value, fakeDoc)
    expect(props.has('--font-ui')).toBe(false)
  })

  test('自定义模式下清空字体列表保持自定义模式，不自动退回默认', () => {
    setFontMode('ui', 'custom')
    setFontFamilies('ui', [])
    expect(fontPrefs.value.ui.mode).toBe('custom')
    expect(fontPrefs.value.ui.families).toEqual([])
  })

  test('Canvas 宽度探测能筛出实际存在的候选字体', () => {
    const installed = new Set(['JetBrains Mono', 'PingFang SC'])
    const fakeCtx = {
      font: '',
      measureText(_s: string) {
        if (/\"JetBrains Mono\"|\"PingFang SC\"/.test(this.font)) return { width: 321 }
        return { width: 200 }
      },
    }
    const fakeDoc: any = { createElement: () => ({ getContext: () => fakeCtx }) }
    const found = detectCommonFonts(fakeDoc)
    expect(found).toEqual(['JetBrains Mono', 'PingFang SC'].sort((a, b) => a.localeCompare(b)))
  })
})
