import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUp, Square, Loader2, ChevronDown, ChevronRight, X, MessageSquareText, FileDiff } from 'lucide-react'
import { ActivityBar } from './ActivityBar'
import { BoardSidebar } from './BoardSidebar'
import { BoardCanvas } from './board/BoardCanvas'
import { fmtTokens, estimateContextTokens } from './SideViews'
import { useBoardStore } from '@/store/useBoardStore'
import { useAppStore } from '@/store/useAppStore'
import { useAIStore } from '@/store/useAIStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAgentStore, expandTemplateTags, type AgentItem, type AgentTemplateItem } from '@/store/useAgentStore'
import { useAuthStore } from '@/store/useAuthStore'
import { AvatarView, AgentDock } from './board/AgentDock'
import { initSessionSync } from '@/store/useSessionStore'
import { useFlowGraphStore } from '@/store/useFlowGraphStore'
import { canvasBridge } from '@/lib/canvasBridge'
import type { ChatMessage } from '@/types'
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer'
import { ToolStepsBlock } from '@/components/ChatDock/ToolFeedback'
import { CommandApprovalCard } from '@/components/ChatDock/CommandApprovalCard'
import { BranchSwitcher } from '@/components/ChatDock/BranchSwitcher'
import { UserChoiceCard } from '@/components/ChatDock/UserChoiceCard'
import { ConversationHistoryDialog, ApprovalModeSelector } from '@/components/ChatDock/ChatDockShared'
import { ChangesPanel } from '@/components/EditorArea/ChangesPanel'
import { DiffView } from '@/components/EditorArea/DiffView'
import { Tooltip } from '@/components/Tooltip'
// P3 上下文管理（PRD §11）：消耗归因建议（blocks.ts 纯函数）+ 逐消息 token 估算
import { usageAdvice } from '@/lib/context/blocks'
import { estimateMessageTokens } from '@/lib/context/compression'

/** 斜杠命令菜单已移除（2026-09 M1 反馈#8：仅回填 "/文档 " 文本无后续动作，
 *  AI 靠猜建节点，功能弱）。制品/终端/浏览器入口保留在画板左侧工具栏与 # 模板菜单 */

/**
 * 统一画板工作台外壳（P1a 骨架 + P1b 工作目录/持久化 + P1c 对话坞）
 * ActivityBar(固定窄条) + BoardSidebar(可折叠) + BoardCanvas + 底部对话坞
 * 批次 D 起为应用唯一外壳（旧三模式布局已移除，能力代码被本组件吸收复用）
 *
 * P1b 工作目录：
 * - 挂载时无项目 → 自动挂载默认工作目录（~/.zhiyaow-workspace/，与旧 Work 模式兜底一致）
 * - 用户可通过侧栏「打开目录」手动切换工作目录
 * - 项目挂载/切换 → 自动从项目根 .zyboard 恢复画板（节点/视口/关闭归档）
 *
 * P1c 对话坞：接入 useAIStore 真实对话流（AIPanel 不挂载，
 * ChatDock 是唯一对话入口，审批/问答卡片必须在此承接，否则工具调用会挂起）
 */
export function CanvasWorkbench() {
  const sideOpen = useBoardStore((s) => s.sideOpen)
  const project = useAppStore((s) => s.project)
  const attachFallbackProject = useAppStore((s) => s.attachFallbackProject)
  const hydrateFromProject = useBoardStore((s) => s.hydrateFromProject)

  // 无项目时自动挂载默认工作目录（canvas shell 下任何模式都需要文件树真相源）
  useEffect(() => {
    if (!project) {
      void attachFallbackProject()
    }
  }, [project, attachFallbackProject])

  // 项目挂载/切换 → 从 .zyboard 恢复画板
  useEffect(() => {
    if (project) void hydrateFromProject(project)
  }, [project, hydrateFromProject])

  // C3 运行会话注册表：onPtyExit → 标记退出；定期同步主进程镜像（侧栏会话区数据源）
  useEffect(() => initSessionSync(), [])

  /* 第六十六轮（批次 C 扁平化）：canvasBridge 宿主——画板即画布，永远 ready。
   * AI 的 canvas_* 工具直接操作画板上的 wf 节点与连线（节点/边在 boardStore，
   * .zyboard 持久化；无 ensureBoard/activeBoard 概念——画布始终存在） */
  useEffect(() => {
    const api = useFlowGraphStore.getState().createBridgeApi()
    canvasBridge.setApi(api)
    return () => {
      canvasBridge.clearApi(api)
    }
  }, [])

  // 项目切换 → 复位工作流执行态（节点/边持久化由 boardStore 的 .zyboard 统一负责）
  const prevProjectRef = useRef<typeof project>(undefined)
  useEffect(() => {
    if (prevProjectRef.current && prevProjectRef.current !== project) {
      useFlowGraphStore.getState().resetExec()
    }
    prevProjectRef.current = project
  }, [project])

  return (
    <div className="relative h-full min-h-0 flex-1 overflow-hidden">
      {/* 画布通窗铺满（P5 反馈#2：Rail 本体无背景、透出画布——对标 demo .rail fixed 悬浮）。
          画布先渲染占满全宽，Rail/侧栏/对话坞全部浮层叠加 */}
      <BoardCanvas />

      {/* Rail 悬浮层（demo .rail z-40）：本体无背景，仅导航容器有面板色 */}
      <div className="absolute bottom-0 left-0 top-0 z-40">
        <ActivityBar />
      </div>

      {/* 浮动侧栏（demo .panel 浮卡）+ 悬浮对话坞 */}
      {sideOpen && <BoardSidebar />}
      <ChatDock />
    </div>
  )
}

/**
 * 上下文用量弹层（demo v9 .ctx-pop 1:1）：输入条右下 Token 图标点击弹出
 * - Token 环 + 用量数字（与侧栏 ContextView 同源口径）
 * - P3 注入清单（2026-11-02，PRD §11.1）：当轮 buildVolatileContext 块列表——
 *   每块类型/名称/估算 token/移除×/钉住📌；移除写 excludedContextKeys（下轮生效）
 * - P3 消耗归因（PRD §11.3）：四分类（常驻底座/历史重发/工具结果/摘要调用）+ 建议
 * - 替代旧 ContextPill（胶囊已移除：与左下角"上下文"入口重复）
 */
