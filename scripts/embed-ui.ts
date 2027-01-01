// 扫描 packages/ui/dist，生成 embed 模块：import with {type:'file'} 让 bun --compile 内嵌资产
import * as fs from 'node:fs'
import * as path from 'node:path'

const root = path.resolve(import.meta.dir, '..')
const dist = path.join(root, 'packages/ui/dist')
if (!fs.existsSync(dist)) { console.error('先构建 UI：bun run build:ui'); process.exit(1) }

/** 仅内容变化时写入（bun run build 幂等；避免无意义 mtime/绝对路径污染） */
function writeIfChanged(file: string, content: string) {
  try { if (fs.readFileSync(file, 'utf8') === content) return false } catch { /* 不存在 */ }
  fs.writeFileSync(file, content)
  return true
}

const files: string[] = []
const walk = (dir: string, prefix: string) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(dir, e.name), prefix + '/' + e.name)
    else files.push(prefix + '/' + e.name)
  }
}
walk(dist, '')

const lines: string[] = []
const entries: string[] = []
files.forEach((f, i) => {
  lines.push(`import f${i} from '../../ui/dist${f}' with { type: 'file' }`)
  entries.push(`  '${f}': f${i},`)
})
const out = '// @ts-nocheck\n' + lines.join('\n') + '\nexport default {\n' + entries.join('\n') + '\n} as Record<string, string>\n'
const changedUi = writeIfChanged(path.join(root, 'packages/host/src/ui-embed.generated.ts'), out)
console.log(`embedded ${files.length} ui files${changedUi ? '' : ' (unchanged)'}`)

// ripgrep 二进制内嵌（单二进制 Grep 工具依赖；默认构建机平台二进制，交叉编译可用 AGANTO_RG_BIN 指定目标架构 rg）
try {
  const { createRequire } = await import('node:module')
  const req = createRequire(path.join(root, 'packages/tools/package.json'))
  const rgPath: string = process.env.AGANTO_RG_BIN || req('@vscode/ripgrep').rgPath
  if (fs.existsSync(rgPath)) {
    // 写相对路径（不把构建机绝对路径写进生成源；同一机器重复构建幂等）
    let rel = path.relative(path.join(root, 'packages/host/src'), rgPath).replace(/\\/g, '/')
    if (!rel.startsWith('.')) rel = './' + rel
    const rgOut = `// @ts-nocheck\nimport rg from '${rel}' with { type: 'file' }\nexport default rg as string\n`
    const changedRg = writeIfChanged(path.join(root, 'packages/host/src/rg-embed.generated.ts'), rgOut)
    console.log(`embedded rg: ${rgPath}${changedRg ? '' : ' (unchanged)'}`)
  }
} catch (e) {
  console.warn('rg 内嵌跳过（Grep 将降级系统 grep）:', e)
}
