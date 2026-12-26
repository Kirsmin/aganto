// 行为测试：侧栏会话树根定位 / 子树行 / 展开折叠语义（不断言界面文案）
import { describe, test, expect } from 'bun:test'
import { rootSessionIdOf, childRowsForRoot, isTreeExpanded, toggleTree } from './agenttree'

const sessions = [
  { id: 'root', createdAt: 1 },
  { id: 'a', parentSession: 'root', createdAt: 2 },
  { id: 'b', parentSession: 'root', createdAt: 3 },
  { id: 'a1', parentSession: 'a', createdAt: 4 },
  { id: 'other', createdAt: 5 },
]

describe('rootSessionIdOf', () => {
  test('子会话沿 parentSession 链定位到根', () => {
    expect(rootSessionIdOf('a1', sessions)).toBe('root')
    expect(rootSessionIdOf('a', sessions)).toBe('root')
    expect(rootSessionIdOf('root', sessions)).toBe('root')
    expect(rootSessionIdOf('other', sessions)).toBe('other')
  })
  test('父记录缺失时返回最顶层已知祖先；环保护不死循环', () => {
    expect(rootSessionIdOf('x', [{ id: 'x', parentSession: 'gone' }])).toBe('gone')
    const cyc = [{ id: 'p', parentSession: 'q' }, { id: 'q', parentSession: 'p' }]
    expect(['p', 'q']).toContain(rootSessionIdOf('p', cyc))
  })
})

describe('childRowsForRoot', () => {
  test('DFS 顺序与深度', () => {
    const rows = childRowsForRoot('root', sessions, [], {})
    expect(rows.map(r => r.id)).toEqual(['a', 'a1', 'b'])
    expect(rows.map(r => r.depth)).toEqual([1, 2, 1])
  })
  test('实时 sessionRuns 优先于 catalog 旧状态', () => {
    const rows = childRowsForRoot('root', sessions, [{ id: 'a', name: 'worker', status: 'running' }], { a: { status: 'idle' } })
    expect(rows.find(r => r.id === 'a')?.status).toBe('idle')
  })
  test('归档会话标记 retired 且状态为 retired', () => {
    const rows = childRowsForRoot('root', sessions.map(s => s.id === 'b' ? { ...s, retiredAt: 9 } : s), [], {})
    const b = rows.find(r => r.id === 'b')
    expect(b?.retired).toBe(true)
    expect(b?.status).toBe('retired')
  })
  test('无子会话返回空', () => {
    expect(childRowsForRoot('other', sessions, [], {})).toEqual([])
  })
})

describe('展开/折叠语义', () => {
  test('默认仅当前会话所在根展开', () => {
    const ex: Record<string, boolean> = {}
    expect(isTreeExpanded(ex, 'root', 'root')).toBe(true)
    expect(isTreeExpanded(ex, 'other', 'root')).toBe(false)
  })
  test('点击当前主会话可折叠、再点展开', () => {
    const ex: Record<string, boolean> = {}
    expect(toggleTree(ex, 'root', 'root')).toBe(false)
    expect(isTreeExpanded(ex, 'root', 'root')).toBe(false)
    expect(toggleTree(ex, 'root', 'root')).toBe(true)
    expect(isTreeExpanded(ex, 'root', 'root')).toBe(true)
  })
  test('进入子会话（锚点根不变、不写显式状态）子树保持展开', () => {
    const ex: Record<string, boolean> = {}
    // 当前在 root：默认展开
    expect(isTreeExpanded(ex, 'root', 'root')).toBe(true)
    // 切到子会话 a1：锚点根仍是 root，展开状态不变
    const anchor = rootSessionIdOf('a1', sessions)
    expect(isTreeExpanded(ex, anchor, anchor)).toBe(true)
    expect(Object.keys(ex).length).toBe(0)
  })
  test('显式折叠后即使成为当前根也保持折叠', () => {
    const ex: Record<string, boolean> = { root: false }
    expect(isTreeExpanded(ex, 'root', 'root')).toBe(false)
  })
})
