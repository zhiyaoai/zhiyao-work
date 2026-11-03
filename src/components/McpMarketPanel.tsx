/**
 * MCP 市场面板（P5①，嵌入 McpSettingsTab 的「市场」视图）
 *
 * 浏览内置精选目录（GET /api/client/mcp/catalog）→ 点击安装 →
 * 弹出 env 表单（按 env_schema 生成填写项，含官方 token 获取链接）→
 * 一键写入用户 MCP 配置（POST /api/client/mcp，env 加密落库）→ 自动连接测试。
 *
 * 已安装的服务器显示「已安装」态（按 URL 匹配），支持重装/跳转编辑。
 */

import { useEffect, useMemo, useState } from 'react'
import {
  Search,
  Loader2,
  Plus,
  CheckCircle2,
  ExternalLink,
  Flame,
  X,
  PackageOpen,
} from 'lucide-react'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { canvasToast } from '@/components/canvas/toast'
import { Tooltip } from '@/components/Tooltip'
import { localMcpConnect } from '@/lib/mcpLocal'

interface EnvSchemaField {
  key: string
  label: string
  placeholder: string
  required: boolean
  url_hint?: string
}

interface CatalogItem {
  key: string
  name: string
  category: string
  description: string
  url: string
  badge?: string
  env_schema: EnvSchemaField[]
}

interface Category {
  id: string
  label: string
}

/** 已安装服务器的最小形状（父组件传入，用于安装态匹配） */
export interface InstalledServer {
  id: number
  name: string
  url: string | null
}

const CATALOG_API = `${API_BASE_URL}/api/client/mcp/catalog`
const MCP_API = `${API_BASE_URL}/api/client/mcp`

