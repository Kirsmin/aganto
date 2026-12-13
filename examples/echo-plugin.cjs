// Aganto 示例插件：JSON-RPC 2.0 over stdio（NDJSON 帧）
// 注册：设置页插件清单 { id:'echo', command:'bun', args:['/path/to/echo-plugin.cjs'] }
// 工具将以 echo_<name> 出现在模型工具集。插件不得持有持久状态（热重载=杀进程重启）。
const readline = require('readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
  const fail = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message } }) + '\n')
  if (msg.method === 'initialize') {
    reply({
      tools: [{
        name: 'echo',
        description: 'Echo back the given text (demo plugin tool).',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        readonly: true,
      }],
    })
  } else if (msg.method === 'tools/call') {
    if (msg.params.name === 'echo') reply({ content: `echo: ${msg.params.argv.text ?? ''}` })
    else fail(`unknown tool ${msg.params.name}`)
  } else {
    fail(`unknown method ${msg.method}`)
  }
})
