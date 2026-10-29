/**
 * Agent 配置 Tab（嵌入 SettingsModal）
 *
 * 2026-10 UI 反馈重构：编辑/新增直接复用画板的 AgentEditModal（右键编辑同款弹窗）
 * ——两处入口同一形态/同一字段集（职位/虚拟形象/分组工具勾选/模型/人设/模板）。
 * 列表数据改走 useAgentStore（与画板头像排同源，增删改后两处同步刷新）。
 * 本地 AgentForm（字段残缺版：无 job_title/model_id/icon、逗号分隔工具输入）已删除。
 */

import { useEffect } from 'react'
import { Bot, Plus, Trash2, CheckCircle2, XCircle, Loader2 } from 'lucide-react'
import { AvatarView } from '@/components/canvas/board/AgentDock'
import { AgentEditModal } from '@/components/canvas/board/AgentDock'
import { useAgentStore, type AgentItem } from '@/store/useAgentStore'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { canvasToast } from '@/components/canvas/toast'
import { useState } from 'react'

export function AgentsSettingsTab() {
  const agents = useAgentStore((s) => s.agents)
  const loading = useAgentStore((s) => s.loading)
  const load = useAgentStore((s) => s.load)
  const deleteAgent = useAgentStore((s) => s.deleteAgent)
  const [editing, setEditing] = useState<AgentItem | 'new' | null>(null)
  const token = useAuthStore((s) => s.token)

  useEffect(() => {
    void load()
  }, [load])

  const handleDelete = async (id: number) => {
    if (!confirm('确定删除这个 Agent？')) return
    const ok = await deleteAgent(id)
    if (!ok) canvasToast('删除失败，请重试', 'error')
  }

  const handleToggle = async (a: AgentItem) => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/client/agents/${a.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ enabled: !a.enabled }),
      })
      if (!res.ok) throw new Error(`切换失败 ${res.status}`)
      await load()
    } catch (e) {
      canvasToast(`切换失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex-1 text-xs text-zy-text-soft leading-relaxed pr-3">
          <p>
            <Bot className="inline w-3 h-3 mr-1 text-zy-accent" />
            Agent 系统：定义专属 Agent，对话输入框输入 <code className="px-1 py-0.5 bg-zy-bg rounded text-zy-cyan">@</code> 触发选择菜单。
          </p>
          <p className="mt-1 text-zy-text-dim">
            Agent 可绑定专属人设、虚拟形象、模型、工具白名单与 MCP 服务器列表。
          </p>
        </div>
        <button
          onClick={() => setEditing('new')}
          className="flex items-center gap-1 px-3 h-7 rounded-md bg-zy-accent text-white text-xs font-medium hover:bg-zy-accent/90"
        >
          <Plus className="w-3.5 h-3.5" />
          新增
        </button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-8 text-zy-text-dim">
          <Loader2 className="w-4 h-4 animate-spin mr-2" /> 加载中...
        </div>
      ) : agents.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center border border-dashed border-zy-border-soft rounded-lg">
          <Bot className="w-8 h-8 text-zy-text-dim mb-2" />
          <p className="text-sm text-zy-text-soft">还没有 Agent</p>
          <p className="text-xs text-zy-text-dim mt-1">点击右上角「新增」创建第一个</p>
        </div>
      ) : (
        <div className="space-y-2">
          {agents.map((a) => (
            <div key={a.id} className="rounded-lg border border-zy-border-soft bg-zy-bg-elev/40 p-3">
              <div className="flex items-start gap-2">
                <AvatarView agent={a} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-zy-text">@{a.name}</span>
                    {a.job_title && <span className="text-[10px] text-zy-text-dim">{a.job_title}</span>}
                    {a.enabled ? (
                      <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-green/15 text-zy-green">
                        <CheckCircle2 className="w-3 h-3" /> 已启用
                      </span>
                    ) : (
                      <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-text-dim/15 text-zy-text-dim">
                        <XCircle className="w-3 h-3" /> 已禁用
                      </span>
                    )}
                    {a.call_count > 0 && (
                      <span className="text-[10px] text-zy-text-dim">调用 {a.call_count} 次</span>
                    )}
                  </div>
                  {a.description && (
                    <p className="text-xs text-zy-text-soft mt-1 truncate">{a.description}</p>
                  )}
                  <p className="text-[11px] text-zy-text-dim mt-0.5 line-clamp-2">
                    {a.system_prompt.slice(0, 120)}
                    {a.system_prompt.length > 120 && '...'}
                  </p>
                  {a.enabled_tools && a.enabled_tools.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {a.enabled_tools.slice(0, 5).map((t) => (
                        <span key={t} className="px-1.5 py-0.5 rounded text-[10px] bg-zy-bg-elev text-zy-cyan">{t}</span>
                      ))}
                      {a.enabled_tools.length > 5 && (
                        <span className="text-[10px] text-zy-text-dim">+{a.enabled_tools.length - 5}</span>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => void handleToggle(a)}
                    className="btn-ghost h-6 px-2 text-xs"
                  >
                    {a.enabled ? '禁用' : '启用'}
                  </button>
                  <button
                    onClick={() => setEditing(a)}
                    className="btn-ghost h-6 px-2 text-xs"
                  >
                    编辑
                  </button>
                  <button
                    onClick={() => void handleDelete(a.id)}
                    className="btn-ghost h-6 w-6 p-0 hover:text-zy-danger"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 编辑/新增：与画板右键编辑同一弹窗（AgentEditModal） */}
      {editing !== null && <AgentEditModal target={editing} onClose={() => setEditing(null)} />}
    </div>
  )
}