function authHeaders(token: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export function McpMarketPanel({
  installed,
  onInstalled,
}: {
  installed: InstalledServer[]
  onInstalled: () => void
}) {
  const [items, setItems] = useState<CatalogItem[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [activeCat, setActiveCat] = useState<string>('all')
  const [installing, setInstalling] = useState<CatalogItem | null>(null)
  const token = useAuthStore((s) => s.token)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      try {
        const res = await fetch(CATALOG_API, { headers: authHeaders(token) })
        if (!res.ok) throw new Error(`加载失败 ${res.status}`)
        const json = await res.json()
        if (cancelled) return
        setItems(json?.data?.items ?? [])
        setCategories(json?.data?.categories ?? [])
      } catch (e) {
        if (!cancelled) canvasToast(`MCP 市场加载失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [token])

  const installedUrls = useMemo(() => new Set(installed.map((s) => s.url).filter(Boolean)), [installed])
  const installedNames = useMemo(() => new Set(installed.map((s) => s.name.toLowerCase())), [installed])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter((it) => {
      if (activeCat !== 'all' && it.category !== activeCat) return false
      if (q && !it.name.toLowerCase().includes(q) && !it.description.toLowerCase().includes(q) && !it.key.includes(q)) return false
      return true
    })
  }, [items, query, activeCat])

  const catLabel = (id: string) => categories.find((c) => c.id === id)?.label ?? id

  return (
    <div className="space-y-3">
      {/* 搜索 + 分类筛选 */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zy-text-dim" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索服务器（名称 / 描述）"
            className="settings-input pl-8"
          />
        </div>
      </div>
      <div className="flex items-center gap-1 flex-wrap">
        <button
          onClick={() => setActiveCat('all')}
          className={`px-2 h-6 rounded-md text-xs transition-colors ${
            activeCat === 'all' ? 'bg-zy-bg-elev text-zy-text font-medium' : 'text-zy-text-soft hover:bg-zy-bg-elev/60'
          }`}
        >
          全部
        </button>
        {categories.map((c) => (
          <button
            key={c.id}
            onClick={() => setActiveCat(c.id)}
            className={`px-2 h-6 rounded-md text-xs transition-colors ${
              activeCat === c.id ? 'bg-zy-bg-elev text-zy-text font-medium' : 'text-zy-text-soft hover:bg-zy-bg-elev/60'
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>

      {/* 目录卡片 */}
      {loading ? (
        <div className="flex items-center justify-center py-10 text-zy-text-dim">
          <Loader2 className="w-4 h-4 animate-spin mr-2" /> 加载市场目录...
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center border border-dashed border-zy-border-soft rounded-lg">
          <PackageOpen className="w-8 h-8 text-zy-text-dim mb-2" />
          <p className="text-sm text-zy-text-soft">没有匹配的服务器</p>
          <p className="text-xs text-zy-text-dim mt-1">换个关键词，或切换到「手动新增」自定义添加</p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {filtered.map((it) => {
            const isInstalled = installedUrls.has(it.url) || installedNames.has(it.key.toLowerCase())
            return (
              <div
                key={it.key}
                className="flex flex-col rounded-lg border border-zy-border-soft bg-zy-bg-elev/40 p-3 hover:border-zy-border transition-colors"
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-sm font-medium text-zy-text truncate">{it.name}</span>
                  {it.badge === 'hot' && (
                    <span className="flex items-center gap-0.5 px-1 py-0.5 rounded text-[10px] bg-zy-orange/15 text-zy-orange shrink-0">
                      <Flame className="w-2.5 h-2.5" /> 热门
                    </span>
                  )}
                  {isInstalled && (
                    <span className="flex items-center gap-0.5 px-1 py-0.5 rounded text-[10px] bg-zy-green/15 text-zy-green shrink-0">
                      <CheckCircle2 className="w-2.5 h-2.5" /> 已安装
                    </span>
                  )}
                </div>
                <p className="text-xs text-zy-text-soft mt-1 line-clamp-2 leading-relaxed">{it.description}</p>
                <div className="flex items-center justify-between mt-2 pt-2 border-t border-zy-border-soft/60">
                  <span className="text-[10px] text-zy-text-dim">{catLabel(it.category)}</span>
                  <button
                    onClick={() => setInstalling(it)}
                    className="flex items-center gap-1 h-6 px-2 rounded-md bg-zy-accent text-white text-[11px] font-medium hover:bg-zy-accent/90 transition-colors"
                  >
                    <Plus className="w-3 h-3" />
                    {isInstalled ? '重新添加' : '安装'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* 安装弹层 */}
      {installing && (
        <InstallDialog
          item={installing}
          token={token}
          onClose={() => setInstalling(null)}
          onDone={() => { setInstalling(null); onInstalled() }}
        />
      )}
    </div>
  )
}

/** 安装弹层：env 变量按 schema 生成表单 → POST 写配置 → 连接测试 */
function InstallDialog({
  item,
  token,
  onClose,
  onDone,
}: {
  item: CatalogItem
  token: string | null
  onClose: () => void
  onDone: () => void
}) {
  const [envValues, setEnvValues] = useState<Record<string, string>>({})
  const [url, setUrl] = useState(item.url)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState<{ ok: boolean; tools: number } | null>(null)

  const requiredMissing = item.env_schema.filter((f) => f.required && !envValues[f.key]?.trim()).map((f) => f.label)

  const handleInstall = async () => {
    if (requiredMissing.length > 0) {
      setError(`请填写必填项：${requiredMissing.join('、')}`)
      return
    }
    if (!url.trim()) { setError('SSE URL 不能为空'); return }

    setSaving(true)
    setError('')
    try {
      // env：只序列化用户实际填写的项
      const env: Record<string, string> = {}
      for (const f of item.env_schema) {
        const v = envValues[f.key]?.trim()
        if (v) env[f.key] = v
      }
      const res = await fetch(MCP_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
        body: JSON.stringify({
          name: item.key,
          description: item.description,
          transport: 'sse',
          url: url.trim(),
          command: null,
          args: null,
          env: Object.keys(env).length ? JSON.stringify(env) : null,
          enabled: true,
        }),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        setError(`安装失败: ${errText.slice(0, 200)}`)
        return
      }
      const json = await res.json()
      const serverId = json?.data?.id as number | undefined
      onDone()

      // 自动连接测试（本地直连，2026-10-30 改造：失败不回滚——服务器保留，用户可稍后编辑重试）
      if (serverId) {
        setTesting(true)
        try {
          const tres = await localMcpConnect({
            id: serverId,
            name: item.key,
            description: item.description,
            transport: 'sse',
            url: url.trim(),
            command: null,
            args: null,
            env: Object.keys(env).length ? JSON.stringify(env) : null,
            enabled: true,
            cached_tools: null,
            last_connected_at: null,
            last_error: null,
          })
          if (tres.ok) {
            setTestResult({ ok: true, tools: tres.tools.length })
          } else {
            setTestResult({ ok: false, tools: 0 })
            setError(`已安装但连接测试失败: ${tres.error?.slice(0, 160) ?? '未知错误'}`)
          }
        } catch (e) {
          setTestResult({ ok: false, tools: 0 })
          setError(`已安装但连接测试异常: ${(e as Error).message}`)
        } finally {
          setTesting(false)
        }
      }
    } catch (e) {
      setError(`安装失败: ${(e as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const installedNow = testResult !== null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]" onClick={installedNow ? onClose : undefined}>
      <div
        className="flex w-full max-w-md flex-col overflow-hidden rounded-xl border border-zy-border bg-zy-bg-soft shadow-xl"
        onClick={(e) => e.stopPropagation()}
        style={{ minHeight: 0 }}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zy-border-soft">
          <h3 className="text-sm font-medium">安装 {item.name}</h3>
          <button onClick={onClose} className="btn-ghost w-7 h-7 p-0" aria-label="关闭">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-auto p-4 space-y-3 thin-scrollbar max-h-[60vh]">
          <p className="text-xs text-zy-text-soft leading-relaxed">{item.description}</p>

          <div>
            <label className="block text-xs font-medium text-zy-text mb-1">SSE URL</label>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className="settings-input font-mono text-xs"
              placeholder={item.url}
            />
          </div>

          {item.env_schema.length > 0 && (
            <div className="space-y-2.5">
              {item.env_schema.map((f) => (
                <div key={f.key}>
                  <label className="flex items-center gap-1 text-xs font-medium text-zy-text mb-1">
                    {f.label}
                    {f.required && <span className="text-zy-danger">*</span>}
                    {f.url_hint && (
                      <Tooltip label={`在 ${f.url_hint} 获取`}>
                        <a
                          href={f.url_hint}
                          target="_blank"
                          rel="noreferrer"
                          className="ml-auto flex items-center gap-0.5 text-[10px] text-zy-accent hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <ExternalLink className="w-2.5 h-2.5" /> 获取
                        </a>
                      </Tooltip>
                    )}
                  </label>
                  <input
                    value={envValues[f.key] ?? ''}
                    onChange={(e) => setEnvValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
                    className="settings-input font-mono text-xs"
                    placeholder={f.placeholder}
                    type={/token|secret|pass|key/i.test(f.key) ? 'password' : 'text'}
                    autoComplete="off"
                  />
                </div>
              ))}
              <p className="text-[10px] text-zy-text-dim leading-relaxed">
                凭据仅加密存储在你的账号配置中，用于建立与 {item.name} 的连接，不会出现在对话内容里。
              </p>
            </div>
          )}

          {error && (
            <div className="text-xs text-zy-danger bg-zy-danger/10 px-2 py-1.5 rounded break-all">{error}</div>
          )}
          {testResult?.ok && (
            <div className="flex items-center gap-1.5 text-xs text-zy-green bg-zy-green/10 px-2 py-1.5 rounded">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              连接成功，发现 {testResult.tools} 个工具，已在对话中生效
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-zy-border-soft">
          <button onClick={onClose} className="btn-ghost h-7 px-3 text-xs">
            {installedNow ? '关闭' : '取消'}
          </button>
          {!installedNow && (
            <button
              onClick={handleInstall}
              disabled={saving || testing}
              className="flex items-center gap-1 h-7 px-3 rounded bg-zy-accent text-white text-xs font-medium hover:bg-zy-accent/90 disabled:opacity-50"
            >
              {(saving || testing) ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
              {saving ? '安装中...' : testing ? '连接测试中...' : '安装并测试连接'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
