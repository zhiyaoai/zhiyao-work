/**
 * 画板 wf 节点渲染组件库（批次 D 死代码清理后仅保留节点能力代码）
 *
 * 本文件原为 legacy 设计模式的独立画布编辑器（CanvasEditor/BoardListPanel/WorkflowCanvas
 * 三层 + canvasPersistence .canvas.json 持久化）——批次 D 移除旧三模式外壳后全无宿主，
 * 已整体删除。保留下列符号供画板 BoardCanvas 消费（nodeTypes 注册 { wf: CanvasNodeView }）：
 * - CanvasNodeView：wf 节点渲染（预览/轮播/变体网格/重新生成/语义手柄）
 * - InlineNodeProperties：选中时内联属性编辑（提示词/模型/比例/清晰度/时长…）
 * - NodeCallbacks / NodeCallbackContext：宿主桥接（BoardCanvas 注入回调）
 * - WFBoardThemeContext：画板 zy 色系 / legacy 深色双主题
 */
import { useContext, createContext, useEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from 'react'
import {
  Handle,
  Position,
  useEdges,
  useNodes,
  type Node,
  type Edge,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import {
  Type,
  StickyNote,
  Image as ImageIcon,
  Video,
  Music,
  Clapperboard,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Upload,
  Square,
  Clock,
  Play,
  RefreshCw,
  X,
} from 'lucide-react'
import type {
  CanvasNodeType,
  CanvasNodeMedia,
  CanvasEdgeType,
} from '@/lib/canvas/types'
import { resolveCaps, clampToOptions, sortedDurations, type ModelCapabilities } from '@/lib/canvas/capabilities'
import { useAuthStore } from '@/store/useAuthStore'
import { useAppStore } from '@/store/useAppStore'
import { API_BASE_URL } from '@/config/app'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useBoardStore } from '@/store/useBoardStore'
import { useFlowGraphStore } from '@/store/useFlowGraphStore'
import { CANVAS_SOURCE_HANDLES, EDGE_META } from './CanvasEdge'
import { Tooltip } from '@/components/Tooltip'

/* ============================================================
 * 节点类型元数据
 * ============================================================ */
const NODE_TYPE_META: Record<
  CanvasNodeType,
  { icon: typeof Type; label: string; short: string; accent: string; iconBg: string }
> = {
  text: { icon: Type, label: '文本节点', short: '文本', accent: 'text-blue-300', iconBg: 'bg-blue-500/10 border-blue-400/20' },
  note: { icon: StickyNote, label: '注释节点', short: '便签', accent: 'text-amber-300', iconBg: 'bg-amber-500/10 border-amber-400/20' },
  image: { icon: ImageIcon, label: '图像节点', short: '图像', accent: 'text-emerald-300', iconBg: 'bg-emerald-500/10 border-emerald-400/20' },
  video: { icon: Video, label: '视频节点', short: '视频', accent: 'text-purple-300', iconBg: 'bg-purple-500/10 border-purple-400/20' },
  audio: { icon: Music, label: '音频节点', short: '音频', accent: 'text-pink-300', iconBg: 'bg-pink-500/10 border-pink-400/20' },
  /** R72 成片节点：青色系与 shot 边同色（串接语义） */
  stitch: { icon: Clapperboard, label: '成片节点', short: '成片', accent: 'text-cyan-300', iconBg: 'bg-cyan-500/10 border-cyan-400/20' },
}

/* ============================================================
 * 节点内联属性上下文（向节点组件传递回调）
 * ============================================================ */
export interface NodeCallbacks {
  onChange: (id: string, patch: Record<string, unknown>) => void
  onExecuteNode: (id: string) => void
  onUploadImage: (id: string, file: File) => void
  onSetDefaultModel: (kind: 'image' | 'video' | 'audio', modelId: string, scope: 'global' | 'board') => void
  /** 历史条目删除（方案 §6.1，2026-11-04）：kind=image/video、index=历史下标；
   *  deleteFile=true 时连带删磁盘文件（先校验无其他节点引用）。二选一弹窗在 store action 内 */
  onDeleteMedia: (id: string, kind: 'image' | 'video', index: number, deleteFile: boolean) => void
  uploadingNodeIds: Set<string>
  executingNodeIds: Set<string>
}
export const NodeCallbackContext = createContext<NodeCallbacks | null>(null)

/* 画板主题上下文——wf 节点在画板上（true）用 zy 色系。
 * BoardCanvas 挂载时 Provider 置 true */
export const WFBoardThemeContext = createContext(false)

/* 主题 class 映射：board = 画板 zy 色系。
 *  CanvasNodeView / InlineNodeProperties / PropSelect 共用 */
function useWfTheme() {
  const board = useContext(WFBoardThemeContext)
  return {
    board,
    card: board
      ? 'bg-zy-bg-elev text-zy-text border-zy-border hover:border-zy-accent/50'
      : 'bg-[#1a1a1a] text-white border-white/12 hover:border-white/25',
    cardSelected: board
      ? 'border-zy-accent shadow-accent'
      : 'border-white/50 shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_0_24px_rgba(255,255,255,0.1),0_20px_50px_rgba(0,0,0,0.5)]',
    title: board ? 'text-zy-text' : 'text-white/90',
    subtitle: board ? 'text-zy-text-dim' : 'text-white/40',
    body: board ? 'text-zy-text-soft' : 'text-white/55',
    dim: board ? 'text-zy-text-dim' : 'text-white/40',
    faint: board ? 'text-zy-text-dim' : 'text-white/30',
    divider: board ? 'border-zy-border/60' : 'border-white/10',
    input: board
      ? 'bg-zy-bg-soft border-zy-border text-zy-text placeholder:text-zy-text-dim focus:border-zy-accent/60'
      : 'bg-white/[0.04] border border-white/10 text-white/80 placeholder-white/30 focus:border-white/30',
    select: board
      ? 'bg-zy-bg-soft border-zy-border text-zy-text focus:border-zy-accent/60'
      : 'bg-white/[0.04] border border-white/10 text-white/70 focus:border-white/30',
    option: board ? 'bg-zy-bg-elev' : 'bg-[#1a1a1a]',
    btnPrimary: board
      ? 'bg-zy-accent text-white hover:opacity-90'
      : 'bg-white/90 text-black hover:bg-white',
    btnGhost: board
      ? 'border-zy-border bg-zy-bg-soft text-zy-text-soft hover:bg-zy-bg-soft/70 hover:text-zy-text'
      : 'border-white/10 bg-white/[0.03] text-white/60 hover:bg-white/[0.06] hover:text-white/80',
    track: board ? 'bg-zy-border' : 'bg-white/10',
    badgeBg: board ? 'bg-zy-bg-soft text-zy-text-dim' : 'bg-white/15 text-white/90',
    badgeIdle: board ? 'bg-zy-bg-soft text-zy-text-dim' : 'bg-white/[0.03] text-white/40',
    dot: board ? 'bg-zy-text-dim/60' : 'bg-white/30',
    handle: board
      ? '!bg-zy-accent !border-2 !border-zy-bg-elev hover:!bg-zy-accent hover:opacity-80'
      : '!bg-white/60 !border-2 !border-white/20 hover:!bg-white',
  }
}

/* 节点类型 → 后端 model_type 映射（text 节点用 chat 类，与设置页口径一致；
 * stitch 成片节点不调模型——本地 ffmpeg 串接） */
const NODE_TYPE_TO_MODEL_TYPE: Record<CanvasNodeType, string> = {
  text: 'chat',
  note: '',
  image: 'image',
  video: 'video',
  audio: 'audio',
  stitch: '',
}

/* R72 镜头序列：镜N徽标（shotIndex 存在时显示，青色与 shot 边同色）。
 * 易用性#4（2026-09）：徽标点击进入行内编辑改 shotIndex，成片串接顺序即时生效。
 * 从 CanvasNodeView 头部抽出（text/note 原样式头与 demo 紧凑头共用同一实现）。
 * 编辑态修复两 bug：
 * ① 旧版 onChange 每击直接写 zustand → 节点重渲染替换 input DOM，mouseup
 *   丢失 → number spinner 按一次步进不停。改为本地草稿 state，Enter/失焦才提交
 * ② 硬编码浅青色在日间浅底看不清 → 主题 CSS 变量 rgb(var(--zy-cyan))，日夜间同源 */
function ShotBadge({ shotIndex, shotGroup, onChange }: {
  shotIndex: number | undefined
  shotGroup: string | undefined
  onChange: (v: number) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  if (typeof shotIndex !== 'number') return null
  return editing ? (
    <input
      autoFocus
      type="number"
      min={1}
      value={draft}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const v = Number(draft)
        if (Number.isFinite(v) && v > 0 && v !== shotIndex) onChange(v)
        setEditing(false)
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        if (e.key === 'Escape') setEditing(false)
      }}
      className="shot-badge-input w-9 rounded px-1 py-px text-center text-[10px] font-medium tabular-nums outline-none"
      style={{
        background: 'rgb(var(--zy-cyan) / 0.12)',
        color: 'rgb(var(--zy-cyan))',
        border: '1px solid rgb(var(--zy-cyan) / 0.4)',
      }}
    />
  ) : (
    <Tooltip
      label={shotGroup
        ? `场次：${shotGroup} —— 双击修改镜头序号（成片串接顺序）`
        : '双击修改镜头序号（成片串接顺序）'}
    >
      <button
        onDoubleClick={(e) => {
          e.stopPropagation()
          setDraft(String(shotIndex))
          setEditing(true)
        }}
        onClick={(e) => e.stopPropagation()}
        className="shrink-0 rounded px-1 py-px text-[10px] font-medium tabular-nums cursor-text hover:brightness-110"
        style={{
          background: 'rgb(var(--zy-cyan) / 0.12)',
          color: 'rgb(var(--zy-cyan))',
        }}
      >
        镜{shotIndex}{shotGroup ? `·${shotGroup}` : ''}
      </button>
    </Tooltip>
  )
}