function ContextPopover() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const messages = useAIStore((s) => s.messages)
  const contextBlocks = useAIStore((s) => s.contextBlocks)
  const excludedContextKeys = useAIStore((s) => s.excludedContextKeys)
  const toggleContextBlock = useAIStore((s) => s.toggleContextBlock)
  const usageBreakdown = useAIStore((s) => s.usageBreakdown)
  const selectedModelId = useSettingsStore((s) => s.selectedModelId)
  const serverModels = useSettingsStore((s) => s.serverModels)
  const activateSideView = useBoardStore((s) => s.activateSideView)
  const model =
    typeof selectedModelId === 'number' ? serverModels.find((m) => m.id === selectedModelId) : undefined
  const contextLimit = selectedModelId === 'custom'
    ? (useSettingsStore.getState().customModels.find((m) => m.id === useSettingsStore.getState().activeChatCustomId)?.contextWindow || 128000)
    : (model?.context_window ?? 128000)
  const contextTokens = estimateContextTokens(messages)
  const pct = Math.min(100, Math.round((contextTokens / contextLimit) * 100))
  // P3 钉住状态本地刷新：pinnedWorkset 在 contextGuard（非订阅域），点击后 bump 强制重算
  const [pinTick, setPinTick] = useState(0)
  const isPathPinned = useCallback(
    (path: string) => useAIStore.getState().isPathPinned(path),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pinTick],
  )
  // P3 归因建议（>10% 单类一行，blocks.ts usageAdvice）
  const advices = useMemo(() => usageAdvice(usageBreakdown), [usageBreakdown])
  const bdTotal = usageBreakdown.base + usageBreakdown.history + usageBreakdown.toolResults + usageBreakdown.summaries

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <div ref={ref} className="relative shrink-0">
      <Tooltip label="上下文用量与注入详情（点击展开）">
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex h-[22px] items-center gap-1.5 rounded-pill px-1.5 font-mono text-[10.5px] tabular-nums text-zy-text-dim transition-colors hover:bg-zy-elev-hover/10 hover:text-zy-text"
          aria-label="上下文"
          aria-expanded={open}
        >
          {/* Token 环（demo .tok-ring：conic-gradient 占用比例） */}
          <span
            className="relative flex h-3.5 w-3.5 items-center justify-center rounded-full"
            style={{ background: `conic-gradient(rgb(var(--zy-accent)) ${pct}%, var(--zy-block-press, rgba(127,127,127,.14)) 0)` }}
          >
            <span className="h-[9px] w-[9px] rounded-full bg-zy-bg-elev" />
          </span>
          {fmtTokens(contextTokens)} / {fmtTokens(contextLimit)}
        </button>
      </Tooltip>
      {open && (
        <div className="absolute bottom-full right-0 z-50 mb-2 w-80 rounded-xl border border-zy-border-soft bg-zy-bg-soft p-2.5">
          {/* P3 注入清单（PRD §11.1）：当轮块列表——名称/条目数/token/移除×/钉住📌 */}
          {contextBlocks.length > 0 && (
            <div className="mb-2">
              <div className="mb-1 text-[11px] text-zy-text-dim">注入清单（下轮请求的实际块构成）</div>
              <div className="max-h-[180px] space-y-0.5 overflow-y-auto">
                {contextBlocks.map((b) => {
                  const removed = b.removableKey !== null && excludedContextKeys.includes(b.removableKey)
                  const pinned = b.pinnablePath !== null && isPathPinned(b.pinnablePath)
                  return (
                    <div
                      key={`${b.kind}-${b.name}`}
                      className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] transition-colors hover:bg-zy-bg-elev ${
                        removed ? 'opacity-45' : ''
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate text-zy-text-soft">
                        {removed ? `${b.name}（已移除）` : b.name}
                      </span>
                      <span className="shrink-0 font-mono text-[9.5px] text-zy-text-dim">
                        {removed ? '—' : `~${fmtTokens(b.estTokens)}`}
                      </span>
                      {/* 钉住（pinnedWorkset 机制）：老化删除豁免。无 pinnablePath 的块不显示 */}
                      {b.pinnablePath !== null && (
                        <Tooltip label={pinned ? '已钉住（老化压缩不删除该文件的工作集）' : '钉住：该文件加入工作集，老化压缩时豁免删除'}>
                          <button
                            onClick={() => { useAIStore.getState().pinContextFile(b.pinnablePath!); setPinTick((t) => t + 1) }}
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] transition-colors hover:bg-zy-accent/15 ${
                              pinned ? 'text-zy-accent' : 'text-zy-text-dim'
                            }`}
                            aria-label={pinned ? '取消钉住' : '钉住'}
                          >
                            {pinned ? '📌' : '◎'}
                          </button>
                        </Tooltip>
                      )}
                      {/* 移除（会话级排除集）：下轮起不注入；再点恢复 */}
                      {b.removableKey !== null && (
                        <Tooltip label={removed ? '恢复注入' : '移除：本会话后续轮次不再注入该块'}>
                          <button
                            onClick={() => toggleContextBlock(b.removableKey!)}
                            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-danger/15 hover:text-zy-danger"
                            aria-label={removed ? '恢复' : '移除'}
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
          {/* P3 消耗归因（PRD §11.3）：四分类 + >10% 建议 */}
          {bdTotal > 0 && (
            <div className="mb-2 border-t border-zy-border-soft pt-1.5">
              <div className="mb-1 text-[11px] text-zy-text-dim">消耗归因（本会话累计）</div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 px-1 text-[10px] text-zy-text-soft">
                <span className="flex justify-between"><span>常驻底座</span><span className="font-mono text-zy-text-dim">{fmtTokens(usageBreakdown.base)}</span></span>
                <span className="flex justify-between"><span>历史重发</span><span className="font-mono text-zy-text-dim">{fmtTokens(usageBreakdown.history)}</span></span>
                <span className="flex justify-between"><span>工具结果</span><span className="font-mono text-zy-text-dim">{fmtTokens(usageBreakdown.toolResults)}</span></span>
                <span className="flex justify-between"><span>摘要调用</span><span className="font-mono text-zy-text-dim">{fmtTokens(usageBreakdown.summaries)}</span></span>
              </div>
              {/* 20261102 A4：缓存命中行（命中部分计费 0.1×）——cached/inputTotal，无命中时提示网关未回传 */}
              <div className="mt-0.5 flex items-center justify-between px-1 text-[10px]">
                <span className="text-zy-text-soft">缓存命中</span>
                {usageBreakdown.cached > 0 ? (
                  <span className="font-mono text-zy-text-dim">
                    {fmtTokens(usageBreakdown.cached)}（{Math.round((usageBreakdown.cached / Math.max(1, usageBreakdown.base + usageBreakdown.history + usageBreakdown.toolResults)) * 100)}%）
                  </span>
                ) : (
                  <span className="font-mono text-zy-text-dim">未命中（网关未回传或前缀不稳）</span>
                )}
              </div>
              {advices.length > 0 && (
                <ul className="mt-1 space-y-0.5">
                  {advices.map((a) => (
                    <li key={a} className="text-[9.5px] leading-relaxed text-zy-text-dim">· {a}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <button
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
            onClick={() => {
              activateSideView('context')
              setOpen(false)
            }}
          >
            <span
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[7.5px] text-zy-text-soft"
              style={{ background: `conic-gradient(rgb(var(--zy-accent)) ${pct}%, rgba(127,127,127,.14)) 0)` }}
            >
              <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-zy-bg-soft">{pct}%</span>
            </span>
            模型上下文窗口
            <span className="ml-auto font-mono text-[9.5px] text-zy-text-dim">
              {fmtTokens(contextTokens)} / {fmtTokens(contextLimit)}
            </span>
          </button>
          <div className="mt-1 border-t border-zy-border-soft pt-1 text-[10px] leading-relaxed text-zy-text-dim">
            点击行打开侧栏上下文视图查看注入明细（记忆条目 / 清理历史 / 会话积分）
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 底部居中对话坞（P1c 真实对话 + C5 完整交互）
 * 浮于画布上方不遮挡画布交互（pointer-events 仅作用于输入条与消息面板）
 * - 输入条：Enter 发送；流式中右侧按钮切换为停止（busy 防重）
 * - 斜杠命令：`/` 唤起 7 项命令菜单（↑↓ 选择/回车确认/点击回填 `/文档 `）
 * - @ 引用：`@` 唤起节点引用菜单（画板中/已关闭），选中插入 `@标题 `，
 *   path 加入 references → send → buildContext 注入文件内容（真实进入上下文环层）
 * - 模版条：输入框聚焦且为空时浮现 3 条 prompt 模版 chips，点击回填
 * - 消息流：输入条上方悬浮面板，限高滚动 + 自动滚底；审批承接（canvas 模式唯一渲染点）
 */
function ChatDock() {
  const [input, setInput] = useState('')
  const [focused, setFocused] = useState(false)
  const [references, setReferences] = useState<string[]>([])
  const [menuIdx, setMenuIdx] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState('')
  /** 会话历史弹窗（对标 demo .zc-histbtn：对话坞历史入口，新会话/切换历史对话） */
  const [showHistory, setShowHistory] = useState(false)
  /** AI 文件变更（旧版安全模型的画板入口）：create_file/edit_file 覆盖均记 fileChanges，
   * 有变更时输入条左端亮徽标，点击弹变更面板（diff / 全部接受 / 一键撤销） */
  const [showChanges, setShowChanges] = useState(false)
  /** 气泡面板折叠态：把手下拉收起消息区，输入条保留；再上拉/点击把手恢复（demo v9） */
  const [collapsed, setCollapsed] = useState(false)
  /** 把手拖拽（demo .comp-handle 1:1）：上拉 >24px 展开 / 下拉 >24px 收起；
   *  位移 <6px 视为点击切换。收起态点击输入框聚焦时自动展开（Zhiyao Work 交互） */
  const handleRef = useRef<HTMLDivElement>(null)
  const handleDragRef = useRef<{ y0: number; startCollapsed: boolean } | null>(null)
  const onHandlePointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    handleDragRef.current = { y0: e.clientY, startCollapsed: collapsed }
    handleRef.current?.setPointerCapture(e.pointerId)
  }, [collapsed])
  useEffect(() => {
    const el = handleRef.current
    if (!el) return
    const onMove = (e: PointerEvent) => {
      const d = handleDragRef.current
      if (!d) return
      const dy = e.clientY - d.y0
      if (dy < -24 && d.startCollapsed) setCollapsed(false) // 收起态上拉 → 展开
      if (dy > 24 && !d.startCollapsed) setCollapsed(true) // 展开态下拉 → 收起
    }
    const onUp = (e: PointerEvent) => {
      const d = handleDragRef.current
      handleDragRef.current = null
      if (d && Math.abs(e.clientY - d.y0) < 6) setCollapsed(!d.startCollapsed) // 点击切换
    }
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    return () => {
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
    }
  }, [])
  // 收起态点击输入框直接展开（demo：ta focus → setCollapsed(false)）
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    const onFocus = () => setCollapsed(false)
    el.addEventListener('focusin', onFocus)
    return () => el.removeEventListener('focusin', onFocus)
  }, [])
  const fileChangesCount = useAppStore((s) => Object.keys(s.fileChanges).length)
  const diffViewPath = useAppStore((s) => s.diffViewPath)
  const setDiffViewPath = useAppStore((s) => s.setDiffViewPath)
  const messages = useAIStore((s) => s.messages)
  const isStreaming = useAIStore((s) => s.isStreaming)
  const send = useAIStore((s) => s.send)
  const stop = useAIStore((s) => s.stop)
  const pendingCommandApproval = useAIStore((s) => s.pendingCommandApproval)
  const pendingPromptInjection = useAIStore((s) => s.pendingPromptInjection)
  const setPendingPromptInjection = useAIStore((s) => s.setPendingPromptInjection)
  // P0-3 尾部优先加载：更早历史游标 + 补拉（向上滚动触发）
  const olderMessagesCursor = useAIStore((s) => s.olderMessagesCursor)
  const loadOlderMessages = useAIStore((s) => s.loadOlderMessages)
  // Agent 头像排联动（inline 提及派生见下方 activeMentionAgent）：
  // 头像点击插入 "@名字 " 文本，激活态由文本派生回写 store
  const setActiveAgent = useAIStore((s) => s.setActiveAgent)
  const nodes = useBoardStore((s) => s.nodes)
  const closedRecords = useBoardStore((s) => s.closedRecords)

  const inputRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  /* ── 光标上下文（事件驱动：v2 在渲染期读 selectionStart 拿到旧值——反馈#2 根因）──
   * contentEditable 下由 onInput/onKeyUp/onClick 同步"光标前文本"，菜单判定用。
   * atCaretStart：光标在最前（Backspace 摘 agent 标签用）。 */
  const [caretTextBefore, setCaretTextBefore] = useState('')
  const [atCaretStart, setAtCaretStart] = useState(true)
  const syncCaret = useCallback(() => {
    const sel = window.getSelection()
    const el = inputRef.current
    if (!sel || !el || !el.contains(sel.anchorNode)) return
    const range = sel.getRangeAt(0).cloneRange()
    range.selectNodeContents(el)
    range.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset)
    setCaretTextBefore(range.toString())
    const probe = document.createRange()
    probe.selectNodeContents(el)
    probe.setStart(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset)
    setAtCaretStart(probe.toString().length === 0 && range.toString().length === 0)
  }, [inputRef])
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    const h = () => syncCaret()
    el.addEventListener('keyup', h)
    el.addEventListener('click', h)
    el.addEventListener('input', h)
    return () => {
      el.removeEventListener('keyup', h)
      el.removeEventListener('click', h)
      el.removeEventListener('input', h)
    }
  }, [syncCaret, inputRef])

  /* ── Agent @提及（钉住标签式）──
   * 选中 agent 后：输入框上方固定标签（Backspace 在空输入/光标头时摘除；点 × 同效）；
   * 发送文本自动带 "@名字 " 前缀（消息仍含 @agent 文本）；发送后标签保留。
   * 激活态 = pinnedAgent 状态（非文本派生）。 */
  const [pinnedAgent, setPinnedAgent] = useState<AgentItem | null>(null)
  /* 摘除记录（Ctrl+Z 撤回用）：标签是 React 状态渲染、不在 contentEditable 的
   * 浏览器 undo 栈内——Backspace/× 摘除后 Ctrl+Z 原生无感。此处记下最近摘除的
   * agent，Ctrl+Z 时若编辑器内容无变化（= 无可撤销的文本编辑）则恢复标签，
   * 让"撤回删除"符合直觉 */
  const lastRemovedAgentRef = useRef<AgentItem | null>(null)
  /* 取消约束记录（Ctrl+Z 撤回用）：「取消标签约束」是程序化 DOM 替换（span→纯文本），
   * 同样不进浏览器 undo 栈。记下展开的全文，Ctrl+Z 无文本编辑可撤时把它还原为
   * {{tpl:id}} 标签（与 agent 标签恢复共用同一撤销兜底） */
  const lastUnlinkedTplRef = useRef<{ id: number; text: string } | null>(null)
  const agents = useAgentStore((s) => s.agents)
  const agentTemplates = useAgentStore((s) => s.agentTemplates)
  const loadAgentTemplates = useAgentStore((s) => s.loadAgentTemplates)
  // 模板列表惰性加载：登录后首次进入输入交互时拉取（60s 缓存；静默失败）
  useEffect(() => {
    if (useAuthStore.getState().token) void loadAgentTemplates()
  }, [loadAgentTemplates])
  // 派生态回写 store：头像排高亮与 AIPanel 等消费方仍读 activeAgentId
  useEffect(() => {
    const cur = useAIStore.getState().activeAgentId
    if ((cur ?? null) !== (pinnedAgent?.id ?? null)) {
      setActiveAgent(pinnedAgent?.id ?? null, pinnedAgent?.name ?? null)
    }
  }, [pinnedAgent, setActiveAgent])

  const visible = useMemo(() => messages.filter((m) => !m.internal), [messages])
  const showPanel = visible.length > 0 || isStreaming || !!pendingCommandApproval

  /* ── 菜单派生（由 input 内容即时计算，Esc 可压制直到内容再变化） ── */
  // @ 引用：光标处正在输入 @token（尾部匹配，事件驱动 caretTextBefore——任意位置可用）
  const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(caretTextBefore)
  const atQuery = atMatch ? atMatch[1].toLowerCase() : null
  // @agent 候选（@ 输入时优先弹出智能体列表：名称/职位/描述模糊匹配）
  const agentItems = useMemo(() => {
    if (atQuery === null || !agents.length) return []
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(atQuery) ||
        (a.job_title ?? '').toLowerCase().includes(atQuery) ||
        (a.description ?? '').toLowerCase().includes(atQuery),
    )
  }, [atQuery, agents])
  /** 引用候选：画板节点 + 已关闭归档（去重，仅含 path 的制品节点） */
  const refCandidates = useMemo(() => {
    const list: Array<{ title: string; path: string; where: 'board' | 'closed' }> = []
    for (const n of nodes) {
      if (n.data.path) list.push({ title: n.data.title, path: n.data.path, where: 'board' })
    }
    for (const r of closedRecords) {
      if (r.path && !list.some((c) => c.path === r.path)) {
        list.push({ title: r.title, path: r.path, where: 'closed' })
      }
    }
    return list
  }, [nodes, closedRecords])
  const atItems = useMemo(
    () =>
      atQuery === null
        ? []
        : refCandidates.filter((c) => c.title.toLowerCase().includes(atQuery) || c.path.toLowerCase().includes(atQuery)),
    [atQuery, refCandidates],
  )
  // @ 菜单模式：agent 命中优先（展示智能体列表）；无 agent 命中才回落文件引用
  const atMenuMode: 'agent' | 'file' | null = agentItems.length > 0 ? 'agent' : atItems.length > 0 ? 'file' : null

  // M1 模板标签：# 触发模板菜单——光标处正在输入 #token（事件驱动，任意位置可调出）。
  // 反馈#2 根因即旧版渲染期读 selectionStart 拿旧值；现用 keyup/click/input 同步的
  // caretTextBefore（含标签 span 序列化后的标记文本）
  const tplMatch = /(?:^|\s)#([^\s#]*)$/.exec(caretTextBefore)
  const tplQuery = tplMatch ? tplMatch[1].toLowerCase() : null
  const tplItems = useMemo(() => {
    if (tplQuery === null) return []
    // B 方案（反馈#3）：模板归属 Agent——@ 了 agent 只显示它的模板；
    // 未 @ 时兜底显示全部（用户仍可盲用）
    const pool = pinnedAgent
      ? agentTemplates.filter((t) => (pinnedAgent.default_template_ids ?? []).includes(t.id))
      : agentTemplates
    return pool.filter(
      (t) =>
        t.name.toLowerCase().includes(tplQuery) ||
        (t.category ?? '').toLowerCase().includes(tplQuery) ||
        (t.description ?? '').toLowerCase().includes(tplQuery),
    )
  }, [tplQuery, agentTemplates, pinnedAgent])

  const menuMode: 'at' | 'tpl' | null = !focused || menuDismissed === input
    ? null
    : atMenuMode !== null
      ? 'at'
      : tplItems.length > 0
        ? 'tpl'
        : null
  const menuItems = menuMode === 'at' ? (atMenuMode === 'agent' ? agentItems : atItems) : menuMode === 'tpl' ? tplItems : []

  /** 输入变化：重置菜单选中项并解除 Esc 压制 */
  const handleInputChange = (v: string) => {
    setInput(v)
    setMenuIdx(0)
    setMenuDismissed('')
  }

  const pickReference = (c: { title: string; path: string }) => {
    // contentEditable：直接改 input state，DOM 由 TemplateEditable effect 重建
    setInput((v) => {
      const nv = v.replace(/@([^\s@]*)$/, `@${c.title} `)
      return nv === v ? v : nv
    })
    setReferences((refs) => (refs.includes(c.path) ? refs : [...refs, c.path]))
    inputRef.current?.focus()
  }

  /** @ 菜单选中 agent：删掉光标处的 @token（任意位置，不只末尾），钉住标签（发送文本自动带 @名字 前缀）。
   *  反馈修复：旧版 v.replace(/@([^\s@]*)$/,'') 的 $ 锚字符串末尾——@ 后有文本/多行时
   *  正则不匹配 → @token 没删、input 无变化 → 菜单不关（用户以为没反应，重复点击）
   *  且残留的 @token 随消息发出。现改为 caretTextBefore 的末尾 @token 精准定位删除 */
  const pickAgent = (a: AgentItem) => {
    // caretTextBefore 尾部的 @token（与菜单触发条件 atMatch 同源）
    const m = /(?:^|\s)@([^\s@]*)$/.exec(caretTextBefore)
    if (m) {
      const token = m[0]
      const idx = input.lastIndexOf(token)
      if (idx >= 0) {
        const nv = (input.slice(0, idx) + input.slice(idx + token.length)).replace(/^\s+/, '')
        setInput(nv)
      } else {
        setInput(input.replace(/@([^\s@]*)\s?$/, ''))
      }
    }
    setPinnedAgent(a)
    // 无论是否删到 token 都收起菜单（agent 已钉住，菜单无存在意义）。
    // bug 修复（2026-09）：菜单判定链只看 input/menuDismissed——序列化标记文本
    // （{{tpl:}}）场景下删除后 input 可能与 menuDismissed 快照不一致 → 菜单残留
    // 且“已完成选择 agent 后列表不消失”。直接清空 caret 触发源：atQuery 立即
    // 归 null → agentItems 空菜单强制收起；失焦兜底见 menuMode 的 !focused
    setMenuDismissed(input || ' ')
    setMenuIdx(0)
    setCaretTextBefore('')
    inputRef.current?.focus()
  }

  /** M1 模板标签（v3）：# 菜单选中 → 光标处删 #token、插入青色标签 span。
   *  DOM 直操作（删尾部 #token 文本 → insertNode 标签 span + 空格文本），
   *  随后 onInput 序列化回 {{tpl:id}} 标记文本入 state */
  const pickTemplate = (t: AgentTemplateItem) => {
    const el = inputRef.current
    const sel = window.getSelection()
    if (!el || !sel || !sel.rangeCount || !el.contains(sel.anchorNode)) return
    const range = sel.getRangeAt(0)
    range.deleteContents()
    // 删光标前的 #token：在 range 所在文本节点内回退删除
    const node = range.startContainer
    if (node.nodeType === Node.TEXT_NODE && range.startOffset > 0) {
      const text = node.textContent ?? ''
      const m = /(?:^|\s)#([^\s#]*)$/.exec(text.slice(0, range.startOffset))
      if (m) {
        const cut = range.startOffset - m[0].length
        node.textContent = text.slice(0, cut) + text.slice(range.startOffset)
        range.setStart(node, cut)
        range.collapse(true)
      }
    }
    // 插入标签 span + 后导空格（v4：去背景去边框，青色纯文本标签）
    const span = document.createElement('span')
    span.contentEditable = 'false'
    span.dataset.tpl = String(t.id)
    span.className =
      'mx-0.5 inline-flex max-w-48 items-center overflow-hidden rounded align-baseline text-[11px] leading-4 text-zy-cyan underline decoration-zy-cyan/40 decoration-dotted underline-offset-2'
    // v5：悬停详情走自定义气泡（handleTplHover），原生 title 已移除避免双提示
    span.textContent = `#${t.name}`
    range.insertNode(span)
    const space = document.createTextNode('\u00A0')
    span.after(space)
    // 光标落空格后
    const after = document.createRange()
    after.setStartAfter(space)
    after.collapse(true)
    sel.removeAllRanges()
    sel.addRange(after)
    // 序列化入 state（标记文本）
    setInput(serializeTpl(el))
    el.focus()
  }

  // 预定义 Prompt 注入（场景入口触发，消费后置回 null，与 AIPanel 行为一致）
  useEffect(() => {
    if (!pendingPromptInjection) return
    handleInputChange(pendingPromptInjection)
    setPendingPromptInjection(null)
    inputRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPromptInjection, setPendingPromptInjection])

  // Agent 头像排点击 / 场景入口 → 钉住标签（@菜单选中同款状态）。
  // remove=true（再次点击已激活头像）→ 摘掉标签、取消激活
  useEffect(() => {
    const insertMention = (e: Event) => {
      const detail = (e as CustomEvent<{ name: string; remove?: boolean }>).detail
      const name = detail?.name
      if (!name) return
      if (detail?.remove) {
        // 函数式读取当前值（本 effect 依赖 []，闭包内 pinnedAgent 是挂载时旧值）
        setPinnedAgent((cur) => {
          lastRemovedAgentRef.current = cur
          return null
        })
        inputRef.current?.focus()
        return
      }
      const hit = useAgentStore.getState().agents.find((a) => a.name === name)
      if (hit) setPinnedAgent(hit)
      inputRef.current?.focus()
    }
    const focusInput = () => inputRef.current?.focus()
    window.addEventListener('zy:insert-agent-mention', insertMention)
    window.addEventListener('zy:focus-ai-input', focusInput)
    return () => {
      window.removeEventListener('zy:insert-agent-mention', insertMention)
      window.removeEventListener('zy:focus-ai-input', focusInput)
    }
  }, [])

  // 消息更新自动滚底（智能跟随：用户上滑离底即停跟，手动滚回底部再恢复）。
  // 旧版每次 visible 变化都 scrollTop=scrollHeight，流式期间用户往上翻看
  // 历史会被不断拽回底部——「生成中不能手动向上滑动」的根因
  const stickToBottomRef = useRef(true)
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    // 距底 < 40px 视为贴底（隐藏滚动条/分数像素误差容忍）
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    // P0-3 尾部优先加载：贴顶（距顶 < 60px）自动补拉更早历史（before_id 游标）。
    // loadOlderMessages 内部有 loadOlderInFlight 防抖，滚动事件连发不会重复请求
    if (olderMessagesCursor && el.scrollTop < 60) void loadOlderMessages()
  }, [olderMessagesCursor, loadOlderMessages])
  useEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight
  }, [visible, pendingCommandApproval])

  // 折叠保护：出现待审批命令时自动展开面板（折叠会挡住审批卡 → 工具调用挂起）
  useEffect(() => {
    if (pendingCommandApproval) setCollapsed(false)
  }, [pendingCommandApproval])

  // 输入区高度：v3 contentEditable 自带 min-h(40px)/max-h(120px)+overflow-y-auto，
  // 旧 textarea 的 scrollHeight 手动重算逻辑已移除
  useEffect(() => {
    // 程序化清空（doSend）后 contentEditable 需重建 DOM；TemplateEditable 的 value
    // effect 已处理，这里仅兜底：残留 <br> 清理由 serialize 空=renderTpl 空 DOM 覆盖
  }, [input])

  const canSend = input.trim().length > 0 && !isStreaming
  const doSend = () => {
    if (!canSend) return
    const body = input.trim()
    setInput('')
    setReferences([])
    // pinnedAgent：发送文本自动带 "@名字 " 前缀（消息仍含 @agent 文本），
    // 标签保留在输入框（连续对话无需重新 @）；agentId 经 options 生效人设/工具白名单。
    // M1 模板标签（v2 内联式）：{{tpl:id}} 标记已在文本流中（# 菜单光标处插入），
    // 构建 LLM 消息时由 buildLLMMessages 展开为全文+usage_hint
    const agentId = pinnedAgent?.id ?? undefined
    const text = pinnedAgent ? `@${pinnedAgent.name} ${body}` : body
    const opts: { agentId?: number } = {}
    if (agentId !== undefined) opts.agentId = agentId
    void send(text, references.length > 0 ? references : undefined, Object.keys(opts).length ? opts : undefined)
  }

  /** 菜单键盘导航：↑↓ 移动 / Enter 确认 / Esc 压制（返回 true 表示已拦截） */
  const handleMenuKey = (e: React.KeyboardEvent<HTMLDivElement>): boolean => {
    if (!menuMode) return false
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setMenuIdx((i) => (i + 1) % menuItems.length)
      return true
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setMenuIdx((i) => (i - 1 + menuItems.length) % menuItems.length)
      return true
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      setMenuDismissed(input)
      return true
    }
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      const item = menuItems[menuIdx]
      if (menuMode === 'at' && item) {
        if (atMenuMode === 'agent') pickAgent(item as AgentItem)
        else pickReference(item as { title: string; path: string })
      }
      if (menuMode === 'tpl' && item) pickTemplate(item as AgentTemplateItem)
      return true
    }
    return false
  }

  /**
   * M1 输入框键盘增强（contentEditable 版）：
   * - Backspace 光标在最前且无选区：有 agent 标签先摘标签（微信式）。
   *   模板标签删除交给浏览器原生（contenteditable=false span 整段删，无需手动拦截）
   * - Ctrl/Cmd+Z 撤销：编辑器无可撤销编辑（内容未变）时恢复最近摘除的 agent 标签
   *   （标签是 React 状态，不在浏览器 undo 栈内，需手动兜底）
   * - Enter 发送 / Shift+Enter 换行（浏览器默认插入 <br>，序列化为 \n）
   */
  const handleInputKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (handleMenuKey(e)) return
    if (e.key === 'Backspace' && !e.nativeEvent.isComposing && atCaretStart && pinnedAgent) {
      e.preventDefault()
      lastRemovedAgentRef.current = pinnedAgent
      setPinnedAgent(null)
      return
    }
    // Ctrl+Z / Cmd+Z：浏览器先执行原生撤销（放行默认行为），无法预判是否消耗——
    // 故延迟到下一帧检查：内容若与撤销前一致（= 没有可撤销的文本编辑）则按序回退：
    // ① 有已摘除的 agent 标签 → 恢复标签；② 有刚「取消约束」的模板 → 还原为标签。
    // 文本编辑存在时（内容变了）标签不抢撤销栈（撤销栈交给浏览器管理文本）
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z') && !e.nativeEvent.isComposing) {
      const el = inputRef.current
      const before = el ? serializeTpl(el) : ''
      const removed = lastRemovedAgentRef.current
      requestAnimationFrame(() => {
        if (!el) return
        const now = serializeTpl(el)
        if (now !== before) return // 浏览器撤销了文本编辑，不抢栈
        // ① 恢复最近摘除的 agent 标签
        if (removed && !useAIStore.getState().activeAgentId) {
          lastRemovedAgentRef.current = null
          setPinnedAgent(removed)
          return
        }
        // ② 还原最近「取消约束」的模板（展开的纯文本 → {{tpl:id}} 标签），
        //    纯文本→标记的替换同样程序化回写（不进浏览器 undo 栈，手动配对）
        const unlinked = lastUnlinkedTplRef.current
        if (unlinked) {
          lastUnlinkedTplRef.current = null
          const idx = el.textContent?.indexOf(unlinked.text) ?? -1
          if (idx >= 0 && el.firstChild) {
            // 遍历文本节点定位展开文本（可能跨节点，用整体替换法：序列化回标记）
            const cur = serializeTpl(el)
            const restored = cur.replace(unlinked.text, `{{tpl:${unlinked.id}}}`)
            if (restored !== cur) setInput(restored)
          }
        }
      })
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      doSend()
    }
  }

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center p-3">
      {/* 对话坞（demo v9 + 反馈#3 修正）：
          展开态 = 圆角浮卡（把手 + 消息区 + Agent 排 + 输入行 + 底部 Token 行）
          收起态 = 仅输入框一行（无外层卡片框、无把手/消息/Agent/Token）——输入条自带描边 */}
      <div
        data-state={collapsed ? 'collapsed' : 'open'}
        className="pointer-events-auto flex w-full max-w-3xl flex-col rounded-[14px] border border-zy-border-soft bg-zy-bg-soft/95 backdrop-blur transition-colors data-[state=collapsed]:rounded-xl data-[state=collapsed]:border-transparent data-[state=collapsed]:bg-transparent data-[state=collapsed]:backdrop-blur-0"
      >
        {/* 把手（demo .comp-handle）：上拉展开 / 下拉收起（拖拽 + 点击切换）。收起态不占位 */}
        <div
          ref={handleRef}
          onPointerDown={onHandlePointerDown}
          title="上拉展开 · 下拉收起"
          data-state={collapsed ? 'closed' : 'open'}
          className="mx-auto flex h-[18px] w-11 shrink-0 cursor-grab items-center justify-center data-[state=closed]:pointer-events-none data-[state=closed]:hidden"
          role="separator"
          aria-orientation="horizontal"
          aria-label="对话面板把手"
        >
          <span className="h-1 w-9 rounded-full bg-zy-text-dim/40" />
        </div>
        {/* P5 修复：消息面板出现/收起加过渡（原 showPanel 切换瞬时弹跳）。
            网格行高动画（grid-template-rows 0fr↔1fr + opacity）：无需预估内容高度，
            子项 overflow-hidden 即可平滑展开。常驻挂载 + data-state 切换（卸载式
            条件渲染会跳过过渡动画）。collapsed（把手收起）同样走动画收起 */}
        <div
          data-state={showPanel && !collapsed ? 'open' : 'closed'}
          className="relative grid w-full grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-zy data-[state=closed]:grid-rows-[0fr] data-[state=closed]:opacity-0"
        >
          <div className="relative min-h-0 overflow-hidden">
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              className="relative max-h-[300px] w-full space-y-2.5 overflow-y-auto overscroll-contain px-3.5 py-2 data-[state=closed]:px-0"
              data-state={showPanel && !collapsed ? 'open' : 'closed'}
            >
              {/* P0-3 尾部优先加载：顶部"加载更早"入口（贴顶自动触发外的显式兜底） */}
              {olderMessagesCursor && (
                <button
                  onClick={() => void loadOlderMessages()}
                  className="mx-auto block rounded px-2 py-0.5 text-[10px] text-zy-text-dim transition-colors hover:bg-zy-bg-hover hover:text-zy-text"
                >
                  ↑ 加载更早消息
                </button>
              )}
              {visible.map((m) => (
                <div key={m.id} data-dock-msg={m.id}>
                  <DockMessage message={m} />
                </div>
              ))}
              {pendingCommandApproval && (
                <CommandApprovalCard
                  command={pendingCommandApproval.command}
                  kind={pendingCommandApproval.kind}
                  onApprove={() => pendingCommandApproval.resolve(true)}
                  onReject={() => pendingCommandApproval.resolve(false)}
                />
              )}
              <UserChoiceCard />
            </div>
            {/* 锚定导航条 v5：细条在气泡内左缘 + 悬停列表（语义/形态见组件注释） */}
            <DockRollbackRail messages={visible} scrollRef={scrollRef} />
          </div>
        </div>
        {/* Agent 头像排（demo v9 .agent-row 1:1）：消息区下方、输入框上方一行。
            原 AgentDock 画布右上悬浮已移除（反馈#4：agent 并入对话框）；
            沿用 AgentDock 组件（点击激活 @agent / 右键编辑 / + 新建原交互） */}
        <div data-state={collapsed ? 'closed' : 'open'} className="flex w-full items-center gap-1 px-3.5 pb-1 data-[state=closed]:hidden">
          <AgentDock inline />
        </div>
        {/* 引用 chips：@ 选中后显示待发送引用（可移除） */}
        {references.length > 0 && !collapsed && (
          <div className="flex w-full flex-wrap items-center gap-1.5 px-1">
            {references.map((ref) => {
              const cand = refCandidates.find((c) => c.path === ref)
              return (
                <Tooltip
                  key={ref}
                  label={`${ref} · 发送时注入上下文`}
                >
                  <span
                    className="flex items-center gap-1 rounded-pill border border-zy-accent/40 bg-zy-accent/10 px-2 py-0.5 text-[11px] text-zy-accent"
                  >
                    @{cand?.title ?? ref}
                    <Tooltip label="移除引用">
                      <button
                        onClick={() => setReferences((refs) => refs.filter((r) => r !== ref))}
                        className="flex h-3 w-3 items-center justify-center rounded-full transition-colors hover:bg-zy-accent/20"
                        aria-label="移除引用"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </Tooltip>
                  </span>
                </Tooltip>
              )
            })}
          </div>
        )}
        {/* Agent @标签已移除（P5 反馈#1）：选中态只由 AgentDock 头像排表达——
            头像 ring 高亮 + 角标勾；发送仍自动带 "@名字 " 前缀（pinnedAgent 逻辑不变）。
            模板推荐链（agent.default_template_ids）也随标签一并移除，走 # 菜单入口 */}
        {/* 输入区（demo v9 .comp-input / .comp-box + 反馈#3）：输入框一行（收起态唯一可见行，
            自带描边成独立胶囊）。审批策略在输入框内右端（原 Zhiyao Work 位置，发送键左侧） */}
        <div className="relative flex w-full flex-col px-3 pb-3 pt-1.5 data-[state=collapsed]:px-0 data-[state=collapsed]:pb-0 data-[state=collapsed]:pt-0" data-state={collapsed ? 'collapsed' : 'open'}>
          {/* @ 引用 / # 模板菜单（输入条上方浮层）。选中/悬停中性底色+左缘指示条
              （2026-10 去紫：accent 底色改 bg-zy-bg-soft，与设置侧栏同范式） */}
          {menuMode && menuItems.length > 0 && (
            <div className="absolute bottom-full left-3 right-3 z-40 mb-1.5 max-h-[280px] overflow-y-auto overscroll-contain rounded-xl border border-zy-border bg-zy-bg-elev/95 backdrop-blur">
              {atMenuMode === 'agent' && menuMode === 'at'
                ? agentItems.map((a, i) => (
                    <button
                      key={a.id}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickAgent(a)}
                      onMouseEnter={() => setMenuIdx(i)}
                      className={`relative flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${
                        i === menuIdx ? 'bg-zy-bg-soft text-zy-text' : 'text-zy-text-soft hover:bg-zy-bg-soft/60'
                      }`}
                    >
                      {i === menuIdx && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-zy-text-dim" />}
                      {/* 小号头像（h-7：菜单行内尺寸） */}
                      <AvatarView agent={a} className="!h-7 !w-7 !text-xs" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="shrink-0 text-xs font-medium text-zy-text">{a.name}</span>
                          {a.job_title && (
                            <span className="shrink-0 rounded bg-zy-accent/15 px-1 py-px text-[10px] text-zy-accent">{a.job_title}</span>
                          )}
                        </span>
                        {a.description && (
                          <span className="mt-0.5 block truncate text-[10px] text-zy-text-dim">{a.description}</span>
                        )}
                      </span>
                      <span className="shrink-0 text-[10px] text-zy-text-dim">@ 选择</span>
                    </button>
                  ))
                : menuMode === 'tpl'
                ? tplItems.map((t, i) => (
                    <button
                      key={t.id}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickTemplate(t)}
                      onMouseEnter={() => setMenuIdx(i)}
                      className={`relative flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${
                        i === menuIdx ? 'bg-zy-bg-soft text-zy-text' : 'text-zy-text-soft hover:bg-zy-bg-soft/60'
                      }`}
                    >
                      {i === menuIdx && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-zy-text-dim" />}
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-zy-border bg-zy-bg-soft text-xs text-zy-accent">
                        #
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="shrink-0 text-xs font-medium text-zy-text">{t.name}</span>
                          {t.category && (
                            <span className="shrink-0 rounded bg-zy-cyan/15 px-1 py-px text-[10px] text-zy-cyan">{t.category}</span>
                          )}
                        </span>
                        {t.description && (
                          <span className="mt-0.5 block truncate text-[10px] text-zy-text-dim">{t.description}</span>
                        )}
                      </span>
                      <span className="shrink-0 text-[10px] text-zy-text-dim"># 插入</span>
                    </button>
                  ))
                : menuMode === 'at' && atItems.map((c, i) => (
                    <button
                      key={c.path}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickReference(c)}
                      onMouseEnter={() => setMenuIdx(i)}
                      className={`relative flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                        i === menuIdx ? 'bg-zy-bg-soft text-zy-text' : 'text-zy-text-soft hover:bg-zy-bg-soft/60'
                      }`}
                    >
                      {i === menuIdx && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-zy-text-dim" />}
                      <span className="min-w-0 flex-1 truncate">
                        {c.title}
                        <span className="ml-1.5 text-[10px] text-zy-text-dim">{c.path}</span>
                      </span>
                      <span
                        className={`shrink-0 rounded px-1 py-px text-[10px] ${
                          c.where === 'board' ? 'bg-zy-accent/15 text-zy-accent' : 'bg-zy-bg-soft text-zy-text-dim'
                        }`}
                      >
                        {c.where === 'board' ? '画板中' : '已关闭'}
                      </span>
                    </button>
                  ))}
            </div>
          )}
          <div
            className={`flex min-h-11 items-center gap-2 rounded-xl border bg-zy-bg-elev/70 px-2 py-1.5 pl-3 transition-colors ${
              focused ? 'border-zy-accent/60' : 'border-zy-border focus-within:border-zy-accent/60'
            }`}
          >
            {/* 历史入口（demo .zc-histbtn 对标：27px 圆钮/15px 气泡图标，居左端）：
                新会话 / 切换历史对话，弹窗复用 AIPanel 的 ConversationHistoryDialog */}
            <Tooltip label="对话历史（新建会话 / 切换历史对话）">
              <button
                className="flex h-[27px] w-[27px] shrink-0 items-center justify-center rounded-full text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
                onClick={() => setShowHistory(true)}
                aria-label="对话历史"
              >
                <MessageSquareText className="h-[15px] w-[15px]" />
              </button>
            </Tooltip>
            {/* AI 修改徽标（旧版安全模型入口）：create_file 覆盖不再拒绝，安全兜底前移到这里——
                有未审变更时亮紫徽标，点开变更面板可逐文件 diff、全部接受、一键撤销还原 */}
            {fileChangesCount > 0 && (
              <Tooltip label={`AI 修改了 ${fileChangesCount} 个文件——点击查看 diff / 接受 / 撤销`}>
                <button
                  className="flex h-[27px] shrink-0 items-center gap-1 rounded-full bg-zy-accent/12 px-2 text-[11px] font-medium text-zy-accent transition-colors hover:bg-zy-accent/20"
                  onClick={() => setShowChanges(true)}
                  aria-label="AI 文件变更"
                >
                  <FileDiff className="h-[14px] w-[14px]" />
                  {fileChangesCount}
                </button>
              </Tooltip>
            )}
            {/* 输入区 v3（contentEditable）：textarea 无法内联彩色标签（v2 overlay 镜像
                在换行/缩进时错位——反馈#1）。改为 contentEditable：模板标记渲染为
                不可分割的青色标签 span（contenteditable=false），光标/退格原生行为：
                Backspace 贴标签右侧时整段删除。IME 中文输入安全（非受控：DOM 由浏览器
                维护，React 仅读值不回写）。 */}
            <div className="relative min-w-0 flex-1">
              <TemplateEditable
                inputRef={inputRef}
                value={input}
                onChange={handleInputChange}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={handleInputKey}
                onUnlinkTpl={(id, text) => { lastUnlinkedTplRef.current = { id, text } }}
              />
            </div>
            {/* 命令审批模式（手动/自动/全部自动）：原 Zhiyao Work 位置——输入框内、发送键左侧
                （反馈#3：收起态也保留，审批策略始终可切换） */}
            <ApprovalModeSelector />
            {isStreaming ? (
              <Tooltip label="停止生成">
                <button
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-zy-bg-soft text-zy-text-dim transition-colors hover:bg-zy-danger hover:text-white"
                  onClick={stop}
                  aria-label="停止生成"
                >
                  <Square className="h-3 w-3" fill="currentColor" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip label="发送">
                <button
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] transition-colors ${
                    canSend ? 'bg-zy-accent text-white hover:opacity-90' : 'bg-zy-bg-soft text-zy-text-dim'
                  }`}
                  onClick={doSend}
                  disabled={!canSend}
                  aria-label="发送"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            )}
          </div>
          {/* 底部行（demo v9 .comp-foot）：Token 用量（点击弹出上下文列表，与侧栏上下文
              视图同源）。收起态隐藏（反馈#3：收起只留输入框一行，无上下文图标） */}
          <div
            data-state={collapsed ? 'closed' : 'open'}
            className="mt-1.5 flex items-center gap-2 data-[state=closed]:hidden"
          >
            <ContextPopover />
          </div>
        </div>
      </div>
      {showHistory && <ConversationHistoryDialog onClose={() => setShowHistory(false)} />}
      {/* 变更面板浮层（旧版 EditorArea/ChangesPanel+DiffView 复用；画板模式此前无入口）。
          左右分栏（2026-10-30 重设计）：点选文件 → 左侧列表收窄 + 右侧展开单文件 DiffView；
          右侧 X（setDiffViewPath(null)）收折 → 左侧恢复整宽。两栏独立滚动。
          pointer-events-auto 必须显式——ChatDock 外层是事件黑洞容器（ConversationHistoryDialog 同款教训） */}
      {showChanges && (
        <div
          className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={() => { setShowChanges(false); if (diffViewPath) setDiffViewPath(null) }}
        >
          <div
            className={`flex h-[72vh] max-w-[94vw] overflow-hidden rounded-xl border border-zy-border bg-zy-bg-soft shadow-overlay transition-[width] duration-200 ease-out ${
              diffViewPath ? 'w-[1140px]' : 'w-[720px]'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* 左：变更审阅列表（选中文件时收窄为侧栏） */}
            <div
              className={`flex min-w-0 flex-col overflow-hidden ${
                diffViewPath ? 'w-[400px] shrink-0 border-r border-zy-border' : 'w-full'
              }`}
            >
              <ChangesPanel onClose={() => { setShowChanges(false); if (diffViewPath) setDiffViewPath(null) }} />
            </div>
            {/* 右：单文件 diff 详情（收折 = DiffView 头部 X → diffViewPath 置 null） */}
            {diffViewPath && (
              <div className="flex min-w-0 flex-1 flex-col">
                <DiffView path={diffViewPath} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** M1 模板标签：用户消息内的 {{tpl:id}} 标记 → 青色名称标签（悬停预览模板全文）。
 *  气泡仍为白字紫底，标签以半透明白胶囊呈现内联效果；未找到模板显示删除态 */
function TemplateTaggedText({ content }: { content: string }) {
  if (!content.includes('{{tpl:')) return <>{content}</>
  const templates = useAgentStore.getState().agentTemplates
  const parts = content.split(/(\{\{tpl:\d+\}\})/g)
  return (
    <>
      {parts.map((p, i) => {
        const m = /^\{\{tpl:(\d+)\}\}$/.exec(p)
        if (!m) return <span key={i}>{p}</span>
        const t = templates.find((x) => x.id === Number(m[1]))
        return (
          <Tooltip
            key={i}
            label={t ? `${t.prompt ?? ''}${t.usage_hint ? `\n\n（用法：${t.usage_hint}）` : ''}` : `模板 #${m[1]}（未找到，可能已删除）`}
            multiline
          >
            <span className="mx-0.5 inline-flex items-center rounded-full bg-white/20 px-1.5 py-px align-baseline">
              #{t?.name ?? `模板${m[1]}`}
            </span>
          </Tooltip>
        )
      })}
    </>
  )
}

/**
 * M1 模板标签（v3 contentEditable）：输入框内 {{tpl:id}} 渲染为不可分割的青色标签。
 *
 * 非受控策略：DOM 由浏览器维护（IME/退格/撤销全原生），React 仅在 onInput 序列化读取
 * （标签 span → {{tpl:id}} 标记）；setInput 程序化变更（# 菜单插入/引用回填）时由
 * effect 同步重渲染 DOM（跳过 composition 期间，防 IME 断字）。
 * 标签 span：contenteditable=false + data-tpl=id——退格贴其右侧时浏览器整段删除，
 * 光标无法进入标签内部（微信/Slack Web 同款做法）。
 */
function TemplateEditable({
  inputRef,
  value,
  onChange,
  onFocus,
  onBlur,
  onKeyDown,
  onUnlinkTpl,
}: {
  inputRef: React.RefObject<HTMLDivElement | null>
  value: string
  onChange: (v: string) => void
  onFocus: () => void
  onBlur: () => void
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
  /** 取消标签约束回调：记录 (模板id, 展开的全文) 供 Ctrl+Z 撤回还原为标签 */
  onUnlinkTpl: (id: number, text: string) => void
}) {
  const composingRef = useRef(false)
  const templates = useAgentStore((s) => s.agentTemplates)

  // 程序化 value 变更 → 重建 DOM（仅当与当前 DOM 序列化结果不同时，避免打断输入）
  useEffect(() => {
    const el = inputRef.current
    if (!el || composingRef.current) return
    if (serializeTpl(el) === value) return
    renderTpl(el, value, templates)
    // 光标置于末尾（程序化变更后的默认落点）
    placeCaretEnd(el)
  }, [value, templates, inputRef])

  // v5 悬停气泡（反馈#1）：hover 模板标签 → 标签上方弹气泡（模板全文 + 用法 +
  // 「取消标签约束」按钮），气泡底部下箭头指向标签。点击按钮才把标签替换为纯文本
  // （expandTemplateTags 同款格式，取消后输入框内容=实际发送内容）；
  // 仅悬停不点则标签保持不变。
  const [hoverTpl, setHoverTpl] = useState<{ id: number; top: number; left: number; arrowLeft: number } | null>(null)
  const closeTimerRef = useRef(0)
  const handleTplHover = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-tpl]')
    if (!target || !inputRef.current?.contains(target)) return
    const t = templates.find((x) => x.id === Number(target.dataset.tpl))
    if (!t) return
    window.clearTimeout(closeTimerRef.current)
    const rect = target.getBoundingClientRect()
    // 气泡宽 320，始终在标签上方（top = 标签顶 - 8）；防右溢出钳制
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 336))
    // 箭头水平位置：对准标签中心，相对气泡左边缘；钳制在气泡内 [14, 306]
    const labelCenter = rect.left + rect.width / 2
    const arrowLeft = Math.max(14, Math.min(labelCenter - left, 306))
    const top = rect.top - 8
    setHoverTpl((cur) => (cur?.id === t.id ? cur : { id: t.id, top, left, arrowLeft }))
  }
  const handleTplHoverOut = (e: React.MouseEvent<HTMLDivElement>) => {
    // 移入气泡不关（relatedTarget 命中气泡容器）
    const related = e.relatedTarget as HTMLElement | null
    if (related?.closest?.('[data-tpl-popover]')) return
    // 延迟关闭：给鼠标从标签移到气泡的间隙留时间（进入气泡会 clearTimeout）
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = window.setTimeout(() => setHoverTpl(null), 150)
  }
  useEffect(() => () => window.clearTimeout(closeTimerRef.current), [])

  /** 取消标签约束：标签 span → 纯文本（expandTemplateTags 同款格式，与发送内容一致）。
   *  程序化 DOM 替换不进浏览器 undo 栈——通过 onUnlinkTpl 上报，主组件记入
   *  lastUnlinkedTplRef 供 Ctrl+Z 撤回（还原为 {{tpl:id}} 标签） */
  const cancelTplConstraint = (id: number) => {
    const el = inputRef.current
    if (!el) return
    const span = el.querySelector<HTMLElement>(`[data-tpl="${id}"]`)
    if (!span) return
    const text = expandTemplateTags(`{{tpl:${id}}}`, templates)
    span.replaceWith(document.createTextNode(text))
    // 同步 state（此时 {{tpl:id}} 标记已被全文取代，发送即原文）
    onChange(serializeTpl(el))
    onUnlinkTpl(id, text)
    setHoverTpl(null)
    el.focus()
  }

  // 悬停中的模板详情（气泡数据源）
  const hoverTplItem = hoverTpl ? templates.find((x) => x.id === hoverTpl.id) : null

  return (
    <>
    <div
      ref={inputRef}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label="AI 对话输入"
      data-placeholder="描述你的想法；@ 智能体/引用文件，# 插入模板…"
      title="Enter 发送，Shift+Enter 换行；Backspace 整段删模板标签"
      className="input-tpl-editable max-h-[120px] min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words px-1 py-[10px] text-sm leading-5 text-zy-text caret-zy-accent focus:outline-none empty:before:text-zy-text-dim empty:before:content-[attr(data-placeholder)]"
      onInput={() => onChange(serializeTpl(inputRef.current))}
      onMouseOver={handleTplHover}
      onMouseOut={handleTplHoverOut}
      onCompositionStart={() => { composingRef.current = true }}
      onCompositionEnd={() => {
        composingRef.current = false
        onChange(serializeTpl(inputRef.current))
      }}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onCopy={(e) => {
        // 模板标签复制保留标记：选区含标签时，剪贴板写 {{tpl:id}} 标记版而非
        // 可见文本 "#名字"——粘回输入框可重渲染为标签。纯文本选区走浏览器默认
        const text = serializeSelectionTpl(inputRef.current!, window.getSelection()!)
        if (text.includes('{{tpl:')) {
          e.clipboardData.setData('text/plain', text)
          e.preventDefault()
        }
      }}
      onCut={(e) => {
        const text = serializeSelectionTpl(inputRef.current!, window.getSelection()!)
        if (text.includes('{{tpl:')) {
          e.clipboardData.setData('text/plain', text)
          e.preventDefault()
          // 剪切 = 复制 + 删除：删除走 execCommand 保持浏览器 undo 栈完整
          document.execCommand('delete')
        }
      }}
      onPaste={(e) => {
        // 纯文本粘贴（防富文本/HTML 结构注入——剪贴板内容先经 renderTpl 构建为
        // DOM 文本节点再取 innerHTML，其中的标签字符已被转义，不会被解析执行）
        e.preventDefault()
        const text = e.clipboardData.getData('text/plain')
        if (/\{\{tpl:\d+\}\}/.test(text)) {
          // 含模板标记：渲染为「文本节点 + 标签 span」的 HTML 片段插入光标处。
          // 必须用 execCommand('insertHTML') 而非 Range.insertNode，两个原因：
          // ① undo 栈：execCommand 进浏览器 undo 栈（含标签粘贴后 Ctrl+Z 可撤回）；
          //    Range API 程序化插入不进栈——此前含标签粘贴后 Ctrl+Z 无反应的根因
          // ② 插入顺序：insertNode 恒插在 range 起点之前，循环逐节点插入结果
          //    整段反序（粘贴后语句顺序颠倒的根因）；insertHTML 整体按序插入
          const holder = document.createElement('div')
          renderTpl(holder, text, templates)
          const inserted = document.execCommand('insertHTML', false, holder.innerHTML)
          if (!inserted) {
            // 兜底（Chromium 均支持 insertHTML，理论不触发）：DocumentFragment
            // 单次插入保序 + 手动同步 state（fragment 插入不触发 input 事件）
            const sel = window.getSelection()
            if (sel && sel.rangeCount && inputRef.current) {
              const range = sel.getRangeAt(0)
              range.deleteContents()
              const frag = document.createDocumentFragment()
              for (const n of Array.from(holder.childNodes)) frag.appendChild(n)
              const last = frag.lastChild
              range.insertNode(frag)
              if (last) {
                const after = document.createRange()
                after.setStartAfter(last)
                after.collapse(true)
                sel.removeAllRanges()
                sel.addRange(after)
              }
              onChange(serializeTpl(inputRef.current))
            }
          }
          // 成功路径：execCommand 同步触发 input 事件 → onInput → onChange
        } else {
          document.execCommand('insertText', false, text)
        }
      }}
    />
    {/* 悬停气泡：模板全文 + 用法 + 「取消标签约束」。createPortal 挂 body——
        祖先输入条有 backdrop-blur（backdrop-filter 会为 fixed 后代创建包含块，
        不走 Portal 的 fixed 视口坐标会被输入条坐标系劫持渲染到屏幕外）。
        translateY(-100%) 让气泡底边贴 top（标签上方 8px），底部下箭头指向标签 */}
    {hoverTpl && hoverTplItem && createPortal(
      <div
        data-tpl-popover
        className="fixed z-50 w-80 rounded-xl border border-zy-border bg-zy-bg-elev/95 p-3 shadow-overlay backdrop-blur"
        style={{ left: hoverTpl.left, top: hoverTpl.top, transform: 'translateY(-100%)' }}
        onMouseEnter={() => window.clearTimeout(closeTimerRef.current)}
        onMouseLeave={() => setHoverTpl(null)}
      >
        <div className="mb-1.5 flex items-center gap-1.5">
          <span className="text-[11px] font-medium text-zy-cyan">#{hoverTplItem.name}</span>
          {hoverTplItem.category && (
            <span className="rounded bg-zy-cyan/15 px-1 py-px text-[10px] text-zy-cyan">{hoverTplItem.category}</span>
          )}
        </div>
        <pre className="thin-scrollbar max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded bg-zy-bg-soft/60 px-2 py-1.5 font-sans text-[11px] leading-4 text-zy-text-soft">
          {hoverTplItem.prompt}
        </pre>
        {hoverTplItem.usage_hint && (
          <p className="mt-1.5 text-[10px] leading-4 text-zy-text-dim">（用法：{hoverTplItem.usage_hint}）</p>
        )}
        <button
          onClick={() => cancelTplConstraint(hoverTplItem.id)}
          className="mt-2 flex h-6 w-full items-center justify-center gap-1 rounded-md border border-zy-cyan/40 bg-zy-cyan/10 text-[11px] text-zy-cyan transition-colors hover:bg-zy-cyan/20"
        >
          取消标签约束（展开为纯文本）
        </button>
        {/* 下箭头：CSS 三角，指向模板标签（top=标签上方 8px，箭头补 8px 缝隙）。
            双层三角叠出描边：底层边框色、面层气泡背景色——均用主题 CSS 变量
            （日间/夜间自动跟随，与气泡边框/底色完全一致） */}
        <span
          className="absolute block h-0 w-0"
          style={{
            left: hoverTpl.arrowLeft,
            bottom: -8,
            borderLeft: '8px solid transparent',
            borderRight: '8px solid transparent',
            borderTop: '8px solid rgb(var(--zy-border) / 1)',
          }}
        />
        <span
          className="absolute block h-0 w-0"
          style={{
            left: hoverTpl.arrowLeft + 1,
            bottom: -6.5,
            borderLeft: '7px solid transparent',
            borderRight: '7px solid transparent',
            borderTop: '7px solid rgb(var(--zy-bg-elev) / 0.97)',
          }}
        />
      </div>,
      document.body,
    )}
    </>
  )
}

