#!/usr/bin/env node
// 示例 PostToolUse hook：从 stdin 读取 JSON 事件；Edit/MultiEdit/Write 成功后格式化目标文件。
// 真实项目可把下方逻辑换成 prettier / gofmt / rustfmt 等；这里演示去行尾空白 + 保证末尾换行。
const fs = require('fs')
const path = require('path')
let input = ''
process.stdin.on('data', (d) => { input += d })
process.stdin.on('end', () => {
  try {
    const ev = JSON.parse(input)
    if (ev.hook !== 'postToolUse' || ev.outcome !== 'ok') return
    if (!['Edit', 'MultiEdit', 'Write'].includes(ev.tool)) return
    const file = ev.argv && (ev.argv.file_path || ev.argv.path)
    if (!file) return
    const p = path.isAbsolute(file) ? file : path.join(ev.cwd || process.cwd(), file)
    if (!fs.existsSync(p)) return
    const src = fs.readFileSync(p, 'utf8')
    let out = src.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n')
    if (out && !out.endsWith('\n')) out += '\n'
    if (out !== src) fs.writeFileSync(p, out)
  } catch { /* 忽略非法输入 */ }
})
