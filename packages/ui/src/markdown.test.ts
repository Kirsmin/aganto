import { describe, expect, test } from 'bun:test'
import { renderMarkdown, inline, splitTableRow } from './markdown'

describe('Markdown 行内渲染', () => {
  test('链接先于强调处理：URL 里的 * 不会被吃成 <em>', () => {
    const h = inline('看 [文档](https://example.com/a*b*c) 吧')
    expect(h).toContain('<a href="https://example.com/a*b*c"')
    expect(h).not.toContain('<em>')
  })

  test('普通强调仍然生效', () => {
    expect(inline('这是 **重点** 与 *斜体*')).toContain('<strong>重点</strong>')
    expect(inline('这是 *斜体*')).toContain('<em>斜体</em>')
  })

  test('行内 code 保护，且非法协议不变成链接', () => {
    expect(inline('`a*b`')).toContain('<code class="md-icode">a*b</code>')
    expect(inline('[x](javascript:alert(1))')).not.toContain('<a href')
  })
})

describe('Markdown 块级渲染', () => {
  test('围栏语言支持 c++ / tsx / jsx / 带点语言', () => {
    expect(renderMarkdown('```c++\nint a;\n```')).toContain('md-code-lang">c++<')
    expect(renderMarkdown('```tsx\nconst a = 1\n```')).toContain('md-code-lang">tsx<')
    expect(renderMarkdown('```vue\ntemplate\n```')).toContain('md-code-lang">vue<')
    expect(renderMarkdown('```c++\nint a;\n```')).toContain('<code>int a;</code>')
  })

  test('围栏未闭合时按 CommonMark 语义吞到结尾（流式期间不会闪断正文）', () => {
    const h = renderMarkdown('```python\nprint(1)\n\n正文')
    expect(h).toContain('md-code-lang">python<')
    expect(h).toContain('<code>print(1)\n\n正文</code>')
  })

  test('表格：行内 code 里的 | 不拆列；对齐标记生效', () => {
    expect(splitTableRow('| a | `x|y` | b |')).toEqual(['a', '`x|y`', 'b'])
    const h = renderMarkdown('| a | b |\n|:--|--:|\n| 1 | `2|3` |')
    expect(h).toContain('<th style="text-align:left">a</th>')
    expect(h).toContain('<th style="text-align:right">b</th>')
    expect(h).toContain('<td style="text-align:right"><code class="md-icode">2|3</code></td>')
  })

  test('嵌套列表保留层级缩进', () => {
    expect(renderMarkdown('- a\n  - b\n  - c\n- d')).toBe('<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>')
    expect(renderMarkdown('1. 一\n   1. 1.1\n2. 二')).toContain('<ol><li>一<ol><li>1.1</li></ol></li>')
  })

  test('任务列表保留勾选状态', () => {
    const h = renderMarkdown('- [x] 完成\n- [ ] 待办')
    expect(h).toContain('<li class="md-task done">')
    expect(h).toContain('<li class="md-task">')
  })
})
