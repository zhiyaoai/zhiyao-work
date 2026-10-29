/**
 * Memory / Rules 配置 Tab（嵌入 SettingsModal）
 *
 * 对标 Trae Global Memory + Rules。
 */

import { useEffect, useState } from 'react'
import {
  Brain,
  Plus,
  Trash2,
  CheckCircle2,
  XCircle,
  Loader2,
  ScrollText,
  X,
} from 'lucide-react'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { canvasToast } from '@/components/canvas/toast'
import { Tooltip } from '@/components/Tooltip'

type MemoryScope = 'user' | 'project' | 'rule'
type MemoryCategory = 'preference' | 'fact' | 'habit' | 'rule' | 'note'
type MemorySource = 'user' | 'ai'

interface MemoryItem {
  id: number
  scope: MemoryScope
  project_path: string | null
  category: MemoryCategory
  content: string
  source: MemorySource
  weight: number
  enabled: boolean
}

const API = `${API_BASE_URL}/api/client/memory`

const SCOPE_COLORS: Record<MemoryScope, string> = {
  rule: 'bg-zy-danger/15 text-zy-danger',
  user: 'bg-zy-cyan/15 text-zy-cyan',
  project: 'bg-zy-green/15 text-zy-green',
}

export function MemorySettingsTab() {
  const [items, setItems] = useState<MemoryItem[]>([])
  const [loading, setLoading] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<MemoryItem | null>(null)
  const token = useAuthStore((s) => s.token)

  const loadMemories = async () => {
    setLoading(true)
    try {
      const res = await fetch(API, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) throw new Error(`加载失败 ${res.status}`)
      const json = await res.json()
      setItems(json?.data?.items ?? [])
    } catch (e) {
      console.error('[Memory] 加载记忆列表失败:', e)
      canvasToast(`记忆列表加载失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadMemories()
  }, [])

  const handleDelete = async (id: number) => {
    if (!confirm('确定删除这条记忆？')) return
    try {
      await fetch(`${API}/${id}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      void loadMemories()
    } catch (e) {
      console.error('[Memory] 删除失败:', e)
      canvasToast(`删除失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  const handleToggle = async (m: MemoryItem) => {
    try {
      await fetch(`${API}/${m.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ enabled: !m.enabled }),
      })
      void loadMemories()
    } catch (e) {
      console.error('[Memory] 切换启用状态失败:', e)
      canvasToast(`切换失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  return (
    <div className="space-y-3">
      {/* 顶部说明 + 新增按钮 */}
      <div className="flex items-center justify-between">
        <div className="flex-1 text-xs text-zy-text-soft leading-relaxed pr-3">
          <p>
            <Brain className="inline w-3 h-3 mr-1 text-zy-accent" />
            AI 自动识别用户偏好/规则并记录，您可在此查看/编辑/删除。
          </p>
          <p className="mt-1 text-zy-text-dim">
            <ScrollText className="inline w-3 h-3 mr-1" />
            权重越高越优先；禁用后不会注入到对话上下文中。
          </p>
        </div>
        <button
          onClick={() => { setEditing(null); setShowForm(true) }}
          className="flex items-center gap-1 px-3 h-7 rounded-md bg-zy-accent text-white text-xs font-medium hover:bg-zy-accent/90 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          新增
        </button>
      </div>

      {/* 记忆列表 */}
      {loading ? (
        <div className="flex items-center justify-center py-8 text-zy-text-dim">
          <Loader2 className="w-4 h-4 animate-spin mr-2" /> 加载中...
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center border border-dashed border-zy-border-soft rounded-lg">
          <Brain className="w-8 h-8 text-zy-text-dim mb-2" />
          <p className="text-sm text-zy-text-soft">还没有记忆条目</p>
          <p className="text-xs text-zy-text-dim mt-1">点击右上角「新增」添加第一条</p>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((m) => (
            <MemoryCard
              key={m.id}
              item={m}
              onDelete={() => handleDelete(m.id)}
              onToggle={() => handleToggle(m)}
              onEdit={() => { setEditing(m); setShowForm(true) }}
            />
          ))}
        </div>
      )}

      {/* 新增/编辑表单 */}
      {showForm && (
        <MemoryForm
          initial={editing}
          onClose={() => { setShowForm(false); setEditing(null) }}
          onSaved={() => { setShowForm(false); setEditing(null); void loadMemories() }}
        />
      )}
    </div>
  )
}

function MemoryCard({
  item,
  onDelete,
  onToggle,
  onEdit,
}: {
  item: MemoryItem
  onDelete: () => void
  onToggle: () => void
  onEdit: () => void
}) {
  return (
    <div className="rounded-lg border border-zy-border-soft bg-zy-bg-elev/40 p-3">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-medium uppercase ${SCOPE_COLORS[item.scope]}`}>
              {item.scope}
            </span>
            <span className="px-1.5 py-0.5 rounded-md text-[10px] bg-zy-bg-elev text-zy-text-dim uppercase">
              {item.category}
            </span>
            {item.source === 'ai' ? (
              <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-zy-accent/15 text-zy-accent">
                AI 写入
              </span>
            ) : (
              <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-zy-bg-elev text-zy-text-dim">
                手动
              </span>
            )}
            {item.enabled ? (
              <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-green/15 text-zy-green">
                <CheckCircle2 className="w-3 h-3" /> 已启用
              </span>
            ) : (
              <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-text-dim/15 text-zy-text-dim">
                <XCircle className="w-3 h-3" /> 已禁用
              </span>
            )}
          </div>
          <Tooltip label={item.content}>
            <p className="text-xs text-zy-text mt-1 line-clamp-2">
              {item.content}
            </p>
          </Tooltip>
          {item.scope === 'project' && item.project_path && (
            <p className="text-[11px] text-zy-text-dim mt-0.5 truncate font-mono">
              {item.project_path}
            </p>
          )}
          {/* weight 进度条 */}
          <div className="mt-1.5 flex items-center gap-1.5">
            <div className="flex-1 h-1 bg-zy-bg-elev rounded overflow-hidden">
              <div
                className="h-full bg-zy-accent transition-all"
                style={{ width: `${item.weight}%` }}
              />
            </div>
            <span className="text-[10px] text-zy-text-dim tabular-nums">{item.weight}</span>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Tooltip label={item.enabled ? '禁用' : '启用'}>
            <button
              onClick={onToggle}
              className="btn-ghost h-6 px-2 text-xs"
            >
              {item.enabled ? '禁用' : '启用'}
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

function MemoryForm({
  initial,
  onClose,
  onSaved,
}: {
  initial: MemoryItem | null
  onClose: () => void
  onSaved: () => void
}) {
  const [scope, setScope] = useState<MemoryScope>(initial?.scope ?? 'user')
  const [category, setCategory] = useState<MemoryCategory>(initial?.category ?? 'preference')
  const [projectPath, setProjectPath] = useState(initial?.project_path ?? '')
  const [content, setContent] = useState(initial?.content ?? '')
  const [weight, setWeight] = useState(initial?.weight ?? 50)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const token = useAuthStore((s) => s.token)

  const handleSave = async () => {
    if (!content.trim()) { setError('内容不能为空'); return }
    if (scope === 'project' && !projectPath.trim()) { setError('project 作用域必须填写项目路径'); return }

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
          scope,
          category,
          project_path: scope === 'project' ? projectPath : null,
          content,
          weight,
          enabled: initial?.enabled ?? true,
        }),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        setError(`保存失败: ${errText.slice(0, 200)}`)
        return
      }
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
        <h3 className="text-sm font-medium">{initial ? '编辑' : '新增'} 记忆条目</h3>
        <button onClick={onClose} className="btn-ghost w-7 h-7 p-0" aria-label="关闭">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="flex-1 overflow-auto p-4 space-y-3 thin-scrollbar">
        <Field label="作用域" hint="rule=全局规则，user=用户级，project=绑定到具体项目">
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value as MemoryScope)}
            className="settings-input"
          >
            <option value="user">user（用户级）</option>
            <option value="project">project（项目级）</option>
            <option value="rule">rule（全局规则）</option>
          </select>
        </Field>
        <Field label="类别">
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as MemoryCategory)}
            className="settings-input"
          >
            <option value="preference">preference（偏好）</option>
            <option value="fact">fact（事实）</option>
            <option value="habit">habit（习惯）</option>
            <option value="rule">rule（规则）</option>
            <option value="note">note（备注）</option>
          </select>
        </Field>
        {scope === 'project' && (
          <Field label="项目路径 *" hint="仅在当前项目下生效，如 /home/user/my-project">
            <input
              value={projectPath}
              onChange={(e) => setProjectPath(e.target.value)}
              className="settings-input font-mono text-xs"
              placeholder="/home/user/my-project"
            />
          </Field>
        )}
        <Field label="内容 *" hint="记忆正文，建议简洁明确">
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            className="settings-input min-h-[80px] resize-y"
            placeholder="例如：始终使用 TypeScript 编写后端代码"
          />
        </Field>
        <Field label={`权重（${weight}）`} hint="0-100，越高越优先注入上下文">
          <input
            type="range"
            min={0}
            max={100}
            value={weight}
            onChange={(e) => setWeight(Number(e.target.value))}
            className="w-full accent-zy-accent"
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
