/**
 * 画板右上角 Agent 头像排（第六十七轮 P0+P1；第六十八轮四项修复）
 *
 * P0：头像排常驻画板右上角。点击头像 = 激活该 agent（useAIStore.setActiveAgent
 *     → 输入框上方 @chip + 输入框插入 "@名字 " 文本 + 聚焦 → 发送时 agentId 随请求
 *     → 后端注入人设 system_prompt + 工具白名单交集）；再点一次取消激活。
 * P1：右键头像 = 画板内编辑弹窗（createPortal 渲染到 body——React Flow 的
 *     Panel 内部自成 stacking context，fixed 弹窗留在里面会被画布节点遮挡）；
 *     「+」= 新建 agent。溢出（>9 个）折叠进 +N 菜单。
 * 第六十八轮：默认头像改内置 SVG（zy: key 查表）；支持上传图片头像
 *     （/api/client/agents/upload → agent_avatars/ 相对路径，asset 端点取图）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ImagePlus, Loader2, Plus, Trash2, X } from 'lucide-react'
import { useAgentStore, agentFigureView, AGENT_FIGURES, DEFAULT_AGENT_AVATARS, TOOL_GROUPS, TOOL_META, type AgentItem, type AgentDraft } from '@/store/useAgentStore'
import { useAIStore } from '@/store/useAIStore'
import { useDialogStore } from '@/store/useDialogStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { AgentTplManager } from './AgentTplManager'
import { Tooltip } from '@/components/Tooltip'
import { fetchLocalMcpServers } from '@/lib/mcpLocal'

/** 头像直接展示的最大数量，超出折叠 */
const MAX_VISIBLE = 9

const SVG_CHOICES = Object.keys(DEFAULT_AGENT_AVATARS)

/** 头像视图（导出复用：ChatDock @agent 菜单/固定标签也用同一渲染）
 *  R71：zy: 内置 key 用 3D 形象图做头像（object-top 裁脸部特写）；上传图片/emoji 回退原头像渲染 */
export function AvatarView({ agent, size = 'sm', className = '' }: { agent: AgentItem; size?: 'sm' | 'lg' | 'xl'; className?: string }) {
  // R71：zy: 内置 key 用 3D 形象图做头像（object-top 裁脸部特写）；
  // 上传图片/emoji 回退原头像渲染
  const view = agentFigureView(agent.icon, agent.avatar, agent.name)
  const box = size === 'xl' ? 'h-24 w-24 text-4xl' : size === 'lg' ? 'h-11 w-11 text-xl' : 'h-10 w-10'
  if ((view.kind === 'figure' || view.kind === 'img') && view.src) {
    return <img src={view.src} alt={agent.name} className={`${box} shrink-0 rounded-full object-cover object-top ${className}`} draggable={false} />
  }
  return (
    <span className={`${box} flex shrink-0 items-center justify-center rounded-full border border-zy-border bg-zy-bg-elev text-sm ${className}`}>
      {view.label}
    </span>
  )
}

/**
 * 头像 + 悬停信息卡（R70 视觉升级）：
 * hover 头像 → 放大上移 + 下方浮出信息卡（上半身大图 + 姓名/职位/描述）。
 * 卡片绝对定位于头像下方（React Flow Panel 向下弹层无 stacking 遮挡问题）；
 * 悬停域由 wrapper 覆盖头像+卡片，鼠标移入卡片不消失
 */