/** DOM → 标记文本：标签 span 转 {{tpl:id}}，文本节点原样。
 *  换行兼容（v6 修复）：contentEditable 内按 Enter，浏览器插入的是块级
 *  <div>/<p> 而非 \n 文本节点——textContent 拼接不产生换行，旧版只遍历顶层
 *  子节点导致多行消息序列化后挤成一行（气泡与发送给 LLM 的内容换行全丢）。
 *  此处递归遍历：块级边界补 \n（首子节点不补）、<br> 转 \n，
 *  renderTpl 建的 \n 文本节点原样保留——两种形态往返一致 */
function serializeTpl(root: HTMLElement | null): string {
  if (!root) return ''
  const walk = (node: globalThis.Node, isFirstChild: boolean): string => {
    // 模板标签 span → 标记（不可分割原子）
    if (node instanceof HTMLElement && node.dataset.tpl) {
      return `{{tpl:${node.dataset.tpl}}}`
    }
    // <br> = 显式换行
    if (node instanceof HTMLBRElement) return '\n'
    // 块级元素（Enter 产生的 div/p）→ 边界补换行 + 递归子节点
    if (node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P')) {
      const inner = Array.from(node.childNodes)
        .map((c, i) => walk(c, i === 0)).join('')
      return (isFirstChild ? '' : '\n') + inner
    }
    // 文本节点原样
    if (node.nodeType === globalThis.Node.TEXT_NODE) return node.textContent ?? ''
    // 其他内联元素（b/i/span 混入等）→ 递归子节点（块级子元素自行补行）
    if (node instanceof HTMLElement) {
      return Array.from(node.childNodes).map((c, i) => walk(c, i === 0)).join('')
    }
    return node.textContent ?? ''
  }
  return Array.from(root.childNodes).map((c, i) => walk(c, i === 0)).join('')
}