/* ============================================================
 * 节点标题行内重命名（2026-11-04 方案 §5.1，问题 B）
 * 双击标题 → <input> 全选；Enter 确认 / Esc 取消 / 失焦确认。
 * 确认走 ctx.onChange(id, { title }) → updateNodeData → .zyflow 活文件
 * 订阅落盘，底层链路零改动。输入态 nodrag 防拖动（React Flow 拖节点）。
 * ============================================================ */
function NodeTitleInput({ nodeId, title, className }: {
  nodeId: string
  title: string
  className: string
}) {
  const ctx = useContext(NodeCallbackContext)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const commit = () => {
    const v = draft.trim()
    if (v && v !== title) ctx?.onChange(nodeId, { title: v })
    setEditing(false)
  }
  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onFocus={(e) => e.target.select()}
        className={`nodrag nowheel min-w-0 flex-1 rounded border border-zy-accent/60 bg-zy-bg-soft px-1 text-[inherit] font-[inherit] outline-none ${className}`}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') setEditing(false)
        }}
      />
    )
  }
  return (
    <span
      className={`min-w-0 flex-1 truncate cursor-text ${className}`}
      title="双击重命名"
      onDoubleClick={(e) => {
        e.stopPropagation()
        setDraft(title)
        setEditing(true)
      }}
    >
      {title}
    </span>
  )
}

/* ============================================================
 * 历史轮播条目删除按钮（方案 §6.1，2026-11-04，问题 D）
 * 当前预览帧右上角 ×：左键=仅从历史移除；右键=同时删除磁盘文件（显式意图）。
 * 删磁盘文件走 store removeNodeMediaEntry（先校验无其他节点引用，拒删时仅移除）。
 * ============================================================ */
function MediaHistoryDeleteButton({ id, kind, index }: {
  id: string
  kind: 'image' | 'video'
  index: number
}) {
  const ctx = useContext(NodeCallbackContext)
  if (!ctx?.onDeleteMedia) return null
  return (
    <Tooltip label={`删除这一版：左键仅从历史移除 / 右键连带删磁盘文件`}>
      <button
        onClick={(e) => {
          e.stopPropagation()
          void ctx.onDeleteMedia!(id, kind, index, false)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          void ctx.onDeleteMedia!(id, kind, index, true)
        }}
        className="absolute right-1 top-1 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-black/60 text-white/80 transition-colors hover:bg-red-500/80 hover:text-white"
      >
        <X className="h-3 w-3" />
      </button>
    </Tooltip>
  )
}

/* ============================================================
 * 失效产物校验（方案 §6.3，2026-11-04，问题 E）
 * 仅校验当前预览主 url（历史轮播条目切到才查——惰性，防 100 节点 × 磁盘 IO）。
 * 失效显示「产物丢失」占位，不自动清空 url（文件可能被移回来）。
 * zyfile:/// 与绝对路径形态走 desktopAPI.exists；网关 http URL 不校验（远端随时可拉）。
 * ============================================================ */
/* 并发闸（模块级）：打开 .zyflow 铺开 N 个含产物节点 = N 次 desktopAPI.exists
 * IPC。无闸时一次性全发（100 节点场景占满 fs 线程池）——方案 §6.3 要求节流
 * 一次最多 20 个并发，简单信号量实现：超发的排队等令牌（FIFO），不丢请求 */
const existsGate = (() => {
  let active = 0
  const queue: Array<() => void> = []
  const MAX = 20
  return {
    acquire: async () => {
      if (active < MAX) { active++; return }
      await new Promise<void>((resolve) => queue.push(resolve))
      active++
    },
    release: () => {
      active--
      const next = queue.shift()
      if (next) next()
    },
  }
})()

function useMediaMissing(url: string | undefined | null): boolean {
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    let cancelled = false
    setMissing(false)
    if (!url) return
    const isLocal = url.startsWith('zyfile:///') || /^[a-zA-Z]:[\\/]/.test(url) || url.includes('design/assets/')
    if (!isLocal) return
    void (async () => {
      await existsGate.acquire()
      try {
        if (cancelled) return
        const desktop = (window as unknown as {
          desktopAPI?: { exists: (root: string, rel: string) => Promise<boolean> }
        }).desktopAPI
        if (!desktop) return
        const rootPath = useAppStore.getState().project?.rootPath ?? ''
        if (!rootPath) return
        const norm = decodeURIComponent(url).replace(/\\/g, '/')
        const m = norm.match(/design\/assets\/[^?#]+/)
        if (!m) return
        const ok = await desktop.exists(rootPath, m[0])
        if (!cancelled) setMissing(!ok)
      } catch {
        /* 校验失败静默——不阻塞正常渲染 */
      } finally {
        existsGate.release()
      }
    })()
    return () => { cancelled = true }
  }, [url])
  return missing
}
function NodeStatusChip({ status, progress, retry }: { status: string; progress: number; retry: number }) {
  const t = useWfTheme()
  const cfg =
    status === 'success' ? { cls: 'text-emerald-400', dot: 'bg-emerald-400', text: '已生成' }
    : status === 'running' ? { cls: t.board ? 'text-zy-accent' : 'text-white/70', dot: `${t.board ? 'bg-zy-accent' : 'bg-white/60'} animate-pulse`, text: progress > 0 ? `生成中 ${progress}%` : '生成中' }
    : status === 'queued' ? { cls: 'text-amber-400', dot: 'bg-amber-400/80 animate-pulse', text: '排队中' }
    : status === 'error' ? { cls: 'text-red-400', dot: 'bg-red-400', text: '失败' }
    : status === 'skipped' ? { cls: t.faint, dot: t.dot, text: '跳过' }
    : status === 'pending' ? { cls: t.faint, dot: `${t.dot} animate-pulse`, text: '待执行' }
    : null
  if (!cfg) return null
  return (
    <span className={`flex shrink-0 items-center gap-1 text-[10px] ${cfg.cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${cfg.dot}`} />
      {retry > 0 && status === 'running' ? `重试${retry} ` : ''}
      {cfg.text}
    </span>
  )
}

interface ModelOption {
  id: number
  name: string
  model_name: string
  capabilities?: ModelCapabilities | null
}

/* ============================================================
 * IME 安全的 textarea
 * 组合输入（中文拼音等）期间用 local state 缓冲，避免受控
 * value 重渲染打断 IME 组合。组合结束后才同步到外部 state。
 * ============================================================ */