function AgentAvatar({ agent, active, onClick, onContextMenu, avatarClass = '' }: {
  agent: AgentItem
  active: boolean
  onClick: () => void
  onContextMenu: (e: React.MouseEvent) => void
  /** 头像尺寸覆盖（inline 模式传 !h-6 !w-6 紧凑排） */
  avatarClass?: string
}) {
  const [hover, setHover] = useState(false)
  const view = agentFigureView(agent.icon, agent.avatar, agent.name)
  // 职位：优先后端 job_title 字段；缺失时回退 description 首段（· 或 - 分隔前的短语）。
  // 有 job_title 时 description 即纯描述（不再按分隔符拆），无则按旧格式拆出职位
  const [title, ...descParts] = (agent.description ?? '').split(/[·\-—]\s*/)
  const hasJobTitle = !!agent.job_title?.trim()
  const jobTitle = hasJobTitle ? agent.job_title!.trim() : (title?.trim() || '智能体')
  const desc = hasJobTitle ? (agent.description ?? '').trim() : descParts.join(' · ').trim()

  return (
    <div
      className="group/agent relative shrink-0"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        onClick={onClick}
        onContextMenu={onContextMenu}
        className={`relative z-10 block rounded-full transition-all duration-200 hover:-translate-y-0.5 ${
          active
            ? 'ring-2 ring-zy-accent/70'
            : 'ring-1 ring-black/5 hover:ring-zy-accent/40'
        }`}
      >
        <AvatarView agent={agent} className={avatarClass} />
        {active && (
          <span className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-zy-accent text-white">
            <Check className="h-2 w-2" strokeWidth={3} />
          </span>
        )}
      </button>

      {/* 悬停信息卡（P5 反馈#1：上方浮出）：宽 224px，上半身 3D 形象 + 姓名/职位/描述。
          bottom-[calc(100%+6px)]——Agent 排在 ChatDock 底部，向下弹会被视口裁掉 */}
      {hover && (
        <div className="pointer-events-none absolute bottom-[calc(100%+6px)] right-1/2 z-30 w-56 translate-x-1/2">
          {/* 实底 + 磨砂（P5 反馈#1）：bg-zy-bg-elev 不透明底色打底，
              backdrop-blur 磨玻璃效果叠加在实底上——下方画布节点不再透出干扰文字 */}
          <div className="overflow-hidden rounded-xl border border-zy-border bg-zy-bg-elev shadow-overlay backdrop-blur-md">
            {/* 上半身形象区：3D 虚拟形象退底图（figure）全宽；上传图/首字回退居中 */}
            <div className="relative h-36 overflow-hidden bg-gradient-to-b from-zy-accent/10 to-transparent">
              {view.kind === 'figure' && view.src ? (
                <img src={view.src} alt={agent.name} className="h-full w-full object-cover object-top transition-transform duration-300 group-hover/agent:scale-105" draggable={false} />
              ) : view.kind === 'img' && view.src ? (
                <img src={view.src} alt="" className="h-24 w-24 self-center rounded-full object-cover ring-2 ring-white/20" draggable={false} />
              ) : (
                <span className="flex h-24 w-24 items-center justify-center self-center rounded-full bg-zy-bg-soft text-3xl font-medium text-zy-accent ring-2 ring-white/20">
                  {view.label}
                </span>
              )}
              {/* 底部渐隐：形象脚部融入卡片背景（退底效果） */}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-zy-bg-elev to-transparent" />
            </div>
            <div className="px-3 pb-2.5 pt-1.5">
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-zy-text">{agent.name}</span>
                {active && <span className="shrink-0 rounded-pill bg-zy-accent/12 px-1.5 py-px text-[10px] font-medium text-zy-accent">对话中</span>}
              </div>
              <div className="mt-0.5 text-[11px] text-zy-accent/90">{jobTitle}</div>
              {desc && <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-zy-text-dim">{desc}</p>}
              <div className="mt-1.5 border-t border-zy-border-soft pt-1.5 text-[10px] text-zy-text-dim">
                点击对话 · 右键编辑
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export function AgentDock({ inline = false }: { inline?: boolean }) {
  const agents = useAgentStore((s) => s.agents)
  const loading = useAgentStore((s) => s.loading)
  const load = useAgentStore((s) => s.load)
  const activeAgentId = useAIStore((s) => s.activeAgentId)
  const setActiveAgent = useAIStore((s) => s.setActiveAgent)
  const [editing, setEditing] = useState<AgentItem | 'new' | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const overflowRef = useRef<HTMLDivElement>(null)
  /** 整排划入态：鼠标进入画板顶部热区（全宽 14px）触发（inline 模式不用） */
  const [dockVisible, setDockVisible] = useState(false)
  const dockRef = useRef<HTMLDivElement>(null)

  useEffect(() => { void load() }, [load])

  // inline 模式：常驻显示（ChatDock 对话坞内），跳过热区检测
  useEffect(() => {
    if (inline) return
    const onMove = (e: MouseEvent) => {
      // 从 agent 排 DOM 上溯找画布容器（React Flow 根节点）：划入排未渲染尺寸时
      // dockRef 仍挂载在 Panel 内，Panel 在 .react-flow 容器里，可稳定定位
      const flowEl = dockRef.current?.closest('.react-flow')
      if (!flowEl) return
      const rect = flowEl.getBoundingClientRect()
      const inTopZone = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top - 2 && e.clientY <= rect.top + 28
      if (inTopZone) {
        setDockVisible(true)
        return
      }
      // 不在顶部带：鼠标在 agent 排 DOM 内（已展开）或其溢出菜单开着 → 保持
      if (dockRef.current?.contains(e.target as Node)) return
      if (overflowOpen) return
      setDockVisible(false)
    }
    window.addEventListener('mousemove', onMove)
    return () => window.removeEventListener('mousemove', onMove)
  }, [overflowOpen, inline])

  // 点击外部关闭溢出菜单
  useEffect(() => {
    if (!overflowOpen) return
    const onDown = (e: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) setOverflowOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [overflowOpen])

  const activate = (a: AgentItem) => {
    if (activeAgentId === a.id) {
      // 再次点击已激活头像 = 取消：摘掉 ChatDock 输入框的钉住标签（store 激活态随之清空）
      window.dispatchEvent(new CustomEvent('zy:insert-agent-mention', { detail: { name: a.name, remove: true } }))
    } else {
      setActiveAgent(a.id, a.name)
      // 钉住标签式：输入框前固定 @名字 标签（发送文本自动带前缀、发送后保留），
      // ChatDock 内 setPinnedAgent 响应本事件
      window.dispatchEvent(new CustomEvent('zy:insert-agent-mention', { detail: { name: a.name } }))
    }
    setOverflowOpen(false)
  }

  const visible = agents.slice(0, MAX_VISIBLE)
  const overflow = agents.slice(MAX_VISIBLE)
  const activeAgent = agents.find((a) => a.id === activeAgentId) ?? null

  // inline 模式（demo v9 .agent-row 1:1）：ChatDock 内常驻一行小头像（24px），
  // 无收起热区、无 pill 容器——扁平贴排，右端「+」新建
  if (inline) {
    return (
      <div ref={dockRef} className="relative flex w-full items-center gap-1.5">
        {loading && agents.length === 0 && (
          <Loader2 className="h-4 w-4 animate-spin text-zy-text-dim" />
        )}
        {visible.map((a) => (
          <AgentAvatar
            key={a.id}
            agent={a}
            active={activeAgentId === a.id}
            onClick={() => activate(a)}
            onContextMenu={(e) => { e.preventDefault(); setEditing(a) }}
            avatarClass="!h-6 !w-6 !text-xs"
          />
        ))}
        {overflow.length > 0 && (
          <div ref={overflowRef} className="relative">
            <Tooltip label={`还有 ${overflow.length} 个 agent`}>
              <button
                onClick={() => setOverflowOpen((v) => !v)}
                className="flex h-6 w-6 items-center justify-center rounded-full border border-zy-border bg-zy-bg-elev text-[10px] font-medium text-zy-text-dim transition-colors hover:border-zy-accent/60 hover:text-zy-accent"
              >
                +{overflow.length}
              </button>
            </Tooltip>
            {overflowOpen && (
              <div className="absolute left-0 top-7 z-30 w-52 rounded-md border border-zy-border bg-zy-bg-soft p-1 shadow-overlay">
                {overflow.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => activate(a)}
                    onContextMenu={(e) => { e.preventDefault(); setOverflowOpen(false); setEditing(a) }}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors hover:bg-zy-bg-elev ${
                      activeAgentId === a.id ? 'text-zy-accent' : 'text-zy-text-soft'
                    }`}
                  >
                    <AvatarView agent={a} className="!h-6 !w-6 !text-xs" />
                    <span className="flex-1 truncate">{a.name}</span>
                    {activeAgentId === a.id && <Check className="h-3 w-3" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <Tooltip label="新建 agent（自定义智能体）">
          <button
            onClick={() => setEditing('new')}
            className="flex h-6 w-6 items-center justify-center rounded-full border border-dashed border-zy-border text-zy-text-dim transition-colors hover:border-zy-accent/60 hover:text-zy-accent"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        {/* @ 提及提示已移除（P5 反馈#1：钉住标签不再展示） */}
        {editing !== null && <AgentEditModal target={editing} onClose={() => setEditing(null)} />}
      </div>
    )
  }

  return (
    /* 划入排热区由全局 mousemove 检测（见上 effect）——本组件不占画布交互。
     * 激活 agent 头像常驻右上角；整排默认收起（透明 + 上移），dockVisible 划入 */
    <div ref={dockRef} className="relative">
      {/* 默认态：仅激活 agent 头像常驻（无激活完全隐藏，画布零干扰）；整排划入时让位 */}
      {activeAgent && !dockVisible && (
        <AgentAvatar
          agent={activeAgent}
          active
          onClick={() => activate(activeAgent)}
          onContextMenu={(e) => { e.preventDefault(); setEditing(activeAgent) }}
        />
      )}

      {/* 划入整排：dockVisible 控制（透明 + 上移收起 / 划入显示）。
          w-max 关键修复：absolute 元素 shrink-to-fit 的宽度上限 = containing block（dockRef）
          宽度——无激活头像时 dockRef 0×0，整排被压到 ~109px（两个半头像）。
          w-max（max-content）显式声明宽度绕过上限，整排按内容完整展开 */}
      <div
        className={`absolute right-0 top-0 w-max rounded-pill transition-all duration-300 ease-out ${
          dockVisible
            ? 'pointer-events-auto translate-y-0 opacity-100'
            : 'pointer-events-none -translate-y-3 opacity-0'
        }`}
      >
        <div className="flex items-center gap-2 rounded-pill border border-zy-border/70 bg-zy-bg-elev/85 p-1.5 shadow-overlay backdrop-blur">
          {loading && agents.length === 0 && (
            <div className="flex h-10 w-10 items-center justify-center rounded-full border border-zy-border bg-zy-bg-elev">
              <Loader2 className="h-4 w-4 animate-spin text-zy-text-dim" />
            </div>
          )}
          {visible.map((a) => (
            <AgentAvatar
              key={a.id}
              agent={a}
              active={activeAgentId === a.id}
              onClick={() => activate(a)}
              onContextMenu={(e) => { e.preventDefault(); setEditing(a) }}
            />
          ))}
          {overflow.length > 0 && (
            <div ref={overflowRef} className="relative">
              <Tooltip label={`还有 ${overflow.length} 个 agent`}>
                <button
                  onClick={() => setOverflowOpen((v) => !v)}
                  className="flex h-10 w-10 items-center justify-center rounded-full border border-zy-border bg-zy-bg-elev text-[11px] font-medium text-zy-text-dim shadow-xs transition-colors hover:border-zy-accent/60 hover:text-zy-accent"
                >
                  +{overflow.length}
                </button>
              </Tooltip>
              {overflowOpen && (
                <div className="absolute right-0 top-11 z-30 w-52 rounded-md border border-zy-border bg-zy-bg-elev p-1 shadow-overlay">
                  {overflow.map((a) => (
                    <button
                      key={a.id}
                      onClick={() => activate(a)}
                      onContextMenu={(e) => { e.preventDefault(); setOverflowOpen(false); setEditing(a) }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors hover:bg-zy-bg-soft ${
                        activeAgentId === a.id ? 'text-zy-accent' : 'text-zy-text-soft'
                      }`}
                    >
                      <AvatarView agent={a} />
                      <span className="flex-1 truncate">{a.name}</span>
                      {activeAgentId === a.id && <Check className="h-3 w-3" />}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <Tooltip label="新建 agent（自定义智能体）">
            <button
              onClick={() => setEditing('new')}
              className="flex h-10 w-10 items-center justify-center rounded-full border border-dashed border-zy-border bg-zy-bg-elev text-zy-text-dim shadow-xs transition-all hover:scale-105 hover:border-zy-accent/60 hover:text-zy-accent"
            >
              <Plus className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>
      </div>
      {editing !== null && <AgentEditModal target={editing} onClose={() => setEditing(null)} />}
    </div>
  )
}

/** 工具勾选状态：组 key → 工具名集合（Set 空 = 该组未勾任何工具）。
 *  R71：两级勾选（组全选/半选 + 单工具细选），对齐 admin 后台交互 */
type ToolChecked = Record<string, Set<string>>

/** 从 agent 条目还原工具勾选（enabled_tools=null 视为全选） */
function toolsFromAgent(enabledTools: string[] | null): ToolChecked {
  const result: ToolChecked = {}
  const set = new Set(enabledTools ?? [])
  for (const g of TOOL_GROUPS) {
    result[g.key] = !enabledTools ? new Set(g.tools) : new Set(g.tools.filter((t) => set.has(t)))
  }
  return result
}

/** 勾选状态 → enabled_tools 数组；全选时返回 null（继承全部，语义更稳） */
function toolsFromChecked(checked: ToolChecked): string[] | null {
  const all = TOOL_GROUPS.every((g) => checked[g.key]?.size === g.tools.length)
  if (all) return null
  const names: string[] = []
  for (const g of TOOL_GROUPS) {
    for (const t of checked[g.key] ?? []) names.push(t)
  }
  return names
}

/** Agent 编辑弹窗（导出复用：设置页「我的 Agents」也用同一弹窗——
 *  2026-10 UI 反馈：两处编辑入口必须同一形态/同一字段集）
 *  2026-10-30 排版（心智模型）：左栏「它是谁」（身份/形象/人设），
 *  右栏「它能做什么」（工具+MCP / 专属模板 / 模型）——能力配置聚在右侧一列。 */
export function AgentEditModal({ target, onClose }: { target: AgentItem | 'new'; onClose: () => void }) {
  const isNew = target === 'new'
  const serverModels = useSettingsStore((s) => s.serverModels)
  const createAgent = useAgentStore((s) => s.createAgent)
  const updateAgent = useAgentStore((s) => s.updateAgent)
  const deleteAgent = useAgentStore((s) => s.deleteAgent)
  const [draft, setDraft] = useState<AgentDraft>(() => isNew
    ? { name: '', job_title: '', description: '', system_prompt: '', enabled_tools: null, allowed_mcp: null, model_id: null, mode: 'canvas', icon: 'zy:xiaozi' }
    : {
        name: target.name,
        job_title: target.job_title ?? '',
        description: target.description ?? '',
        system_prompt: target.system_prompt ?? '',
        enabled_tools: target.enabled_tools,
        allowed_mcp: target.allowed_mcp,
        model_id: target.model_id,
        mode: target.mode || 'canvas',
        icon: target.icon || target.avatar || 'zy:xiaozi',
        // M1 模板标签：编辑时载入已关联模板 id（undefined=不修改；无关联时空数组=清空）
        default_template_ids: target.default_template_ids ?? [],
      })
  const [checked, setChecked] = useState<ToolChecked>(() => toolsFromAgent(isNew ? null : target.enabled_tools))
  /** 展开的工具组 key（点组头展开细选面板；默认全收起） */
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 2026-10-30 MCP 白名单：启用中的 MCP 服务器列表（编辑弹窗勾选用；60s 缓存，静默失败为空）
  const [mcpServers, setMcpServers] = useState<Array<{ id: number; name: string; description: string | null }>>([])
  /** MCP 勾选状态：null = 继承全部（默认），Set = 白名单（空集=全禁） */
  const [mcpChecked, setMcpChecked] = useState<Set<string> | null>(() => {
    if (isNew) return null
    const list = (target as AgentItem).allowed_mcp
    return list == null ? null : new Set(list)
  })
  useEffect(() => {
    let cancelled = false
    void fetchLocalMcpServers().then((servers) => {
      if (!cancelled) setMcpServers(servers.filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name, description: s.description })))
    })
    return () => { cancelled = true }
  }, [])

  const set = (patch: Partial<AgentDraft>) => setDraft((d) => ({ ...d, ...patch }))
  const toolsCount = useMemo(() => TOOL_GROUPS.reduce((n, g) => n + (checked[g.key]?.size ?? 0), 0), [checked])
  const allToolsCount = useMemo(() => TOOL_GROUPS.reduce((n, g) => n + g.tools.length, 0), [])
  const anyTool = TOOL_GROUPS.some((g) => (checked[g.key]?.size ?? 0) > 0)

  /** 组级切换：全选 ↔ 全不选 */
  const toggleGroup = (key: string, full: boolean) => {
    const g = TOOL_GROUPS.find((x) => x.key === key)
    if (!g) return
    setChecked((prev) => ({ ...prev, [key]: full ? new Set(g.tools) : new Set() }))
  }
  /** 单工具切换 */
  const toggleTool = (key: string, tool: string) => {
    setChecked((prev) => {
      const next = new Set(prev[key] ?? [])
      if (next.has(tool)) next.delete(tool)
      else next.add(tool)
      return { ...prev, [key]: next }
    })
  }

  const uploadAvatar = async (file: File) => {
    setUploading(true)
    try {
      const token = useAuthStore.getState().token
      const fd = new FormData()
      fd.append('file', file)
      const res = await fetch(`${API_BASE_URL}/api/client/agents/upload`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        body: fd,
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw new Error(body?.detail ?? `上传失败 (${res.status})`)
      }
      const json = await res.json()
      const url = json?.data?.url as string | undefined
      if (url) set({ icon: url })
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '头像上传失败', message: e instanceof Error ? e.message : '头像上传失败' })
    } finally {
      setUploading(false)
    }
  }

  const save = async () => {
    if (!draft.name.trim()) return
    setSaving(true)
    const payload: AgentDraft = {
      ...draft,
      enabled_tools: toolsFromChecked(checked),
      // MCP 白名单：null = 继承全部（不设限制）；Set → 数组（空数组 = 全禁 MCP）
      allowed_mcp: mcpChecked == null ? null : Array.from(mcpChecked),
    }
    const r = isNew ? await createAgent(payload) : await updateAgent((target as AgentItem).id, payload)
    setSaving(false)
    if (r) onClose()
  }

  const remove = async () => {
    if (isNew) return
    setSaving(true)
    const ok = await deleteAgent((target as AgentItem).id)
    setSaving(false)
    if (ok) {
      // 删除的是当前激活 agent → 一并取消激活
      if (useAIStore.getState().activeAgentId === (target as AgentItem).id) {
        useAIStore.getState().setActiveAgent(null, null)
      }
      onClose()
    }
  }

  const modal = (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div
        // 左右分栏（2026-10-30 用户需求）：左=基础信息（身份/形象/模型/人设/模板），
        // 右=可用工具（组列表+悬停气泡）；桌面宽弹窗 max-w-3xl，窄窗 flex-col 回退单栏
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-zy-border bg-zy-bg-elev shadow-overlay max-md:hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部标题行 */}
        <div className="relative shrink-0 border-b border-zy-border px-4 py-3">
          <button onClick={onClose} className="absolute right-3 top-3 z-10 flex h-6 w-6 items-center justify-center rounded-full text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text">
            <X className="h-3.5 w-3.5" />
          </button>
          <div className="text-sm font-semibold text-zy-text">{isNew ? '新建智能体' : '编辑智能体'}</div>
        </div>

        {/* 左右主体：左栏滚动（基础信息），右栏滚动（工具） */}
        <div className="flex min-h-0 flex-1">
          {/* ── 左栏：身份与设定 ── */}
          <div className="flex w-1/2 min-w-0 flex-col border-r border-zy-border">
            <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
              {/* 名称 / 职位 */}
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-[10px] text-zy-text-dim">名称</span>
                  <input
                    value={draft.name}
                    onChange={(e) => set({ name: e.target.value })}
                    placeholder="Agent 名称"
                    className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-sm font-semibold text-zy-text placeholder:font-normal placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
                  />
                </label>
                <label className="flex w-32 flex-col gap-1">
                  <span className="text-[10px] text-zy-text-dim">职位</span>
                  <input
                    value={draft.job_title}
                    onChange={(e) => set({ job_title: e.target.value })}
                    placeholder="如：秘书"
                    className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text focus:border-zy-accent/60 focus:outline-none"
                  />
                </label>
              </div>
              {/* 描述 */}
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-zy-text-dim">描述</span>
                <input
                  value={draft.description}
                  onChange={(e) => set({ description: e.target.value })}
                  placeholder="一句话说明擅长什么（如：文档与表格操作）"
                  className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text-soft placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
                />
              </label>

              {/* 形象选择：内置 3D 形象 / 上传图片 / 自定义字符 */}
              <div>
                <div className="mb-1.5 text-xs font-medium text-zy-text-soft">虚拟形象</div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {SVG_CHOICES.map((key) => (
                    <Tooltip key={key} label="内置 3D 虚拟形象">
                      <button
                        onClick={() => set({ icon: key })}
                        className={`overflow-hidden rounded-lg border transition-all ${
                          draft.icon === key ? 'border-zy-accent ring-2 ring-zy-accent/30' : 'border-zy-border hover:border-zy-accent/40'
                        }`}
                      >
                        <img src={AGENT_FIGURES[key] ?? DEFAULT_AGENT_AVATARS[key]} alt="" className="h-12 w-12 object-cover object-top" />
                      </button>
                    </Tooltip>
                  ))}
                  <Tooltip label="上传图片作为头像（png/jpg/webp/svg，≤2MB）">
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      disabled={uploading}
                      className="flex h-12 items-center gap-1 rounded-lg border border-dashed border-zy-border px-2.5 text-[11px] text-zy-text-dim transition-colors hover:border-zy-accent/60 hover:text-zy-accent disabled:opacity-50"
                    >
                      {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />}
                      上传图片
                    </button>
                  </Tooltip>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,.gif,.svg,image/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0]
                      if (f) void uploadAvatar(f)
                      e.target.value = ''
                    }}
                  />
                  <input
                    value={draft.icon}
                    onChange={(e) => set({ icon: e.target.value })}
                    className="h-8 w-24 rounded-md border border-zy-border bg-zy-bg-soft px-1.5 text-center text-xs text-zy-text focus:border-zy-accent/50 focus:outline-none"
                    title="自定义：内置形象 key（zy:xxx）/ 上传路径 / emoji / 首字"
                  />
                </div>
              </div>

              {/* 人设（左栏收尾：它是谁的核心） */}
              <div>
                <div className="mb-1.5 text-xs font-medium text-zy-text-soft">人设（system prompt）</div>
                <textarea
                  value={draft.system_prompt}
                  onChange={(e) => set({ system_prompt: e.target.value })}
                  placeholder="这个 agent 的角色设定、行为准则、擅长领域……"
                  rows={8}
                  className="w-full resize-y rounded-md border border-zy-border-soft bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text focus:border-zy-accent/50 focus:outline-none"
                />
              </div>
            </div>
          </div>

          {/* ── 右栏：可用工具（组头三态勾选 + 展开细选，单工具悬停气泡） ── */}
          <div className="flex w-1/2 min-w-0 flex-col">
            <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
              <div>
                <div className="mb-1.5 flex items-baseline justify-between">
                  <span className="text-xs font-medium text-zy-text-soft">可用工具</span>
                  <span className="text-[10px] text-zy-text-dim">{anyTool ? `已选 ${toolsCount} / ${allToolsCount}` : '不选 = 不可用任何工具'}</span>
                </div>
                <div className="flex flex-col gap-1 rounded-md border border-zy-border-soft bg-zy-bg-soft p-1">
                  {TOOL_GROUPS.map((g) => {
                    const sel = checked[g.key] ?? new Set()
                    const all = sel.size === g.tools.length
                    const partial = sel.size > 0 && !all
                    const open = expandedGroup === g.key
                    return (
                      <div key={g.key} className="rounded-md bg-zy-bg-elev/60">
                        <div className="flex items-center gap-1.5 px-1.5 py-1">
                          <input
                            type="checkbox"
                            checked={all}
                            ref={(el) => {
                              // 半选态（部分勾选）
                              if (el) el.indeterminate = partial
                            }}
                            onChange={(e) => toggleGroup(g.key, e.target.checked)}
                            className="h-3.5 w-3.5 shrink-0 accent-zy-accent"
                            aria-label={g.label}
                          />
                          <Tooltip label="展开选择具体工具" className="flex min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={() => setExpandedGroup((k) => (k === g.key ? null : g.key))}
                              className="flex w-full items-center gap-1.5 text-left"
                            >
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs text-zy-text">{g.label}</span>
                                <span className="block truncate text-[10px] text-zy-text-dim">{g.desc}</span>
                              </span>
                              <span className={`shrink-0 rounded px-1 text-[10px] tabular-nums ${partial ? 'bg-zy-accent/15 text-zy-accent' : sel.size ? 'text-zy-text-dim' : 'text-zy-text-dim/60'}`}>
                                {sel.size}/{g.tools.length}
                              </span>
                              <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-zy-text-dim transition-transform ${open ? 'rotate-180' : ''}`} />
                            </button>
                          </Tooltip>
                        </div>
                        {open && (
                          <div className="flex flex-col gap-0.5 border-t border-zy-border-soft px-2 pb-1.5 pt-1.5">
                            {g.tools.map((t) => {
                              const meta = TOOL_META[t]
                              return (
                                <label key={t} className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[11px] text-zy-text-soft transition-colors hover:bg-zy-bg-soft hover:text-zy-text">
                                  <input
                                    type="checkbox"
                                    checked={sel.has(t)}
                                    onChange={() => toggleTool(g.key, t)}
                                    className="h-3 w-3 accent-zy-accent"
                                  />
                                  <Tooltip label={meta?.desc ?? '暂无说明'} className="min-w-0 flex-1">
                                    <span className="block truncate">{meta?.label ?? t}</span>
                                  </Tooltip>
                                </label>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
                <div className="mt-1 text-[10px] text-zy-text-dim">全选 = 继承全部工具（不设白名单）；展开组可细选具体工具。</div>
              </div>

              {/* MCP 扩展工具（2026-10-30 白名单：按服务器粒度勾选） */}
              <div>
                <div className="mb-1.5 flex items-baseline justify-between">
                  <span className="text-xs font-medium text-zy-text-soft">MCP 扩展工具</span>
                  <span className="text-[10px] text-zy-text-dim">
                    {mcpChecked == null ? '全部（默认）' : `已选 ${mcpChecked.size} / ${mcpServers.length}`}
                  </span>
                </div>
                {mcpServers.length === 0 ? (
                  <div className="rounded-md border border-dashed border-zy-border-soft px-2 py-2 text-[11px] text-zy-text-dim">
                    暂无已启用的 MCP 服务器（在 设置 → MCP 服务器 安装后可在此授权）
                  </div>
                ) : (
                  <div className="flex flex-col gap-0.5 rounded-md border border-zy-border-soft bg-zy-bg-soft p-1">
                    {/* 继承全部（默认）开关：勾 = 白名单模式，不勾 = 全部 */}
                    <label className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[10px] text-zy-text-dim">
                      <input
                        type="checkbox"
                        checked={mcpChecked != null}
                        onChange={(e) => setMcpChecked(e.target.checked ? new Set(mcpServers.map((s) => s.name)) : null)}
                        className="h-3 w-3 accent-zy-accent"
                      />
                      <span>自定义授权（不勾 = 此智能体可用全部 MCP 服务器）</span>
                    </label>
                    {mcpChecked != null && (
                      <div className="flex flex-col gap-0.5 border-t border-zy-border-soft px-1 pt-1">
                        {mcpServers.map((s) => (
                          <Tooltip key={s.id} label={s.description ?? '外部 MCP 服务器'} className="flex">
                            <label className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[11px] text-zy-text-soft transition-colors hover:bg-zy-bg-soft hover:text-zy-text">
                              <input
                                type="checkbox"
                                checked={mcpChecked.has(s.name)}
                                onChange={() => {
                                  setMcpChecked((prev) => {
                                    if (!prev) return prev
                                    const next = new Set(prev)
                                    if (next.has(s.name)) next.delete(s.name)
                                    else next.add(s.name)
                                    return next
                                  })
                                }}
                                className="h-3 w-3 accent-zy-accent"
                              />
                              <span className="min-w-0 flex-1 truncate">{s.name}</span>
                            </label>
                          </Tooltip>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* M1 模板标签：专属模板管理（@此 Agent 后 # 菜单可选） */}
              <div className="rounded-lg border border-zy-border-soft bg-zy-bg-soft/50 p-3">
                <AgentTplManager
                  linkedIds={draft.default_template_ids ?? []}
                  onLinkedIdsChange={(ids) => set({ default_template_ids: ids })}
                />
              </div>

              {/* 模型（次要配置，右栏底部） */}
              <div>
                <div className="mb-1.5 text-xs font-medium text-zy-text-soft">模型</div>
                <select
                  value={draft.model_id ?? ''}
                  onChange={(e) => set({ model_id: e.target.value ? Number(e.target.value) : null })}
                  className="w-full rounded-md border border-zy-border-soft bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text focus:border-zy-accent/50 focus:outline-none"
                >
                  <option value="">沿用当前对话模型</option>
                  {serverModels
                    .filter((m) => !m.model_type || m.model_type === 'chat')
                    .map((m) => (
                      <option key={m.id} value={m.id}>{m.name}</option>
                    ))}
                </select>
              </div>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-zy-border px-4 py-3">
          <div>
            {!isNew && (
              confirmDelete ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-zy-danger">确认删除？</span>
                  <button onClick={remove} disabled={saving} className="rounded-md border border-zy-danger/60 bg-zy-danger/10 px-2 py-1 text-xs text-zy-danger transition-colors hover:bg-zy-danger/20">删除</button>
                  <button onClick={() => setConfirmDelete(false)} className="rounded-md border border-zy-border px-2 py-1 text-xs text-zy-text-dim">取消</button>
                </div>
              ) : (
                <button
                  onClick={() => setConfirmDelete(true)}
                  className="flex items-center gap-1 text-xs text-zy-text-dim transition-colors hover:text-zy-danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />删除
                </button>
              )
            )}
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="rounded-md border border-zy-border px-3 py-1.5 text-xs text-zy-text-soft transition-colors hover:text-zy-text">取消</button>
            <button
              onClick={save}
              disabled={saving || !draft.name.trim()}
              className="flex items-center gap-1.5 rounded-md bg-zy-accent px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3 w-3 animate-spin" />}
              {isNew ? '创建' : '保存'}
            </button>
          </div>
        </div>
      </div>

      {/* 窄窗回退：单栏纵向（同内容 max-w-lg 紧凑版；md 以下左右布局放不下） */}
      <div
        className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-zy-border bg-zy-bg-elev shadow-overlay md:hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative shrink-0 border-b border-zy-border px-4 pb-3 pt-3">
          <button onClick={onClose} className="absolute right-3 top-3 z-10 flex h-6 w-6 items-center justify-center rounded-full text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text">
            <X className="h-3.5 w-3.5" />
          </button>
          <div className="mb-2 text-sm font-semibold text-zy-text">{isNew ? '新建智能体' : '编辑智能体'}</div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-[10px] text-zy-text-dim">名称</span>
              <input
                value={draft.name}
                onChange={(e) => set({ name: e.target.value })}
                placeholder="Agent 名称"
                className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-sm font-semibold text-zy-text placeholder:font-normal placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
              />
            </label>
            <label className="flex w-32 flex-col gap-1">
              <span className="text-[10px] text-zy-text-dim">职位</span>
              <input
                value={draft.job_title}
                onChange={(e) => set({ job_title: e.target.value })}
                placeholder="如：秘书"
                className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text focus:border-zy-accent/60 focus:outline-none"
              />
            </label>
          </div>
          <label className="mt-2 flex flex-col gap-1">
            <span className="text-[10px] text-zy-text-dim">描述</span>
            <input
              value={draft.description}
              onChange={(e) => set({ description: e.target.value })}
              placeholder="一句话说明擅长什么（如：文档与表格操作）"
              className="rounded-md border border-zy-border bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text-soft placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
            />
          </label>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
          <div>
            <div className="mb-1.5 text-xs font-medium text-zy-text-soft">虚拟形象</div>
            <div className="flex flex-wrap items-center gap-1.5">
              {SVG_CHOICES.map((key) => (
                <Tooltip key={key} label="内置 3D 虚拟形象">
                  <button
                    onClick={() => set({ icon: key })}
                    className={`overflow-hidden rounded-lg border transition-all ${
                      draft.icon === key ? 'border-zy-accent ring-2 ring-zy-accent/30' : 'border-zy-border hover:border-zy-accent/40'
                    }`}
                  >
                    <img src={AGENT_FIGURES[key] ?? DEFAULT_AGENT_AVATARS[key]} alt="" className="h-12 w-12 object-cover object-top" />
                  </button>
                </Tooltip>
              ))}
              <Tooltip label="上传图片作为头像（png/jpg/webp/svg，≤2MB）">
                <button
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className="flex h-12 items-center gap-1 rounded-lg border border-dashed border-zy-border px-2.5 text-[11px] text-zy-text-dim transition-colors hover:border-zy-accent/60 hover:text-zy-accent disabled:opacity-50"
                >
                  {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />}
                  上传图片
                </button>
              </Tooltip>
              <input
                ref={fileInputRef}
                type="file"
                accept=".png,.jpg,.jpeg,.webp,.gif,.svg,image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) void uploadAvatar(f)
                  e.target.value = ''
                }}
              />
              <input
                value={draft.icon}
                onChange={(e) => set({ icon: e.target.value })}
                className="h-8 w-24 rounded-md border border-zy-border bg-zy-bg-soft px-1.5 text-center text-xs text-zy-text focus:border-zy-accent/50 focus:outline-none"
                title="自定义：内置形象 key（zy:xxx）/ 上传路径 / emoji / 首字"
              />
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-baseline justify-between">
              <span className="text-xs font-medium text-zy-text-soft">可用工具</span>
              <span className="text-[10px] text-zy-text-dim">{anyTool ? `已选 ${toolsCount} / ${allToolsCount}` : '不选 = 不可用任何工具'}</span>
            </div>
            <div className="flex flex-col gap-1 rounded-md border border-zy-border-soft bg-zy-bg-soft p-1">
              {TOOL_GROUPS.map((g) => {
                const sel = checked[g.key] ?? new Set()
                const all = sel.size === g.tools.length
                const partial = sel.size > 0 && !all
                const open = expandedGroup === g.key
                return (
                  <div key={g.key} className="rounded-md bg-zy-bg-elev/60">
                    <div className="flex items-center gap-1.5 px-1.5 py-1">
                      <input
                        type="checkbox"
                        checked={all}
                        ref={(el) => {
                          if (el) el.indeterminate = partial
                        }}
                        onChange={(e) => toggleGroup(g.key, e.target.checked)}
                        className="h-3.5 w-3.5 shrink-0 accent-zy-accent"
                        aria-label={g.label}
                      />
                      <Tooltip label="展开选择具体工具" className="flex min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => setExpandedGroup((k) => (k === g.key ? null : g.key))}
                          className="flex w-full items-center gap-1.5 text-left"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs text-zy-text">{g.label}</span>
                            <span className="block truncate text-[10px] text-zy-text-dim">{g.desc}</span>
                          </span>
                          <span className={`shrink-0 rounded px-1 text-[10px] tabular-nums ${partial ? 'bg-zy-accent/15 text-zy-accent' : sel.size ? 'text-zy-text-dim' : 'text-zy-text-dim/60'}`}>
                            {sel.size}/{g.tools.length}
                          </span>
                          <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-zy-text-dim transition-transform ${open ? 'rotate-180' : ''}`} />
                        </button>
                      </Tooltip>
                    </div>
                    {open && (
                      <div className="flex flex-col gap-0.5 border-t border-zy-border-soft px-2 pb-1.5 pt-1.5">
                        {g.tools.map((t) => {
                          const meta = TOOL_META[t]
                          return (
                            <label key={t} className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[11px] text-zy-text-soft transition-colors hover:bg-zy-bg-soft hover:text-zy-text">
                              <input
                                type="checkbox"
                                checked={sel.has(t)}
                                onChange={() => toggleTool(g.key, t)}
                                className="h-3 w-3 accent-zy-accent"
                              />
                              <Tooltip label={meta?.desc ?? '暂无说明'} className="min-w-0 flex-1">
                                <span className="block truncate">{meta?.label ?? t}</span>
                              </Tooltip>
                            </label>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
            <div className="mt-1 text-[10px] text-zy-text-dim">全选 = 继承全部工具（不设白名单）；展开组可细选具体工具。</div>
          </div>

          {/* MCP 扩展工具（窄屏版，同宽屏逻辑） */}
          <div>
            <div className="mb-1.5 flex items-baseline justify-between">
              <span className="text-xs font-medium text-zy-text-soft">MCP 扩展工具</span>
              <span className="text-[10px] text-zy-text-dim">
                {mcpChecked == null ? '全部（默认）' : `已选 ${mcpChecked.size} / ${mcpServers.length}`}
              </span>
            </div>
            {mcpServers.length === 0 ? (
              <div className="rounded-md border border-dashed border-zy-border-soft px-2 py-2 text-[11px] text-zy-text-dim">
                暂无已启用的 MCP 服务器（在 设置 → MCP 服务器 安装后可在此授权）
              </div>
            ) : (
              <div className="flex flex-col gap-0.5 rounded-md border border-zy-border-soft bg-zy-bg-soft p-1">
                <label className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[10px] text-zy-text-dim">
                  <input
                    type="checkbox"
                    checked={mcpChecked != null}
                    onChange={(e) => setMcpChecked(e.target.checked ? new Set(mcpServers.map((s) => s.name)) : null)}
                    className="h-3 w-3 accent-zy-accent"
                  />
                  <span>自定义授权（不勾 = 此智能体可用全部 MCP 服务器）</span>
                </label>
                {mcpChecked != null && (
                  <div className="flex flex-col gap-0.5 border-t border-zy-border-soft px-1 pt-1">
                    {mcpServers.map((s) => (
                      <label key={s.id} className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[11px] text-zy-text-soft transition-colors hover:bg-zy-bg-soft hover:text-zy-text">
                        <input
                          type="checkbox"
                          checked={mcpChecked.has(s.name)}
                          onChange={() => {
                            setMcpChecked((prev) => {
                              if (!prev) return prev
                              const next = new Set(prev)
                              if (next.has(s.name)) next.delete(s.name)
                              else next.add(s.name)
                              return next
                            })
                          }}
                          className="h-3 w-3 accent-zy-accent"
                        />
                        <span className="min-w-0 flex-1 truncate">{s.name}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div>
            <div className="mb-1.5 text-xs font-medium text-zy-text-soft">模型</div>
            <select
              value={draft.model_id ?? ''}
              onChange={(e) => set({ model_id: e.target.value ? Number(e.target.value) : null })}
              className="w-full rounded-md border border-zy-border-soft bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text focus:border-zy-accent/50 focus:outline-none"
            >
              <option value="">沿用当前对话模型</option>
              {serverModels
                .filter((m) => !m.model_type || m.model_type === 'chat')
                .map((m) => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
            </select>
          </div>

          <div>
            <div className="mb-1.5 text-xs font-medium text-zy-text-soft">人设（system prompt）</div>
            <textarea
              value={draft.system_prompt}
              onChange={(e) => set({ system_prompt: e.target.value })}
              placeholder="这个 agent 的角色设定、行为准则、擅长领域……"
              rows={4}
              className="w-full resize-y rounded-md border border-zy-border-soft bg-zy-bg-soft px-2 py-1.5 text-xs text-zy-text focus:border-zy-accent/50 focus:outline-none"
            />
          </div>

          <div className="rounded-lg border border-zy-border-soft bg-zy-bg-soft/50 p-3">
            <AgentTplManager
              linkedIds={draft.default_template_ids ?? []}
              onLinkedIdsChange={(ids) => set({ default_template_ids: ids })}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-zy-border px-4 py-3">
          <div>
            {!isNew && (
              confirmDelete ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-zy-danger">确认删除？</span>
                  <button onClick={remove} disabled={saving} className="rounded-md border border-zy-danger/60 bg-zy-danger/10 px-2 py-1 text-xs text-zy-danger transition-colors hover:bg-zy-danger/20">删除</button>
                  <button onClick={() => setConfirmDelete(false)} className="rounded-md border border-zy-border px-2 py-1 text-xs text-zy-text-dim">取消</button>
                </div>
              ) : (
                <button
                  onClick={() => setConfirmDelete(true)}
                  className="flex items-center gap-1 text-xs text-zy-text-dim transition-colors hover:text-zy-danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />删除
                </button>
              )
            )}
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="rounded-md border border-zy-border px-3 py-1.5 text-xs text-zy-text-soft transition-colors hover:text-zy-text">取消</button>
            <button
              onClick={save}
              disabled={saving || !draft.name.trim()}
              className="flex items-center gap-1.5 rounded-md bg-zy-accent px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3 w-3 animate-spin" />}
              {isNew ? '创建' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  // createPortal 脱离 React Flow Panel 的 stacking context——否则弹窗会被画布节点遮挡
  return createPortal(modal, document.body)
}
