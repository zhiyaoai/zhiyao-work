import { useEffect, useState } from 'react'
import {
  Plus, Trash2, Loader2, CheckCircle2, XCircle, Brain, Circle, CircleDot, FileText,
  Pin, PinOff, Pencil, RefreshCw, Eraser, Coins, Gauge, Globe, Square, RotateCw, History, SquareTerminal,
  Image as ImageIcon, Clapperboard, Music, Film,
} from 'lucide-react'
import { useAIStore } from '@/store/useAIStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAuthStore } from '@/store/useAuthStore'
import { useBoardStore } from '@/store/useBoardStore'
import { useSessionStore } from '@/store/useSessionStore'
import { useCommandOutputStore } from '@/store/useCommandOutputStore'
import { useAppStore } from '@/store/useAppStore'
import { useFlowGraphStore } from '@/store/useFlowGraphStore'
import type { ChatMessage } from '@/types'
import { canvasToast } from './toast'
import { API_BASE_URL } from '@/config/app'
import { Tooltip } from '@/components/Tooltip'

/** token 数值人性化（1200 → 1.2k） */
export function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`
}

/**
 * 当前上下文占用估算（chars/4，与 compactContext/buildLLMMessages 同口径）
 * - 只算 messages 的 content + thinking（系统前缀与记忆注入由服务端预算另行计入）
 * - 压缩（自动/手动）后 messages 变短 → 数字立即下降（PRD §5.5 清理历史可观察）
 */
export function estimateContextTokens(msgs: Pick<ChatMessage, 'content' | 'thinking'>[]): number {
  return Math.ceil(
    msgs.reduce((n, m) => n + (m.content?.length ?? 0) + (m.thinking?.length ?? 0), 0) / 4,
  )
}

/**
 * 任务侧栏视图（P1d 对齐 demo）：任务卡 + 待办三态
 * - 任务卡：标题 + 进度 N/M + 进度条（AI 通过 todo 工具自动维护）
 * - 待办三态：done 勾选划线 / running 呼吸点徽标 / pending 空圆
 */
export function TasksView() {
  const currentPlan = useAIStore((s) => s.currentPlan)
  const tasks = useAIStore((s) => s.tasks)
  const activeTaskId = useAIStore((s) => s.activeTaskId)

  const title = tasks.find((t) => t.id === activeTaskId)?.title ?? '当前任务'
  const doneCount = currentPlan.filter((p) => p.done || p.status === 'done' || p.status === 'skipped').length
  const pct = currentPlan.length > 0 ? Math.round((doneCount / currentPlan.length) * 100) : 0

  if (currentPlan.length === 0) {
    return (
      <div className="px-2 py-1.5">
        <p className="text-[11px] leading-relaxed text-zy-text-dim">
          暂无进行中的任务。在底部对话坞发起需求，AI 将自动拆解待办并在此展示进度。
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="rounded-md border border-zy-border-soft bg-zy-bg-elev/40 p-2.5">
        <Tooltip label={title}>
          <div className="truncate text-xs font-medium text-zy-text">{title}</div>
        </Tooltip>
        <div className="mt-1 text-[10px] text-zy-text-dim">
          进度 {doneCount}/{currentPlan.length} · 由 AI 自动创建
        </div>
        <div className="mt-1.5 h-1 overflow-hidden rounded bg-zy-bg-soft">
          <div className="h-full rounded bg-zy-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
      </div>

      {currentPlan.map((item) => {
        const status = item.status ?? (item.done ? 'done' : 'pending')
        const isDone = status === 'done'
        const isRunning = status === 'running'
        const isSkipped = status === 'skipped'
        const finished = isDone || isSkipped
        return (
          <div
            key={item.id}
            className={`flex items-start gap-1.5 rounded-md px-2 py-1.5 text-xs ${isRunning ? 'bg-zy-accent/10' : ''}`}
          >
            {isDone ? (
              <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-zy-green" />
            ) : isRunning ? (
              <CircleDot className="mt-px h-3.5 w-3.5 shrink-0 text-zy-accent" />
            ) : (
              <Circle className="mt-px h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
            )}
            <span className={`min-w-0 flex-1 leading-relaxed ${finished ? 'text-zy-text-dim line-through' : 'text-zy-text-soft'}`}>
              {item.text}
            </span>
            {isRunning && (
              <span className="mt-px flex shrink-0 items-center gap-1 rounded-pill bg-zy-accent/10 px-1.5 py-px text-[10px] font-medium text-zy-accent">
                <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
                生成中
              </span>
            )}
            {isSkipped && <span className="mt-px shrink-0 text-[10px] text-zy-text-dim">已跳过</span>}
          </div>
        )
      })}

      <p className="px-1 pt-0.5 text-[10px] leading-relaxed text-zy-text-dim">
        任务由 AI 通过 todo 工具自动维护，与画板节点双向关联
      </p>
    </div>
  )
}

/* ──────────────────────────────────────────────── */

/**
 * 工作流执行队列（2026-11-06，任务栏第三区——插在 AI 任务与运行会话之间：
 * 画板生成本质也是"正在跑的任务"）
 * - 数据 = useFlowGraphStore.lastRunIds（runGraph 开始写入，并集合并）join
 *   boardStore 节点实时状态（SSE 驱动刷新，不重复存状态）
 * - P0 终态生命周期（2026-11-06 二轮）：执行中全量展开（进度/层号/停止按钮）；
 *   全部结束后折叠为摘要卡——成功条目收进摘要，**失败条目保留展开**（失败是
 *   待处理债务），带「清除」（清空 lastRunIds）与「重跑失败」（对失败节点
 *   executeNode）操作；新执行开始自动重新展开
 * - P1 单点取消：运行中条目 hover 出停止按钮（cancelNode → 独立 signal 中断
 *   云端调用 → 节点标 error「已中止」→ 下游依赖自动跳过）
 * - 明确不做：队列重排（拓扑分层顺序由图结构决定）、持久化（运行时态刷新即失）、
 *   执行历史列表（最近一次即可）、排队任务移除（要跑什么由图决定——删节点/
 *   断线比"从队列剔除"更直觉，且未启动层的剔除需要引擎逐层消费改造，不值）
 */
export function WorkflowQueueView() {
  const lastRunIds = useFlowGraphStore((s) => s.lastRunIds)
  const executing = useFlowGraphStore((s) => s.executing)
  const clearLastRun = useFlowGraphStore((s) => s.clearLastRun)
  const cancelNode = useFlowGraphStore((s) => s.cancelNode)
  const executeNode = useFlowGraphStore((s) => s.executeNode)
  const nodes = useBoardStore((s) => s.nodes)
  const revealNode = useBoardStore((s) => s.revealNode)
  const [rerunning, setRerunning] = useState(false)
  /** 摘要卡手动展开态（执行中恒展开不受此控；清除/新执行后复位） */
  const [expanded, setExpanded] = useState(false)

  const queue = lastRunIds
    .map((id) => nodes.find((n) => n.id === id && n.type === 'wf'))
    .filter((n): n is NonNullable<typeof n> => !!n)
    .map((n) => {
      const d = n.data as Record<string, unknown>
      return {
        id: n.id,
        title: String(d.title ?? n.id),
        nodeType: String(d.nodeType ?? 'text'),
        status: String(d.status ?? 'idle'),
        progress: typeof d.progress === 'number' ? d.progress : undefined,
        layer: typeof d.layer === 'number' ? d.layer : undefined,
        errorMessage: typeof d.errorMessage === 'string' ? d.errorMessage : undefined,
      }
    })

  if (queue.length === 0) return null

  const okCount = queue.filter((q) => q.status === 'success').length
  const failCount = queue.filter((q) => q.status === 'error').length
  const running = queue.some((q) => q.status === 'running' || q.status === 'pending' || q.status === 'queued')
  const showList = executing || running || expanded || failCount > 0

  const typeIcon = (t: string) =>
    t === 'image' ? <ImageIcon className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
    : t === 'video' ? <Clapperboard className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
    : t === 'audio' ? <Music className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
    : t === 'stitch' ? <Film className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
    : <FileText className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />

  /** 重跑全部失败节点（逐个 executeNode——引擎自动带上游闭包，已成功的上游复用不重跑） */
  const handleRerunFailed = async () => {
    const failedIds = queue.filter((q) => q.status === 'error').map((q) => q.id)
    if (failedIds.length === 0) return
    setRerunning(true)
    try {
      // 串行触发（并发触发多个流会争用执行态；失败节点多为同层可并行，
      // 但 executeNode 内部 runGraph 各自独立，串行发起即可——引擎层内并行）
      for (const id of failedIds) {
        await executeNode(id)
      }
    } finally {
      setRerunning(false)
    }
  }

  return (
    <div className="rounded-md border border-zy-border-soft bg-zy-bg-elev/40 p-2">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-zy-text-dim">
        <Clapperboard className="h-3 w-3" />
        工作流执行
        {running && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zy-green" />}
        <span className="flex-1" />
        <span className="normal-case tabular-nums">
          {running || executing ? `${okCount + failCount}/${queue.length} 完成` : `上次：${okCount} 成功${failCount > 0 ? ` / ${failCount} 失败` : ''}`}
        </span>
        {/* 终态操作组：展开/收起 + 清除 */}
        {!running && !executing && (
          <>
            {okCount > 0 && (
              <Tooltip label={expanded ? '收起明细' : '展开全部明细'}>
                <button
                  onClick={() => setExpanded((v) => !v)}
                  className="flex h-4 w-4 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-text"
                  aria-label={expanded ? '收起明细' : '展开全部明细'}
                >
                  <RotateCw className={`h-2.5 w-2.5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
                </button>
              </Tooltip>
            )}
            <Tooltip label="清除执行记录">
              <button
                onClick={() => {
                  setExpanded(false)
                  clearLastRun()
                }}
                className="flex h-4 w-4 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-danger"
                aria-label="清除执行记录"
              >
                <Eraser className="h-2.5 w-2.5" />
              </button>
            </Tooltip>
          </>
        )}
      </div>

      {showList && (
        <div className="mt-1 flex max-h-56 flex-col gap-px overflow-y-auto thin-scrollbar">
          {queue.map((q) => {
            const isRunning = q.status === 'running'
            const isQueued = q.status === 'pending' || q.status === 'queued'
            const isError = q.status === 'error'
            const isDone = q.status === 'success'
            return (
              <Tooltip
                key={q.id}
                label={`${q.title} · 点击定位画板节点${q.errorMessage ? ` · ${q.errorMessage}` : ''}`}
                className="w-full"
              >
                <div className="group/q flex w-full items-center gap-1.5 rounded px-1 py-[3px] text-[11px] leading-none text-zy-text-soft transition-colors hover:bg-zy-bg-elev">
                  <button
                    onClick={() => revealNode(q.id)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:text-zy-text"
                  >
                    {typeIcon(q.nodeType)}
                    <span className="min-w-0 flex-1 truncate">{q.title}</span>
                    {isRunning && (
                      <span className="flex shrink-0 items-center gap-0.5 text-zy-accent">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span className="tabular-nums">{q.progress !== undefined ? `${q.progress}%` : ''}</span>
                      </span>
                    )}
                    {isQueued && (
                      <span className="shrink-0 rounded bg-zy-bg-soft px-1 text-[9px] text-zy-text-dim">
                        排队{q.layer !== undefined ? ` L${q.layer}` : ''}
                      </span>
                    )}
                    {isDone && <CheckCircle2 className="h-3 w-3 shrink-0 text-zy-green" />}
                    {isError && <XCircle className="h-3 w-3 shrink-0 text-zy-danger" />}
                  </button>
                  {/* P1 单点取消：运行中条目 hover 出停止按钮 */}
                  {isRunning && (
                    <Tooltip label="取消该节点（下游依赖将跳过）">
                      <button
                        onClick={() => cancelNode(q.id)}
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-zy-text-dim opacity-0 transition-all hover:bg-zy-bg hover:text-zy-danger group-hover/q:opacity-100"
                        aria-label="取消该节点"
                      >
                        <Square className="h-2.5 w-2.5" fill="currentColor" />
                      </button>
                    </Tooltip>
                  )}
                </div>
              </Tooltip>
            )
          })}
        </div>
      )}

      {!running && !executing && failCount > 0 && (
        <div className="mt-1 flex items-center gap-1.5 px-1">
          <p className="min-w-0 flex-1 line-clamp-2 text-[10px] leading-relaxed text-zy-danger/90">
            {failCount} 个节点执行失败——点击条目定位节点
          </p>
          <Tooltip label="重跑全部失败节点（已成功的上游复用不重跑）">
            <button
              onClick={() => void handleRerunFailed()}
              disabled={rerunning}
              className="flex h-5 shrink-0 items-center gap-1 rounded bg-zy-danger/10 px-1.5 text-[10px] font-medium text-zy-danger transition-opacity disabled:opacity-50"
            >
              {rerunning ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCw className="h-3 w-3" />}
              重跑失败
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  )
}

/* ──────────────────────────────────────────────── */

type MemoryScope = 'user' | 'project' | 'rule'
type MemoryCategory = 'preference' | 'fact' | 'habit' | 'rule' | 'note'

interface MemoryItem {
  id: number
  scope: MemoryScope
  project_path: string | null
  category: MemoryCategory
  content: string
  source: 'user' | 'ai'
  weight: number
  enabled: boolean
}

const MEMORY_API = `${API_BASE_URL}/api/client/memory`

/** pin 阈值：weight ≥ 90 视为置顶（复用后端 weight desc 排序，置顶条目自然排前） */
const PIN_WEIGHT = 95
const PIN_THRESHOLD = 90
const DEFAULT_WEIGHT = 50

const SCOPE_COLORS: Record<MemoryScope, string> = {
  rule: 'bg-zy-danger/15 text-zy-danger',
  user: 'bg-zy-cyan/15 text-zy-cyan',
  project: 'bg-zy-green/15 text-zy-green',
}

/**
 * 上下文侧栏视图（P1d 完整版）
 * - 用量：上下文窗口占用进度条 + 当前会话积分消耗（激活任务时即任务用量）
 * - pin：weight≥90 置顶（PATCH weight 95/50），后端按 weight 降序返回
 * - 持久记忆 CRUD：新增/编辑（内容+分类+权重）/启停/删除/清空全部
 */
export function ContextView() {
  const [items, setItems] = useState<MemoryItem[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [draftCategory, setDraftCategory] = useState<MemoryCategory>('preference')
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [editCategory, setEditCategory] = useState<MemoryCategory>('preference')
  const [editWeight, setEditWeight] = useState(50)
  const token = useAuthStore((s) => s.token)

  // 用量：当前会话（激活任务时顶层 messages 即任务消息，switchTask 已同步）
  const messages = useAIStore((s) => s.messages)
  const compactContext = useAIStore((s) => s.compactContext)
  // 已读文件（conversationContext.files：read_file 成功后注册，独立于消息流不被老化）
  const contextFiles = useAIStore((s) => s.conversationContext.files)
  const selectedModelId = useSettingsStore((s) => s.selectedModelId)
  const serverModels = useSettingsStore((s) => s.serverModels)
  const contextLimit = (() => {
    if (selectedModelId === 'custom') {
      // 自定义模型：用激活条目配置的 contextWindow
      const st = useSettingsStore.getState()
      const cm = st.customModels.find((m) => m.id === st.activeChatCustomId)
      return cm?.contextWindow || 128000
    }
    const model = typeof selectedModelId === 'number' ? serverModels.find((m) => m.id === selectedModelId) : undefined
    return model?.context_window ?? 128000
  })()
  // 当前上下文占用估算（PRD §5.5：与真实 token 统计一致，压缩后立即下降）
  const contextTokens = estimateContextTokens(messages)
  const contextUsage = Math.min(100, Math.round((contextTokens / contextLimit) * 100))
  const sessionCredits = messages.reduce((sum, m) => sum + (m.creditsConsumed ?? 0), 0)
  const [compacting, setCompacting] = useState(false)

  /** 清理历史（保留任务摘要锚点）：compactContext 真实压缩对话层，toast 汇报压缩量 */
  const handleCompact = async () => {
    setCompacting(true)
    try {
      const { removedMessages, estTokensBefore, estTokensAfter } = compactContext()
      if (removedMessages === 0) {
        canvasToast('历史已是最简：无更早消息可压缩')
      } else {
        canvasToast(
          `已压缩 ${removedMessages} 条历史消息 · ${fmtTokens(estTokensBefore)} → ${fmtTokens(estTokensAfter)}（任务摘要与最近 6 条保留）`,
        )
      }
    } finally {
      setCompacting(false)
    }
  }

  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }

  const load = async () => {
    setLoading(true)
    try {
      const res = await fetch(MEMORY_API, { headers })
      if (res.ok) {
        const json = await res.json()
        setItems(json?.data?.items ?? [])
      } else {
        setItems([])
      }
    } catch {
      setItems([])
    } finally {
      setLoading(false)
    }
  }

  const handleToggle = async (m: MemoryItem) => {
    await fetch(`${MEMORY_API}/${m.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ enabled: !m.enabled }),
    })
    void load()
  }

  const handleDelete = async (m: MemoryItem) => {
    if (!confirm('确定删除这条上下文？')) return
    await fetch(`${MEMORY_API}/${m.id}`, { method: 'DELETE', headers })
    void load()
  }

  /** pin/取消置顶：weight 往返 95/50（后端 weight desc 排序 → 置顶自然排前） */
  const handlePin = async (m: MemoryItem) => {
    const pinned = m.weight >= PIN_THRESHOLD
    await fetch(`${MEMORY_API}/${m.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ weight: pinned ? DEFAULT_WEIGHT : PIN_WEIGHT }),
    })
    void load()
  }

  /** 编辑保存：内容 + 分类 + 权重 */
  const handleEditSave = async (m: MemoryItem) => {
    if (!editDraft.trim()) return
    setSaving(true)
    try {
      await fetch(`${MEMORY_API}/${m.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          content: editDraft.trim(),
          category: editCategory,
          weight: editWeight,
        }),
      })
      setEditingId(null)
      void load()
    } finally {
      setSaving(false)
    }
  }

  /** 清空全部记忆（后端无批量接口，循环单删） */
  const handleClearAll = async () => {
    if (!items || items.length === 0) return
    if (!confirm(`确定清空全部 ${items.length} 条上下文记忆？此操作不可恢复。`)) return
    setClearing(true)
    try {
      await Promise.all(items.map((m) => fetch(`${MEMORY_API}/${m.id}`, { method: 'DELETE', headers })))
      void load()
    } finally {
      setClearing(false)
    }
  }

  const handleAdd = async () => {
    if (!draft.trim()) return
    setSaving(true)
    try {
      const res = await fetch(MEMORY_API, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          scope: 'user',
          category: draftCategory,
          project_path: null,
          content: draft.trim(),
          weight: DEFAULT_WEIGHT,
          enabled: true,
        }),
      })
      if (res.ok) {
        setDraft('')
        setAdding(false)
        void load()
      }
    } finally {
      setSaving(false)
    }
  }

  // 视图挂载时加载一次
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="flex flex-col gap-2.5">
      {/* ── 用量区块：上下文窗口占用 + 会话积分 + 清理历史 ── */}
      <div className="rounded-md border border-zy-border-soft bg-zy-bg-elev/40 p-2.5">
        <div className="flex items-center gap-1 text-[10px] uppercase tracking-wide text-zy-text-dim">
          <Gauge className="h-3 w-3" />
          用量
          <span className="flex-1" />
          <Tooltip label="清理历史（保留任务摘要与最近 6 条，文件转为清单待 AI 按需重读）">
            <button
              onClick={() => void handleCompact()}
              disabled={compacting || messages.length <= 6}
              className="flex items-center gap-1 rounded px-1 py-px text-[10px] font-medium normal-case tracking-normal text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-text disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-zy-text-dim"
              aria-label="清理历史"
            >
              {compacting ? <Loader2 className="h-3 w-3 animate-spin" /> : <History className="h-3 w-3" />}
              清理历史
            </button>
          </Tooltip>
        </div>
        <div className="mt-1.5 flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded bg-zy-bg-soft">
            <div
              className={`h-full rounded transition-all ${
                contextUsage >= 80 ? 'bg-zy-danger' : contextUsage >= 50 ? 'bg-zy-warning' : 'bg-zy-accent'
              }`}
              style={{ width: `${contextUsage}%` }}
            />
          </div>
          <Tooltip label={`${contextTokens} / ${contextLimit} tokens`}>
            <span className="shrink-0 text-[10px] tabular-nums text-zy-text-dim">{contextUsage}%</span>
          </Tooltip>
        </div>
        <div className="mt-1.5 flex items-center justify-between text-[10px] text-zy-text-dim">
          <Tooltip label="当前对话上下文占用（chars/4 估算，压缩后立即下降）">
            <span>上下文 {fmtTokens(contextTokens)} / {fmtTokens(contextLimit)}</span>
          </Tooltip>
          <Tooltip label="当前会话累计消耗积分">
            <span className="flex items-center gap-0.5">
              <Coins className="h-3 w-3" />
              {sessionCredits > 0 ? `-${sessionCredits}` : '0'}
            </span>
          </Tooltip>
        </div>
      </div>

      {/* ── 已读文件列表（P5 反馈#7）：read_file 注册进 conversationContext 的文件，
          AI 复读走缓存零 I/O；条目 = 文件名 + 状态点（缓存=绿 / 已修改=橙 / 陈旧=灰） ── */}
      {(() => {
        const entries = Object.entries(contextFiles ?? {})
        if (entries.length === 0) return null
        return (
          <div className="rounded-md border border-zy-border-soft bg-zy-bg-elev/40 p-2">
            <div className="flex items-center gap-1 text-[10px] uppercase tracking-wide text-zy-text-dim">
              <FileText className="h-3 w-3" />
              已读文件（{entries.length}）
              <span className="flex-1" />
              <Tooltip label="AI 复读已缓存文件不再消耗 I/O；已修改/陈旧条目下次将重读">
                <span className="normal-case tracking-normal">缓存注入中</span>
              </Tooltip>
            </div>
            <div className="mt-1 flex max-h-28 flex-col gap-px overflow-y-auto thin-scrollbar">
              {entries
                .sort((a, b) => new Date(b[1].readAt).getTime() - new Date(a[1].readAt).getTime())
                .slice(0, 30)
                .map(([path, entry]) => {
                  const state = entry.modified
                    ? { dot: 'bg-zy-warning', tip: '已修改——AI 下次需要重读' }
                    : entry.stale
                      ? { dot: 'bg-zy-text-dim', tip: '陈旧——仅清单注入，全文不再携带' }
                      : { dot: 'bg-zy-green', tip: '缓存有效——复读零 I/O' }
                  const name = path.split('/').pop() ?? path
                  return (
                    <Tooltip key={path} label={`${path} · ${state.tip}`}>
                      <div className="flex min-w-0 items-center gap-1.5 rounded px-1 py-[3px] text-[11px] leading-none text-zy-text-soft transition-colors hover:bg-zy-bg-elev">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${state.dot}`} />
                        <span className="truncate">{name}</span>
                        {entry.partial && (
                          <span className="shrink-0 text-[9px] text-zy-text-dim">部分</span>
                        )}
                      </div>
                    </Tooltip>
                  )
                })}
            </div>
          </div>
        )
      })()}

      {/* ── 操作行 ── */}
      <div className="flex items-center gap-1 px-1.5">
        <span className="flex-1 text-[10px] uppercase tracking-wide text-zy-text-dim">
          用户偏好与规则{items && items.length > 0 ? `（${items.length}）` : ''}
        </span>
        <Tooltip label="刷新">
          <button
            onClick={() => void load()}
            className="flex h-5 w-5 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-text"
            aria-label="刷新"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </Tooltip>
        <Tooltip label="清空全部记忆">
          <button
            onClick={() => {
              if (!items || items.length === 0) return
              void handleClearAll()
            }}
            disabled={!items || items.length === 0 || clearing}
            className="flex h-5 w-5 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-danger disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-zy-text-dim"
            aria-label="清空全部记忆"
          >
            {clearing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eraser className="h-3 w-3" />}
          </button>
        </Tooltip>
        <Tooltip label="新增上下文条目">
          <button
            onClick={() => setAdding((v) => !v)}
            className="flex h-5 w-5 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-text"
            aria-label="新增上下文条目"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>

      {adding && (
        <div className="rounded-md border border-zy-border-soft bg-zy-bg-elev/40 p-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="例如：回复使用中文；代码注释保留中文…"
            rows={3}
            className="w-full resize-none rounded border border-zy-border bg-zy-bg px-1.5 py-1 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
            autoFocus
          />
          <div className="mt-1.5 flex items-center gap-1.5">
            <select
              value={draftCategory}
              onChange={(e) => setDraftCategory(e.target.value as MemoryCategory)}
              className="min-w-0 flex-1 rounded border border-zy-border bg-zy-bg px-1 py-1 text-[11px] text-zy-text focus:border-zy-accent/60 focus:outline-none"
            >
              <option value="preference">偏好</option>
              <option value="fact">事实</option>
              <option value="habit">习惯</option>
              <option value="rule">规则</option>
              <option value="note">笔记</option>
            </select>
            <button
              onClick={() => void handleAdd()}
              disabled={saving || !draft.trim()}
              className="flex h-6 items-center gap-1 rounded bg-zy-accent px-2 text-[11px] font-medium text-white transition-opacity disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : '保存'}
            </button>
          </div>
        </div>
      )}

      {loading && items === null && (
        <div className="flex items-center justify-center py-4 text-zy-text-dim">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      )}

      {items !== null && items.length === 0 && !adding && (
        <div className="flex flex-col items-center gap-1.5 px-2 py-4 text-center">
          <Brain className="h-5 w-5 text-zy-text-dim" />
          <p className="text-[11px] leading-relaxed text-zy-text-dim">
            暂无上下文条目。新增的偏好将自动注入 AI 对话。
          </p>
        </div>
      )}

      {items?.map((m) => {
        const pinned = m.weight >= PIN_THRESHOLD
        const editing = editingId === m.id
        return (
          <div
            key={m.id}
            className={`-mx-1 rounded px-1 py-1 transition-colors hover:bg-zy-bg-elev/40 ${
              m.enabled ? '' : 'opacity-60'
            }`}
          >
            {editing ? (
              /* ── 编辑态 ── */
              <div className="flex flex-col gap-1.5">
                <textarea
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  rows={3}
                  className="w-full resize-none rounded border border-zy-border bg-zy-bg px-1.5 py-1 text-xs text-zy-text focus:border-zy-accent/60 focus:outline-none"
                  autoFocus
                />
                <div className="flex items-center gap-1.5">
                  <select
                    value={editCategory}
                    onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                    className="min-w-0 flex-1 rounded border border-zy-border bg-zy-bg px-1 py-1 text-[11px] text-zy-text focus:border-zy-accent/60 focus:outline-none"
                  >
                    <option value="preference">偏好</option>
                    <option value="fact">事实</option>
                    <option value="habit">习惯</option>
                    <option value="rule">规则</option>
                    <option value="note">笔记</option>
                  </select>
                  <Tooltip label={`权重 ${editWeight}（≥${PIN_THRESHOLD} 置顶）`}>
                    <div className="flex shrink-0 items-center gap-1">
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={editWeight}
                        onChange={(e) => setEditWeight(Number(e.target.value))}
                        className="h-1 w-16 accent-zy-accent"
                      />
                      <span className="w-6 text-[10px] tabular-nums text-zy-text-dim">{editWeight}</span>
                    </div>
                  </Tooltip>
                </div>
                <div className="flex justify-end gap-1">
                  <button
                    onClick={() => setEditingId(null)}
                    className="h-5 rounded px-2 text-[11px] text-zy-text-dim transition-colors hover:text-zy-text"
                  >
                    取消
                  </button>
                  <button
                    onClick={() => void handleEditSave(m)}
                    disabled={saving || !editDraft.trim()}
                    className="flex h-5 items-center gap-1 rounded bg-zy-accent px-2 text-[11px] font-medium text-white transition-opacity disabled:opacity-50"
                  >
                    {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : '保存'}
                  </button>
                </div>
              </div>
            ) : (
              /* ── 展示态（P5 反馈#7）：单行紧凑（标题行 = 分类标签 + 内容摘要 + 右上角
                  横铺操作组[置顶/编辑/启停/删除]），行高压到 ~24px；操作常驻可见不再 hover 显隐 */
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex min-w-0 items-center gap-1">
                  <span className={`shrink-0 rounded px-1 py-px text-[9px] font-medium uppercase leading-4 ${SCOPE_COLORS[m.scope]}`}>
                    {m.category}
                  </span>
                  {m.source === 'ai' && (
                    <span className="shrink-0 text-[9px] font-medium leading-4 text-zy-text-dim">AI</span>
                  )}
                  {pinned && <Pin className="h-2.5 w-2.5 shrink-0 text-zy-accent" />}
                  {/* 右上角横铺操作组：置顶 / 编辑 / 启停 / 删除 */}
                  <div className="ml-auto flex shrink-0 items-center gap-px">
                    <Tooltip label={pinned ? '取消置顶' : '置顶（优先注入）'}>
                      <button
                        onClick={() => void handlePin(m)}
                        className={`flex h-4 w-4 items-center justify-center rounded transition-colors hover:bg-zy-bg ${
                          pinned ? 'text-zy-accent' : 'text-zy-text-dim hover:text-zy-text'
                        }`}
                      >
                        {pinned ? <PinOff className="h-2.5 w-2.5" /> : <Pin className="h-2.5 w-2.5" />}
                      </button>
                    </Tooltip>
                    <Tooltip label="编辑">
                      <button
                        onClick={() => {
                          setEditingId(m.id)
                          setEditDraft(m.content)
                          setEditCategory(m.category)
                          setEditWeight(m.weight)
                        }}
                        className="flex h-4 w-4 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-text"
                      >
                        <Pencil className="h-2.5 w-2.5" />
                      </button>
                    </Tooltip>
                    <Tooltip label={m.enabled ? '禁用' : '启用'}>
                      <button
                        onClick={() => void handleToggle(m)}
                        className="flex h-4 w-4 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-text"
                      >
                        {m.enabled ? <CheckCircle2 className="h-2.5 w-2.5" /> : <XCircle className="h-2.5 w-2.5" />}
                      </button>
                    </Tooltip>
                    <Tooltip label="删除">
                      <button
                        onClick={() => void handleDelete(m)}
                        className="flex h-4 w-4 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg hover:text-zy-danger"
                      >
                        <Trash2 className="h-2.5 w-2.5" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
                <Tooltip label={m.content}>
                  <p className="line-clamp-1 pl-1 text-[11px] leading-4 text-zy-text">{m.content}</p>
                </Tooltip>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/* ──────────────────────────────────────────────── */

/**
 * 运行会话区（嵌入「目录」视图底部，PRD §5.6 / §6.2 会话注册表）
 * - 虚线与上方磁盘真相区分；无会话时整区折叠，仅留一行紧凑入口（非开发者零干扰）
 * - 终端条目：点击 → 聚焦/重开终端节点（回放续流）；hover ■ 停止 / ↻ 重启；右键 → 打开节点/结束进程/重启
 * - 关闭终端节点 ≠ 杀进程：注册表绿点常亮，随时从本区回到会话
 * - 浏览器：画板 browser 节点直接充当（无进程模型），点击聚焦对应节点
 */
export function SessionsView() {
  const allTerminals = useSessionStore((s) => s.terminals)
  const syncFromMain = useSessionStore((s) => s.syncFromMain)
  const stopTerminal = useSessionStore((s) => s.stopTerminal)
  const restartTerminal = useSessionStore((s) => s.restartTerminal)
  const disposeTerminal = useSessionStore((s) => s.disposeTerminal)
  // 多项目隔离：只显示当前项目的终端（cwd 空串 = 旧数据未记录，保底显示）
  const projectRoot = useAppStore((s) => s.project?.rootPath ?? '')
  const terminals = allTerminals.filter((t) => !t.cwd || t.cwd === projectRoot)
  const nodes = useBoardStore((s) => s.nodes)
  const closedRecords = useBoardStore((s) => s.closedRecords)
  const openTerminalNode = useBoardStore((s) => s.openTerminalNode)
  const focusNode = useBoardStore((s) => s.focusNode)
  const reopenNode = useBoardStore((s) => s.reopenNode)
  const revealNode = useBoardStore((s) => s.revealNode)
  const closeNode = useBoardStore((s) => s.closeNode)
  const removeClosedRecord = useBoardStore((s) => s.removeClosedRecord)
  const disposeSessionNodes = useBoardStore((s) => s.disposeSessionNodes)
  const addNode = useBoardStore((s) => s.addNode)
  const viewport = useBoardStore((s) => s.viewport)
  const canvasSize = useBoardStore((s) => s.canvasSize)
  const [busy, setBusy] = useState<string | null>(null)
  /** 条目右键菜单（终端：打开/结束并删除；浏览器：打开/删除；AI 命令：打开/结束进程/删除；
   *  blank：空白处右键 → 新建终端/浏览器） */
  const [ctxSession, setCtxSession] = useState<
    { type: 'terminal' | 'browser' | 'ai' | 'blank'; id: string; aiPid?: number; screenX: number; screenY: number } | null
  >(null)

  // 切到本视图时即时拉一次主进程镜像（另有 15s 轮询兜底）
  useEffect(() => {
    void syncFromMain()
  }, [syncFromMain])

  const browserNodes = nodes.filter((n) => n.data.kind === 'browser')
  /** 已关闭的浏览器（归档且未在画板）：条目常驻，点击重开 */
  const closedBrowsers = closedRecords.filter(
    (r) => r.kind === 'browser' && !browserNodes.some((n) => n.id === r.id),
  )
  /** AI 命令终端节点（run_command 可见化）：画板复用单节点，与普通终端会话分区显示 */
  const aiCommandNodes = nodes.filter((n) => n.data.kind === 'terminal' && n.data.aiPid !== undefined)
  /** 已关闭归档的 AI 命令节点：点击重开 */
  const closedAiCommands = closedRecords.filter(
    (r) => r.kind === 'terminal' && r.aiPid !== undefined && !aiCommandNodes.some((n) => n.id === r.id),
  )
  const aliveCount = terminals.filter((t) => t.alive).length
  /** AI 命令存活判定：exit 事件标记前视为运行中（运行中绿点 + 右键"结束进程"可用） */
  const aiBuffers = useCommandOutputStore((s) => s.buffers)
  const aiPtyAlive = (p: number | undefined) => p !== undefined && aiBuffers[p]?.exited !== true
  const collapsed =
    terminals.length === 0 &&
    browserNodes.length === 0 &&
    closedBrowsers.length === 0 &&
    aiCommandNodes.length === 0 &&
    closedAiCommands.length === 0

  /** 终端会话在画板上的节点状态（● 展开 / ○ 最小化 / 无=未打开，与目录圆点同语义） */
  const terminalBoardState = (sessionId: string): 'expanded' | 'icon' | undefined =>
    nodes.find((n) => n.data.kind === 'terminal' && n.data.sessionId === sessionId)?.data.state

  /** 视口中心新建浏览器节点（demo 默认搜索首页形态） */
  const addBrowserNode = () => {
    const zoom = viewport.zoom || 1
    const cx = (canvasSize.w / 2 - viewport.x) / zoom
    const cy = (canvasSize.h / 2 - viewport.y) / zoom
    addNode('browser', { x: cx - 360, y: cy - 240 }, { url: 'https://www.bing.com' })
  }

  const handleStop = async (sessionId: string) => {
    setBusy(sessionId)
    try {
      await stopTerminal(sessionId)
    } finally {
      setBusy(null)
    }
  }

  const handleRestart = async (sessionId: string) => {
    setBusy(sessionId)
    try {
      await restartTerminal(sessionId)
      openTerminalNode(sessionId)
    } finally {
      setBusy(null)
    }
  }

  /** 删除终端会话：结束进程 + 移除注册表/画板节点/归档 */
  const handleDisposeTerminal = async (sessionId: string) => {
    setBusy(sessionId)
    try {
      await disposeTerminal(sessionId)
      disposeSessionNodes(sessionId)
    } finally {
      setBusy(null)
    }
  }

  /** 删除浏览器条目：关闭画板节点（如有）并清归档（浏览器无进程，仅移除记录） */
  const handleDeleteBrowser = (nodeId: string) => {
    if (nodes.some((n) => n.id === nodeId)) closeNode(nodeId)
    removeClosedRecord(nodeId)
  }

  /** 结束 AI 命令进程：kill pid（pty:killAi），exit 事件随后标记 exited → 池化复用解锁 */
  const handleKillAiCommand = async (pid: number) => {
    try {
      const api = (window as unknown as { desktopAPI?: { killCommandPty: (pid: number) => Promise<boolean> } }).desktopAPI
      await api?.killCommandPty(pid)
    } catch {
      // 进程可能已自行退出，忽略
    }
  }

  /** 删除 AI 命令条目：结束进程（如存活）+ 关闭画板节点 + 清归档记录 */
  const handleRemoveAiCommand = async (nodeId: string, pid?: number) => {
    const node = nodes.find((n) => n.id === nodeId)
    const killPid = pid ?? node?.data.aiPid
    if (killPid !== undefined) await handleKillAiCommand(killPid)
    if (node) closeNode(nodeId)
    removeClosedRecord(nodeId)
  }

  // 右键菜单关闭：Esc + 点击菜单外任意位置（修复：此前点外面关不掉）。
  // 用 mousedown 而非 click——菜单 fixed 定位渲染在 body 流外，点击画布/侧栏其他
  // 区域时事件不会冒泡进菜单 DOM，必须全局监听 + containment 判断
  useEffect(() => {
    if (!ctxSession) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCtxSession(null)
      }
    }
    const onDown = (e: MouseEvent) => {
      // 菜单内的点击不关闭
      const el = e.target as HTMLElement
      if (el.closest('[data-sess-menu]')) return
      setCtxSession(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [ctxSession])

  const ctxTerminal =
    ctxSession?.type === 'terminal' ? terminals.find((t) => t.sessionId === ctxSession.id) : undefined
  const ctxBrowserNode =
    ctxSession?.type === 'browser' ? browserNodes.find((n) => n.id === ctxSession.id) : undefined
  const ctxBrowserRecord =
    ctxSession?.type === 'browser' ? closedBrowsers.find((r) => r.id === ctxSession.id) : undefined
  const ctxAi = ctxSession?.type === 'ai' ? ctxSession : undefined

  return (
    <div
      className="min-h-full"
      onContextMenu={(e) => {
        // 空白处右键：新建终端/浏览器。条目右键（自设 onContextMenu 但无 stopPropagation）
        // 会冒泡到这——用 closest 判定目标是条目按钮时跳过，不覆盖条目菜单。
        // min-h-full 撑满外层滚动容器：内容下方的空白也属于本区（否则右键落到外层 div 上不触发）
        if ((e.target as HTMLElement).closest('button')) return
        e.preventDefault()
        setCtxSession({ type: 'blank', id: '', screenX: e.clientX, screenY: e.clientY })
      }}
    >
      {collapsed ? (
        /* 无会话：整区折叠，仅留一行紧凑入口（PRD：非开发者零干扰） */
        <div className="flex items-center gap-1 px-1.5">
          {/* demo .zc-sess-t：500 12px muted + 呼吸绿点 */}
          <span className="flex flex-1 items-center gap-1.5 text-xs font-medium tracking-[0.04em] text-zy-text-soft">
            <span className="h-[5px] w-[5px] shrink-0 animate-pulse rounded-full bg-zy-green" />
            运行会话
          </span>
          <Tooltip label="新建终端">
            <button
              onClick={() => openTerminalNode()}
              className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg hover:text-zy-text"
              aria-label="新建终端"
            >
              <SquareTerminal className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip label="新建浏览器">
            <button
              onClick={addBrowserNode}
              className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg hover:text-zy-text"
              aria-label="新建浏览器"
            >
              <Globe className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      ) : (
        <>
          {/* ── 标题行：会话计数 + 固定终端/浏览器新建图标 ──
              （demo .zc-sess-t：500 12px muted + 呼吸绿点；图标常驻不随会话增减变化，
               与折叠态一致——新建入口统一为固定图标 + 右键空白，不再有「+」下拉） */}
          <div className="flex items-center gap-0.5 px-1.5 pb-0.5">
            <span className="flex flex-1 items-center gap-1.5 text-xs font-medium tracking-[0.04em] text-zy-text-soft">
              <span className="h-[5px] w-[5px] shrink-0 animate-pulse rounded-full bg-zy-green" />
              运行会话{aliveCount > 0 ? `（${aliveCount} 活跃）` : ''}
            </span>
            <Tooltip label="新建终端">
              <button
                onClick={() => openTerminalNode()}
                className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg hover:text-zy-text"
                aria-label="新建终端"
              >
                <SquareTerminal className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
            <Tooltip label="新建浏览器">
              <button
                onClick={addBrowserNode}
                className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg hover:text-zy-text"
                aria-label="新建浏览器"
              >
                <Globe className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>

          {/* ── 终端会话条目：图标色=进程存活，右侧圆点=画板状态（● 展开 / ○ 最小化 / 无=未打开） ── */}
          {terminals.map((t) => {
            const boardState = terminalBoardState(t.sessionId)
            return (
              <div
                key={t.sessionId}
                className={`group/sess flex items-center gap-1.5 rounded px-1.5 py-1 text-xs transition-colors hover:bg-zy-bg ${
                  t.alive ? '' : 'opacity-70'
                }`}
              >
                <Tooltip
                  label={`${t.title} · ${t.alive ? '运行中' : `已退出 exit ${t.exitCode ?? 0}`}（右键：结束并删除会话）`}
                  className="flex min-w-0 flex-1"
                >
                  <button
                    onClick={() => openTerminalNode(t.sessionId)}
                    onDoubleClick={() => {
                      // 双击 = 视口锚定到该终端节点（fitView，与目录双击文件同语义）
                      const id = openTerminalNode(t.sessionId)
                      if (id) revealNode(id)
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      setCtxSession({ type: 'terminal', id: t.sessionId, screenX: e.clientX, screenY: e.clientY })
                    }}
                    className="flex w-full items-center gap-1.5 text-left"
                  >
                    <SquareTerminal
                      className={`h-3.5 w-3.5 shrink-0 ${t.alive ? 'text-zy-text' : 'text-zy-text-dim'}`}
                    />
                    <span className={`min-w-0 flex-1 truncate ${t.alive ? 'text-zy-text' : 'text-zy-text-dim'}`}>
                      {t.title}
                    </span>
                    {t.alive && (
                      <Tooltip label="运行中">
                        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-zy-green" />
                      </Tooltip>
                    )}
                    {!t.alive && (
                      <span className="shrink-0 rounded bg-zy-bg-soft px-1 text-[10px] text-zy-text-dim">
                        exit {t.exitCode ?? 0}
                      </span>
                    )}
                    {boardState === 'expanded' && (
                      <Tooltip label="已在画板展开">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zy-accent" />
                      </Tooltip>
                    )}
                    {boardState === 'icon' && (
                      <Tooltip label="已在画板最小化">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full border-[1.5px] border-zy-text-dim" />
                      </Tooltip>
                    )}
                  </button>
                </Tooltip>
                {busy === t.sessionId ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zy-text-dim" />
                ) : t.alive ? (
                  <Tooltip label="停止进程（保留会话，可重启）">
                    <button
                      onClick={() => void handleStop(t.sessionId)}
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-zy-text-dim opacity-0 transition-all hover:bg-zy-bg hover:text-zy-danger group-hover/sess:opacity-100"
                      aria-label="停止进程"
                    >
                      <Square className="h-3 w-3" fill="currentColor" />
                    </button>
                  </Tooltip>
                ) : (
                  <Tooltip label="重启会话（同 id 新进程，历史保留在节点回放中）">
                    <button
                      onClick={() => void handleRestart(t.sessionId)}
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-zy-text-dim opacity-0 transition-all hover:bg-zy-bg hover:text-zy-text group-hover/sess:opacity-100"
                      aria-label="重启会话"
                    >
                      <RotateCw className="h-3 w-3" />
                    </button>
                  </Tooltip>
                )}
              </div>
            )
          })}

          {/* ── AI 命令条目：run_command 可见化，空闲终端池化复用；右键结束/删除 ── */}
          {aiCommandNodes.map((n) => {
            const running = n.data.aiPid !== undefined && aiPtyAlive(n.data.aiPid)
            return (
            <div key={n.id} className="group/sess flex items-center gap-1.5 rounded px-1.5 py-1 text-xs transition-colors hover:bg-zy-bg">
              <Tooltip
                label={`${n.data.title} · AI 命令终端，点击${n.data.state === 'icon' ? '展开' : '选中'}（右键：结束进程/删除）`}
                className="flex min-w-0 flex-1"
              >
                <button
                  onClick={() => focusNode(n.id)}
                  onDoubleClick={() => {
                    // 双击 = 视口锚定到该 AI 命令节点（与终端/文件条目同语义）
                    revealNode(n.id)
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    setCtxSession({ type: 'ai', id: n.id, aiPid: n.data.aiPid, screenX: e.clientX, screenY: e.clientY })
                  }}
                  className="flex w-full items-center gap-1.5 text-left text-zy-text-soft transition-colors hover:text-zy-text"
                >
                  {/* 运行态视觉与手动终端条目统一：主色图标 + 呼吸绿点；退出后灰图标 + 已退出徽标 */}
                  <SquareTerminal className={`h-3.5 w-3.5 shrink-0 ${running ? 'text-zy-text' : 'text-zy-text-dim'}`} />
                  <span className={`min-w-0 flex-1 truncate ${running ? 'text-zy-text' : 'text-zy-text-dim'}`}>{n.data.title}</span>
                  {running && (
                    <Tooltip label="命令运行中">
                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-zy-green" />
                    </Tooltip>
                  )}
                  {!running && (
                    <span className="shrink-0 rounded bg-zy-bg-soft px-1 text-[10px] text-zy-text-dim">已退出</span>
                  )}
                  {n.data.state === 'expanded' && (
                    <Tooltip label="已在画板展开">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zy-accent" />
                    </Tooltip>
                  )}
                  {n.data.state === 'icon' && (
                    <Tooltip label="已在画板最小化">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full border-[1.5px] border-zy-text-dim" />
                    </Tooltip>
                  )}
                </button>
              </Tooltip>
            </div>
            )
          })}
          {closedAiCommands.map((r) => (
            <div key={r.id} className="flex items-center gap-1.5 rounded px-1.5 py-1 text-xs opacity-70">
              <Tooltip
                label={`${r.title} · AI 命令终端已关闭，点击重新打开（右键：删除记录）`}
                className="flex min-w-0 flex-1"
              >
                <button
                  onClick={() => reopenNode(r.id)}
                  onDoubleClick={() => {
                    // 双击 = 重开并锚定到该 AI 命令节点（回放原 pid 输出）
                    reopenNode(r.id)
                    revealNode(r.id)
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    setCtxSession({ type: 'ai', id: r.id, aiPid: r.aiPid, screenX: e.clientX, screenY: e.clientY })
                  }}
                  className="flex w-full items-center gap-1.5 text-left text-zy-text-dim transition-colors hover:text-zy-text"
                >
                  <SquareTerminal className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
                  <span className="min-w-0 flex-1 truncate">{r.title}</span>
                </button>
              </Tooltip>
            </div>
          ))}

          {/* ── 浏览器条目：画板节点 + 已关闭归档，圆点语义同上；右键删除 ── */}
          {browserNodes.length + closedBrowsers.length > 0 && (
            <div className="mt-1 border-t border-zy-border-soft pt-1">
              {browserNodes.map((n) => (
                <div key={n.id} className="group/sess flex items-center gap-1.5 rounded px-1.5 py-1 text-xs transition-colors hover:bg-zy-bg">
                  <Tooltip
                    label={`${n.data.title} · 点击${n.data.state === 'icon' ? '展开' : '选中'}（右键：删除）`}
                    className="flex min-w-0 flex-1"
                  >
                    <button
                      onClick={() => focusNode(n.id)}
                      onDoubleClick={() => {
                        // 双击 = 视口锚定到该浏览器节点（fitView，与终端/文件条目同语义）
                        revealNode(n.id)
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        setCtxSession({ type: 'browser', id: n.id, screenX: e.clientX, screenY: e.clientY })
                      }}
                      className="flex w-full items-center gap-1.5 text-left text-zy-text transition-colors hover:text-zy-accent"
                    >
                      <Globe className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
                      <span className="min-w-0 flex-1 truncate">{n.data.title}</span>
                      {n.data.state === 'expanded' && (
                        <Tooltip label="已在画板展开">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zy-accent" />
                        </Tooltip>
                      )}
                      {n.data.state === 'icon' && (
                        <Tooltip label="已在画板最小化">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full border-[1.5px] border-zy-text-dim" />
                        </Tooltip>
                      )}
                    </button>
                  </Tooltip>
                </div>
              ))}
              {closedBrowsers.map((r) => (
                <div key={r.id} className="flex items-center gap-1.5 rounded px-1.5 py-1 text-xs opacity-70">
                  <Tooltip
                    label={`${r.title} · 已关闭，点击重新打开（右键：删除）`}
                    className="flex min-w-0 flex-1"
                  >
                    <button
                      onClick={() => reopenNode(r.id)}
                      onDoubleClick={() => {
                        reopenNode(r.id)
                        revealNode(r.id)
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        setCtxSession({ type: 'browser', id: r.id, screenX: e.clientX, screenY: e.clientY })
                      }}
                      className="flex w-full items-center gap-1.5 text-left text-zy-text-dim transition-colors hover:text-zy-text"
                    >
                      <Globe className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
                      <span className="min-w-0 flex-1 truncate">{r.title}</span>
                    </button>
                  </Tooltip>
                </div>
              ))}
            </div>
          )}

          <p className="px-1.5 pt-1 text-xs leading-relaxed text-zy-text-soft">
            关闭节点不会结束进程；右键会话可结束并删除。
          </p>
        </>
      )}

      {/* 条目/空白右键菜单：终端=打开/结束并删除；浏览器=打开/删除；AI 命令=打开/结束进程/删除；
          空白=新建终端/新建浏览器 */}
      {ctxSession && (ctxTerminal || ctxBrowserNode || ctxBrowserRecord || ctxAi || ctxSession.type === 'blank') && (
        <div
          data-sess-menu
          className="fixed z-50 min-w-36 rounded-md border border-zy-border bg-zy-bg-soft p-1 shadow-overlay"
          style={{
            left: Math.min(ctxSession.screenX, window.innerWidth - 150),
            top: Math.min(ctxSession.screenY, window.innerHeight - 110),
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {ctxSession.type === 'blank' && (
            <>
              <button
                onClick={() => {
                  openTerminalNode()
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                <SquareTerminal className="h-3.5 w-3.5 text-zy-text-dim" />
                新建终端
              </button>
              <button
                onClick={() => {
                  addBrowserNode()
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                <Globe className="h-3.5 w-3.5 text-zy-text-dim" />
                新建浏览器
              </button>
            </>
          )}
          {ctxTerminal && (
            <>
              <button
                onClick={() => {
                  openTerminalNode(ctxTerminal.sessionId)
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                打开节点
              </button>
              {!ctxTerminal.alive && (
                <button
                  onClick={() => {
                    void handleRestart(ctxTerminal.sessionId)
                    setCtxSession(null)
                  }}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
                >
                  重启会话
                </button>
              )}
              <button
                onClick={() => {
                  void handleDisposeTerminal(ctxTerminal.sessionId)
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-danger transition-colors hover:bg-zy-danger/10"
              >
                结束并删除会话
              </button>
            </>
          )}
          {ctxAi && (
            <>
              <button
                onClick={() => {
                  if (nodes.some((n) => n.id === ctxAi.id)) focusNode(ctxAi.id)
                  else reopenNode(ctxAi.id)
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                打开节点
              </button>
              {ctxAi.aiPid !== undefined && aiPtyAlive(ctxAi.aiPid) && (
                <button
                  onClick={() => {
                    void handleKillAiCommand(ctxAi.aiPid as number)
                    setCtxSession(null)
                  }}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-danger transition-colors hover:bg-zy-danger/10"
                >
                  结束进程
                </button>
              )}
              <button
                onClick={() => {
                  void handleRemoveAiCommand(ctxAi.id, ctxAi.aiPid)
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-danger transition-colors hover:bg-zy-danger/10"
              >
                删除条目
              </button>
            </>
          )}
          {(ctxBrowserNode || ctxBrowserRecord) && (
            <>
              <button
                onClick={() => {
                  if (ctxBrowserNode) focusNode(ctxBrowserNode.id)
                  if (ctxBrowserRecord) reopenNode(ctxBrowserRecord.id)
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                打开节点
              </button>
              <button
                onClick={() => {
                  handleDeleteBrowser(ctxSession.id)
                  setCtxSession(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-danger transition-colors hover:bg-zy-danger/10"
              >
                删除条目
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