function IMETextarea({ value, onChange, ...rest }: {
  value: string
  onChange: (v: string) => void
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'>) {
  const [local, setLocal] = useState(value)
  const composingRef = useRef(false)

  // 外部 value 变更时同步到 local（组合输入期间不同步，避免打断）
  useEffect(() => {
    if (!composingRef.current) setLocal(value)
  }, [value])

  return (
    <textarea
      {...rest}
      className={`${rest.className ?? ''} select-text nodrag nowheel`}
      value={local}
      onChange={(e) => {
        setLocal(e.target.value)
        if (!composingRef.current) onChange(e.target.value)
      }}
      onCompositionStart={() => { composingRef.current = true }}
      onCompositionEnd={(e) => {
        composingRef.current = false
        const v = (e.target as HTMLTextAreaElement).value
        setLocal(v)
        onChange(v)
      }}
      onKeyDown={(e) => e.stopPropagation()}
    />
  )
}

/* ============================================================
 * 上游参考列表：连入的参考一览（类型/权重/源节点标题/缩略图/删除连线）
 * 引用文本已由 boardStore 直接写入下游 prompt（「图像节点1（角色参考）=图1」），
 * prompt 即最终 prompt——不再需要单独的预览区。
 * ============================================================ */
function UpstreamRefs({ nodeId }: {
  nodeId: string
}) {
  const th = useWfTheme()
  const edges = useEdges<Edge>()
  const nodes = useNodes<Node>()
  // P0 修复（2026-09）：删线走 boardStore.removeEdge（落盘 + refLines 重算），
  // 旧 useReactFlow().setEdges 直改内部 state 在受控模式下会被 store 更新覆盖
  const removeEdge = useBoardStore((s) => s.removeEdge)

  const incoming = edges.filter((e) => e.target === nodeId)
  if (incoming.length === 0) return null

  const nodeMap = new Map(nodes.map((n) => [n.id, n]))
  const getSrc = (id: string) => nodeMap.get(id)
  const getTitle = (n: Node | undefined): string => {
    if (!n) return '?'
    const d = (n.data ?? {}) as Record<string, unknown>
    return (d.title as string) || ((d.prompt as string) || '').slice(0, 16) || n.id
  }
  const getThumb = (n: Node | undefined): string | null => {
    if (!n) return null
    const d = (n.data ?? {}) as Record<string, unknown>
    const outs = d.imageOutputs as { url?: string }[] | undefined
    const idx = (d.selectedImageIndex as number) ?? 0
    if (outs?.[idx]?.url) return outs[idx].url!
    // R71 尾帧链：video 上游优先展示尾帧图（mp4 URL 无法当 <img> 渲染，
    // 会显示破图）；无尾帧回退 video URL（<video> 组件兜底，见 ThumbSlot）
    const nt = d.nodeType as string | undefined
    if (nt === 'video') {
      if (d.lastFrameDisplayUrl) return d.lastFrameDisplayUrl as string
      return (d.outputUrl as string) || ((d.video as { url?: string })?.url as string) || null
    }
    return (d.outputUrl as string)
      || ((d.image as { url?: string })?.url as string)
      || ((d.video as { url?: string })?.url as string)
      || null
  }
  const etOf = (e: Edge): CanvasEdgeType => {
    const d = (e.data ?? {}) as Record<string, unknown>
    return (d.edgeType as CanvasEdgeType) || 'context'
  }
  const wOf = (e: Edge): number => {
    const d = (e.data ?? {}) as Record<string, unknown>
    return typeof d.weight === 'number' ? d.weight : 100
  }

  // v4（2026-09 显示=发送协议）：缩略图顺序 = prompt 绑定区编号顺序——
  // continuity 首帧最前（图片1），其后 桶序 character→prop→scene→reference→style，
  // 桶内按标题数值升序（与 refLines.ts buildRefLines 同一套排序），并显示
  // 图片N 徽标——UI 顺序、prompt 声明、上传数组三者一致
  const BUCKET_ORDER_UI: Record<string, number> = { character: 0, prop: 1, scene: 2, reference: 3, style: 4 }
  const natCmp = new Intl.Collator('zh-Hans-CN', { numeric: true }).compare
  const sortedIncoming = [...incoming].sort((ea, eb) => {
    const sa = getSrc(ea.source)
    const sb = getSrc(eb.source)
    const na = sa ? (sa.data as { nodeType?: string } | undefined)?.nodeType : undefined
    const nb = sb ? (sb.data as { nodeType?: string } | undefined)?.nodeType : undefined
    const eta = etOf(ea)
    const etb = etOf(eb)
    const aCont = eta === 'continuity' && (na === 'image' || na === 'video')
    const bCont = etb === 'continuity' && (nb === 'image' || nb === 'video')
    if (aCont !== bCont) return aCont ? -1 : 1
    if (!aCont) {
      const oa = BUCKET_ORDER_UI[eta] ?? 9
      const ob = BUCKET_ORDER_UI[etb] ?? 9
      if (oa !== ob) return oa - ob
    }
    return natCmp(getTitle(sa) || '', getTitle(sb) || '')
  })
  // 图片编号徽标：continuity 占图片1，其余按桶序计数（与 buildRefLines 一致）
  const refNoOf = new Map<string, number>()
  {
    let no = 0
    for (const e of sortedIncoming) {
      const src = getSrc(e.source)
      const nt = src ? (src.data as { nodeType?: string } | undefined)?.nodeType : undefined
      const et = etOf(e)
      if (et === 'continuity' && (nt === 'image' || nt === 'video')) {
        no += 1
        refNoOf.set(e.id, no === 1 ? 1 : no) // 多条 continuity 极罕见：都标序
        no = 1 // 首条占图片1；第二条及以后在下面自然 2、3…
      } else if (src && (src.data as { nodeType?: string } | undefined)?.nodeType === 'image' && et !== 'context') {
        no += 1
        refNoOf.set(e.id, no)
      }
    }
  }

  return (
    <div className="space-y-1">
      <div className={`text-[10px] uppercase tracking-wide ${th.dim}`}>上游参考（{incoming.length}）</div>
      {sortedIncoming.map((e) => {
        const et = etOf(e)
        const w = wOf(e)
        const meta = EDGE_META[et] ?? EDGE_META.context
        const src = getSrc(e.source)
        const thumb = getThumb(src)
        const isVideoUrl = !!thumb && /\.(mp4|webm|mov)(\?|$)/i.test(thumb)
        const t = getTitle(src)
        return (
          <div key={e.id} className={`flex items-center gap-1.5 rounded-md border px-1.5 py-1 ${
            th.board ? 'border-zy-border/60 bg-zy-bg-soft/60' : 'border-white/8 bg-white/[0.02]'
          }`}>
            {thumb && !isVideoUrl ? (
              <img src={thumb} alt="" className="h-5 w-5 rounded object-cover shrink-0" />
            ) : thumb && isVideoUrl ? (
              <video src={thumb} muted playsInline preload="metadata"
                className="h-5 w-5 rounded object-cover shrink-0 pointer-events-none" />
            ) : (
              <span className="inline-block h-2 w-2 rounded-full shrink-0 ml-1.5" style={{ background: meta.color }} />
            )}
            {refNoOf.has(e.id) && (
              <Tooltip label="prompt 绑定区图片编号">
                <span className="text-[10px] font-mono shrink-0 px-1 rounded bg-indigo-500/15 text-indigo-300">
                  图{refNoOf.get(e.id)}
                </span>
              </Tooltip>
            )}
            <span className={`text-[10px] shrink-0 ${th.body}`}>{meta.short}·{w}</span>
            <Tooltip label={t} className="min-w-0 flex-1">
              <span className={`text-[10px] truncate ${th.dim}`}>{t}</span>
            </Tooltip>
            <Tooltip label="删除此连线">
              <button
                onClick={() => removeEdge(e.id)}
                className={`shrink-0 hover:text-red-400 ${th.faint}`}
              >
                <X className="w-3 h-3" />
              </button>
            </Tooltip>
          </div>
        )
      })}
    </div>
  )
}

/* ============================================================
 * 节点内联属性编辑区（选中时展开在节点下方）
 * ============================================================ */
function InlineNodeProperties({ nodeId, nodeType, data }: {
  nodeId: string
  nodeType: CanvasNodeType
  data: Record<string, unknown>
}) {
  const ctx = useContext(NodeCallbackContext)
  const t = useWfTheme()
  const [models, setModels] = useState<ModelOption[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const token = useAuthStore((s) => s.token)
  const modelType = NODE_TYPE_TO_MODEL_TYPE[nodeType]

  useEffect(() => {
    if (!modelType) return
    let cancelled = false
    setLoadingModels(true)
    fetch(`${API_BASE_URL}/api/client/models/by-type?type=${modelType}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then((r) => r.json())
      .then((res) => { if (!cancelled) setModels(res?.data?.models ?? []) })
      .catch(() => { if (!cancelled) setModels([]) })
      .finally(() => { if (!cancelled) setLoadingModels(false) })
    return () => { cancelled = true }
  }, [modelType, token])

  if (!ctx) return null
  const update = (key: string, value: unknown) => ctx.onChange(nodeId, { [key]: value })
  const isExecuting = ctx.executingNodeIds.has(nodeId)
  const isUploading = ctx.uploadingNodeIds.has(nodeId)
  const inputMode = (data.inputMode as string) || 'generate'

  /* text / note 保持原状（P6 反馈#1）：属性区仍是节点内展开（mt-2.5 border-t），
   * 不走气泡——文本/便签无媒体参数（模型/比例/时长），内联编辑更直接。
   * 气泡只用于媒体节点（image/video/audio/stitch） */
  const useBubble = nodeType === 'image' || nodeType === 'video' || nodeType === 'audio' || nodeType === 'stitch'

  return (
    <div
      className={
        useBubble
          ? /* demo 排版（媒体工作流节点 UI 复刻）：媒体节点属性编辑不在节点内展开，
             * 而是选中时弹出的浮动气泡。气泡比节点宽（left-1/2 -translate-x-1/2
             * w-[340px]，节点 300px——P6 反馈#3：气泡宽一点可展示更多 prompt），
             * 绝对定位在节点正下方 +8px，不占节点布局。nodrag 防拖动节点、
             * nowheel 滚轮独立、实底+边框+投影磨砂（气泡语言），z-20 盖过相邻节点 */
            `nowheel nodrag absolute left-1/2 top-[calc(100%+8px)] z-20 w-[340px] -translate-x-1/2 space-y-2 rounded-xl border p-2.5 text-left shadow-overlay ${
              t.board ? 'border-zy-border bg-zy-bg-elev' : 'border-white/15 bg-[#1a1a1a]'
            }`
          : `mt-2.5 space-y-2 border-t pt-2.5 ${t.divider}`
      }
    >
      {/* 气泡小箭头（指向节点，仅气泡模式渲染） */}
      {useBubble && (
        <span className={`absolute -top-[5px] left-1/2 h-2.5 w-2.5 -translate-x-1/2 rotate-45 border-l border-t ${
          t.board ? 'border-zy-border bg-zy-bg-elev' : 'border-white/15 bg-[#1a1a1a]'
        }`} />
      )}
      {/* 提示词（气泡模式：340px 宽 + 更高初始框——P6 反馈#3 展示更多 prompt） */}
      {nodeType !== 'note' && (
        <IMETextarea
          value={(data.prompt as string) || ''}
          onChange={(v) => update('prompt', v)}
          placeholder="描述要生成的内容..."
          className={`w-full rounded-lg px-2.5 py-1.5 text-[11px] resize-none ${
            useBubble ? 'min-h-[72px]' : 'min-h-[60px]'
          } max-h-40 overflow-y-auto focus:outline-none ${t.input}`}
        />
      )}

      {/* note 注释内容 */}
      {nodeType === 'note' && (
        <IMETextarea
          value={(data.noteHtml as string) || ''}
          onChange={(v) => update('noteHtml', v)}
          placeholder="输入注释内容..."
          className={`w-full rounded-lg px-2.5 py-1.5 text-[11px] resize-none min-h-[60px] max-h-32 overflow-y-auto focus:outline-none ${t.input}`}
        />
      )}

      {/* 模式切换 + 模型选择 + 执行/上传按钮（非 note） */}
      {nodeType !== 'note' && nodeType !== 'stitch' && (
        <>
          {/* generate / upload 模式切换（image / video / audio） */}
          {(nodeType === 'image' || nodeType === 'video' || nodeType === 'audio') && (
            <div className={`flex gap-1 rounded-lg p-0.5 ${t.board ? 'bg-zy-bg-soft' : 'bg-white/[0.03]'}`}>
              <button
                onClick={() => update('inputMode', 'generate')}
                className={`flex-1 px-2 py-0.5 rounded-md text-[10px] font-medium transition-colors ${
                  inputMode !== 'upload' ? t.badgeBg : `${t.dim} hover:opacity-70`
                }`}
              >
                AI 生成
              </button>
              <button
                onClick={() => update('inputMode', 'upload')}
                className={`flex-1 px-2 py-0.5 rounded-md text-[10px] font-medium transition-colors ${
                  inputMode === 'upload' ? t.badgeBg : `${t.dim} hover:opacity-70`
                }`}
              >
                上传本地
              </button>
            </div>
          )}

          {/* upload 模式：上传按钮 */}
          {inputMode === 'upload' ? (
            <label className={`flex items-center justify-center gap-1.5 w-full px-2.5 py-1.5 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${
              isUploading
                ? t.badgeIdle + ' cursor-wait'
                : t.btnPrimary
            }`}>
              {isUploading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
              {isUploading ? '上传中...' : '选择图片上传'}
              <input
                type="file"
                accept="image/png,image/jpeg,image/jpg,image/webp,image/gif,image/bmp"
                className="hidden"
                disabled={isUploading}
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file) ctx.onUploadImage(nodeId, file)
                  e.target.value = ''
                }}
              />
            </label>
          ) : (
            /* generate 模式：模型选择 + 执行按钮 */
            <>
            <div className="flex items-center gap-1.5">
              {loadingModels ? (
                <div className={`flex items-center gap-1 text-[10px] flex-1 ${t.dim}`}>
                  <Loader2 className="w-3 h-3 animate-spin" /> 加载模型...
                </div>
              ) : models.length > 0 ? (
                <select
                  value={(data.modelId as string) || ''}
                  onChange={(e) => update('modelId', e.target.value)}
                  className={`flex-1 min-w-0 rounded-lg px-2 py-1 text-[11px] focus:outline-none truncate ${t.select}`}
                >
                  <option value="" className={t.option}>选择模型</option>
                  {models.map((m) => (
                    <option key={m.id} value={String(m.id)} className={t.option}>
                      {m.name}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  value={(data.modelId as string) || ''}
                  onChange={(e) => update('modelId', e.target.value)}
                  className={`flex-1 min-w-0 rounded-lg px-2 py-1 text-[11px] focus:outline-none truncate ${t.select}`}
                >
                  <option value="" className={t.option}>暂无{modelType}模型</option>
                </select>
              )}

              <Tooltip label={isExecuting ? '停止执行（中止当前活跃的工作流流）' : '执行此节点（含上游依赖）'}>
                <button
                  onClick={() => {
                    // P2-5：执行中点击 = 停止（复用生成按钮，cancelExec abort 全部
                    // 活跃流——本节点 SSE 断开、后端取消在跑任务、节点复位已取消）
                    if (isExecuting) {
                      useFlowGraphStore.getState().cancelExec()
                      return
                    }
                    ctx.onExecuteNode(nodeId)
                  }}
                  disabled={!isExecuting && !(data.modelId as string)}
                  className={`shrink-0 flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors ${
                    isExecuting
                      ? 'border border-zy-danger/40 text-zy-danger hover:bg-zy-danger/10'
                      : (data.modelId as string)
                        ? t.btnPrimary
                        : t.badgeIdle + ' cursor-not-allowed'
                  }`}
                >
                  {isExecuting && (data.status as string) === 'running'
                    ? <Loader2 className="w-3 h-3 animate-spin" />
                    : isExecuting
                      ? <Square className="w-3 h-3" />
                      : <Play className="w-3 h-3" />}
                  {isExecuting && (data.status as string) === 'running' ? '停止' : isExecuting ? '停止排队' : '生成'}
                </button>
              </Tooltip>
            </div>
            {(['image', 'video', 'audio'] as const).includes(nodeType as 'image' | 'video' | 'audio') &&
              (data.modelId as string) && (
              <div className={`flex gap-2.5 text-[10px] ${t.faint}`}>
                <button
                  onClick={() => ctx.onSetDefaultModel(nodeType as 'image' | 'video' | 'audio', data.modelId as string, 'global')}
                  className={`transition-colors ${t.board ? 'hover:text-zy-accent' : 'hover:text-white/60'}`}
                >
                  设为全局默认
                </button>
                <button
                  onClick={() => ctx.onSetDefaultModel(nodeType as 'image' | 'video' | 'audio', data.modelId as string, 'board')}
                  className={`transition-colors ${t.board ? 'hover:text-zy-accent' : 'hover:text-white/60'}`}
                >
                  设为本画板默认
                </button>
              </div>
            )}
            </>
          )}
        </>
      )}

      {/* 成片节点专属执行区（P0 修复 2026-09）：stitch 不调模型（本地 ffmpeg 串接），
          旧 UI 误套用模型下拉区块导致生成按钮 disabled 永远灰死点不了。
          此处提供独立执行按钮：串接上游镜头生成成片，不校验 modelId */}
      {nodeType === 'stitch' && (
        <Tooltip label="按镜头顺序串接上游视频生成成片（不调模型）">
          <button
            onClick={() => ctx.onExecuteNode(nodeId)}
            disabled={isExecuting}
            className={`flex items-center justify-center gap-1.5 w-full px-2.5 py-1.5 rounded-lg text-[11px] font-medium transition-colors ${
              isExecuting
                ? t.badgeIdle + ' cursor-wait'
                : t.btnPrimary
            }`}
          >
            {isExecuting && (data.status as string) === 'running'
              ? <Loader2 className="w-3 h-3 animate-spin" />
              : <Play className="w-3 h-3" />}
            {isExecuting && (data.status as string) === 'running' ? '串接中...' : isExecuting ? '排队中' : '串接成片'}
          </button>
        </Tooltip>
      )}

      {/* image 节点属性：比例 / 清晰度 / 场景模式 / 变体数量（选项按模型能力矩阵动态渲染） */}
      {nodeType === 'image' && (() => {
        const sm = models.find((m) => String(m.id) === String(data.modelId || ''))
        const caps = resolveCaps(sm, 'image')
        return (
          <>
            <div className="grid grid-cols-3 gap-1.5">
              <PropSelect label="比例" value={clampToOptions((data.aspectRatio as string) || '1:1', caps.aspect_ratios)} onChange={(v) => update('aspectRatio', v)}
                options={caps.aspect_ratios} />
              <PropSelect label="清晰度" value={clampToOptions((data.resolution as string) || '1K', caps.resolutions)} onChange={(v) => update('resolution', v)}
                options={caps.resolutions} />
              <PropSelect label="场景" value={(data.sceneMode as string) || 'auto'} onChange={(v) => update('sceneMode', v)}
                options={[{ v: 'auto', l: '自动' }, { v: 'text-to-image', l: '文生图' }, { v: 'image-to-image', l: '图生图' }]} />
            </div>
            <PropSelect label="变体数量" value={String((data.numVariants as number) ?? 1)} onChange={(v) => update('numVariants', Number(v))}
              options={[{ v: '1', l: '1张' }, { v: '2', l: '2张' }, { v: '4', l: '4张(2×2)' }]} />
          </>
        )
      })()}

      {/* video 节点属性：比例 / 清晰度 / 时长 / 参考模式（选项按模型能力矩阵动态渲染） */}
      {nodeType === 'video' && (() => {
        const sm = models.find((m) => String(m.id) === String(data.modelId || ''))
        const caps = resolveCaps(sm, 'video')
        return (
          <div className="grid grid-cols-2 gap-1.5">
            <PropSelect label="比例" value={clampToOptions((data.aspectRatio as string) || '16:9', caps.aspect_ratios)} onChange={(v) => update('aspectRatio', v)}
              options={caps.aspect_ratios} />
            <PropSelect label="清晰度" value={clampToOptions((data.resolution as string) || '720p', caps.resolutions)} onChange={(v) => update('resolution', v)}
              options={caps.resolutions} />
            <PropSelect label="时长(秒)" value={clampToOptions((data.duration as string) || '5', sortedDurations(caps.durations))} onChange={(v) => update('duration', v)}
              options={sortedDurations(caps.durations)} />
            <PropSelect label="参考模式" value={(data.referenceMode as string) || 'auto'} onChange={(v) => update('referenceMode', v)}
              options={[{ v: 'auto', l: '自动' }, { v: 'first_frame', l: '首帧' }, { v: 'first_last_frames', l: '首尾帧' }, { v: 'omni_reference', l: '全参考' }]} />
          </div>
        )
      })()}

      {/* 错误信息 */}
      {!!data.errorMessage && (
        <p className="text-[10px] text-red-400/80 line-clamp-2">{String(data.errorMessage)}</p>
      )}

      {/* 上游参考列表：引用文本已直接写入 prompt（boardStore 同步），此处仅展示与删线 */}
      {nodeType !== 'note' && (
        <UpstreamRefs nodeId={nodeId} />
      )}
    </div>
  )
}

/* 比例串归一化："16:9" → "16 / 9"（CSS aspectRatio 要求空格分隔），
   未知值兜底 fallback；宽高比转数值防除零（"0:0" 等脏数据） */
function normAR(ar: string | undefined, fallback = '16 / 9'): string {
  if (!ar) return fallback
  const m = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(ar.trim())
  if (!m) return fallback
  const w = Number(m[1])
  const h = Number(m[2])
  if (!w || !h) return fallback
  return `${w} / ${h}`
}

/* 紧凑属性下拉（内联属性区使用） */
function PropSelect({ label, value, onChange, options }: {
  label: string
  value: string
  onChange: (v: string) => void
  options: Array<string | { v: string; l: string }>
}) {
  const t = useWfTheme()
  return (
    <label className="flex flex-col gap-0.5">
      <span className={`text-[10px] uppercase tracking-wide ${t.dim}`}>{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`rounded px-1.5 py-1 text-[10px] focus:outline-none ${t.select}`}
      >
        {options.map((o) => {
          const v = typeof o === 'string' ? o : o.v
          const l = typeof o === 'string' ? o : o.l
          return <option key={v} value={v} className={t.option}>{l}</option>
        })}
      </select>
    </label>
  )
}

/* ============================================================
 * 自定义节点渲染组件
 * ============================================================ */
/** R72 continuity 接续段数提示：沿 continuity 入边向上数**无资产锚定的连续接续段数**。
 *  语义修正（P1 验收）：链上节点只要还有 character/scene/style/reference 入边
 *  （资产锚点在场），画面就有身份锚——不计入漂移风险。只有"裸接续"（连续多镜
 *  仅靠尾帧链传画面，无任何参考图重锚）才真正累积漂移，>3 段提示。
 *  长片（10分钟+）场景：每 3-4 镜重锚一次即可安全续接百镜，不再全链误报 */
function ContinuityChainBadge({ nodeId }: { nodeId: string }) {
  const edges = useEdges<Edge>()
  const chainDepth = useMemo(() => {
    // continuity 入边映射 + 各节点是否有资产锚定（character/scene/style/prop/reference 入边）
    const contIn = new Map<string, string | undefined>()
    const anchored = new Set<string>()
    for (const e of edges) {
      const et = ((e.data ?? {}) as { edgeType?: string }).edgeType
      if (et === 'continuity' && !contIn.has(e.target)) contIn.set(e.target, e.source)
      if (et && et !== 'continuity' && et !== 'shot' && et !== 'context') anchored.add(e.target)
    }
    // 向上数"裸接续"段数：遇资产锚定节点即止（锚定节点本身就是安全重锚点）
    let depth = 0
    let cur: string | undefined = nodeId
    const seen = new Set<string>()
    while (cur && contIn.has(cur) && !seen.has(cur) && !anchored.has(cur)) {
      seen.add(cur)
      depth += 1
      cur = contIn.get(cur)
    }
    return depth
  }, [edges, nodeId])
  if (chainDepth <= 3) return null
  return (
    <Tooltip
      label={`裸接续已达 ${chainDepth} 段（无角色/场景参考锚定，仅尾帧链续画）——误差逐段累积易画面漂移。建议从角色/场景定妆图重锚（拉 character/scene 边后此提示自动消除）`}
    >
      <span className="shrink-0 mt-1 flex items-center text-amber-400">
        <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 fill-current"><path d="M12 2L1 21h22L12 2zm0 4l7.53 13H4.47L12 6zm-1 5v4h2v-4h-2zm0 6v2h2v-2h-2z"/></svg>
      </span>
    </Tooltip>
  )
}

/** R72 成片节点预览：成片播放 + 镜头时间轴缩略条（shot 边上游视频各取一帧）
 *  + transition / colorMatch 设置开关。产物存 data.video（node_success 事件回填） */
function StitchPreview({ nodeId }: { nodeId: string }) {
  const t = useWfTheme()
  const edges = useEdges<Edge>()
  const nodes = useNodes<Node>()
  const ctx = useContext(NodeCallbackContext)
  const data = (nodes.find((n) => n.id === nodeId)?.data ?? {}) as Record<string, unknown>
  const video = data.video as { url?: string } | null | undefined
  const transition = (data.transition as 'cut' | 'fade') || 'cut'
  const colorMatch = !!(data.colorMatch as boolean)

  // shot 边上游（镜头时间轴：按 shotGroup/shotIndex 排序取缩略）
  const shotThumbs = useMemo(() => {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]))
    const shots = edges
      .filter((e) => e.target === nodeId)
      .map((e) => {
        const et = ((e.data ?? {}) as { edgeType?: string }).edgeType
        return et === 'shot' ? nodeMap.get(e.source) : null
      })
      .filter((n): n is Node => !!n)
      // P0：同一镜头可能存在历史重复边（connectNodes 去重 bug 落盘），按节点 id 去重
      .filter((n, i, arr) => arr.findIndex((x) => x.id === n.id) === i)
      .map((n) => {
        const d = (n.data ?? {}) as Record<string, unknown>
        const thumb =
          (d.lastFrameDisplayUrl as string)
          || (d.outputUrl as string)
          || ((d.video as { url?: string })?.url as string)
          || ''
        return {
          id: n.id,
          title: (d.title as string) || n.id,
          group: (d.shotGroup as string) || '',
          index: (d.shotIndex as number) ?? 9999,
          thumb,
          qualityFlags: (d.qualityFlags as string[]) ?? [],
        }
      })
      .sort((a, b) => a.group.localeCompare(b.group, 'zh') || a.index - b.index)
    return shots
  }, [edges, nodes, nodeId])

  // 成片比例：取首个镜头的 aspectRatio（镜头缺省时兜底 16:9）——
  // 成片由 ffmpeg 串接上游镜头而来，宽高比与镜头一致
  const stitchAR = normAR(
    (shotThumbs.length > 0
      ? ((nodes.find((n) => n.id === shotThumbs[0].id)?.data ?? {}) as Record<string, unknown>).aspectRatio as string | undefined
      : undefined),
    '16 / 9',
  )

  return (
    /* demo 排版：st-body（镜头缩略条 + 播放条） */
    <div className="space-y-2">
      {/* 成片预览：比例跟随首个镜头的 aspectRatio（成片由上游镜头串接而来，
          上游全竖屏时成片也是竖的），object-contain 完整显示 */}
      {video?.url ? (
        <video src={video.url} className="w-full rounded-xl border border-zy-border/60 bg-black/40 object-contain" style={{ aspectRatio: stitchAR }} controls />
      ) : (
        <div className={`flex h-24 items-center justify-center gap-2 rounded-xl border ${t.board ? 'border-zy-border/60 bg-zy-bg-soft/60' : 'border-white/8 bg-white/[0.03]'} ${t.faint}`}>
          <Clapperboard className="w-7 h-7" />
          <span className="text-[10px]">
            {shotThumbs.length > 0 ? `${shotThumbs.length} 个镜头待串接` : '拉「镜头顺序」线连入视频镜头'}
          </span>
        </div>
      )}

      {/* 镜头时间轴缩略条（demo st-shots：76×44 缩略 + 序号角标 + 空位占位） */}
      {shotThumbs.length > 0 && (
        <div className="flex gap-1.5 overflow-x-auto pb-0.5">
          {shotThumbs.map((s, i) => (
            <Tooltip
              key={s.id}
              label={`${s.title}${s.qualityFlags.length > 0 ? `（质检：${s.qualityFlags.join('/')}，建议重生成）` : ''}`}
            >
              <div
                className={`relative h-11 w-[76px] shrink-0 overflow-hidden rounded-md border ${
                  s.qualityFlags.length > 0 ? 'border-amber-400/70' : t.board ? 'border-zy-border/60' : 'border-white/10'
                }`}
              >
                {s.thumb && !/\.(mp4|webm|mov)(\?|$)/i.test(s.thumb) ? (
                  <img src={s.thumb} alt="" className="h-full w-full object-cover" />
                ) : s.thumb ? (
                  <video src={s.thumb} muted playsInline preload="metadata" className="h-full w-full object-cover" />
                ) : (
                  <div className={`flex h-full w-full items-center justify-center text-[10px] ${t.faint}`}>镜{s.index}</div>
                )}
                <span className="absolute right-0.5 bottom-0.5 rounded bg-black/70 px-1 text-[8px] tabular-nums text-white/80">{String(i + 1).padStart(2, '0')}</span>
                {s.qualityFlags.length > 0 && (
                  <span className="absolute left-0.5 top-0.5 rounded bg-amber-400/90 px-0.5 text-[8px] text-black">⚠</span>
                )}
              </div>
            </Tooltip>
          ))}
        </div>
      )}

      {/* 设置：转场 + 调色（demo st-play 同行紧凑风格） */}
      <div className="flex items-center gap-2">
        <Tooltip label="段间转场：cut=硬切（无重编码，快）/ fade=叠化 0.3s">
          <button
            onClick={(e) => {
              e.stopPropagation()
              ctx?.onChange(nodeId, { transition: transition === 'cut' ? 'fade' : 'cut' })
            }}
            className={`flex-1 rounded-md border px-2 py-1 text-[10px] transition-colors ${t.btnGhost}`}
          >
            转场：{transition === 'cut' ? '硬切' : '叠化 0.3s'}
          </button>
        </Tooltip>
        <Tooltip label="统一调色：eq 统一 gamma/饱和度/对比度（压掉分段色温漂移）">
          <button
            onClick={(e) => {
              e.stopPropagation()
              ctx?.onChange(nodeId, { colorMatch: !colorMatch })
            }}
            className={`flex-1 rounded-md border px-2 py-1 text-[10px] transition-colors ${
              colorMatch
                ? 'border-cyan-400/40 bg-cyan-500/10 text-cyan-300'
                : t.btnGhost
            }`}
          >
            统一调色{colorMatch ? ' 开' : ' 关'}
          </button>
        </Tooltip>
      </div>
    </div>
  )
}

export function CanvasNodeView({ id, data, type, selected, dragging }: NodeProps) {
  const ctx = useContext(NodeCallbackContext)
  const t = useWfTheme()
  /* P6 反馈#4：dragging（React Flow NodeProps 注入，拖动期间为 true）——
   * 拖动中隐藏属性气泡：气泡跟随节点移动视觉抖动，且拖动意图是挪位置
   * 不是编辑参数。selected 保持，松手气泡即复现 */
  /* 扁平架构：画板上 wf 节点的 React Flow type 恒为 'wf'，真实画布类型
   * （text/image/video/audio/note）存于 data.nodeType（boardStore.addNode 写入） */
  const canvasType = (
    type === 'wf' ? ((data?.nodeType as CanvasNodeType) || 'text') : type
  ) as CanvasNodeType
  const meta = NODE_TYPE_META[canvasType] ?? NODE_TYPE_META.note
  const Icon = meta.icon
  const title = (data?.title as string) || meta.label
  const subtitle = (data?.subtitle as string) || ''
  const status = (data?.status as string) || 'idle'
  const progress = (data?.progress as number) ?? 0
  const retry = (data?.retry as number) ?? 0
  const consistencyScore = (data?.consistencyScore as number) ?? undefined
  const prompt = (data?.prompt as string) || ''
  // P6 反馈#1：text/note 头部保持原样式（图标盒+副标题+散装状态点）
  const useLegacyHead = canvasType === 'text' || canvasType === 'note'
  // P3 验收修复：outputUrl 回退按节点类型分流——video 节点 video.url 优先
  // （旧链 image.url 在前，节点改类型/历史数据并存时视频节点显示错图片）
  const outputUrl =
    (data?.outputUrl as string) ||
    (canvasType === 'video'
      ? ((data?.video as { url?: string })?.url as string)
      : (canvasType === 'image'
          ? ((data?.image as { url?: string })?.url as string)
          : ((data?.image as { url?: string })?.url as string) || ((data?.video as { url?: string })?.url as string)))
  const isNote = canvasType === 'note'
  const nodeWidth = canvasType === 'image' || canvasType === 'video' ? 'w-[300px]' : 'w-[280px]'

  // 历史轮播：图生图/视频多次生成结果追加到历史，新结果不覆盖旧结果（对标 open-canvas）
  const imageOutputs = (data?.imageOutputs as CanvasNodeMedia[] | undefined) ?? []
  const selectedImageIndex = (data?.selectedImageIndex as number) ?? 0
  const [dragOver, setDragOver] = useState(false)

  /* 拖拽上传：图片文件拖到 image 节点预览区即上传（自动切 upload 模式） */
  const onDropImage = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'))
    if (file && ctx) {
      ctx.onChange(id, { inputMode: 'upload' })
      ctx.onUploadImage(id, file)
    }
  }
  const currentImage = imageOutputs[selectedImageIndex]
  const videoHistory = (data?.videoHistory as CanvasNodeMedia[] | undefined) ?? []
  const selectedVideoIndex = (data?.selectedVideoIndex as number) ?? 0
  const currentVideo = videoHistory[selectedVideoIndex]
  const imgUrl = currentImage?.url || outputUrl
  const vidUrl = currentVideo?.url || outputUrl
  // §6.3 失效产物惰性校验：仅当前预览主 url（image 看 imgUrl、video 看 vidUrl）
  const previewMissing = useMediaMissing(canvasType === 'video' ? vidUrl : imgUrl)

  return (
    <div
      className={`group/node relative cursor-grab overflow-visible rounded-xl border p-2.5 transition-all duration-200 ${nodeWidth} ${t.card} ${
        selected ? t.cardSelected : ''
      } ${canvasType === 'image' && dragOver ? 'border-zy-accent' : ''}`}
      onDragOver={canvasType === 'image' ? (e) => {
        // 必须 preventDefault 否则浏览器按"禁止放置"渲染光标并闪烁
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDragOver(true)
      } : undefined}
      onDragLeave={canvasType === 'image' ? (e) => {
        // relatedTarget 判断：仅当真正离开卡片（进入卡片外）才取消高亮——
        // 否则进入子元素（img/按钮）也触发 dragleave，高亮抖动/闪烁
        const rt = e.relatedTarget as globalThis.Node | null
        if (!e.currentTarget.contains(rt)) setDragOver(false)
      } : undefined}
      onDrop={canvasType === 'image' ? onDropImage : undefined}
    >
      {/* 顶部径向渐变光晕（参考 open-canvas；画板主题不带——画板节点无光晕语言） */}
      {!t.board && (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-20 bg-[radial-gradient(circle_at_top,rgba(255,255,255,0.06),transparent_68%)] rounded-t-2xl" />
      )}

      {/* 输入手柄（左侧，note 不需要） */}
      {!isNote && (
        <Handle
          type="target"
          position={Position.Left}
          className={`!w-2.5 !h-2.5 ${t.handle}`}
        />
      )}

      {/* 节点头部。两种排版（P6 反馈#1：text/note 保持原状）：
        * - 媒体节点（image/video/audio/stitch）：demo 紧凑单行——小图标+标题+状态 chip
        * - text/note：原样式——图标盒 + 大标题 + 副标题 + 右侧散装状态点 */}
      {useLegacyHead ? (
        /* ---------- 原样式头部（text/note，保持不变） ---------- */
        <div className="relative mb-2.5 flex items-start gap-2.5">
          <div className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${meta.iconBg} ${meta.accent}`}>
            <Icon className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <NodeTitleInput nodeId={id} title={title} className={`block text-sm font-medium ${t.title}`} />
              <ShotBadge
                shotIndex={data?.shotIndex as number | undefined}
                shotGroup={data?.shotGroup as string | undefined}
                onChange={(v) => ctx?.onChange(id, { shotIndex: v })}
              />
            </div>
            {subtitle && <span className={`block text-[11px] truncate mt-0.5 ${t.subtitle}`}>{subtitle}</span>}
          </div>
          {status === 'pending' && <span className={`w-2 h-2 rounded-full shrink-0 mt-1 animate-pulse ${t.dot}`} />}
          {status === 'queued' && <span className="w-2 h-2 rounded-full bg-amber-400/80 shrink-0 mt-1 animate-pulse" />}
          {status === 'running' && <Loader2 className={`w-3.5 h-3.5 animate-spin shrink-0 mt-1 ${t.dim}`} />}
          {status === 'success' && <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0 mt-1" />}
          {status === 'error' && <span className="w-2 h-2 rounded-full bg-red-400 shrink-0 mt-1" />}
          {/* P2-6：跳过态（灰环）——非成功非失败：上传复用/上游失败闸门跳过。
              区别于绿色成功点，避免用户误判已生成 */}
          {status === 'skipped' && (
            <Tooltip label="本节点未执行（复用已有输出或上游失败被跳过）">
              <span className={`flex h-3.5 shrink-0 mt-1 items-center text-[10px] ${t.faint}`}>
                <span className={`w-2 h-2 rounded-full border shrink-0 ${t.board ? 'border-zy-text-dim' : 'border-white/40'}`} />
                <span className="ml-0.5">跳过</span>
              </span>
            </Tooltip>
          )}
        </div>
      ) : (
        /* ---------- demo 紧凑头部（媒体节点） ---------- */
        <div className="relative mb-1.5 flex items-center gap-1.5 px-0.5">
          <Icon className={`h-3.5 w-3.5 shrink-0 ${t.faint}`} />
          <NodeTitleInput nodeId={id} title={title} className={`text-[11.5px] font-medium ${t.title}`} />
          <ShotBadge
            shotIndex={data?.shotIndex as number | undefined}
            shotGroup={data?.shotGroup as string | undefined}
            onChange={(v) => ctx?.onChange(id, { shotIndex: v })}
          />
          <ContinuityChainBadge nodeId={id} />
          {status === 'success' && consistencyScore !== undefined && (
            <Tooltip label="一致性评分">
              <span
                className="ml-0.5 shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-medium tabular-nums"
                style={{
                  background: consistencyScore >= 0.7 ? 'rgba(52,211,153,0.12)' : 'rgba(251,191,36,0.12)',
                  color: consistencyScore >= 0.7 ? 'rgb(110,231,183)' : 'rgb(253,224,71)',
                }}
              >
                {(consistencyScore * 100).toFixed(0)}%
              </span>
            </Tooltip>
          )}
          <NodeStatusChip status={status} progress={progress} retry={retry} />
        </div>
      )}

      {/* FR-1.5：实时进度条 */}
      {status === 'running' && (
        <div className="mb-2">
          {progress > 0 ? (
            <>
              <div className={`mb-1 flex items-center justify-between text-[10px] ${t.dim}`}>
                <span className="flex items-center gap-1">
                  {retry > 0 && <span className="text-amber-400/80">重试 {retry}/3</span>}
                  {retry > 0 && <span className={t.faint}>·</span>}
                  <span>生成中</span>
                </span>
                <span className="tabular-nums">{progress}%</span>
              </div>
              <div className={`h-1 rounded-full overflow-hidden ${t.track}`}>
                <div
                  className={`h-full rounded-full transition-all duration-300 ease-out ${retry > 0 ? 'bg-amber-400/60' : 'bg-zy-accent'}`}
                  style={{ width: `${progress}%` }}
                />
              </div>
            </>
          ) : (
            <div className={`h-1 rounded-full overflow-hidden ${t.track}`}>
              <div className="h-full w-1/4 rounded-full bg-zy-accent/60 animate-pulse" />
            </div>
          )}
        </div>
      )}

      {/* 节点内容区 */}
      <div className="relative space-y-1.5">
        {prompt && !selected && (
          <p className={`text-[12px] line-clamp-3 leading-relaxed ${t.body}`}>{prompt}</p>
        )}

        {/* note 内容 */}
        {isNote && (data?.noteHtml as string) && !selected && (
          <div className="rounded-lg border border-amber-400/15 bg-amber-500/5 p-2.5">
            <p className="text-[12px] text-amber-200/70 line-clamp-5 leading-relaxed whitespace-pre-wrap">
              {data.noteHtml as string}
            </p>
          </div>
        )}

        {/* image 预览区（支持历史轮播；拖拽上传处理在卡片层）。
            容器比例跟随节点 aspectRatio 属性（默认 1:1），object-contain 保比例
            完整显示不裁剪——竖图/横图不再被方形容器裁成中间块 */}
        {canvasType === 'image' && (
          <div
            className={`relative overflow-hidden rounded-xl border bg-black/40 transition-colors ${t.board ? 'border-zy-border/60' : 'border-white/8'}`}
            style={{ aspectRatio: normAR((data.aspectRatio as string) || '1:1') }}
          >
            {imgUrl ? (
              previewMissing ? (
                /* §6.3 失效占位：不自动清 url（文件可能被移回来） */
                <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-1 text-amber-400/80">
                  <ImageIcon className="w-8 h-8" />
                  <span className="text-[10px]">产物丢失（文件已被移动或删除）</span>
                  <span className="text-[9px] text-zy-text-dim">重新生成或从产物面板找回</span>
                </div>
              ) : (
                <img src={imgUrl} alt={title} className="w-full h-full object-contain" draggable={false} />
              )
            ) : (
              <div className={`flex h-full min-h-[140px] flex-col items-center justify-center gap-1 ${t.faint}`}>
                <ImageIcon className="w-10 h-10" />
                <span className="text-[10px]">拖拽图片到此上传</span>
              </div>
            )}
            {dragOver && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-zy-accent/15 backdrop-blur-[1px]">
                <span className="rounded-md bg-black/70 px-2 py-1 text-[11px] text-white">松开上传图片</span>
              </div>
            )}
            {imageOutputs.length > 1 && (
              <>
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    // 显示=发送（2026-11-06 用户定稿）：切历史条目时同步 outputUrl/image
                    // ——下游上传/上游缩略图取的都是 outputUrl，必须与展示一致
                    const idx = Math.max(0, selectedImageIndex - 1)
                    const m = imageOutputs[idx]
                    ctx?.onChange(id, m ? { selectedImageIndex: idx, outputUrl: m.url, image: m } : { selectedImageIndex: idx })
                  }}
                  disabled={selectedImageIndex <= 0}
                  className="absolute left-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6 rounded-full bg-black/60 text-white/80 hover:bg-black/80 disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    // 显示=发送：同上，右切同步
                    const idx = Math.min(imageOutputs.length - 1, selectedImageIndex + 1)
                    const m = imageOutputs[idx]
                    ctx?.onChange(id, m ? { selectedImageIndex: idx, outputUrl: m.url, image: m } : { selectedImageIndex: idx })
                  }}
                  disabled={selectedImageIndex >= imageOutputs.length - 1}
                  className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6 rounded-full bg-black/60 text-white/80 hover:bg-black/80 disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
                <span className="absolute bottom-1 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded-full bg-black/70 text-[10px] text-white/70 tabular-nums">
                  {selectedImageIndex + 1}/{imageOutputs.length}
                </span>
                <MediaHistoryDeleteButton id={id} kind="image" index={selectedImageIndex} />
              </>
            )}
          </div>
        )}

        {/* 变体网格已删（2026-11-06 用户定稿）：候选全部进历史轮播（左右箭头翻看），
            节点只展示选中的那一张（默认最新）——显示=发送：下游上传的就是这张。
            重新生成入口统一走头部按钮（FR-1.5 内联按钮已放开多变体条件） */}

        {/* video 预览区（支持历史轮播）。容器比例跟随节点 aspectRatio（默认 16:9），
            object-contain 完整显示——9:16 竖屏视频不再被横幅容器裁掉上下 */}
        {canvasType === 'video' && (
          <div className={`relative overflow-hidden rounded-xl border bg-black/40 ${t.board ? 'border-zy-border/60' : 'border-white/8'}`} style={{ aspectRatio: normAR((data.aspectRatio as string) || '16:9') }}>
            {vidUrl ? (
              previewMissing ? (
                /* §6.3 失效占位：不自动清 url（文件可能被移回来） */
                <div className="flex h-full min-h-[100px] flex-col items-center justify-center gap-1 text-amber-400/80">
                  <Video className="w-8 h-8" />
                  <span className="text-[10px]">产物丢失（文件已被移动或删除）</span>
                  <span className="text-[9px] text-zy-text-dim">重新生成或从产物面板找回</span>
                </div>
              ) : (
                <video src={vidUrl} className="w-full h-full object-contain" controls />
              )
            ) : (
              <div className={`flex h-full min-h-[100px] items-center justify-center ${t.faint}`}>
                <Video className="w-10 h-10" />
              </div>
            )}
            {videoHistory.length > 1 && (
              <>
                <button
                  onClick={(e) => { e.stopPropagation(); ctx?.onChange(id, { selectedVideoIndex: Math.max(0, selectedVideoIndex - 1) }) }}
                  disabled={selectedVideoIndex <= 0}
                  className="absolute left-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6 rounded-full bg-black/60 text-white/80 hover:bg-black/80 disabled:opacity-30 disabled:cursor-not-allowed z-10"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); ctx?.onChange(id, { selectedVideoIndex: Math.min(videoHistory.length - 1, selectedVideoIndex + 1) }) }}
                  disabled={selectedVideoIndex >= videoHistory.length - 1}
                  className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6 rounded-full bg-black/60 text-white/80 hover:bg-black/80 disabled:opacity-30 disabled:cursor-not-allowed z-10"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
                <span className="absolute bottom-1 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded-full bg-black/70 text-[10px] text-white/70 tabular-nums pointer-events-none">
                  {selectedVideoIndex + 1}/{videoHistory.length}
                </span>
                <MediaHistoryDeleteButton id={id} kind="video" index={selectedVideoIndex} />
              </>
            )}
          </div>
        )}

        {/* text 输出 */}
        {canvasType === 'text' && (data?.plainText as string) && (
          <div className={`rounded-lg border p-2.5 ${t.board ? 'border-zy-border/60 bg-zy-bg-soft/60' : 'border-white/8 bg-white/[0.03]'}`}>
            <p className={`text-[11px] line-clamp-4 leading-relaxed italic ${t.board ? 'text-zy-text-dim' : 'text-white/45'}`}>
              {(data.plainText as string).slice(0, 120)}
            </p>
          </div>
        )}

        {/* audio 占位 */}
        {canvasType === 'audio' && !outputUrl && (
          <div className={`flex h-16 items-center justify-center rounded-xl border ${t.board ? 'border-zy-border/60 bg-zy-bg-soft/60' : 'border-white/8 bg-white/[0.03]'} ${t.faint}`}>
            <Music className="w-8 h-8" />
          </div>
        )}

        {/* R72 成片节点：成片预览 + 镜头时间轴缩略条 */}
        {canvasType === 'stitch' && (
          <StitchPreview nodeId={id} />
        )}
      </div>

      {/* demo 排版：底部 tag 行——类型 tag + 动态 tag（模型/上传/变体/镜头数），
          hover 才显重新生成按钮（保持卡片干净，选中/成功后可直接重执行） */}
      <div className={`mt-2 flex items-center gap-1.5 text-[10px] ${t.faint}`}>
        <span className={`shrink-0 rounded-[5px] px-1.5 py-0.5 ${t.board ? 'bg-zy-bg-soft text-zy-text-dim' : 'bg-white/[0.06] text-white/50'}`}>
          {meta.short}
        </span>
        {(data?.inputMode as string) === 'upload' && (
          <span className={`shrink-0 rounded-[5px] px-1.5 py-0.5 ${t.board ? 'bg-zy-bg-soft text-zy-text-dim' : 'bg-white/[0.06] text-white/50'}`}>本地</span>
        )}
        {imageOutputs.length > 1 && (
          <span className={`shrink-0 rounded-[5px] px-1.5 py-0.5 ${t.board ? 'bg-zy-bg-soft text-zy-text-dim' : 'bg-white/[0.06] text-white/50'}`}>{imageOutputs.length} 张</span>
        )}
        {videoHistory.length > 1 && (
          <span className={`shrink-0 rounded-[5px] px-1.5 py-0.5 ${t.board ? 'bg-zy-bg-soft text-zy-text-dim' : 'bg-white/[0.06] text-white/50'}`}>{videoHistory.length} 版</span>
        )}
        {!!data?.errorMessage && (
          <Tooltip label={String(data.errorMessage)}>
            <span className="shrink-0 rounded-[5px] bg-red-500/12 px-1.5 py-0.5 text-red-400">失败</span>
          </Tooltip>
        )}
        <span className="flex-1" />
        {/* FR-1.5：内联重新生成（所有非 note 节点，成功/失败后可重新执行） */}
        {!isNote && (status === 'success' || status === 'error') && (
          <Tooltip label="重新执行此节点（含上游依赖）">
            <button
              onClick={(e) => { e.stopPropagation(); ctx?.onExecuteNode(id) }}
              disabled={ctx?.executingNodeIds.has(id) ?? false}
              className={`flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${t.btnGhost}`}
            >
              <RefreshCw className="h-2.5 w-2.5" />
              重新生成
            </button>
          </Tooltip>
        )}
      </div>

      {/* 选中时弹出属性气泡（demo 排版：参数与 prompt 不占节点布局，
          点击节点出现浮动编辑气泡，取消选中即收起；拖动中隐藏——P6 反馈#4）。
          text/note 保持节点内展开原状（P6 反馈#1），不走气泡 */}
      {selected && !dragging && (
        <InlineNodeProperties nodeId={id} nodeType={canvasType} data={(data ?? {}) as Record<string, unknown>} />
      )}

      {/* 输出手柄（右侧）
       * 2026-11-06 用户定稿：全部语义手柄常驻显示（原 style/scene/prop/reference
       * 为 hover/选中才展开——用户反馈"不要悬停展示"）。拖线语义由手柄决定，
       * 无选择步骤。非媒体节点：单一 source handle（语义为上下文注入，兼容旧画板） */}
      {canvasType === 'image' || canvasType === 'video' ? (
        CANVAS_SOURCE_HANDLES
          .filter((h) => !h.videoOnly || canvasType === 'video')
          .map((h, i) => (
          <Handle
            key={h.id}
            type="source"
            position={Position.Right}
            id={h.id}
            title={h.label}
            style={{ top: `${28 + i * 16}px`, background: h.color }}
            className={`wf-handle-hit wf-handle-named !w-2 !h-2 !border-2 ${t.board ? '!border-zy-bg-elev' : '!border-white/25'}`}
          />
        ))
      ) : (
        <Handle
          type="source"
          position={Position.Right}
          className={`!w-2.5 !h-2.5 ${t.handle}`}
        />
      )}
    </div>
  )
}
