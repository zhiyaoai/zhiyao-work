// ============================================================
// MCP 本地直连服务层（2026-10-30 架构改造）
//
// 原架构：连接/调用经云端后端（单点故障 + stdio 不可用 + 多绕一跳）。
// 现架构：配置存云端（目录/增删改查/鉴权），连接与调用全部本地
// （Electron 主进程三传输客户端，见 electron/ipc/mcp.ts）。
//
// 本模块职责：
// - 拉取服务器配置列表（带 60s 缓存；env 由后端解密为明文）
// - 本地连接测试 / 工具列表（mcpConnect / mcpListTools）
// - OpenAI function schema 组装（mcp__{server}__{tool}，与旧后端格式兼容）
// - 工具调用（mcpCallTool）
// ============================================================

import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { TIMEOUTS } from '@/lib/constants'

/** 服务器配置（与后端 McpServer 表对齐；env 为明文 JSON 字符串） */
export interface LocalMcpServer {
  id: number
  name: string
  description: string | null
  transport: 'sse' | 'stdio'
  url: string | null
  command: string | null
  args: string | null
  env: string | null
  enabled: boolean
  cached_tools: string | null
  last_connected_at: string | null
  last_error: string | null
}

/** 主进程连接所需的精简配置 */
type McpConnectCfg = Parameters<NonNullable<Window['desktopAPI']>['mcpConnect']>[0]

function toConnectCfg(s: LocalMcpServer): McpConnectCfg {
  let env: Record<string, string> | null = null
  if (s.env) {
    try {
      const parsed = JSON.parse(s.env)
      if (parsed && typeof parsed === 'object') env = parsed as Record<string, string>
    } catch { /* 留 null */ }
  }
  return {
    id: s.id,
    name: s.name,
    transport: s.transport,
    url: s.url,
    command: s.command,
    args: s.args,
    env,
  }
}

// ---------- 服务器配置列表（60s 缓存） ----------

let _serversCache: LocalMcpServer[] | null = null
let _serversTs = 0
const SERVERS_TTL = 60_000

/** 拉取当前用户 MCP 服务器配置（带缓存；AI 工具调用解析 server 用） */
export async function fetchLocalMcpServers(force = false): Promise<LocalMcpServer[]> {
  if (!force && _serversCache && Date.now() - _serversTs < SERVERS_TTL) {
    return _serversCache
  }
  const token = useAuthStore.getState().token
  if (!token) return []
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUTS.TOOL_CALL)
    const res = await fetch(`${API_BASE_URL}/api/client/mcp`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    })
    clearTimeout(timer)
    if (!res.ok) return []
    const json = await res.json()
    _serversCache = (json?.data?.items ?? []) as LocalMcpServer[]
    _serversTs = Date.now()
    return _serversCache
  } catch {
    return []
  }
}

/** 按名称解析启用的服务器配置 */
export async function resolveLocalMcpServer(name: string): Promise<LocalMcpServer | null> {
  const servers = await fetchLocalMcpServers()
  return servers.find((s) => s.name === name && s.enabled) ?? null
}

/** 清空服务器配置缓存（设置页保存/删除后调用） */
export function refreshLocalMcpServers(): void {
  _serversCache = null
  _serversTs = 0
}

// ---------- 本地连接 / 工具列表 / 调用 ----------

/** 测试连接（本地，三传输）；返回工具列表或错误信息 */
export async function localMcpConnect(s: LocalMcpServer): Promise<{ ok: boolean; tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>; error?: string }> {
  const api = window.desktopAPI
  if (!api?.mcpConnect) {
    return { ok: false, tools: [], error: '桌面环境不可用（需在 Electron 应用内运行）' }
  }
  const res = await api.mcpConnect(toConnectCfg(s))
  return { ok: res.ok, tools: res.tools ?? [], error: res.error }
}

/** 拉取所有启用服务器的工具 schema（OpenAI function 格式，与旧后端输出兼容） */
export async function loadLocalMcpSchemas(): Promise<Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }>> {
  const api = window.desktopAPI
  if (!api?.mcpListTools) return []
  const servers = (await fetchLocalMcpServers()).filter((s) => s.enabled)
  const schemas: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> = []
  await Promise.all(
    servers.map(async (s) => {
      try {
        const res = await api.mcpListTools(toConnectCfg(s))
        if (!res.ok || !res.tools) return
        for (const t of res.tools) {
          schemas.push({
            type: 'function',
            function: {
              name: `mcp__${s.name}__${t.name}`,
              description: `[MCP:${s.name}] ${t.description ?? ''}`,
              parameters: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
            },
          })
        }
      } catch {
        // 单服务器失败不阻塞整体（与旧后端行为一致：静默跳过）
      }
    }),
  )
  return schemas
}

/** 调用 MCP 工具（本地；失败自动重连重试一次） */
export async function localMcpCallTool(s: LocalMcpServer, toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const api = window.desktopAPI
  if (!api?.mcpCallTool) {
    return { ok: false, error: '桌面环境不可用（需在 Electron 应用内运行）' }
  }
  return api.mcpCallTool(toConnectCfg(s), toolName, args)
}

/** 关闭本地连接（配置更新/删除时） */
export async function localMcpClose(serverId: number): Promise<void> {
  try {
    await window.desktopAPI?.mcpClose?.(serverId)
  } catch { /* ignore */ }
}