/** 选区 → 标记文本（复制/剪切拦截用）：克隆选区 DOM 片段到临时容器再走 serializeTpl，
 *  标签 span 序列化为 {{tpl:id}} 而非可见文本 "#名字"——模板引用关系随剪贴板保留，
 *  粘回本输入框可重新渲染为标签。纯文本选区返回结果不含标记，调用方据此跳过拦截 */
function serializeSelectionTpl(root: HTMLElement, sel: Selection): string {
  if (!sel.rangeCount) return ''
  const frag = sel.getRangeAt(0).cloneContents()
  const holder = document.createElement('div')
  holder.appendChild(frag)
  return serializeTpl(holder)
}

/** 标记文本 → DOM：{{tpl:id}} 转标签 span（未找到模板也渲染，悬停提示已删除） */
function renderTpl(el: HTMLElement, text: string, templates: AgentTemplateItem[]) {
  el.textContent = ''
  const parts = text.split(/(\{\{tpl:\d+\}\})/g)
  for (const p of parts) {
    const m = /^\{\{tpl:(\d+)\}\}$/.exec(p)
    if (m) {
      const t = templates.find((x) => x.id === Number(m[1]))
      const span = document.createElement('span')
      span.contentEditable = 'false'
      span.dataset.tpl = m[1]
      // v4：去背景去边框，青色纯文本 + 点状下划线；v5 悬停详情走自定义气泡（title 移除）
      span.className =
        'mx-0.5 inline-flex max-w-48 items-center overflow-hidden rounded align-baseline text-[11px] leading-4 text-zy-cyan underline decoration-zy-cyan/40 decoration-dotted underline-offset-2'
      span.textContent = `#${t?.name ?? `模板${m[1]}`}`
      el.appendChild(span)
    } else if (p) {
      el.appendChild(document.createTextNode(p))
    }
  }
}

