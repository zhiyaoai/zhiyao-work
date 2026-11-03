/**
 * 模板库配置 Tab（嵌入 SettingsModal）
 *
 * 对标 Trae v0.1.40 模板库：管理系统/自定义模板，
 * 让新对话快速开始；用户也可保存自己的模板。
 */

import { useEffect, useState } from 'react'
import {
  LayoutTemplate,
  Plus,
  Trash2,
  CheckCircle2,
  XCircle,
  Loader2,
  Edit,
  X,
} from 'lucide-react'
import { SemanticIcon } from '@/components/common/SemanticIcon'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { canvasToast } from '@/components/canvas/toast'
import { Tooltip } from '@/components/Tooltip'

interface Template {
  id: number
  name: string
  description: string | null
  mode: string | null // 'work' | 'code' | 'design' | null
  category: string | null
  icon: string | null // emoji
  prompt: string
  initial_tools: string | null // JSON 数组字符串
  is_system: boolean
  enabled: boolean
  use_count: number
}

const API = `${API_BASE_URL}/api/client/templates`

const MODE_LABELS: Record<string, string> = {
  work: '工作',
  code: '代码',
  design: '设计',
}

const MODE_STYLES: Record<string, string> = {
  work: 'bg-zy-green/15 text-zy-green',
  code: 'bg-zy-cyan/15 text-zy-cyan',
  design: 'bg-pink-500/15 text-pink-400',
}

export function TemplatesSettingsTab() {
  const [templates, setTemplates] = useState<Template[]>([])
  const [loading, setLoading] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<Template | null>(null)
  const token = useAuthStore((s) => s.token)

  const loadTemplates = async () => {
    setLoading(true)
    try {
      const res = await fetch(API, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) throw new Error(`加载失败 ${res.status}`)
      const json = await res.json()
      const data = json?.data
      setTemplates(Array.isArray(data) ? data : (data?.items ?? []))
    } catch (e) {
      console.error('[Templates] 加载模板列表失败:', e)
      canvasToast(`模板列表加载失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadTemplates()
  }, [])

  const handleDelete = async (id: number) => {
    if (!confirm('确定删除这个模板？')) return
    try {
      await fetch(`${API}/${id}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      void loadTemplates()
    } catch (e) {
      console.error('[Templates] 删除失败:', e)
      canvasToast(`删除失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  const handleToggle = async (t: Template) => {
    try {
      await fetch(`${API}/${t.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ enabled: !t.enabled }),
      })
      void loadTemplates()
    } catch (e) {
      console.error('[Templates] 切换启用状态失败:', e)
      canvasToast(`切换失败：${e instanceof Error ? e.message : '网络异常'}`, 'error')
    }
  }

  return (
    <div className="space-y-3">
      {/* 顶部说明 + 新增按钮 */}
      <div className="flex items-center justify-between">
        <div className="flex-1 text-xs text-zy-text-soft leading-relaxed pr-3">
          <p>
            <LayoutTemplate className="inline w-3 h-3 mr-1 text-zy-accent" />
            模板可让新对话快速开始，内置常用 Prompt 与初始工具；用户也可保存自己的模板。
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

      {/* 模板列表 */}
      {loading ? (
        <div className="flex items-center justify-center py-8 text-zy-text-dim">
          <Loader2 className="w-4 h-4 animate-spin mr-2" /> 加载中...
        </div>
      ) : templates.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-10 text-center border border-dashed border-zy-border-soft rounded-lg">
          <LayoutTemplate className="w-8 h-8 text-zy-text-dim mb-2" />
          <p className="text-sm text-zy-text-soft">还没有模板</p>
          <p className="text-xs text-zy-text-dim mt-1">点击右上角「新增」添加第一个</p>
        </div>
      ) : (
        <div className="space-y-2">
          {templates.map((t) => (
            <TemplateCard
              key={t.id}
              template={t}
              onDelete={() => handleDelete(t.id)}
              onToggle={() => handleToggle(t)}
              onEdit={() => { setEditing(t); setShowForm(true) }}
            />
          ))}
        </div>
      )}

      {/* 新增/编辑表单 */}
      {showForm && (
        <TemplateForm
          initial={editing}
          onClose={() => { setShowForm(false); setEditing(null) }}
          onSaved={() => { setShowForm(false); setEditing(null); void loadTemplates() }}
        />
      )}
    </div>
  )
}

