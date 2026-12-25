import { describe, test, expect } from 'bun:test'
import { matchSessionQuery, matchSessionSearch, filterArchivedSessions, groupByProject } from './sessionSearch'

describe('会话搜索', () => {
  test('标题、项目名、项目路径均可命中；多关键词需全部命中', () => {
    const s = { name: '修复登录 Bug' }
    const p = { name: 'aganto', path: '/home/dev/aganto' }
    expect(matchSessionSearch('登录', s, p)).toBe(true)
    expect(matchSessionSearch('AGANTO', s, p)).toBe(true)
    expect(matchSessionSearch('登录 aganto', s, p)).toBe(true)
    expect(matchSessionSearch('登录 不存在词', s, p)).toBe(false)
    expect(matchSessionQuery('', ['任意'])).toBe(true)
    expect(matchSessionQuery('   ', ['任意'])).toBe(true)
  })

  test('无标题会话按「无会话」匹配', () => {
    expect(matchSessionSearch('无会话', { name: '' })).toBe(true)
  })
})

describe('归档会话筛选与排序', () => {
  const list = [
    { id: '1', name: 'b会话', projectId: 'p1', createdAt: 100, retiredAt: 300 },
    { id: '2', name: 'a会话', projectId: 'p1', createdAt: 200, retiredAt: 200 },
    { id: '3', name: 'c会话', projectId: 'p2', createdAt: 150, retiredAt: 250 },
    { id: '4', name: '未归档', projectId: 'p1', createdAt: 400, retiredAt: null },
    { id: '5', name: '子代理', projectId: 'p1', parentSession: '1', createdAt: 400, retiredAt: 400 },
  ]
  test('默认按归档时间倒序且排除未归档与子会话', () => {
    const out = filterArchivedSessions(list, { query: '', sort: 'archived-desc' })
    expect(out.map(x => x.id)).toEqual(['1', '3', '2'])
  })
  test('支持项目筛选、关键词筛选与名称排序', () => {
    const byProj = filterArchivedSessions(list, { query: '', projectId: 'p1', sort: 'archived-desc' })
    expect(byProj.map(x => x.id)).toEqual(['1', '2'])
    const byName = filterArchivedSessions(list, { query: '', projectId: 'all', sort: 'name-asc' })
    expect(byName.map(x => x.name)).toEqual(['a会话', 'b会话', 'c会话'])
    const byQ = filterArchivedSessions(list, { query: 'c会话', sort: 'archived-desc' }, id => ({ name: id === 'p2' ? 'Beta项目' : 'Alpha' }))
    expect(byQ.map(x => x.id)).toEqual(['3'])
    // 项目名也能搜到归档会话
    const byProjName = filterArchivedSessions(list, { query: 'Beta', sort: 'archived-desc' }, id => ({ name: id === 'p2' ? 'Beta项目' : 'Alpha' }))
    expect(byProjName.map(x => x.id)).toEqual(['3'])
  })

  test('groupByProject 按项目列表顺序分组', () => {
    const groups = groupByProject(filterArchivedSessions(list, { query: '', sort: 'archived-desc' }), [
      { id: 'p2', name: '二', path: '/2' }, { id: 'p1', name: '一', path: '/1' },
    ])
    expect(groups.map(g => g.projectId)).toEqual(['p2', 'p1'])
  })
})
