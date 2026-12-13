// 扫描 packages/ui/dist，生成 embed 模块：import with {type:'file'} 让 bun --compile 内嵌资产
import * as fs from 'node:fs'
import * as path from 'node:path'

const root = path.resolve(import.meta.dir, '..')
const dist = path.join(root, 'packages/ui/dist')
if (!fs.existsSync(dist)) { console.error('先构建 UI：bun run build:ui'); process.exit(1) }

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
fs.writeFileSync(path.join(root, 'packages/host/src/ui-embed.generated.ts'), out)
console.log(`embedded ${files.length} ui files`)

// ripgrep 二进制内嵌（单二进制 Grep 工具依赖；构建机平台二进制）
try {
  const { createRequire } = await import('node:module')
  const req = createRequire(path.join(root, 'packages/tools/package.json'))
  const rgPath: string = req('@vscode/ripgrep').rgPath
  if (fs.existsSync(rgPath)) {
    const rgOut = `// @ts-nocheck\nimport rg from '${rgPath}' with { type: 'file' }\nexport default rg as string\n`
    fs.writeFileSync(path.join(root, 'packages/host/src/rg-embed.generated.ts'), rgOut)
    console.log(`embedded rg: ${rgPath}`)
  }
} catch (e) {
  console.warn('rg 内嵌跳过（Grep 将降级系统 grep）:', e)
}
