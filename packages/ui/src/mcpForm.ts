// MCP 工具名映射纯函数（与 host.buildToolList 规则一致：mcp_<serverId>_<tool>）
export function mcpToolNames(servers: Array<{ id?: string; tools?: string[] }> | undefined): string[] {
  const out: string[] = []
  for (const s of servers ?? []) {
    const sid = String(s?.id ?? '').trim()
    if (!sid) continue
    for (const tool of s?.tools ?? []) {
      if (!tool) continue
      const name = `mcp_${sid}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
      if (!out.includes(name)) out.push(name)
    }
  }
  return out
}