/** 光标移到内容末尾（程序化重建 DOM 后） */
function placeCaretEnd(el: HTMLElement) {
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  sel.removeAllRanges()
  sel.addRange(range)
}

/** 锚定导航条 v5（用户反馈逐条落实）
 *  ① 条只是演示性指示，真正交互靠悬停列表——条内只放 3 个锚点刻度（多则噪）
 *  ② 纯悬停控制：悬停条/列表显示，移开两者即消失（点击不锁定、无常驻）
 *  ③ 列表只显示**用户消息**（定位到"我问过什么"比定位 AI 回复更符合直觉）
 *  ④ 无标题栏；无"我："前缀；无序号——单行截断纯文本
 *  ⑤ 全中性配色（去紫）：条 text-dim，列表 zy-bg-soft 中性底，hover 中性深
 *  ⑥ 列表从条左侧覆盖弹出、左对齐条（left:0，条被列表盖住，腾出面板内空间）
 *  ⑦ 点击列表项 scrollIntoView 锚定（纯前端导航，不动任何消息数据） */
function DockRollbackRail({
  messages,
  scrollRef,
}: {
  messages: ChatMessage[]
  scrollRef: React.RefObject<HTMLDivElement | null>
}) {
  const [open, setOpen] = useState(false)
  const railRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const timerRef = useRef<number | null>(null)
  // 只取用户消息（真实对话消息，跳过工具结果）
  const userMsgs = useMemo(
    () => messages.filter((m) => m.role === 'user' && !m.isToolResult && m.content?.trim()),
    [messages],
  )

  // 打开时滚到底（最新在底）
  useEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
  }, [open])

  /** 纯悬停控制：进 = 立即开（留 120ms 容差防手抖穿越）；出 = 延迟关
   *  （移到条↔列表之间的缝隙也不误关——两者相距仅 4px，延迟 200ms 足够穿越） */
  const enter = () => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
    setOpen(true)
  }
  const leave = () => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setOpen(false), 200)
  }
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
  }, [])

  const anchorTo = (msgId: string) => {
    scrollRef.current?.querySelector(`[data-dock-msg="${msgId}"]`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    })
    setOpen(false)
  }

  if (userMsgs.length < 2) return null
  return (
    <div ref={railRef} className="pointer-events-none absolute inset-0 z-20">
      {/* 细条：面板内部左缘、短高居中、3 个演示性锚点，中性色 */}
      <div
        onMouseEnter={enter}
        onMouseLeave={leave}
        className="pointer-events-auto absolute left-0.5 top-1/2 flex h-9 w-1.5 -translate-y-1/2 flex-col items-center justify-center gap-1 rounded-full bg-zy-text-dim/20 transition-colors hover:bg-zy-text-dim/45"
      >
        <span className="h-[3px] w-[3px] rounded-full bg-zy-text-dim" />
        <span className="h-[3px] w-[3px] rounded-full bg-zy-text-dim/60" />
        <span className="h-[3px] w-[3px] rounded-full bg-zy-text-dim" />
        {/* 悬停热区放大：3px 条太窄，两侧垫透明热区 */}
        <span className="absolute inset-y-0 -left-[9px] -right-[9px]" />
      </div>
      {/* 悬停列表：从条左缘覆盖弹出（左对齐条、盖住条），无标题/无前缀/无序号，
          纯文本单行截断，中性底色，点击锚定后即关 */}
      {open && (
        <div
          onMouseEnter={enter}
          onMouseLeave={leave}
          className="pointer-events-auto absolute left-0 top-1/2 z-30 flex max-h-[240px] w-[200px] -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-zy-border bg-zy-bg-soft py-1 shadow-overlay"
        >
          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
            {userMsgs.map((m) => {
              const preview = (m.content ?? '').replace(/\s+/g, ' ').slice(0, 40)
              return (
                <button
                  key={m.id}
                  onClick={() => anchorTo(m.id)}
                  className="block w-full truncate px-2.5 py-1 text-left text-[11px] leading-5 text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
                >
                  {preview}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

/** 用户消息气泡（2026-10 UI 项 2）：超长默认折叠 + 展开后限高内滚动
 *  交互对标（ChatGPT teardown 2026-06 / AYDesign 渐进披露模式）：
 *  - 收起态 max-h-24（约 5 行）+ 底部渐隐遮罩 + 「展开 N 行」按钮——
 *    长粘贴（剧本章节/长文）不再霸屏，收起即概览
 *  - 展开态 max-h-[280px] + overflow-y-auto：在消息内部滚动，
 *    不把对话流顶飞（AskUserQuestion/长粘贴场景的行业标准形态）
 *  - 短消息（≤5 行）完全不受影响，与旧版渲染一致 */
function UserMessageBubble({ message, hoverTokens }: { message: ChatMessage; hoverTokens?: number }) {
  const [expanded, setExpanded] = useState(false)
  const lineCount = (message.content ?? '').split('\n').length
  const isLong = lineCount > 6 || (message.content ?? '').length > 500
  return (
    <div className="flex justify-end" title={hoverTokens != null ? `本条消息 ≈ ${fmtTokens(hoverTokens)} token` : undefined}>
      {/* 结构修正（反馈#3）：限高/overflow 容器只包正文——
          v1 把「展开」按钮放进了 overflow-hidden 容器内，长文本时按钮
          跟随正文流被裁掉（用户反馈"没有展开按钮"的根因）。
          外层气泡负责圆角/底色；按钮与渐隐遮罩挂在外层，永不被裁 */}
      <div className="relative max-w-[78%] rounded-[14px] rounded-br-[4px] bg-zy-accent px-[13px] py-[7px] text-xs leading-[18px] text-white selectable">
        <div
          className={`relative ${
            isLong && !expanded
              ? 'max-h-24 overflow-hidden'
              : isLong && expanded
                ? 'max-h-[280px] overflow-y-auto'
                : ''
          }`}
        >
          <div className="whitespace-pre-wrap break-words">
            <TemplateTaggedText content={message.content} />
          </div>
          {/* 收起态底部渐隐：rgba 白底紫调渐隐（bg-gradient 的 from-zy-accent
              是 rgb 变量色，gradient 合成异常——直接用紫变量色 rgba 兜底） */}
          {isLong && !expanded && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-9"
              style={{ background: 'linear-gradient(to top, rgb(var(--zy-accent)) 20%, rgb(var(--zy-accent) / 0) 100%)' }}
            />
          )}
        </div>
        {isLong && (
          <button
            onClick={() => setExpanded((v) => !v)}
            className={`relative z-10 mt-0.5 rounded px-1.5 py-px text-[10px] font-medium text-white/85 transition-colors hover:bg-white/10 hover:text-white ${
              expanded ? 'sticky bottom-0' : ''
            }`}
          >
            {expanded ? '收起 ▲' : `展开全部 ${lineCount} 行 ▼`}
          </button>
        )}
      </div>
    </div>
  )
}

/** 对话坞消息项：用户右对齐气泡（超长默认折叠）/ AI 紧凑 markdown + 工具步骤折叠。
 *  P3 逐消息 token（PRD §11.2）：hover 显示 estimateMessageTokens——
 *  本条消息进上下文时的实际占用（与消耗归因同口径） */
function DockMessage({ message }: { message: ChatMessage }) {
  // P3 hover token：按消息内容实时估算（toolSteps 已含在 tool 结果消息里，气泡只算正文）
  const hoverTokens = useMemo(
    () => estimateMessageTokens({ role: message.role, content: message.content }),
    [message.role, message.content],
  )
  if (message.role === 'user') {
    return <UserMessageBubble message={message} hoverTokens={hoverTokens} />
  }
  if (message.role !== 'assistant') return null

  const isStreaming = message.status === 'streaming'
  const hasContent = !!message.content.trim()
  const hasThinking = !!message.thinking?.trim() && !message.thinking.startsWith('模型 ID:')
  const hasToolSteps = !!message.toolSteps?.length
  if (!hasContent && !hasToolSteps && !isStreaming && !hasThinking) return null

  return (
    <div className="min-w-0 space-y-0.5" title={`本条消息 ≈ ${fmtTokens(hoverTokens)} token`}>
      {/* P1-4 消息树：‹k/n› 分支切换器（有兄弟分支时显示） */}
      {(message.siblingCount ?? 0) > 1 && <BranchSwitcher message={message} />}
      {hasThinking && <ThinkingBlock thinking={message.thinking!} />}
      {hasContent ? (
        // demo .zc-msg-a：浅灰底 + 软边框气泡，圆角 4 14 14 14（左上小角），400 12px/18px，左对齐
        <div className="max-w-[88%] rounded-[14px] rounded-tl-[4px] border border-zy-border-soft bg-zy-bg px-[13px] py-[9px] text-left text-xs leading-[18px] text-zy-text selectable">
          <MarkdownRenderer content={message.content} />
          {isStreaming && (
            <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-cursor-blink bg-zy-accent align-text-bottom" />
          )}
        </div>
      ) : isStreaming ? (
        <div className="flex items-center gap-1.5 py-0.5 text-xs text-zy-text-dim">
          <Loader2 className="h-3 w-3 animate-spin" />
          正在生成…
        </div>
      ) : null}
      {message.status === 'interrupted' && (
        <div className="text-xs text-zy-text-dim">（已停止）</div>
      )}
      {message.status === 'error' && (
        <div className="flex items-center gap-2 text-xs text-zy-danger">
          <span>（生成失败）</span>
          <button
            onClick={() => useAIStore.getState().regenerateMessage(message.id)}
            className="rounded border border-zy-danger/40 px-1.5 py-px text-[11px] text-zy-danger transition-colors hover:bg-zy-danger/10"
          >
            重试
          </button>
        </div>
      )}
      {hasToolSteps && (
        <ToolStepsBlock steps={message.toolSteps!} runningHint={message.runningCommandHint} />
      )}
    </div>
  )
}

/** 思考过程折叠块（默认收起，点击展开） */
function ThinkingBlock({ thinking }: { thinking: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="border-b border-zy-bg-soft pb-0.5">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 text-xs font-medium text-zy-text-dim transition-colors hover:text-zy-text-soft"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        思考过程
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap break-words rounded bg-zy-bg/40 px-2.5 py-1.5 text-xs italic leading-relaxed text-zy-text-dim selectable">
          {thinking}
        </div>
      )}
    </div>
  )
}
