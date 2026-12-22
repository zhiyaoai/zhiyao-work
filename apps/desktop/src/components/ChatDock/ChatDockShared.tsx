/**
 * 画板 ChatDock 共享组件（批次 D：旧 AIPanel 主组件删除后迁出）
 * - ConversationHistoryDialog：会话历史弹窗（新建/切换/删除会话 + 选中会话的消息定位列表）
 * - ApprovalModeSelector：三档命令审批模式选择器
 * 二者原定义于 AIPanel.tsx，是画板对话坞仍在消费的仅存活组件。
 */
import { useState, useEffect, useRef } from 'react'
import { Plus, X, Trash2, Loader2, ChevronDown, Check, ShieldAlert, ShieldCheck, Zap } from 'lucide-react'
import { useAIStore } from '@/store/useAIStore'
import { Tooltip } from '@/components/Tooltip'
import type { ApprovalMode } from '@/types'

/** 相对时间格式化：今天显示时分，昨天/本周显示天数，更早显示月/日 */
function formatRelativeTime(isoStr: string): string {
  const d = new Date(isoStr)
  const now = new Date()
  const diffMs = now.getTime() - d.getTime()
  const diffHour = Math.floor(diffMs / 3600000)
  const diffDay = Math.floor(diffMs / 86400000)
  if (diffHour < 24 && now.getDate() === d.getDate()) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  if (diffDay === 1) return '昨天'
  if (diffDay < 7) return `${diffDay} 天前`
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/** 会话历史弹窗（2026-10 UI 项 1 v5，悬停交互）：
 *  - 左栏：会话列表。**点击**会话条目 = 直接打开该对话到末尾（loadConversation）
 *  - **悬停**会话条目 = 右侧浮出该会话的用户消息列表（纯文本单行截断、可滚动）
 *  - 点击悬停列表某条 = 加载该对话并滚动锚定到该消息位置（不移除任何消息）
 *  - 移开悬停 = 列表消失 */
export function ConversationHistoryDialog({ onClose }: { onClose: () => void }) {
  const conversations = useAIStore((s) => s.conversations)
  const currentConversationId = useAIStore((s) => s.currentConversationId)
  const loadConversations = useAIStore((s) => s.loadConversations)
  const loadConversation = useAIStore((s) => s.loadConversation)
  const fetchConversationPreview = useAIStore((s) => s.fetchConversationPreview)
  const newConversation = useAIStore((s) => s.newConversation)
  const deleteConversation = useAIStore((s) => s.deleteConversation)
  const [loadingId, setLoadingId] = useState<number | null>(null)
  // 悬停的会话 id + 其用户消息预览
  const [hoverConvId, setHoverConvId] = useState<number | null>(null)
  const [previewMsgs, setPreviewMsgs] = useState<Array<{ id: string; role: 'user'; content: string }> | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const hoverTimerRef = useRef<number | null>(null)
  const previewListRef = useRef<HTMLDivElement>(null)
  // 预览缓存（悬停同一会话多次不重复拉取）：id → 消息数组
  const previewCacheRef = useRef<Map<number, Array<{ id: string; role: 'user'; content: string }>>>(new Map())

  // 打开即刷新列表（会话可能已在别处创建/删除）
  useEffect(() => {
    void loadConversations()
  }, [loadConversations])

  // 悬停会话 → 拉预览（带缓存）；预览完滚到底（最新在底）
  useEffect(() => {
    if (hoverConvId === null) {
      setPreviewMsgs(null)
      return
    }
    const cached = previewCacheRef.current.get(hoverConvId)
    if (cached) {
      setPreviewMsgs(cached)
      setPreviewLoading(false)
      requestAnimationFrame(() => {
        if (previewListRef.current) previewListRef.current.scrollTop = previewListRef.current.scrollHeight
      })
      return
    }
    let cancelled = false
    setPreviewLoading(true)
    setPreviewMsgs(null)
    void fetchConversationPreview(hoverConvId).then((msgs) => {
      if (cancelled) return
      previewCacheRef.current.set(hoverConvId, msgs)
      setPreviewMsgs(msgs)
      setPreviewLoading(false)
      requestAnimationFrame(() => {
        if (previewListRef.current) previewListRef.current.scrollTop = previewListRef.current.scrollHeight
      })
    })
    return () => {
      cancelled = true
    }
  }, [hoverConvId, fetchConversationPreview])

  // 会话被删除时清对应缓存
  useEffect(() => {
    const ids = new Set(conversations.map((c) => c.id))
    for (const key of previewCacheRef.current.keys()) {
      if (!ids.has(key)) previewCacheRef.current.delete(key)
    }
  }, [conversations])

  // 悬停控制：进 = 立即设（清关闭定时器）；出 = 延迟关（150ms 容差防手抖穿越缝隙）
  const enterConv = (id: number) => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current)
    setHoverConvId(id)
  }
  const leaveConv = () => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = window.setTimeout(() => setHoverConvId(null), 150)
  }
  useEffect(() => () => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current)
  }, [])

  // Esc 关闭（捕获阶段 + 排除 IME，同 ShareDialog 模式）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  /** 点击会话条目：直接打开该对话到末尾（loadConversation 加载后面板自动贴底） */
  const handleOpenConv = async (id: number) => {
    setLoadingId(id)
    try {
      await loadConversation(id)
      onClose()
    } finally {
      setLoadingId(null)
    }
  }

  /** 悬停列表点击某条：加载会话 → 关闭弹窗 → 面板滚动锚定到该条（纯导航）。
   *  若目标会话已是当前会话，直接锚定（省一次加载）。 */
  const handleAnchorFromPreview = async (convId: number, msgId: string) => {
    const inCurrent = convId === currentConversationId
    setLoadingId(convId)
    try {
      if (!inCurrent) await loadConversation(convId)
      onClose()
      // 等待消息渲染后锚定（loadConversation 的 set → React commit → DOM 就绪）
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          document
            .querySelector(`[data-dock-msg="${msgId}"]`)
            ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        })
      })
    } finally {
      setLoadingId(null)
    }
  }

  return (
    <div
      // pointer-events-auto：ChatDock 宿主的最外层是 pointer-events-none（防挡画布），
      // 弹窗若不显式恢复 auto 会整体收不到鼠标事件（遮罩/按钮全部不可点）
      className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      role="dialog"
      aria-label="会话历史"
    >
      <div
        className="relative flex max-h-[70vh] w-[380px] flex-col overflow-visible rounded-lg border border-zy-border bg-zy-bg-soft shadow-overlay"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 弹窗顶栏：新会话入口 + 关闭 */}
        <div className="flex items-center gap-2 border-b border-zy-border-soft px-3 py-2">
          <span className="flex-1 text-xs font-semibold text-zy-text">会话历史</span>
          <button
            onClick={() => {
              newConversation()
              onClose()
            }}
            className="flex h-6 items-center gap-1 rounded border border-zy-border px-1.5 text-[11px] text-zy-text-soft transition-colors hover:border-zy-accent hover:text-zy-accent"
          >
            <Plus className="h-3 w-3" />
            新会话
          </button>
          <button
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 左栏：历史会话列表（点击=打开到末尾；悬停=右侧浮出用户消息定位列表） */}
        {conversations.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-zy-text-dim">
            暂无历史对话
            <div className="mt-1 text-[10px]">发送第一条消息后，对话会保存在这里</div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto py-1">
            {conversations.map((conv) => {
              const isActive = conv.id === currentConversationId
              const isHover = conv.id === hoverConvId
              return (
                <div
                  key={conv.id}
                  className={`group flex cursor-pointer items-center gap-2 px-3 py-2 text-xs transition-colors ${
                    isHover || isActive
                      ? 'bg-zy-bg-elev text-zy-text'
                      : 'text-zy-text-soft hover:bg-zy-bg-elev/60'
                  }`}
                  onClick={() => void handleOpenConv(conv.id)}
                  onMouseEnter={() => enterConv(conv.id)}
                  onMouseLeave={leaveConv}
                >
                  <div className={`h-7 w-1 shrink-0 rounded-full ${isActive ? 'bg-zy-text-dim/40' : 'bg-transparent'}`} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-zy-text">
                      {conv.title || '未命名对话'}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-zy-text-dim">
                      <span className="whitespace-nowrap">{conv.message_count} 条消息</span>
                      <span>·</span>
                      <span className="whitespace-nowrap">{formatRelativeTime(conv.updated_at)}</span>
                    </div>
                  </div>
                  {loadingId === conv.id && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zy-accent" />}
                  <Tooltip label="删除会话">
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        if (hoverConvId === conv.id) setHoverConvId(null)
                        deleteConversation(conv.id)
                      }}
                      className="shrink-0 rounded-md p-1 text-zy-text-dim opacity-0 transition-colors hover:text-zy-danger group-hover:opacity-100"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </Tooltip>
                </div>
              )
            })}
          </div>
        )}

        {/* 悬停浮层：该会话的用户消息列表（弹窗右侧外浮，左缘贴弹窗右缘），
            点击某条=加载会话+锚定到该处 */}
        {hoverConvId !== null && (
          <div
            onMouseEnter={() => enterConv(hoverConvId)}
            onMouseLeave={leaveConv}
            className="absolute left-full top-9 z-40 ml-1 flex max-h-[320px] w-[220px] flex-col overflow-hidden rounded-lg border border-zy-border bg-zy-bg-soft py-1 shadow-overlay"
          >
            {previewLoading ? (
              <div className="flex items-center justify-center gap-1.5 px-3 py-6 text-xs text-zy-text-dim">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                加载中…
              </div>
            ) : !previewMsgs || previewMsgs.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-zy-text-dim">
                暂无消息
              </div>
            ) : (
              <div ref={previewListRef} className="min-h-0 flex-1 overflow-y-auto">
                {previewMsgs.map((m) => {
                  const preview = m.content.replace(/\s+/g, ' ').slice(0, 40)
                  return (
                    <button
                      key={m.id}
                      onClick={() => void handleAnchorFromPreview(hoverConvId, m.id)}
                      className="block w-full truncate px-2.5 py-1 text-left text-[11px] leading-5 text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
                    >
                      {preview}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 三档命令审批模式：
 * - manual 手动审批（原标准模式）：modify 级命令逐条弹窗审批 —— 默认
 * - auto   自动审批（原信任模式）：modify 级自动放行，dangerous 仍拦截
 * - full   全部自动审批：所有命令（含 dangerous）全部放行，完全交给 AI
 */
const APPROVAL_MODES: { value: ApprovalMode; icon: typeof ShieldCheck; short: string; label: string; desc: string; activeClass: string }[] = [
  {
    value: 'manual',
    icon: ShieldAlert,
    short: '手动审批',
    label: '手动审批（标准模式）',
    desc: '修改类命令需逐条确认后执行，安全可控',
    activeClass: 'text-zy-text-dim',
  },
  {
    value: 'auto',
    icon: ShieldCheck,
    short: '自动审批',
    label: '自动审批（信任模式）',
    desc: '修改类命令自动放行，危险命令仍会拦截',
    activeClass: 'text-zy-warning',
  },
  {
    value: 'full',
    icon: Zap,
    short: '全部自动',
    label: '全部自动审批',
    desc: '所有命令均可执行（含危险命令），完全交给 AI，请谨慎使用',
    activeClass: 'text-zy-green',
  },
]

/** 三档命令审批模式选择器（demo v9 .mode-chip 1:1：pill chip + 上弹菜单）
 *  从输入条内移至底部行左端（审批策略区） */
export function ApprovalModeSelector() {
  const approvalMode = useAIStore((s) => s.approvalMode)
  const setApprovalMode = useAIStore((s) => s.setApprovalMode)
  const [open, setOpen] = useState(false)
  const current = APPROVAL_MODES.find((m) => m.value === approvalMode) ?? APPROVAL_MODES[0]
  const CurrentIcon = current.icon

  return (
    <div className="relative shrink-0">
      <Tooltip label={`命令审批模式：${current.label}。点击切换`}>
        {/* 无背景版（P5 反馈#2）：纯图标+文字裸排，仅 hover 时显淡底 */}
        <button
          onClick={() => setOpen((v) => !v)}
          className={`flex h-6 items-center gap-1.5 rounded-pill px-1.5 text-[11px] transition-colors hover:bg-zy-elev-hover/10 ${current.activeClass}`}
          aria-label="命令审批模式"
          aria-expanded={open}
        >
          <CurrentIcon className="w-3 h-3" />
          <span className="whitespace-nowrap">{current.short}</span>
          <ChevronDown className={`w-2.5 h-2.5 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </Tooltip>
      {open && (
        <>
          {/* 点击空白处关闭菜单 */}
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 mb-2 w-64 rounded-[10px] border border-zy-border-soft bg-zy-bg-soft p-1 z-40 overflow-hidden">
            {APPROVAL_MODES.map((m) => {
              const Icon = m.icon
              const active = m.value === approvalMode
              return (
                <button
                  key={m.value}
                  onClick={() => {
                    setApprovalMode(m.value)
                    setOpen(false)
                  }}
                  className={`flex items-start gap-2 w-full rounded-lg text-left px-2 py-1.5 text-xs transition-colors ${
                    active ? 'bg-zy-elev-hover/10 text-zy-text' : 'text-zy-text-soft hover:bg-zy-elev-hover/10'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${active ? 'text-zy-accent' : 'text-zy-text-dim'}`} />
                  <span className="flex-1 min-w-0">
                    <span className="font-medium block">{m.label}</span>
                    <span className="text-[10px] text-zy-text-dim block leading-snug mt-0.5">{m.desc}</span>
                  </span>
                  {active && <Check className="w-3 h-3 text-zy-accent shrink-0 mt-0.5" />}
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
