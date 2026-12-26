// 行为测试：紧凑数字格式化（k → M → 亿，十进制）
import { describe, test, expect } from 'bun:test'
import { fmtCompact } from './utils'

describe('fmtCompact', () => {
  test('<1000 原样（取整）', () => {
    expect(fmtCompact(0)).toBe('0')
    expect(fmtCompact(7)).toBe('7')
    expect(fmtCompact(999)).toBe('999')
    expect(fmtCompact(999.4)).toBe('999')
  })
  test('千级用 k，万级取整、千级小数保留 1 位', () => {
    expect(fmtCompact(1000)).toBe('1k')
    expect(fmtCompact(1500)).toBe('1.5k')
    expect(fmtCompact(62000)).toBe('62k')
    expect(fmtCompact(62400)).toBe('62k')
    expect(fmtCompact(9999)).toBe('10k')
  })
  test('百万级用 M', () => {
    expect(fmtCompact(1_000_000)).toBe('1M')
    expect(fmtCompact(1_230_000)).toBe('1.2M')
    expect(fmtCompact(25_600_000)).toBe('26M')
  })
  test('亿级用 亿', () => {
    expect(fmtCompact(100_000_000)).toBe('1亿')
    expect(fmtCompact(123_000_000)).toBe('1.2亿')
    expect(fmtCompact(2_560_000_000)).toBe('26亿')
  })
  test('四舍五入进位到下一单位（不出现 1000k）', () => {
    expect(fmtCompact(999_950)).toBe('1M')
    expect(fmtCompact(99_995_000)).toBe('100M')
  })
  test('小数尾零不保留', () => {
    expect(fmtCompact(2000)).toBe('2k')
    expect(fmtCompact(2_000_000)).toBe('2M')
  })
  test('负数与非法输入', () => {
    expect(fmtCompact(-1500)).toBe('-1.5k')
    expect(fmtCompact(null)).toBe('—')
    expect(fmtCompact(undefined)).toBe('—')
    expect(fmtCompact(NaN)).toBe('—')
    expect(fmtCompact(Infinity)).toBe('—')
  })
})
