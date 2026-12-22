/**
 * M1 Agent 模板标签：专属模板管理区（共享组件）。
 *
 * 被 AgentDock 编辑弹窗（右上角头像右键）与设置页 AgentsSettingsTab 的
 * AgentForm 两个入口复用——同一段 UI 管理 agent.default_template_ids 关联
 * 与模板本体（templates 表 prompt 类型：名称/分类/描述/usage_hint/正文）。
 *
 * 数据流：勾选/新建/编辑/删除 → 父组件 linkedIds state（保存 agent 时随表单提交）
 */

import { useEffect, useState } from 'react'
import { Loader2, Plus, Trash2 } from 'lucide-react'
import { useAgentStore, type AgentTemplateItem } from '@/store/useAgentStore'
import { useAuthStore, apiFetch } from '@/store/useAuthStore'
import { Tooltip } from '@/components/Tooltip'

/** 模板草稿（新建/编辑态共用） */
interface TplDraft {
  name: string
  category: string
  description: string
  usage_hint: string
  prompt: string
}

export function AgentTplManager({
  linkedIds,
  onLinkedIdsChange,
}: {
  linkedIds: number[]
  onLinkedIdsChange: (ids: number[]) => void
}) {
  const agentTemplates = useAgentStore((s) => s.agentTemplates)
  const loadAgentTemplates = useAgentStore((s) => s.loadAgentTemplates)
  const [editingTplId, setEditingTplId] = useState<number | null>(null)
  const [tplBusy, setTplBusy] = useState(false)
  const [error, setError] = useState('')
  const [tplDraft, setTplDraft] = useState<TplDraft | null>(null)

  // 模板列表：store 缓存（60s TTL）为主，空时强拉一次
  useEffect(() => {
    if (agentTemplates.length === 0) void loadAgentTemplates(true)
  }, [agentTemplates.length, loadAgentTemplates])

  /** 保存模板草稿（新建 POST / 编辑 PATCH），成功后更新本地列表并自动关联 */
  const saveTpl = async () => {
    if (!tplDraft) return
    if (!tplDraft.name.trim() || !tplDraft.prompt.trim()) {
      setError('模板名称与正文不能为空')
      return
    }
    setTplBusy(true)
    setError('')
    try {
      const isEdit = editingTplId !== null
      const saved = await apiFetch<AgentTemplateItem>(
        isEdit ? `/api/client/templates/${editingTplId}` : '/api/client/templates',
        {
          method: isEdit ? 'PATCH' : 'POST',
          body: JSON.stringify({
            name: tplDraft.name.trim(),
            category: tplDraft.category.trim() || null,
            description: tplDraft.description.trim() || null,
            usage_hint: tplDraft.usage_hint.trim() || null,
            kind: 'prompt',
            prompt: tplDraft.prompt,
          }),
        },
      )
      if (saved?.id) {
        // 刷新 store 缓存（labels/推荐条立即反映新模板）
        await loadAgentTemplates(true)
        if (!isEdit) onLinkedIdsChange(Array.from(new Set([...linkedIds, saved.id])))
      }
      setTplDraft(null)
      setEditingTplId(null)
    } catch (e) {
      setError(`模板保存失败: ${(e as Error).message}`)
    } finally {
      setTplBusy(false)
    }
  }

  /** 删除模板（后端删 + 解除本地关联） */
  const deleteTpl = async (id: number) => {
    if (!confirm('删除该模板？（已发送消息中的标记将显示"未找到"）')) return
    setTplBusy(true)
    try {
      await apiFetch(`/api/client/templates/${id}`, { method: 'DELETE' })
      await loadAgentTemplates(true)
      onLinkedIdsChange(linkedIds.filter((x) => x !== id))
    } catch (e) {
      setError(`删除失败: ${(e as Error).message}`)
    } finally {
      setTplBusy(false)
    }
  }

  const linked = agentTemplates.filter((t) => linkedIds.includes(t.id))
  const unlinked = agentTemplates.filter((t) => !linkedIds.includes(t.id))

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <label className="text-xs font-medium text-zy-text">
          专属模板 <span className="font-normal text-zy-text-dim">（@此 Agent 后 # 菜单可选）</span>
        </label>
        {!tplDraft && (
          <button
            type="button"
            onClick={() => { setEditingTplId(null); setTplDraft({ name: '', category: '', description: '', usage_hint: '', prompt: '' }) }}
            className="flex items-center gap-1 text-[11px] text-zy-accent transition-colors hover:opacity-80"
          >
            <Plus className="h-3 w-3" /> 新建模板
          </button>
        )}
      </div>

      {/* 已关联模板列表 */}
      {linked.length === 0 && !tplDraft && (
        <p className="text-[11px] text-zy-text-dim">暂无模板。新建后，用户在对话中 @ 此 Agent 即可通过 # 插入模板标签。</p>
      )}
      {linked.map((t) => (
        <div key={t.id} className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5">
          <div className="flex items-center gap-2">
            <span className="text-xs text-zy-cyan">#</span>
            <Tooltip label="取消关联（不删除模板本体）">
              <input
                type="checkbox"
                checked
                onChange={() => onLinkedIdsChange(linkedIds.filter((x) => x !== t.id))}
                className="accent-zy-accent"
              />
            </Tooltip>
            <Tooltip
              label={`${t.prompt ?? ''}${t.usage_hint ? `\n\n（用法：${t.usage_hint}）` : ''}`}
              multiline
              className="min-w-0 flex-1"
            >
              <span className="w-full truncate text-xs font-medium text-zy-text">
                {t.name}
              </span>
            </Tooltip>
            {t.category && <span className="rounded bg-zy-cyan/15 px-1 py-px text-[10px] text-zy-cyan">{t.category}</span>}
            <button
              type="button"
              onClick={() => {
                setEditingTplId(t.id)
                setTplDraft({ name: t.name, category: t.category ?? '', description: t.description ?? '', usage_hint: t.usage_hint ?? '', prompt: t.prompt ?? '' })
              }}
              className="text-[11px] text-zy-text-dim transition-colors hover:text-zy-text"
            >
              编辑
            </button>
            <Tooltip label="删除模板">
              <button
                type="button"
                onClick={() => void deleteTpl(t.id)}
                disabled={tplBusy}
                className="text-zy-text-dim transition-colors hover:text-zy-danger disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
        </div>
      ))}

      {/* 可添加的未关联模板 */}
      {unlinked.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="text-[10px] text-zy-text-dim">添加已有：</span>
          {unlinked.map((t) => (
            <Tooltip key={t.id} label={t.prompt ?? t.name}>
              <button
                type="button"
                onClick={() => onLinkedIdsChange(Array.from(new Set([...linkedIds, t.id])))}
                className="flex items-center gap-1 rounded-full border border-zy-border px-2 py-0.5 text-[10px] text-zy-text-dim transition-colors hover:border-zy-cyan/50 hover:text-zy-cyan"
              >
                + {t.name}
              </button>
            </Tooltip>
          ))}
        </div>
      )}

      {/* 新建/编辑草稿表单 */}
      {tplDraft && (
        <div className="space-y-2 rounded-md border border-zy-cyan/40 bg-zy-cyan/5 p-2.5">
          <div className="grid grid-cols-2 gap-2">
            <input
              value={tplDraft.name}
              onChange={(e) => setTplDraft({ ...tplDraft, name: e.target.value })}
              className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-cyan/60 focus:outline-none"
              placeholder="模板名称 *（如：定妆模版）"
            />
            <input
              value={tplDraft.category}
              onChange={(e) => setTplDraft({ ...tplDraft, category: e.target.value })}
              className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-cyan/60 focus:outline-none"
              placeholder="分类（如：定妆/视频/文档）"
            />
          </div>
          <input
            value={tplDraft.description}
            onChange={(e) => setTplDraft({ ...tplDraft, description: e.target.value })}
            className="w-full rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-cyan/60 focus:outline-none"
            placeholder="一句话描述（菜单里显示）"
          />
          <input
            value={tplDraft.usage_hint}
            onChange={(e) => setTplDraft({ ...tplDraft, usage_hint: e.target.value })}
            className="w-full rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-cyan/60 focus:outline-none"
            placeholder="AI 用法说明（随正文发给 AI，告知套用场景；界面上不显示。示例：生成视频节点时套用）"
          />
          <textarea
            value={tplDraft.prompt}
            onChange={(e) => setTplDraft({ ...tplDraft, prompt: e.target.value })}
            className="min-h-[100px] w-full resize-y rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 font-mono text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-cyan/60 focus:outline-none"
            placeholder="模板正文 *（发送时展开注入给 AI 的内容骨架——想怎么写就怎么写，镜头记号由 AI 自动识别转写）"
          />
          {error && <div className="rounded bg-zy-danger/10 px-2 py-1 text-[11px] text-zy-danger">{error}</div>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => { setTplDraft(null); setEditingTplId(null); setError('') }}
              className="h-7 rounded px-2.5 text-[11px] text-zy-text-dim transition-colors hover:text-zy-text"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void saveTpl()}
              disabled={tplBusy}
              className="flex h-7 items-center gap-1 rounded bg-zy-cyan px-2.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {tplBusy && <Loader2 className="h-3 w-3 animate-spin" />}
              {editingTplId !== null ? '保存修改' : '创建并关联'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
