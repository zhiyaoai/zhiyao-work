/**
 * MCP 服务器配置 Tab（嵌入 SettingsModal）
 *
 * 对标 Trae Work MCP Marketplace：用户可以注册外部 MCP 服务器，
 * AI 自动获得其工具能力。
 */

import { useEffect, useImperativeHandle, useState, type Ref } from 'react'
import {
  Plug,
  Trash2,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Loader2,
  Server,
  X,
  AlertTriangle,
  Store,
} from 'lucide-react'
import { useAuthStore } from '@/store/useAuthStore'
import { useDialogStore } from '@/store/useDialogStore'
import { refreshMcpServersCache, refreshLocalMcpServers, localMcpConnect, localMcpClose } from '@/lib/tools'
import { refreshMcpSchemas } from '@/store/useAIStore'
import { API_BASE_URL } from '@/config/app'
import { canvasToast } from '@/components/canvas/toast'
import { Tooltip } from '@/components/Tooltip'
import { McpMarketPanel } from '@/components/McpMarketPanel'

interface McpServer {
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

const API = `${API_BASE_URL}/api/client/mcp`

// 暴露给父组件（SettingsModal header 的「新增」按钮）的命令式句柄
export interface McpSettingsTabHandle {
  openCreate: () => void
}

export function McpSettingsTab({ ref }: { ref?: Ref<McpSettingsTabHandle> }) {
  const [servers, setServers] = useState<McpServer[]>([])
  const [loading, setLoading] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<McpServer | null>(null)
  // P5① 市场：双视图切换（我的服务器 / 市场）
  const [view, setView] = useState<'mine' | 'market'>('mine')
  const token = useAuthStore((s) => s.token)

  useImperativeHandle(ref, () => ({
    openCreate: () => {
      setEditing(null)
      setShowForm(true)
    },
  }), [])

  const loadServers = async () => {
    setLoading(true)
    try {
      const res = await fetch(API, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) throw new Error(`加载失败 ${res.status}`)
      const json = await res.json()
      setServers(json?.data?.items ?? [])
      // 同步刷新对话用的 MCP 缓存
      refreshMcpServersCache()
      refreshLocalMcpServers()
      refreshMcpSchemas()
    } catch (e) {
      console.error('[MCP] 加载服务器列表失败:', e)
      canvasToast(`MCP 服务器列表加载失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadServers()
  }, [])

  const handleDelete = async (id: number) => {
    const confirmed = await useDialogStore.getState().askConfirm({ title: '删除', message: '确定删除这个 MCP 服务器？', danger: true })
    if (!confirmed) return
    try {
      await fetch(`${API}/${id}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      // 关闭本地连接（2026-10-30 本地直连：进程/HTTP 连接随配置删除而释放）
      await localMcpClose(id)
      void loadServers()
    } catch (e) {
      console.error('[MCP] 删除失败:', e)
      canvasToast(`MCP 删除失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  /** 测试连接（2026-10-30 本地直连：Electron 主进程直连，SSE/Streamable/stdio） */
  const handleConnect = async (server: McpServer) => {
    try {
      const res = await localMcpConnect(server)
      if (!res.ok) {
        await useDialogStore.getState().askAlert({ title: '连接失败', message: (res.error ?? '未知错误').slice(0, 300) })
      }
      void loadServers()
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '连接失败', message: (e as Error).message })
    }
  }

  const handleToggle = async (s: McpServer) => {
    try {
      await fetch(`${API}/${s.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ enabled: !s.enabled }),
      })
      // 禁用时关闭本地连接（进程/连接释放）；启用时等首次调用自动建连
      if (s.enabled) await localMcpClose(s.id)
      void loadServers()
    } catch (e) {
      console.error('[MCP] 切换启用状态失败:', e)
      canvasToast(`MCP 启用状态切换失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  return (
    <div className="space-y-3">
      {/* 顶部说明（新增按钮已移至 SettingsModal 顶部 header） */}
      <div className="text-xs text-zy-text-soft leading-relaxed">
        <p>
          <Plug className="inline w-3 h-3 mr-1 text-zy-accent" />
          MCP（Model Context Protocol）：注册外部 MCP 服务器，AI 自动获得其工具能力。
          支持远程 SSE 服务器。
        </p>
        <p className="mt-1 text-zy-text-dim">
          工具命名规则：<code className="px-1 py-0.5 bg-zy-bg rounded text-zy-cyan">mcp__{'{server}'}__{'{tool}'}</code>
        </p>
      </div>

      {/* P5① 视图切换：我的服务器 / 市场 */}
      <div className="flex items-center gap-1 border-b border-zy-border-soft">
        <button
          onClick={() => setView('mine')}
          className={`flex items-center gap-1.5 px-2.5 h-7 -mb-px border-b-2 text-xs transition-colors ${
            view === 'mine'
              ? 'border-zy-accent text-zy-text font-medium'
              : 'border-transparent text-zy-text-soft hover:text-zy-text'
          }`}
        >
          <Server className="w-3.5 h-3.5" />
          我的服务器
          {servers.length > 0 && <span className="text-[10px] text-zy-text-dim">{servers.length}</span>}
        </button>
        <button
          onClick={() => setView('market')}
          className={`flex items-center gap-1.5 px-2.5 h-7 -mb-px border-b-2 text-xs transition-colors ${
            view === 'market'
              ? 'border-zy-accent text-zy-text font-medium'
              : 'border-transparent text-zy-text-soft hover:text-zy-text'
          }`}
        >
          <Store className="w-3.5 h-3.5" />
          市场
        </button>
      </div>

      {view === 'market' ? (
        <McpMarketPanel
          installed={servers.map((s) => ({ id: s.id, name: s.name, url: s.url }))}
          onInstalled={() => void loadServers()}
        />
      ) : (
        <>
      {/* 服务器列表 */}
      {loading ? (
        <div className="flex items-center justify-center py-8 text-zy-text-dim">
          <Loader2 className="w-4 h-4 animate-spin mr-2" /> 加载中...
        </div>
      ) : servers.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center border border-dashed border-zy-border-soft rounded-lg">
          <Server className="w-8 h-8 text-zy-text-dim mb-2" />
          <p className="text-sm text-zy-text-soft">还没有 MCP 服务器</p>
          <p className="text-xs text-zy-text-dim mt-1">点击右上角「新增」添加，或去「市场」一键安装</p>
        </div>
      ) : (
        <div className="space-y-2">
          {servers.map((s) => (
            <ServerCard
              key={s.id}
              server={s}
              onConnect={() => handleConnect(s)}
              onDelete={() => handleDelete(s.id)}
              onToggle={() => handleToggle(s)}
              onEdit={() => { setEditing(s); setShowForm(true) }}
            />
          ))}
        </div>
      )}
        </>
      )}

      {/* 新增/编辑表单 */}
      {showForm && (
        <ServerForm
          initial={editing}
          onClose={() => { setShowForm(false); setEditing(null) }}
          onSaved={() => { setShowForm(false); setEditing(null); void loadServers() }}
        />
      )}
    </div>
  )
}

function ServerCard({
  server,
  onConnect,
  onDelete,
  onToggle,
  onEdit,
}: {
  server: McpServer
  onConnect: () => void
  onDelete: () => void
  onToggle: () => void
  onEdit: () => void
}) {
  const [connecting, setConnecting] = useState(false)
  let toolsCount = 0
  try {
    toolsCount = server.cached_tools ? JSON.parse(server.cached_tools).length : 0
  } catch { /* ignore */ }

  const handleConnect = async () => {
    setConnecting(true)
    try {
      await onConnect()
    } finally {
      setConnecting(false)
    }
  }

  return (
    <div className="rounded-lg border border-zy-border-soft bg-zy-bg-elev/40 p-3">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-zy-text">{server.name}</span>
            <span className="px-1.5 py-0.5 rounded text-[10px] bg-zy-bg-elev text-zy-text-dim uppercase">
              {server.transport}
            </span>
            {server.enabled ? (
              <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-green/15 text-zy-green">
                <CheckCircle2 className="w-3 h-3" /> 已启用
              </span>
            ) : (
              <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-text-dim/15 text-zy-text-dim">
                <XCircle className="w-3 h-3" /> 已禁用
              </span>
            )}
            {toolsCount > 0 && (
              <span className="text-[10px] text-zy-text-dim">{toolsCount} 个工具</span>
            )}
          </div>
          {server.description && (
            <p className="text-xs text-zy-text-soft mt-1 truncate">{server.description}</p>
          )}
          <p className="text-[11px] text-zy-text-dim mt-0.5 truncate font-mono">
            {server.transport === 'sse' ? server.url : `${server.command} ${server.args ?? ''}`}
          </p>
          {server.last_error && (
            <Tooltip label={server.last_error}>
              <p className="text-[11px] text-zy-danger mt-1 truncate flex items-center gap-1">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span className="truncate">{server.last_error}</span>
              </p>
            </Tooltip>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Tooltip label={server.enabled ? '禁用' : '启用'}>
            <button
              onClick={onToggle}
              className="btn-ghost h-6 px-2 text-xs"
            >
              {server.enabled ? '禁用' : '启用'}
            </button>
          </Tooltip>
          <Tooltip label="编辑">
            <button
              onClick={onEdit}
              className="btn-ghost h-6 px-2 text-xs"
            >
              编辑
            </button>
          </Tooltip>
          <Tooltip label="测试连接（本地直连）">
            <button
              onClick={handleConnect}
              disabled={connecting}
              className="btn-ghost h-6 w-6 p-0 disabled:opacity-30"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${connecting ? 'animate-spin' : ''}`} />
            </button>
          </Tooltip>
          <Tooltip label="删除">
            <button
              onClick={onDelete}
              className="btn-ghost h-6 w-6 p-0 hover:text-zy-danger"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}

function ServerForm({
  initial,
  onClose,
  onSaved,
}: {
  initial: McpServer | null
  onClose: () => void
  onSaved: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [transport, setTransport] = useState<'sse' | 'stdio'>(initial?.transport === 'stdio' ? 'stdio' : 'sse')
  const [url, setUrl] = useState(initial?.url ?? 'https://')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [args, setArgs] = useState(initial?.args ?? '[]')
  const [env, setEnv] = useState(initial?.env ?? '{}')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const token = useAuthStore((s) => s.token)

  const handleSave = async () => {
    if (!name.trim()) { setError('名称不能为空'); return }
    if (transport === 'sse' && !url.trim()) { setError('SSE 模式必须填 URL'); return }
    if (transport === 'stdio' && !command.trim()) { setError('stdio 模式必须填 command'); return }

    // 校验 JSON
    if (transport === 'stdio') {
      try { JSON.parse(args) } catch { setError('args 必须是合法 JSON 数组'); return }
    }
    try { JSON.parse(env) } catch { setError('env 必须是合法 JSON 对象'); return }

    setSaving(true)
    setError('')
    try {
      const method = initial ? 'PATCH' : 'POST'
      const u = initial ? `${API}/${initial.id}` : API
      const res = await fetch(u, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          name, description, transport,
          url: transport === 'sse' ? url : null,
          command: transport === 'stdio' ? command : null,
          args: transport === 'stdio' ? args : null,
          env,
          enabled: initial?.enabled ?? true,
        }),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        setError(`保存失败: ${errText.slice(0, 200)}`)
        return
      }
      // 配置变更：关闭本地旧连接（下次调用/测试按新配置重建）
      if (initial) await localMcpClose(initial.id)
      onSaved()
    } catch (e) {
      setError(`保存失败: ${(e as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    // 居中卡片式弹层（修复 absolute inset-0 铺满整屏——见 AgentsSettingsTab 同款注释）
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="flex h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zy-border bg-zy-bg-soft shadow-xl"
        onClick={(e) => e.stopPropagation()}
        style={{ minHeight: 0 }}
      >
      <div className="flex items-center justify-between px-4 py-3 border-b border-zy-border-soft">
        <h3 className="text-sm font-medium">{initial ? '编辑' : '新增'} MCP 服务器</h3>
        <button onClick={onClose} className="btn-ghost w-7 h-7 p-0" aria-label="关闭">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="flex-1 overflow-auto p-4 space-y-3 thin-scrollbar">
        <Field label="名称 *" hint="用于工具前缀 mcp__{name}__{tool}，建议用小写英文+短横线">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="settings-input"
            placeholder="my-gdrive"
          />
        </Field>
        <Field label="描述">
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="settings-input"
            placeholder="我的 Google Drive"
          />
        </Field>
        <Field label="传输类型">
          <select
            value={transport}
            onChange={(e) => setTransport(e.target.value as 'sse' | 'stdio')}
            className="settings-input"
          >
            <option value="sse">SSE（远程 HTTP 服务器）</option>
            <option value="stdio">stdio（本地命令）</option>
          </select>
        </Field>
        {transport === 'sse' ? (
          <Field label="SSE URL *" hint="MCP 服务器事件流地址，如 https://mcp.example.com/sse">
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className="settings-input font-mono text-xs"
              placeholder="https://mcp.example.com/sse"
            />
          </Field>
        ) : (
          <>
            <Field label="命令 *" hint="可执行命令路径，如 npx 或 python">
              <input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                className="settings-input font-mono text-xs"
                placeholder="npx"
              />
            </Field>
            <Field label="参数（JSON 数组）" hint='如 ["-y","@modelcontextprotocol/server-filesystem","/tmp"]'>
              <input
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                className="settings-input font-mono text-xs"
                placeholder='["-y","@modelcontextprotocol/server-filesystem"]'
              />
            </Field>
          </>
        )}
        <Field label="环境变量（JSON 对象）" hint='如 {"API_KEY":"sk-xxx"}，用于认证'>
          <textarea
            value={env}
            onChange={(e) => setEnv(e.target.value)}
            className="settings-input font-mono text-xs min-h-[60px] resize-y"
            placeholder='{"API_KEY":"sk-xxx"}'
          />
        </Field>
        {error && (
          <div className="text-xs text-zy-danger bg-zy-danger/10 px-2 py-1.5 rounded">{error}</div>
        )}
      </div>
      <div className="flex justify-end gap-2 px-4 py-3 border-t border-zy-border-soft">
        <button onClick={onClose} className="btn-ghost h-7 px-3 text-xs">取消</button>
        <button
          onClick={handleSave}
          disabled={saving}
          className="flex items-center gap-1 h-7 px-3 rounded bg-zy-accent text-white text-xs font-medium hover:bg-zy-accent/90 disabled:opacity-50"
        >
          {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
          保存
        </button>
      </div>
      </div>
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs font-medium text-zy-text mb-1">{label}</label>
      {children}
      {hint && <p className="text-[10px] text-zy-text-dim mt-1">{hint}</p>}
    </div>
  )
}
