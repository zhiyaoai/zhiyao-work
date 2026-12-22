// ============================================================
// MCP 服务器名 → ID 解析（带 60 秒缓存）
// 第六十二轮 B 批自 lib/tools.ts 原样迁移（缓存语义不变）；
// refreshMcpServersCache 由 '@/lib/tools' re-export，McpSettingsTab 引用入口不变
// ============================================================

import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { TIMEOUTS } from '@/lib/constants'

interface McpServerEntry {
  id: number
  name: string
  enabled: boolean
}

let _mcpServersCache: McpServerEntry[] | null = null
let _mcpServersTs = 0
const MCP_SERVERS_TTL = 60_000

async function fetchMcpServers(): Promise<McpServerEntry[]> {
  if (_mcpServersCache && Date.now() - _mcpServersTs < MCP_SERVERS_TTL) {
    return _mcpServersCache
  }
  try {
    const token = useAuthStore.getState().token
    if (!token) return []
    const _timeoutCtrl = new AbortController()
    const _timeoutTimer = setTimeout(() => _timeoutCtrl.abort(), TIMEOUTS.TOOL_CALL)
    const res = await fetch(`${API_BASE_URL}/api/client/mcp`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: _timeoutCtrl.signal,
    })
    clearTimeout(_timeoutTimer)
    if (!res.ok) return []
    const json = await res.json()
    const items = (json?.data?.items ?? []) as McpServerEntry[]
    _mcpServersCache = items
    _mcpServersTs = Date.now()
    return items
  } catch {
    return []
  }
}

export async function resolveMcpServerId(name: string): Promise<number | null> {
  const servers = await fetchMcpServers()
  const found = servers.find((s) => s.name === name && s.enabled)
  return found?.id ?? null
}

/** 手动刷新 MCP 服务器缓存（Settings 中保存后调用） */
export function refreshMcpServersCache() {
  _mcpServersCache = null
  _mcpServersTs = 0
}