function TemplateCard({
  template,
  onDelete,
  onToggle,
  onEdit,
}: {
  template: Template
  onDelete: () => void
  onToggle: () => void
  onEdit: () => void
}) {
  const modeLabel = template.mode ? (MODE_LABELS[template.mode] ?? template.mode) : '通用'
  const modeStyle = template.mode
    ? (MODE_STYLES[template.mode] ?? 'bg-zy-text-dim/15 text-zy-text-dim')
    : 'bg-zy-text-dim/15 text-zy-text-dim'

  return (
    <div className="rounded-lg border border-zy-border-soft bg-zy-bg-elev/40 p-3 relative">
      {template.is_system && (
        <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded text-[10px] bg-zy-accent/15 text-zy-accent font-medium">
          系统
        </span>
      )}
      <div className="flex items-start gap-2">
        <SemanticIcon name={template.icon} fallback="notebook-pen" className="w-5 h-5 text-zy-accent mt-0.5" />
        <div className="flex-1 min-w-0 pr-10">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-zy-text">{template.name}</span>
            <span className={`px-1.5 py-0.5 rounded text-[10px] ${modeStyle}`}>
              {modeLabel}
            </span>
            {template.category && (
              <span className="px-1.5 py-0.5 rounded text-[10px] bg-zy-bg-elev text-zy-text-dim">
                {template.category}
              </span>
            )}
            {template.enabled ? (
              <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-green/15 text-zy-green">
                <CheckCircle2 className="w-3 h-3" /> 已启用
              </span>
            ) : (
              <span className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zy-text-dim/15 text-zy-text-dim">
                <XCircle className="w-3 h-3" /> 已禁用
              </span>
            )}
          </div>
          {template.description && (
            <p className="text-xs text-zy-text-soft mt-1 line-clamp-2">{template.description}</p>
          )}
          <p className="text-[11px] text-zy-text-dim mt-0.5">
            使用 {template.use_count ?? 0} 次
          </p>
        </div>
      </div>
      <div className="flex items-center gap-1 mt-2 justify-end">
        <Tooltip label={template.enabled ? '禁用' : '启用'}>
          <button
            onClick={onToggle}
            className="btn-ghost h-6 px-2 text-xs"
          >
            {template.enabled ? '禁用' : '启用'}
          </button>
        </Tooltip>
        <Tooltip label={template.is_system ? '系统模板不可编辑' : '编辑'}>
          <button
            onClick={onEdit}
            disabled={template.is_system}
            className="btn-ghost h-6 px-2 text-xs disabled:opacity-30 disabled:cursor-not-allowed"
          >
            <Edit className="w-3.5 h-3.5 inline mr-0.5" />
            编辑
          </button>
        </Tooltip>
        <Tooltip label={template.is_system ? '系统模板不可删除' : '删除'}>
          <button
            onClick={onDelete}
            disabled={template.is_system}
            className="btn-ghost h-6 px-2 text-xs hover:text-zy-danger disabled:opacity-30 disabled:cursor-not-allowed"
          >
            <Trash2 className="w-3.5 h-3.5 inline mr-0.5" />
            删除
          </button>
        </Tooltip>
      </div>
    </div>
  )
}

function TemplateForm({
  initial,
  onClose,
  onSaved,
}: {
  initial: Template | null
  onClose: () => void
  onSaved: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [mode, setMode] = useState<string>(initial?.mode ?? '')
  const [category, setCategory] = useState(initial?.category ?? '')
  const [icon, setIcon] = useState(initial?.icon ?? '')
  const [prompt, setPrompt] = useState(initial?.prompt ?? '')
  const [initialTools, setInitialTools] = useState(initial?.initial_tools ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const token = useAuthStore((s) => s.token)

  const handleSave = async () => {
    if (!name.trim()) { setError('名称不能为空'); return }
    if (!prompt.trim()) { setError('Prompt 不能为空'); return }

    // 校验 initial_tools JSON
    let toolsPayload: string | null = null
    const toolsTrim = initialTools.trim()
    if (toolsTrim) {
      try {
        const parsed = JSON.parse(toolsTrim)
        if (!Array.isArray(parsed)) { setError('initial_tools 必须是 JSON 数组'); return }
        toolsPayload = toolsTrim
      } catch {
        setError('initial_tools 必须是合法 JSON 数组'); return
      }
    }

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
          name,
          description: description || null,
          mode: mode || null,
          category: category || null,
          icon: icon || null,
          prompt,
          initial_tools: toolsPayload,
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
        <h3 className="text-sm font-medium">{initial ? '编辑' : '新增'}模板</h3>
        <button onClick={onClose} className="btn-ghost w-7 h-7 p-0"><X className="w-4 h-4" /></button>
      </div>
      <div className="flex-1 overflow-auto p-4 space-y-3">
        <Field label="名称 *" hint="模板名称，便于识别与选择">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="settings-input"
            placeholder="定妆模版"
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="图标" hint="图标名，如 notebook-pen、rocket、palette">
            <input
              value={icon}
              onChange={(e) => setIcon(e.target.value)}
              className="settings-input"
              placeholder="notebook-pen"
            />
          </Field>
          <Field label="分类" hint="如 通用、编程、写作">
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="settings-input"
              placeholder="通用"
            />
          </Field>
        </div>
        <Field label="模式">
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value)}
            className="settings-input"
          >
            <option value="">通用</option>
            <option value="work">工作</option>
            <option value="code">代码</option>
            <option value="design">设计</option>
          </select>
        </Field>
        <Field label="描述" hint="一句话说明模板用途">
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="settings-input"
            placeholder="对代码进行结构与质量审查"
          />
        </Field>
        <Field label="Prompt *" hint="模板的 Prompt 内容，将作为新对话的初始指令">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            className="settings-input font-mono text-xs min-h-[120px] resize-y"
            placeholder="请审查以下代码的潜在问题、可读性与最佳实践..."
          />
        </Field>
        <Field label="初始工具（JSON 数组，可空）" hint='如 ["read_file","list_dir"]，留空表示不预加载工具'>
          <textarea
            value={initialTools}
            onChange={(e) => setInitialTools(e.target.value)}
            className="settings-input font-mono text-xs min-h-[60px] resize-y"
            placeholder='["read_file","list_dir"]'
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
