import { create } from 'zustand'
import {
  applyNodeChanges,
  applyEdgeChanges,
  MarkerType,
  type Node,
  type NodeChange,
  type Edge,
  type EdgeChange,
  type Viewport,
} from '@xyflow/react'
import type { ProjectHandle } from '@/lib/fs'
import { findGridSlot, GRID_CELL_W, GRID_CELL_H } from '@/lib/boardGrid'
import { useAppStore } from '@/store/useAppStore'
import { useDialogStore } from '@/store/useDialogStore'
import { useCommandOutputStore } from '@/store/useCommandOutputStore'
import { createDefaultCanvasNodeData, type CanvasNodeType, type CanvasEdgeType } from '@/lib/canvas/types'
import { buildRefLines, applyRefLines, isMediaNode, numberedTitle } from '@/lib/canvas/refLines'
import { layoutExistingNodes } from '@/lib/canvas/layout'
import { EDGE_TYPE, CANVAS_SOURCE_HANDLES, handleColorOf } from '@/components/canvas/workflow/CanvasEdge'
import type { CanvasConnectResult } from '@/lib/canvasBridge'
import { canvasToast } from '@/components/canvas/toast'
import { computeFlowGroups, groupSrcFlowVote, freshBaseFor, collectZyflowPaths, type FlowGroup } from '@/lib/canvas/flowGrouping'

/**
 * 统一画板工作台（P1a 骨架 + P1b 持久化）
 *
 * 核心模型：画板 = 当前打开的工作集（空间化标签页），目录/侧栏才是全部真相。
 * 节点三态：
 * - expanded: 展开全文（标题栏拖拽 + 内容区）
 * - icon:     最小化为图标（整体可拖，点击展开）
 * - closed:   关闭（不在画布上，归档到 closedRecords 保留 rect，可从侧栏重开恢复原位）
 *
 * 持久化（P1b）：画板状态防抖写入项目根目录 .zyboard（JSON），项目挂载时自动恢复。
 * P1c 接入 SSE 制品流。
 */

/** 画板持久化文件（存放于项目根目录/默认工作目录） */
export const BOARD_FILE = '.zyboard'
/** 持久化格式版本（v2：新增 edges——工作流节点连线扁平化，随画板一起落盘） */
const BOARD_VERSION = 2
/** 工作流模板文件扩展名（第三阶段-11：画板 wf 子图可收起存为目录内独立文件，
 *  与其他文件节点一样在文件树展示，双击重新铺开；复制到其他工作目录即复用） */
export const FLOW_FILE_EXT = '.zyflow'
const FLOW_FILE_VERSION = 1

/** .zyflow 文件结构：wf 节点 + wf↔wf 连线的骨架（无运行时态、无文件节点） */
interface FlowFileData {
  version: number
  nodes: Array<Pick<BoardNode, 'id' | 'type' | 'position' | 'data' | 'style' | 'dragHandle'>>
  edges: BoardEdgeData[]
}

/** 画板节点类型（对应 .zyboard 中的制品种类） */
export type BoardNodeKind =
  | 'doc'
  | 'sheet'
  | 'ppt'
  | 'mind'
  | 'chart'
  | 'ui'
  | 'code'
  | 'browser'
  | 'terminal'
  | 'wf'

/** 节点显示状态（closed 态不在画布上，见 ClosedRecord） */
export type BoardNodeState = 'expanded' | 'icon'

/** 扩展名 → 画板节点类型（侧栏目录点击 & 制品流桥接共用）
 *  第六十六轮（批次 C 扁平化）：工作流节点与文件节点同画布平铺（kind='wf'，
 *  React Flow type='wf'），.canvas.json 不再特殊——归 code 显示 JSON 源码 */
export function kindForFile(name: string): BoardNodeKind {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  // 第三阶段-11：.zyflow 工作流文件——双击铺开 wf 子图（openFlowFile 拦截），不建普通节点
  if (ext === 'zyflow') return 'wf'
  if (['md', 'markdown', 'docx', 'doc', 'rtf'].includes(ext)) return 'doc'
  if (['csv', 'xlsx', 'xls'].includes(ext)) return 'sheet'
  if (['pptx', 'ppt'].includes(ext)) return 'ppt'
  if (['xmind', 'mm'].includes(ext)) return 'mind'
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp'].includes(ext)) return 'chart'
  // ui 仅 html/htm（浏览器可渲染的完整界面）；tsx/jsx 归 code（编辑器整理#2）：
  // React 组件是纯源码，单文件无法在 iframe 渲染（需整个工程打包），
  // 归 ui 曾导致节点内只读 CodeView 16 行截断——现在统一走 CodeMirror 可编辑
  if (['html', 'htm'].includes(ext)) return 'ui'
  // txt 归 code（编辑器整理#4）：纯文本无渲染语义，doc 的 MarkdownRenderer
  // 会把 # 开头行误渲染成标题；VSCode 心智中 txt 就是纯文本编辑器打开
  return 'code'
}

export interface BoardNodeData extends Record<string, unknown> {
  kind: BoardNodeKind
  title: string
  state: BoardNodeState
  /** wf 节点的画布类型（text/image/video/audio/note——扁平架构：仅 wf 节点可连线） */
  nodeType?: CanvasNodeType
  /** 生成中徽标（P1c 由 SSE artifact 事件驱动） */
  generating?: boolean
  /**
   * 流式生成期间的实时内容（C1 artifact delta 拼接）
   * - undefined：非流式态（读盘渲染）
   * - string：流式进行中（逐字增量渲染，含空串=刚开流）
   */
  streamText?: string
  /** 关联文件相对路径（侧栏目录点击打开的文件节点；P1c 据此读写内容） */
  path?: string
  /** 浏览器节点当前地址（P1e 导航后持久化，恢复时重新加载） */
  url?: string
  /** 浏览器节点 AI 动作状态条（P1 感知+动作闭环：瞬态，不持久化——「AI 正在点击 [12] …」） */
  aiAction?: string
  /** 浏览器节点人机锁（第四十七轮：AI 动作执行期间输入锁定，瞬态不持久化）——
   *  webview 是共享 DOM，用户与 AI 同时操作会导致元素编号作废/内容交错/点错元素；
   *  动作密集期保持锁定（防抖解锁 1.5s），AI 等待用户（ask_user 登录接力）时不锁 */
  aiLock?: boolean
  /** 终端节点的 PTY 会话 id（C3：关闭≠杀进程，重开按 id 回放；应用重启后同 id 重建会话） */
  sessionId?: string
  /** AI 命令终端节点绑定的 PTY pid（run_command 可见化：AdoptedPtyView 按 pid 回放+续流） */
  aiPid?: number
}

export type BoardNode = Node<BoardNodeData>

/** 关闭节点的归档：保留 rect，重开时恢复原位（对应 .zyboard 的 closed 条目） */
export interface ClosedRecord {
  id: string
  kind: BoardNodeKind
  title: string
  /** 关联文件路径（文件节点重开判定：目录再次点击时恢复原位而非新建） */
  path?: string
  /** 浏览器节点地址（重开时恢复浏览位置） */
  url?: string
  /** 终端节点 PTY 会话 id（C3：重开按 id 回放 scrollback） */
  sessionId?: string
  /** AI 命令终端节点的 PTY pid（重开时 AdoptedPtyView 接管回放） */
  aiPid?: number
  rect: { x: number; y: number; w: number; h: number }
}

/** 左侧栏视图 */
export type BoardSideView = 'files' | 'tasks' | 'context' | 'search' | 'history'

/** 8px 网格吸附（对齐画板 22px 点阵，拖拽由 React Flow snapGrid 处理） */
export const SNAP = 8
export function snapToGrid(v: number): number {
  return Math.round(v / SNAP) * SNAP
}

/** 各类型节点默认尺寸：展开态 / 图标态
 *  wf：宽度与 CanvasNodeView 卡片一致（image/video 300，其余 280），高度自适应不锁定
 *  2026-09 二次调大（用户反馈 320×200 编辑/浏览仍偏小）：文件类 420×260——
 *  打开即接近可编辑视口，省手动拉大；NodeResizer min 300×200 相容 */
export const NODE_SPECS: Record<BoardNodeKind, { w: number; h: number; iconW: number; iconH: number }> = {
  doc: { w: 420, h: 260, iconW: 72, iconH: 62 },
  sheet: { w: 420, h: 260, iconW: 72, iconH: 62 },
  ppt: { w: 420, h: 260, iconW: 72, iconH: 62 },
  mind: { w: 420, h: 260, iconW: 72, iconH: 62 },
  chart: { w: 420, h: 260, iconW: 72, iconH: 62 },
  ui: { w: 420, h: 280, iconW: 72, iconH: 62 },
  code: { w: 420, h: 260, iconW: 72, iconH: 62 },
  browser: { w: 480, h: 340, iconW: 72, iconH: 62 },
  terminal: { w: 420, h: 240, iconW: 72, iconH: 62 },
  wf: { w: 300, h: 220, iconW: 72, iconH: 62 },
}

/** 新节点默认标题 */
function defaultTitle(kind: BoardNodeKind): string {
  const titles: Record<BoardNodeKind, string> = {
    doc: '未命名文档',
    sheet: '未命名表格',
    ppt: '未命名演示',
    mind: '未命名导图',
    chart: '未命名图表',
    ui: '未命名界面',
    code: '代码项目',
    browser: '浏览器',
    terminal: '终端会话',
    wf: '工作流节点',
  }
  return titles[kind]
}

/** 提取 hostname 作为浏览器节点标题（https://github.com/x → github.com） */
function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/** 生成节点 id：时间戳 + 随机 + 序号（同毫秒批量添加去重保护） */
let idSeq = 0
function genNodeId(): string {
  return `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${(idSeq++).toString(36)}`
}

/** React Flow 标题栏拖拽柄类名（与 NodeFrame 标题栏 class 对应） */
export const NODE_DRAG_HANDLE = '.board-node-head'

/** .zyboard 持久化格式（仅保留稳定字段，剔除 selected/measured 等运行时态）
 *  v2 新增 edges：wf 节点之间的连线（扁平架构——边随画板落盘，无独立 canvas.json） */
interface BoardEdgeData {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
  edgeType?: CanvasEdgeType
  weight?: number
}

interface BoardFileData {
  version: number
  nodes: Array<Pick<BoardNode, 'id' | 'type' | 'position' | 'data' | 'style' | 'dragHandle'>>
  edges: BoardEdgeData[]
  closedRecords: ClosedRecord[]
  viewport: Viewport
}

/** 人机锁防抖解锁计时器表（第四十七轮）：nodeId → 待执行解锁的 setTimeout 句柄。
 *  模块级（不入 store state——计时器是副作用载体，state 只存布尔锁） */
const _aiLockTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 序列化画板状态为可持久化结构 */
function serializeBoard(s: Pick<BoardState, 'nodes' | 'edges' | 'closedRecords' | 'viewport'>): BoardFileData {
  return {
    version: BOARD_VERSION,
    nodes: s.nodes.map((n): Pick<BoardNode, 'id' | 'type' | 'position' | 'data' | 'style' | 'dragHandle'> => {
      // generating / streamText / aiAction / aiLock 为运行时态，落盘前剔除；
      // wf 节点的执行态（status/progress/retry/errorMessage）同为瞬态，复位 idle；
      // model 为 open-canvas 时代写死占位（'nano-banana-pro' 等，无任何消费方）——顺手清洗
      const data: Record<string, unknown> = {
        ...n.data,
        generating: false,
        streamText: undefined,
        aiAction: undefined,
        aiLock: undefined,
      }
      if (n.type === 'wf') {
        data.status = 'idle'
        data.progress = undefined
        data.retry = undefined
        data.errorMessage = undefined
        delete data.model
      }
      return { id: n.id, type: n.type, position: n.position, data: data as BoardNodeData, style: n.style, dragHandle: n.dragHandle }
    }),
    edges: s.edges.map((e) => {
      const d = (e.data ?? {}) as { edgeType?: CanvasEdgeType; weight?: number }
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle ?? undefined,
        targetHandle: e.targetHandle ?? undefined,
        ...(d.edgeType ? { edgeType: d.edgeType } : {}),
        ...(d.weight !== undefined ? { weight: d.weight } : {}),
      }
    }),
    closedRecords: s.closedRecords,
    viewport: s.viewport,
  }
}

/* ============================================================
 * .zyflow 活文件序列化（第三阶段-11 重做：画板 ⇔ 文件实时绑定）
 * 与 serializeBoard 的关键差异——**保留产物**（imageOutputs/video/audio/
 * lastFrame* 等），使 .zyflow 成为"可恢复状态快照"：
 * 复制到任何工作目录，只要 design/assets/ 产物文件在，重开即显示资源。
 * 产物 url 归一为相对路径（design/assets/…）：绝对路径跨目录失效，
 * 相对路径在新目录解析到新副本——这正是"复制目录=资源全带"的实现基础。
 * ============================================================ */

/** 产物 URL → 相对路径（rootPath 前缀剥离）。非本地绝对路径原样返回（网关 URL/asset 端点） */
function flowMediaUrl(url: string | null | undefined, rootPath: string): string | null | undefined {
  if (typeof url !== 'string' || !url) return url ?? null
  if (rootPath && url.startsWith(rootPath)) {
    const rel = url.slice(rootPath.length).replace(/^[\\/]+/, '')
    return rel || url
  }
  return url
}

/** CanvasNodeMedia 深拷贝 + url/thumbnailUrl 相对化（不可变对象，返回新引用） */
function flowMediaNormalize(m: unknown, rootPath: string): unknown {
  if (!m || typeof m !== 'object') return m
  const media = m as { url?: string; thumbnailUrl?: string; [k: string]: unknown }
  return {
    ...media,
    url: flowMediaUrl(media.url, rootPath) ?? '',
    ...(media.thumbnailUrl !== undefined
      ? { thumbnailUrl: flowMediaUrl(media.thumbnailUrl, rootPath) ?? null }
      : {}),
  }
}

/** wf 节点数组 + 边 → .zyflow 结构（产物保留版；纯瞬态剔除） */
function serializeFlow(
  nodes: BoardNode[],
  edges: Edge[],
  rootPath: string,
): FlowFileData {
  const wfIds = new Set(nodes.map((n) => n.id))
  const MEDIA_KEYS = ['image', 'video', 'audio', 'imageOutputs', 'videoHistory'] as const
  return {
    version: FLOW_FILE_VERSION,
    nodes: nodes.map((n) => {
      const data: Record<string, unknown> = {
        ...n.data,
        // 纯瞬态剔除（生成中态/浏览器交互态/执行进度）
        generating: false,
        streamText: undefined,
        aiAction: undefined,
        aiLock: undefined,
        progress: undefined,
        retry: undefined,
        errorMessage: null,
        // 执行状态归一：有产物→success（重开显示资源），无产物→idle
        status: hasFlowOutput(n.data) ? 'success' : 'idle',
        lastRunId: null,
        lastCompletedAt: n.data.lastCompletedAt ?? null,
        model: undefined,
      }
      // 产物字段相对化（跨目录复用的核心）
      for (const k of MEDIA_KEYS) {
        if (data[k] === undefined) continue
        if (Array.isArray(data[k])) {
          data[k] = (data[k] as unknown[]).map((m) => flowMediaNormalize(m, rootPath))
        } else {
          data[k] = flowMediaNormalize(data[k], rootPath)
        }
      }
      if (typeof data.lastFramePath === 'string') {
        data.lastFramePath = flowMediaUrl(data.lastFramePath, rootPath)
      }
      if (typeof data.localPath === 'string') {
        data.localPath = flowMediaUrl(data.localPath, rootPath)
      }
      delete data.srcFlow // 来源标记不进文件（防止嵌套引用）
      return { id: n.id, type: n.type, position: n.position, data: data as BoardNodeData, style: n.style, dragHandle: n.dragHandle }
    }),
    edges: edges
      .filter((e) => wfIds.has(e.source) && wfIds.has(e.target))
      .map((e) => {
        const d = (e.data ?? {}) as { edgeType?: CanvasEdgeType; weight?: number }
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.sourceHandle ?? undefined,
          targetHandle: e.targetHandle ?? undefined,
          ...(d.edgeType ? { edgeType: d.edgeType } : {}),
          ...(d.weight !== undefined ? { weight: d.weight } : {}),
        }
      }),
  }
}

/** 节点是否带生成产物（决定重开后 status 显示） */
function hasFlowOutput(data: BoardNodeData | Record<string, unknown>): boolean {
  const d = data as Record<string, unknown>
  if (Array.isArray(d.imageOutputs) && d.imageOutputs.length > 0) return true
  if (d.video && typeof d.video === 'object' && (d.video as { url?: string }).url) return true
  if (d.audio && typeof d.audio === 'object' && (d.audio as { url?: string }).url) return true
  if (d.plainText && typeof d.plainText === 'string' && d.plainText.trim()) return true
  return false
}

/** .zyflow 相对路径 → 绝对路径（openFlowFile 重开回填用；已是绝对/URL 形态原样返回） */
function absolutizeFlowPath(p: string, rootPath: string): string {
  if (!rootPath || /^[a-zA-Z]+:\/\//.test(p) || /^[a-zA-Z]:[\\/]/.test(p)) return p
  return `${rootPath.replace(/[\\/]+$/, '')}/${p}`
}

/* ============================================================
 * 跨设备路径重定向（rebase）：产物 zyfile:/// 绝对 URL 换根
 * .zyboard/.zyflow 落盘的 wf 节点产物 URL 是 zyfile:///<本机绝对路径>
 * （2026-10 架构下沉后的统一形态）。目录复制到另一台设备后，前缀指向
 * 旧机器磁盘 → zyfile:// 协议 404 → 节点图片裂开。
 * 产物文件固定落在项目内 design/assets/ 下（与 zyfile:// 协议安全
 * 白名单同款锚点）——以它切出相对部分，拼当前项目根即命中新副本。
 * ============================================================ */

/** zyfile:/// 绝对 URL → 按当前 rootPath 重定向；非 zyfile 形态原样返回 */
function rebaseZyfileUrl(url: string, rootPath: string): string {
  if (!url.startsWith('zyfile:///') || !rootPath) return url
  // 剥协议 → 统一斜杠 → URL 解码（协议处理器同款口径）
  const abs = decodeURIComponent(url.slice('zyfile:///'.length)).replace(/\\/g, '/')
  const rootFwd = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
  // 已指向当前根：无需迁移
  if (abs.toLowerCase().startsWith(`${rootFwd.toLowerCase()}/`)) return url
  // 切出 design/assets/ 起的相对部分（含前导，对齐协议白名单锚点）
  const idx = abs.toLowerCase().indexOf('design/assets/')
  if (idx < 0) return url
  const rel = abs.slice(idx)
  return `zyfile:///${rootFwd}/${rel}`
}

/** 节点 data 深度重定向：媒体对象 url/thumbnailUrl + 顶层 URL 字符串数组/字段 */
function rebaseNodeDataMedia(data: Record<string, unknown>, rootPath: string): Record<string, unknown> {
  const MEDIA_KEYS = ['image', 'video', 'audio', 'imageOutputs', 'videoHistory']
  const out: Record<string, unknown> = { ...data }
  for (const k of MEDIA_KEYS) {
    const v = out[k]
    if (Array.isArray(v)) {
      out[k] = v.map((m) => rebaseFlowMediaObj(m, rootPath))
    } else if (v && typeof v === 'object') {
      out[k] = rebaseFlowMediaObj(v, rootPath)
    }
  }
  const URL_FIELDS = ['outputUrl', 'lastFrameDisplayUrl', 'lastFrameUrl'] as const
  for (const f of URL_FIELDS) {
    if (typeof out[f] === 'string') out[f] = rebaseZyfileUrl(out[f] as string, rootPath)
  }
  if (Array.isArray(out.outputUrls)) {
    out.outputUrls = (out.outputUrls as unknown[]).map((u) =>
      typeof u === 'string' ? rebaseZyfileUrl(u, rootPath) : u,
    )
  }
  return out
}

/** CanvasNodeMedia 对象 url/thumbnailUrl 重定向（zyfile 形态才动，网关 URL 原样） */
function rebaseFlowMediaObj(m: unknown, rootPath: string): unknown {
  if (!m || typeof m !== 'object') return m
  const media = m as { url?: string; thumbnailUrl?: string; [k: string]: unknown }
  return {
    ...media,
    ...(typeof media.url === 'string' && media.url ? { url: rebaseZyfileUrl(media.url, rootPath) } : {}),
    ...(typeof media.thumbnailUrl === 'string' && media.thumbnailUrl
      ? { thumbnailUrl: rebaseZyfileUrl(media.thumbnailUrl, rootPath) }
      : {}),
  }
}

/** .zyflow 媒体产物 → 绝对 URL（url/thumbnailUrl 相对路径挂 rootPath） */
function absolutizeFlowMedia(m: unknown, rootPath: string): unknown {
  if (!m || typeof m !== 'object') return m
  const media = m as { url?: string; thumbnailUrl?: string; [k: string]: unknown }
  return {
    ...media,
    ...(typeof media.url === 'string' && media.url ? { url: absolutizeFlowPath(media.url, rootPath) } : {}),
    ...(typeof media.thumbnailUrl === 'string' && media.thumbnailUrl
      ? { thumbnailUrl: absolutizeFlowPath(media.thumbnailUrl, rootPath) }
      : {}),
  }
}

/** connectNodes 结构化结果（A1，2026-11-04）：与 canvasBridge.CanvasConnectResult
 *  同一类型（store 是生产者、bridge 是转发者，单一类型源防漂移）。
 *  - ok=true（含去重幂等命中）→ 建边成功
 *  - reason 细分失败根因，AI 工具层据此映射 err_code（E_CONNECT_NOT_WF /
 *    E_CONNECT_SHOT_TARGET / E_CONNECT_SHOT_SOURCE）
 *  - reason='dup' 表示命中既有边（幂等成功，非错误） */
export type ConnectResult = CanvasConnectResult

/** 持久化边 → React Flow 边（重建 type/markerEnd 等渲染态） */
function reviveEdge(e: BoardEdgeData): Edge {
  const edgeType = e.edgeType ?? 'context'
  const color = handleColorOf(edgeType) /* context 走 handleColorOf 显式回退，不依赖手柄数组下标 */
  return {
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.sourceHandle,
    targetHandle: e.targetHandle,
    type: EDGE_TYPE,
    data: { edgeType, weight: e.weight ?? 100 },
    markerEnd: { type: MarkerType.ArrowClosed, color },
  }
}

/** 校验并归一化 .zyboard 内容（损坏/缺字段时返回 null，走空画板）。
 *  v1（无 edges）兼容读取——旧文件连线不存在，节点正常恢复。
 *  P0 清洗：历史 connectNodes 去重 bug 曾落盘同 (source,target,edgeType) 重复边——
 *  hydrate 时按该键去重（保留首条）；同 id 重复节点同理保底去重。 */
function parseBoardFile(raw: string): BoardFileData | null {
  try {
    const data = JSON.parse(raw) as Partial<BoardFileData>
    if (!data || (data.version !== 1 && data.version !== BOARD_VERSION) || !Array.isArray(data.nodes)) return null
    // 节点同 id 去重（保底）
    const seenNode = new Set<string>()
    const nodes = data.nodes.filter((n) => {
      if (!n?.id || seenNode.has(n.id)) return false
      seenNode.add(n.id)
      return true
    })
    // P1 修复（2026-09）：统一运行时与 hydrate 去重口径——connectNodes 运行时按
    // (source,target,edgeType,sourceHandle,targetHandle) 五元组去重，此处原为三元组：
    // handle 不同的同类边（如 image 节点多语义手柄出线）可多条落盘，hydrate 时却被
    // 静默去重丢失。改为与 connectNodes 一致（落盘边含 sourceHandle/targetHandle 字段，纳入键中）
    //
    // 2026-11-04 手柄删 context 归一（hydrate 路径）：旧 .zyflow/.zyboard 里
    // image/video 源的 context 边（sourceHandle='context' 指向已删除的手柄）
    // 读取时归一为 reference——与 connectNodes 运行时同规则，防旧档边悬空不渲染
    const nodeTypeOf = new Map(nodes.map((n) => [n.id, (n.data as { nodeType?: string } | undefined)?.nodeType ?? '']))
    const isMediaSource = (id: string) => {
      const t = nodeTypeOf.get(id)
      return t === 'image' || t === 'video'
    }
    const seenEdge = new Set<string>()
    const edges = (Array.isArray(data.edges) ? data.edges : []).filter((e) => {
      if (!e?.source || !e?.target) return false
      // context → reference 归一（仅媒体源；text/audio 的 context 是唯一合法语义）
      if ((e.edgeType ?? 'context') === 'context' && isMediaSource(e.source)) {
        e.edgeType = 'reference'
        if (e.sourceHandle === 'context') e.sourceHandle = 'reference'
      }
      const key = `${e.source}\u0000${e.target}\u0000${e.edgeType ?? 'context'}\u0000${e.sourceHandle ?? ''}\u0000${e.targetHandle ?? ''}`
      if (seenEdge.has(key)) return false
      seenEdge.add(key)
      return true
    })
    return {
      version: BOARD_VERSION,
      nodes,
      edges,
      closedRecords: Array.isArray(data.closedRecords) ? data.closedRecords : [],
      viewport:
        data.viewport && typeof data.viewport.x === 'number'
          ? data.viewport
          : { x: 0, y: 0, zoom: 1 },
    }
  } catch {
    return null
  }
}

interface BoardState {
  /** 画布上的节点（expanded + icon 态；closed 在 closedRecords） */
  nodes: BoardNode[]
  /** 画布上的边（扁平架构：仅 wf 节点之间连线，随 .zyboard 持久化） */
  edges: Edge[]
  /** 已关闭节点归档（侧栏可重开） */
  closedRecords: ClosedRecord[]
  /** 画布视口（P1b 持久化到 .zyboard） */
  viewport: Viewport
  /** 左侧栏当前视图 */
  sideView: BoardSideView
  /** 侧栏展开状态（默认折叠，ActivityBar 点击切换） */
  sideOpen: boolean
  /** 侧栏宽度（P4 修复：可拖拽，180~480 钳制；.zyboard 落盘随项目恢复） */
  sidebarWidth: number
  /** 画布容器像素尺寸（BoardCanvas ResizeObserver 更新，用于计算视口中心流坐标） */
  canvasSize: { w: number; h: number }
  /** .zyboard 是否已从当前项目加载（防止重复 hydrate；project 切换时重置） */
  hydrated: boolean
  /** 全屏纵深节点 id（C6：双击标题栏进入；null 退出。运行时态，不落盘） */
  fullscreenNodeId: string | null
  /** 视口锚定请求（侧栏双击文件等外部触发）：BoardCanvas 消费后调 fitView 聚焦并清空；nonce 保证重复请求同节点也能触发 */
  revealTarget: { id: string; nonce: number } | null

  /** React Flow 受控变更（选中/拖拽位置/尺寸） */
  onNodesChange: (changes: NodeChange<BoardNode>[]) => void
  /** React Flow 受控边变更（连线交互/CanvasEdge 齿轮面板改 edgeType/weight） */
  onEdgesChange: (changes: EdgeChange[]) => void

  /** 新增节点（返回 id）；opts 指定标题与关联文件路径/初始地址/终端会话 id；
   *  wf 节点经 wfType/wfData 指定画布类型与初始数据（prompt/title 等） */
  addNode: (
    kind: BoardNodeKind,
    position: { x: number; y: number },
    opts?: { title?: string; path?: string; url?: string; sessionId?: string; aiPid?: number; w?: number; h?: number; wfType?: CanvasNodeType; wfData?: Record<string, unknown>; selected?: boolean },
  ) => string
  /** 浏览器节点导航完成：更新 url 与标题（hostname），随 .zyboard 持久化 */
  setNodeUrl: (id: string, url: string) => void
  /** 浏览器节点 AI 动作状态条（P1 可视化：瞬态展示，空串清除，不持久化） */
  setNodeAiAction: (id: string, text: string) => void
  /** 浏览器节点人机锁（第四十七轮）：lock=true 立即锁定并取消待执行解锁；
   *  lock=false 防抖 1.5s 解锁（动作密集期连续调用只保留最后一次计时），期间再锁则重置 */
  setNodeAiLock: (id: string, lock: boolean) => void
  /** 终端节点绑定 PTY 会话 id（C3：TerminalNode 首挂载生成后写回） */
  setNodeSessionId: (id: string, sessionId: string) => void
  /** AI 命令终端毕业：清除节点 aiPid（命令退出/接管失败后转普通交互终端用） */
  clearNodeAiPid: (id: string) => void
  /** 侧栏目录点击文件：已有节点则聚焦，否则在视口中心创建并聚焦。返回节点 id（制品流桥接驱动徽标用） */
  openFileToNode: (path: string, kind: BoardNodeKind, title: string) => string | undefined
  /** 第三阶段-11 重做（活文件）：.zyflow 工作流文件操作 */
  /** 关闭一个工作流组（2026-11-04 收缩：'all'/'merge' 模式随右键菜单项一并下线，
   *  自动分组下连线即合并、删线即拆分，无需手动合并入口）：按连通分量归组写盘
   *  （产物保留版），从画板移除，文件保留可双击重开。返回归档结果（无可关节点 null） */
  closeFlows: (path: string) => Promise<{ count: number; files: string[] } | null>
  /** 读取 .zyflow 文件铺开到画板（追加语义；产物保留——design/assets 文件在则资源直接显示）。
   *  返回新建的 wf 节点数（失败 -1） */
  openFlowFile: (path: string) => Promise<number>
  /** 画板是否有可关闭的 wf 节点 */
  hasFlowNodes: () => boolean
  /** 侧栏会话区/「+新建终端」统一入口：已有该会话节点则聚焦（含图标态/关闭归档重开），否则视口中心新建终端节点 */
  openTerminalNode: (sessionId?: string) => string | undefined
  /** run_command 可见化：AI 命令 PTY 启动即聚焦/新建唯一「AI 命令」终端节点——多条命令在同一节点接力（AdoptedPtyView 换绑 pid 回放+续流） */
  openAiCommandNode: (pid: number, command: string) => string | undefined
  /** 按文件路径找画板节点 id（无则 undefined；含 icon/expanded 态，不含已关闭） */
  findNodeByPath: (path: string) => string | undefined
  /** 整理文件节点布局（2026-09）：board 类节点按视口中心网格紧凑重排（wf 子图不动——
   *  手工连线布局不能自动挪）。旧 cascade/随机时代存量节点的根治入口 */
  tidyBoardNodes: () => number
  /** BoardCanvas 更新画布容器尺寸 */
  setCanvasSize: (w: number, h: number) => void
  /** 项目挂载/切换时从 .zyboard 恢复画板（无文件或损坏时重置为空画板） */
  hydrateFromProject: (project: ProjectHandle) => Promise<void>
  /** 关闭节点：从画布移除并归档（保留 rect），可重开 */
  closeNode: (id: string) => void
  /** 删除已关闭归档条目（仅移除画板记录：磁盘文件保留，终端进程不受影响） */
  removeClosedRecord: (id: string) => void
  /** 文件重命名/移动后迁移画板节点与归档的 path 引用（目录重命名则前缀替换，直属条目 title 同步新名） */
  migrateNodePath: (oldPath: string, newPath: string) => void
  /** 文件/目录删除后移除画板关联节点与归档（目录则连其下全部；磁盘操作由调用方负责） */
  removeNodesByPath: (path: string) => void
  /** 终端会话被删除：移除画板挂载节点与归档（进程结束由 useSessionStore.disposeTerminal 负责） */
  disposeSessionNodes: (sessionId: string) => void
  /** 从归档重开节点，恢复原位与展开态 */
  reopenNode: (id: string) => void
  /** 切换显示状态：expanded ↔ icon（尺寸随 NODE_SPECS 切换） */
  setNodeState: (id: string, state: BoardNodeState) => void
  /** 生成中徽标（P1c SSE 驱动） */
  setNodeGenerating: (id: string, generating: boolean) => void
  /** C1 artifact delta：节点进入流式态（streamText 置空串，NodeFrame 切逐字渲染） */
  beginNodeStream: (id: string) => void
  /** C1 artifact delta：追加流式增量（分片播放器 ~30ms/片调用） */
  appendNodeStream: (id: string, chunk: string) => void
  /** C1 artifact delta：结束流式态（streamText 置 undefined，NodeFrame 落沿读盘渲染） */
  endNodeStream: (id: string) => void
  /** 侧栏点击：展开态选中高亮 / 图标态展开 / 关闭态重开 */
  focusNode: (id: string) => void
  /** 全屏纵深：进入（双击标题栏）/ 退出（Esc/遮罩/×） */
  setFullscreenNode: (id: string | null) => void
  /** 视口锚定到节点（侧栏双击文件）：发起 reveal 请求，BoardCanvas 消费执行 fitView */
  revealNode: (id: string) => void
  /** BoardCanvas 消费完 reveal 请求后清空 */
  clearReveal: () => void
  setViewport: (viewport: Viewport) => void
  /** ActivityBar 点击：同视图切换折叠/展开，异视图切换并展开 */
  activateSideView: (view: BoardSideView) => void
  /** 设置侧栏宽度（P4：sash 拖拽回写，180~480 钳制） */
  setSidebarWidth: (w: number) => void
  /** 通用节点数据更新（wf 节点执行态/SSE 事件/内联编辑共用；触发 .zyboard 防抖落盘） */
  updateNodeData: (id: string, patch: Record<string, unknown>) => void
  /** 真删除节点（wf 节点 Delete 语义：节点与关联边一并移除，非归档） */
  deleteNode: (id: string) => void
  /** 连接两个 wf 节点（边类型：显式指定优先，否则按 sourceHandle 推断——image 命名 handle 即该语义）。
   *  A1（2026-11-04）：返回结构化结果——手动 UI 调用方以 ok 为准（toast 已内置），
   *  AI 工具层（canvas_connect handler）按 reason 细分错误码，不再"连线失败"一笔带过 */
  connectNodes: (sourceId: string, targetId: string, sourceHandle?: string | null, targetHandle?: string | null, edgeType?: CanvasEdgeType | null, weight?: number | null) => ConnectResult
  /** 更新边属性（edgeType/weight）。P0 修复（2026-09）：CanvasEdge 齿轮面板旧实现
   *  useReactFlow().setEdges 直改 ReactFlow 内部 state——受控模式下绕过本 store，
   *  改动不落盘（.zyboard 重开即丢）、不触发 refLines/持久化订阅、任何 store 更新
   *  即静默回滚。统一走 store action，markerEnd 颜色随 edgeType 同步（与
   *  connectNodes/reviveEdge 同口径）；shot 边校验同 connectNodes 铁律。 */
  updateEdgeData: (id: string, patch: { edgeType?: CanvasEdgeType; weight?: number }) => boolean
  /** 删除一条边（UpstreamRefs 删线按钮用）。同 P0 修复背景：必须走 store 删除，
   *  否则 refLines 残留、落盘不丢。 */
  removeEdge: (id: string) => void
  /** 批量删除边（2026-11-04 拖节点出组：二次确认后断其全部连线）。
   *  单条 removeEdge 多次调用会触发 N 次全量 set + 订阅连锁——批量一次落定 */
  removeEdges: (ids: string[]) => void
  /** 清空全部 wf 节点与边（applyTemplate 替换语义） */
  clearWfGraph: () => void
  /** U2/A4（2026-11-04）：删除 wf 节点（批量）+ toast「撤销」；confirmOnHasOutput
   *  时含产物节点先弹确认防线。返回 true=已删除 / false=取消 */
  deleteNodesWithUndo: (ids: string[], opts?: { confirmOnHasOutput?: boolean }) => Promise<boolean>
  /** 历史轮播条目删除（方案 §6.1，2026-11-04）：从节点 imageOutputs/videoHistory
   *  移除一条；deleteFile=true 时先校验该 url 不被任何其他节点/边引用再删磁盘文件
   *  （design/assets 下产物），随后修 selectedImageIndex/selectedVideoIndex 钳位 */
  removeNodeMediaEntry: (nodeId: string, kind: 'image' | 'video', index: number, deleteFile: boolean) => Promise<void>
}

export const useBoardStore = create<BoardState>()((set, get) => ({
  nodes: [],
  edges: [],
  closedRecords: [],
  viewport: { x: 0, y: 0, zoom: 1 },
  sideView: 'files',
  sideOpen: false,
  sidebarWidth: 224,
  canvasSize: { w: 0, h: 0 },
  hydrated: false,
  fullscreenNodeId: null,
  revealTarget: null,

  onNodesChange: (changes) => {
    set({ nodes: applyNodeChanges(changes, get().nodes) })
  },

  onEdgesChange: (changes) => {
    set({ edges: applyEdgeChanges(changes, get().edges) })
  },

  addNode: (kind, position, opts) => {
    const { nodes } = get()
    const spec = NODE_SPECS[kind]
    const id = genNodeId()
    // 连续添加时级联偏移（8px 网格倍数），避免完全重叠
    const cascade = (nodes.length % 5) * SNAP * 2
    // wf 节点：React Flow type='wf'（CanvasNodeView 渲染，自带连线手柄），
    // data 为画布节点数据（nodeType/prompt/status…），宽度随类型（高度自适应不锁定）
    if (kind === 'wf') {
      const wfType = opts?.wfType ?? 'text'
      const defaults = createDefaultCanvasNodeData(wfType)
      const wfData = (opts?.wfData ?? {}) as Record<string, unknown>
      // 图像/音频节点自动编号（图像节点1、2…）：下游 prompt 引用行按编号定位（「图像节点1（角色参考）=图1」）
      const autoTitle =
        wfType === 'image' || wfType === 'audio'
          ? numberedTitle(
              defaults.title,
              nodes
                .filter((n) => n.type === 'wf' && n.data.nodeType === wfType)
                .map((n) => n.data as { title?: string }),
            )
          : defaults.title
      const title = (opts?.title ?? (wfData.title as string | undefined) ?? autoTitle) as string
      const node: BoardNode = {
        id,
        type: 'wf',
        position: { x: snapToGrid(position.x + cascade), y: snapToGrid(position.y + cascade) },
        data: {
          ...defaults,
          ...wfData,
          title,
          kind: 'wf',
          nodeType: wfType,
          state: 'expanded',
        } as BoardNodeData,
        style: { width: wfType === 'image' || wfType === 'video' ? 300 : 280 },
        selected: true,
      }
      set({ nodes: [...nodes.map((n) => ({ ...n, selected: false })), node] })
      return id
    }
    const node: BoardNode = {
      id,
      type: 'board',
      position: { x: snapToGrid(position.x + cascade), y: snapToGrid(position.y + cascade) },
      data: {
        kind,
        title: opts?.title ?? defaultTitle(kind),
        state: 'expanded',
        ...(opts?.path ? { path: opts.path } : {}),
        ...(opts?.url ? { url: opts.url } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.aiPid !== undefined ? { aiPid: opts.aiPid } : {}),
      },
      style: { width: opts?.w ?? spec.w, height: opts?.h ?? spec.h },
      // 展开态仅标题栏可拖，图标态在 setNodeState 中移除（整体可拖）
      dragHandle: NODE_DRAG_HANDLE,
      // 2026-09：文件打开不抢占选中（selected=true 会带边框+投影，用户误读为
      // 「文件被框选」）；resize 手柄已改 hover 显示，不再依赖 selected
      selected: opts?.selected ?? true,
    }
    // 新节点选中，其余取消选中
    set({ nodes: [...nodes.map((n) => ({ ...n, selected: false })), node] })
    return id
  },

  openFileToNode: (path, kind, title) => {
    const { nodes, closedRecords } = get()
    // 同一文件已在画板（展开/图标态）：直接聚焦
    const existing = nodes.find((n) => n.data.path === path)
    if (existing) {
      get().focusNode(existing.id)
      return existing.id
    }
    // 已关闭归档中有该文件：重开恢复原位（reopenNode 内已做尺寸下限升格）
    const closed = closedRecords.find((r) => r.path === path)
    if (closed) {
      get().reopenNode(closed.id)
      return closed.id
    }
    // 视口中心流坐标：flowX = (screenX - viewport.x) / zoom
    const { viewport, canvasSize } = get()
    const zoom = viewport.zoom || 1
    const cx = (canvasSize.w / 2 - viewport.x) / zoom
    const cy = (canvasSize.h / 2 - viewport.y) / zoom
    const spec = NODE_SPECS[kind]
    /* 2026-09 网格定位（替换空位搜索）：固定网格 440×280 一格（最大节点尺寸+边距），
     * 新文件从视口中心网格原点起按序入格：左→右 3 列，满 3 列换行。所有节点
     * 左边线/上边线严格对齐（不同类型尺寸差异只影响格子内右边距），视觉整齐。
     * 与现有节点重叠时跳过该格（找后面空格），避免压在旧节点上。
     * 算法已提取为纯函数 findGridSlot（src/lib/boardGrid.ts），此处只组装 occupied */
    const occupied = nodes.map((n) => {
      const w = typeof n.style?.width === 'number' ? (n.style.width as number) : GRID_CELL_W
      const h = typeof n.style?.height === 'number' ? (n.style.height as number) : GRID_CELL_H
      return { x: n.position.x, y: n.position.y, x2: n.position.x + w, y2: n.position.y + h }
    })
    const { x, y } = findGridSlot(cx, cy, spec.w, spec.h, occupied)
    // selected:false——文件打开不显示选中边框+投影（用户误读为「被框选」，
    // 双击/新建节点仍保留选中）；尺寸用调大后的 NODE_SPECS
    return get().addNode(kind, { x, y }, { title, path, selected: false })
  },

  // 第三阶段-11 重做（活文件）：wf 节点出现即有文件、实时保存；关闭=归档进文件
  // 2026-11-04 自动分组：closeFlows 归档分组同引擎口径（连通分量），保证
  // 「画板分组 ⇔ 文件分组」始终一致——关板归档出的文件就是引擎下次会认领的形态
  closeFlows: async (path) => {
    const project = useAppStore.getState().project
    if (!project || !path) return null
    const allWf = get().nodes.filter((n) => n.type === 'wf')
    // 只关来源为 path 的节点
    const wfNodes = allWf.filter((n) => (n.data as { srcFlow?: string }).srcFlow === path)
    if (wfNodes.length === 0) return null
    const wfIds = new Set(wfNodes.map((n) => n.id))
    const rootPath = typeof project.rootPath === 'string' ? project.rootPath : ''

    // 连通分量分组（与引擎同源；限定在本次关闭的节点集内）。
    // 命名走 assignGroupFileNames 唯一出口（与引擎活文件同一套规则）——
    // 验收反馈 #2：此前独立实现规则有差（无死文件排除/占用集口径不同），
    // 归档名 ≠ 活文件名，每次打开关闭文件名来回跳。统一后关闭归档名 ==
    // 该组打开时的活文件名，关闭再打开不再变名
    const groups = new Map<string, string[]>()
    {
      const comp = computeFlowGroups(wfNodes, get().edges)
      const nameOf = assignGroupFileNames(comp, allWf)
      for (const [g, name] of nameOf) {
        groups.set(name, g.nodes.map((n) => n.id))
      }
    }

    const files: string[] = []
    let count = 0
    for (const [rel, ids] of groups) {
      const idSet = new Set(ids)
      const groupNodes = wfNodes.filter((n) => idSet.has(n.id))
      const groupEdges = get().edges.filter((e) => idSet.has(e.source) && idSet.has(e.target))
      const flowData = serializeFlow(groupNodes, groupEdges, rootPath)
      try {
        await project.writeFile(rel, JSON.stringify(flowData))
        files.push(rel)
        count += groupNodes.length
      } catch {
        // 单文件写失败不阻断其他组归档
      }
    }
    if (files.length === 0) return null
    // 归档文件从受管集释放：活文件生命周期结束（板上无节点），文件回归手工资产。
    // 引擎下轮写盘不再把它当消失组清理目标（受管集已无此名）
    for (const rel of files) flowManagedFiles.delete(rel)
    // 写盘成功后从画板移除（.zyboard 防抖订阅自动落盘）
    set((s) => ({
      nodes: s.nodes.filter((n) => !wfIds.has(n.id)),
      edges: s.edges.filter((e) => !wfIds.has(e.source) && !wfIds.has(e.target)),
    }))
    return { count, files }
  },

  openFlowFile: async (path) => {
    const project = useAppStore.getState().project
    if (!project) return -1
    let raw: string | null = null
    try {
      raw = await project.readFile(path)
    } catch {
      return -1
    }
    if (!raw) return -1
    let data: FlowFileData
    try {
      const parsed = JSON.parse(raw) as FlowFileData
      if (parsed.version !== FLOW_FILE_VERSION || !Array.isArray(parsed.nodes)) return -1
      data = parsed
    } catch {
      return -1
    }
    // 追加语义：不清空画板（多工作流并存）。id 冲突时整体换新前缀
    // （重开同一文件两次、或与 .zyboard 恢复的节点撞 id——不换会 React duplicate key）
    const existing = new Set(get().nodes.map((n) => n.id))
    const clash = data.nodes.some((n) => existing.has(n.id))
    const prefix = clash ? `fl_${Date.now().toString(36)}_` : ''
    const idMap = new Map<string, string>()
    const rootPath = typeof project.rootPath === 'string' ? project.rootPath : ''
    const newNodes: BoardNode[] = data.nodes.map((n) => {
      const newId = prefix ? `${prefix}${n.id}` : n.id
      idMap.set(n.id, newId)
      const d = { ...n.data } as Record<string, unknown>
      // 产物相对路径 → 绝对路径（本机渲染解析；跨目录复制后由新 rootPath 解析新副本）
      const MEDIA_KEYS = ['image', 'video', 'audio', 'imageOutputs', 'videoHistory']
      for (const k of MEDIA_KEYS) {
        const v = d[k]
        if (Array.isArray(v)) {
          d[k] = v.map((m) => absolutizeFlowMedia(m, rootPath))
        } else if (v && typeof v === 'object') {
          d[k] = absolutizeFlowMedia(v, rootPath)
        }
      }
      if (typeof d.lastFramePath === 'string' && d.lastFramePath) {
        d.lastFramePath = absolutizeFlowPath(d.lastFramePath, rootPath)
      }
      if (typeof d.localPath === 'string' && d.localPath) {
        d.localPath = absolutizeFlowPath(d.localPath, rootPath)
      }
      // 跨设备迁移兜底：.zyflow 里的 zyfile:/// 绝对 URL（旧机器磁盘路径）重定向到当前根
      const rebased = rebaseNodeDataMedia(d, rootPath)
      return {
        ...n,
        id: newId,
        selected: false,
        // srcFlow：记录来源文件（相对路径）——活文件订阅按此归组实时写回
        data: { ...rebased, kind: 'wf', state: 'expanded', srcFlow: path } as unknown as BoardNodeData,
      }
    })
    const newEdges: Edge[] = data.edges
      .filter((e) => idMap.has(e.source) && idMap.has(e.target))
      .map((e) => {
        const edgeType = (e.edgeType ?? 'context') as CanvasEdgeType
        const color = handleColorOf(edgeType)
        return {
          id: `e_${idMap.get(e.source)}_${idMap.get(e.target)}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          source: idMap.get(e.source)!,
          target: idMap.get(e.target)!,
          sourceHandle: e.sourceHandle,
          targetHandle: e.targetHandle,
          type: EDGE_TYPE,
          data: { edgeType, weight: e.weight ?? 100 },
          markerEnd: { type: MarkerType.ArrowClosed, color },
        }
      })
    set((s) => ({ nodes: [...s.nodes, ...newNodes], edges: [...s.edges, ...newEdges] }))
    // 铺开即受管（方案规则 8：旧 workflow-N 散文件重组）。登记后该文件进入
    // 引擎的消失组清理范围——用户连线改动导致其节点并进别组时，空壳旧文件被清
    flowManagedFiles.add(path)
    return newNodes.length
  },

  hasFlowNodes: () => get().nodes.some((n) => n.type === 'wf'),

  findNodeByPath: (path) => get().nodes.find((n) => n.data.path === path)?.id,

  openTerminalNode: (sessionId) => {
    const { nodes, closedRecords } = get()
    if (sessionId) {
      // 画板已有该会话的节点：聚焦（图标态自动展开）
      const existing = nodes.find((n) => n.data.kind === 'terminal' && n.data.sessionId === sessionId)
      if (existing) {
        get().focusNode(existing.id)
        return existing.id
      }
      // 关闭归档中有：重开恢复原位（TerminalNode 挂载后 ptyReplay 回放续流）
      const closed = closedRecords.find((r) => r.kind === 'terminal' && r.sessionId === sessionId)
      if (closed) {
        get().reopenNode(closed.id)
        return closed.id
      }
    }
    // 视口中心新建终端节点（sessionId 缺省时由 TerminalNode 首挂载生成并写回）
    const { viewport, canvasSize } = get()
    const zoom = viewport.zoom || 1
    const cx = (canvasSize.w / 2 - viewport.x) / zoom
    const cy = (canvasSize.h / 2 - viewport.y) / zoom
    const spec = NODE_SPECS['terminal']
    return get().addNode('terminal', { x: cx - spec.w / 2, y: cy - spec.h / 2 }, sessionId ? { sessionId } : undefined)
  },

  openAiCommandNode: (pid, command) => {
    const { nodes, closedRecords } = get()
    const title = `AI · ${command.slice(0, 20)}`
    // 终端池化：AI 新命令只复用"空闲"终端（旧 pid 已退出，exit 事件已标记）——
    // 串行命令在同一终端接力；还在跑的命令终端保持可见不换绑，新命令另开节点并行展示。
    // 节点换绑新 pid → TerminalNode 传新 aiPid → AdoptedPtyView 按 [pid] 重挂载回放新命令
    const aiPtyIdle = (p: number | undefined) =>
      p !== undefined && useCommandOutputStore.getState().buffers[p]?.exited === true
    const idle = nodes.find((n) => n.data.kind === 'terminal' && aiPtyIdle(n.data.aiPid))
    if (idle) {
      set((s) => ({
        nodes: s.nodes.map((n) =>
          n.id === idle.id ? { ...n, data: { ...n.data, aiPid: pid, title } } : n,
        ),
      }))
      get().focusNode(idle.id)
      return idle.id
    }
    // 已关闭归档的 AI 命令节点：其 pid 已退出的，换绑新 pid 后原位重开（还在跑的不动）
    const closed = closedRecords.find((r) => r.kind === 'terminal' && aiPtyIdle(r.aiPid))
    if (closed) {
      set((s) => ({
        closedRecords: s.closedRecords.map((r) =>
          r.id === closed.id ? { ...r, aiPid: pid, title } : r,
        ),
      }))
      get().reopenNode(closed.id)
      return closed.id
    }
    const { viewport, canvasSize } = get()
    const zoom = viewport.zoom || 1
    const cx = (canvasSize.w / 2 - viewport.x) / zoom
    const cy = (canvasSize.h / 2 - viewport.y) / zoom
    const spec = NODE_SPECS['terminal']
    return get().addNode('terminal', { x: cx - spec.w / 2, y: cy - spec.h / 2 }, { aiPid: pid, title })
  },

  setCanvasSize: (w, h) => {
    const prev = get().canvasSize
    if (prev.w !== w || prev.h !== h) set({ canvasSize: { w, h } })
  },

  tidyBoardNodes: () => {
    const { nodes, viewport, canvasSize } = get()
    const boards = nodes.filter((n) => n.type === 'board')
    if (boards.length === 0) return 0
    const zoom = viewport.zoom || 1
    const cx = (canvasSize.w / 2 - viewport.x) / zoom
    const cy = (canvasSize.h / 2 - viewport.y) / zoom
    // 紧凑网格：4 列，格距 24px。首格从网格中心上方开始铺
    const GAP = 24
    const COLS = 4
    const cellW = 320 + GAP
    const cellH = 200 + GAP
    const startPosX = cx - (COLS * cellW - GAP) / 2
    const startPosY = cy - (Math.ceil(boards.length / COLS) * cellH - GAP) / 2
    const posById = new Map<string, { x: number; y: number }>()
    boards.forEach((n, i) => {
      const spec = NODE_SPECS[n.data.kind]
      const col = i % COLS
      const row = Math.floor(i / COLS)
      posById.set(n.id, { x: startPosX + col * cellW + (cellW - GAP - spec.w) / 2, y: startPosY + row * cellH })
    })
    set({ nodes: nodes.map((n) => (posById.has(n.id) ? { ...n, position: posById.get(n.id)! } : n)) })
    return boards.length
  },

  hydrateFromProject: async (project) => {
    // 竞态守卫：加载期间置 hydrated=false，用户变化不落盘（防止旧画板写入新项目 .zyboard）
    set({ hydrated: false, fullscreenNodeId: null })
    let data: BoardFileData | null = null
    try {
      const raw = await project.readFile(BOARD_FILE)
      data = parseBoardFile(raw)
    } catch {
      // 无 .zyboard 或读取失败：空画板
    }
    if (!data) {
      set({ nodes: [], edges: [], closedRecords: [], viewport: { x: 0, y: 0, zoom: 1 }, hydrated: true })
      return
    }
    // 跨设备迁移：wf 节点产物的 zyfile:/// 绝对 URL 重定向到当前项目根
    //（目录复制到新设备后旧绝对路径 404；产物在 design/assets/，按锚点换根即命中）。
    // 落盘修复不单独写文件——hydrate set 触发防抖订阅自动写回 .zyboard 固化
    const wfRoot = typeof project.rootPath === 'string' ? project.rootPath : ''
    set({
      // 旧「flow 组节点」（批次 C 上一版画板套画板架构）随架构退役直接滤除——
      // 其 canvas.json 文件仍在磁盘，目录双击按 code 节点打开查看
      // 注：不做尺寸/位置升格——.zyboard 的语义就是恢复上次关闭时的样子（用户定案），
      // 旧节点的旧尺寸/旧位置是持久化数据而非待修 bug；手动整理走「整理文件节点布局」
      nodes: data.nodes
        .filter((n) => (n.data as { kind?: string } | undefined)?.kind !== 'flow')
        .map((n) => {
          // generating 残留复位（2026-11-03 转圈 bug 第三道保险）：app 崩溃/强杀
          // 时防抖落盘没来得及跑运行时态剔除，generating:true 会固化进 .zyboard
          // ——hydrate 原样信任后节点永久「生成中」转圈（重启也不好的形态之一）。
          // 瞬态一律不信存档：加载即复位，未完成的生成由用户重开节点/重新生成。
          if ((n.data as { generating?: boolean })?.generating) {
            const d = { ...(n.data as Record<string, unknown>), generating: false, streamText: undefined }
            n = { ...n, data: d as typeof n.data }
          }
          return n.type === 'wf' && wfRoot
            ? ({ ...n, selected: false, data: rebaseNodeDataMedia(n.data as Record<string, unknown>, wfRoot) as BoardNodeData } as BoardNode)
            : ({ ...n, selected: false } as BoardNode)
        }),
      edges: data.edges.map(reviveEdge),
      closedRecords: data.closedRecords,
      viewport: data.viewport,
      hydrated: true,
    })
    // 受管集重登记（2026-11-04 自检 Bug1）：flowManagedFiles 是内存态，重启清空——
    // 板上开着的组不登记回受管集的话，改名/拆分后的旧文件不会被当死文件清理
    //（消失组清理三交集的第一道失守），目录残留孤儿 .zyflow。hydrate 时按
    // 板上 wf 节点的 srcFlow 全集重建受管集：开着的组文件必然是本机制的活文件
    //（srcFlow 只由引擎回写/openFlowFile 登记写入），closeFlows 归档的已删登记
    // 不受影响（板上无节点不会在此复活）
    flowManagedFiles.clear()
    for (const n of get().nodes) {
      if (n.type === 'wf') {
        const src = (n.data as { srcFlow?: string }).srcFlow
        if (src) flowManagedFiles.add(src)
      }
    }
  },

  closeNode: (id) => {
    const { nodes, closedRecords } = get()
    const node = nodes.find((n) => n.id === id)
    if (!node) return
    const spec = NODE_SPECS[node.data.kind]
    // 快照实际尺寸（NodeResizer 拖拽后 style 优先，未 resize 节点用规格默认值）→ 重开恢复
    const w = typeof node.style?.width === 'number' ? node.style.width : spec.w
    const h = typeof node.style?.height === 'number' ? node.style.height : spec.h
    const record: ClosedRecord = {
      id,
      kind: node.data.kind,
      title: node.data.title,
      ...(node.data.path ? { path: node.data.path } : {}),
      // 浏览器节点归档地址，重开时恢复浏览位置
      ...(node.data.url ? { url: node.data.url } : {}),
      // 终端节点归档会话 id，重开时回放 scrollback（关闭≠杀进程）
      ...(node.data.sessionId ? { sessionId: node.data.sessionId } : {}),
      // AI 命令终端节点归档 pid，重开时 AdoptedPtyView 接管回放（进程若已退出则提示）
      ...(node.data.aiPid !== undefined ? { aiPid: node.data.aiPid } : {}),
      // 归档记录展开态尺寸，重开时恢复
      rect: { x: node.position.x, y: node.position.y, w, h },
    }
    set({
      nodes: nodes.filter((n) => n.id !== id),
      closedRecords: [...closedRecords.filter((r) => r.id !== id), record],
      // 关闭全屏纵深中的节点 → 一并退出全屏
      ...(get().fullscreenNodeId === id ? { fullscreenNodeId: null } : {}),
    })
  },

  removeClosedRecord: (id) => {
    set((s) => ({ closedRecords: s.closedRecords.filter((r) => r.id !== id) }))
  },

  migrateNodePath: (oldPath, newPath) => {
    // 2026-09：后缀变化 → kind 重算。原实现只迁移 path/title，data.json 改成
    // data.csv 后节点仍是旧 kind（code），编辑器按旧类型渲染——表格文件开成
    // 代码编辑器、图片文件开成文本。closedRecords 的 kind 同步重算（重开用新类型）
    const reKind = (p: string, prevKind: BoardNodeKind): BoardNodeKind => {
      const next = kindForFile(p.split('/').pop() ?? '')
      // wf 特例：.zyflow 文件不能被 rename 进来（重命名校验拦了），防御性保持
      return next === 'wf' ? prevKind : next
    }
    const migrate = <T extends { path?: string; title: string; kind?: BoardNodeKind }>(item: T): T => {
      if (!item.path) return item
      if (item.path === oldPath) {
        const nextKind = item.kind ? reKind(newPath, item.kind) : undefined
        return {
          ...item,
          path: newPath,
          title: newPath.split('/').pop() ?? item.title,
          ...(nextKind && nextKind !== item.kind ? { kind: nextKind } : {}),
        }
      }
      if (item.path.startsWith(`${oldPath}/`)) {
        return { ...item, path: `${newPath}${item.path.slice(oldPath.length)}` }
      }
      return item
    }
    set((s) => ({
      // .zyflow 重命名：同步迁移 wf 节点的 srcFlow 归属（活文件写回按它分组）
      nodes: s.nodes.map((n) => {
        if (n.data.path) return { ...n, data: migrate(n.data) }
        if (n.type === 'wf') {
          const src = (n.data as { srcFlow?: string }).srcFlow
          if (src === oldPath) return { ...n, data: { ...n.data, srcFlow: newPath } }
          if (src?.startsWith(`${oldPath}/`)) {
            return { ...n, data: { ...n.data, srcFlow: `${newPath}${src.slice(oldPath.length)}` } }
          }
        }
        return n
      }),
      closedRecords: s.closedRecords.map((r) => migrate(r)),
    }))
  },

  removeNodesByPath: (path) => {
    const hit = (p?: string) => !!p && (p === path || p.startsWith(`${path}/`))
    // .zyflow 删除（2026-11-04 定稿：删除 = 删除整个工作流组）——
    // 活文件机制下文件是画板状态的派生物：只删文件不删节点，引擎 0ms 内就会
    // 重建文件（实测"删除不了"）。语义改为文件+组节点+连线一并删（文件就是
    // 组的化身）。普通文件仍是只删文件不删节点（制品节点内容不依赖文件）。
    const isZyflow = path.toLowerCase().endsWith('.zyflow')
    if (isZyflow) {
      set((s) => ({
        nodes: s.nodes.filter((n) => {
          if (hit(n.data.path)) return false
          // 组节点（srcFlow 指向被删文件/其子路径）一并删
          if (n.type === 'wf' && hit((n.data as { srcFlow?: string }).srcFlow)) return false
          return true
        }),
        edges: s.edges.filter((e) => {
          const gone = (id: string) => {
            const n = s.nodes.find((x) => x.id === id)
            if (!n) return false
            return hit(n.data.path) || (n.type === 'wf' && hit((n.data as { srcFlow?: string }).srcFlow))
          }
          return !gone(e.source) && !gone(e.target)
        }),
        closedRecords: s.closedRecords.filter((r) => !hit(r.path)),
      }))
    } else {
      set((s) => ({
        nodes: s.nodes.filter((n) => !hit(n.data.path)),
        closedRecords: s.closedRecords.filter((r) => !hit(r.path)),
      }))
    }
    // 受管文件集中被删的文件/子路径同步移除（防消失组清理阶段误删用户已删路径）
    for (const rel of [...flowManagedFiles]) {
      if (rel === path || rel.startsWith(`${path}/`)) flowManagedFiles.delete(rel)
    }
  },

  disposeSessionNodes: (sessionId) => {
    set((s) => ({
      nodes: s.nodes.filter((n) => !(n.data.kind === 'terminal' && n.data.sessionId === sessionId)),
      closedRecords: s.closedRecords.filter((r) => r.sessionId !== sessionId),
    }))
  },

  reopenNode: (id) => {
    const { closedRecords, nodes } = get()
    const rec = closedRecords.find((r) => r.id === id)
    if (!rec) return
    const node: BoardNode = {
      id,
      type: 'board',
      position: { x: rec.rect.x, y: rec.rect.y },
      data: {
        kind: rec.kind,
        title: rec.title,
        state: 'expanded',
        ...(rec.path ? { path: rec.path } : {}),
        ...(rec.url ? { url: rec.url } : {}),
        // 终端会话 id/AI 命令 pid 必须恢复：漏掉会导致重开节点生成全新 sid →
        // 新建进程而非回放原会话（旧进程失联在后台继续跑，侧栏绿点却常亮）
        ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
        ...(rec.aiPid !== undefined ? { aiPid: rec.aiPid } : {}),
      },
      // 原样恢复归档尺寸（.zyboard 语义 = 恢复上次关闭时的样子，不做升格）
      style: { width: rec.rect.w, height: rec.rect.h },
      dragHandle: NODE_DRAG_HANDLE,
      selected: true,
    }
    set({
      closedRecords: closedRecords.filter((r) => r.id !== id),
      nodes: [...nodes.map((n) => ({ ...n, selected: false })), node],
    })
  },

  setNodeState: (id, state) => {
    const { nodes } = get()
    const node = nodes.find((n) => n.id === id)
    if (!node || node.data.state === state) return
    const spec = NODE_SPECS[node.data.kind]
    const next = nodes.map((n): BoardNode => {
      if (n.id !== id) return n
      if (state === 'icon') {
        return {
          ...n,
          data: { ...n.data, state },
          style: { width: spec.iconW, height: spec.iconH },
          // 图标态整体可拖
          dragHandle: undefined,
        }
      }
      return {
        ...n,
        data: { ...n.data, state },
        style: { width: spec.w, height: spec.h },
        dragHandle: NODE_DRAG_HANDLE,
      }
    })
    set({ nodes: next })
  },

  setNodeGenerating: (id, generating) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, generating } } : n,
      ),
    })
  },

  beginNodeStream: (id) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, streamText: '' } } : n,
      ),
    })
  },

  appendNodeStream: (id, chunk) => {
    // 仅流式态节点接收增量；节点已被关闭则忽略
    set({
      nodes: get().nodes.map((n) =>
        n.id === id && n.data.streamText !== undefined
          ? { ...n, data: { ...n.data, streamText: n.data.streamText + chunk } }
          : n,
      ),
    })
  },

  endNodeStream: (id) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, streamText: undefined } } : n,
      ),
    })
  },

  setNodeUrl: (id, url) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id
          ? { ...n, data: { ...n.data, url, title: hostnameOf(url) ?? n.data.title } }
          : n,
      ),
    })
  },

  setNodeAiAction: (id, text) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id
          ? { ...n, data: { ...n.data, aiAction: text || undefined } }
          : n,
      ),
    })
  },

  setNodeAiLock: (id, lock) => {
    if (lock) {
      // 锁定：取消该节点待执行的解锁计时（若存在），立即置锁
      const timer = _aiLockTimers.get(id)
      if (timer) {
        clearTimeout(timer)
        _aiLockTimers.delete(id)
      }
      set({
        nodes: get().nodes.map((n) =>
          n.id === id ? { ...n, data: { ...n.data, aiLock: true } } : n,
        ),
      })
    } else {
      // 解锁：防抖 1.5s——AI 动作是连续序列（click→type→submit），立即解锁会让
      // 下一动作到来前的间隙露出可交互窗口，用户误点仍会打断；动作间隔通常
      // <1s，1.5s 覆盖连续动作间的空隙，序列结束才真正解锁。
      // 期间再次 lock 会 clearTimeout 重置（上方分支），不会出现解锁后仍显示锁的错位
      const timer = _aiLockTimers.get(id)
      if (timer) clearTimeout(timer)
      _aiLockTimers.set(id, setTimeout(() => {
        _aiLockTimers.delete(id)
        set({
          nodes: get().nodes.map((n) =>
            n.id === id ? { ...n, data: { ...n.data, aiLock: undefined } } : n,
          ),
        })
      }, 1500))
    }
  },

  setNodeSessionId: (id, sessionId) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, sessionId } } : n,
      ),
    })
  },

  /** AI 命令终端"毕业"：命令进程退出后清除 aiPid，节点落回 TerminalSessionView
   *  （首挂载生成持久交互会话）——AI 终端与手动终端从此同一体验，可继续手动输入；
   *  同时把节点从 AI 分区移入普通终端体系（空闲复用判定也不会再命中它） */
  clearNodeAiPid: (id) => {
    set({
      nodes: get().nodes.map((n) =>
        n.id === id && n.data.aiPid !== undefined
          ? { ...n, data: { ...n.data, aiPid: undefined } }
          : n,
      ),
    })
  },

  focusNode: (id) => {
    const { nodes } = get()
    const node = nodes.find((n) => n.id === id)
    if (!node) {
      get().reopenNode(id)
      return
    }
    if (node.data.state === 'icon') {
      get().setNodeState(id, 'expanded')
      return
    }
    // 已展开：置为选中（React Flow selected 高亮）
    set({ nodes: nodes.map((n) => ({ ...n, selected: n.id === id })) })
  },

  setFullscreenNode: (id) => {
    if (get().fullscreenNodeId !== id) set({ fullscreenNodeId: id })
  },

  revealNode: (id) => {
    set({ revealTarget: { id, nonce: Date.now() } })
  },

  clearReveal: () => {
    if (get().revealTarget) set({ revealTarget: null })
  },

  setViewport: (viewport) => set({ viewport }),

  activateSideView: (view) => {
    const { sideView, sideOpen } = get()
    if (sideOpen && sideView === view) {
      set({ sideOpen: false })
    } else {
      set({ sideView: view, sideOpen: true })
    }
  },

  setSidebarWidth: (w) => {
    // P4：180~480 钳制（低于 180 文件名截断不可读，高于 480 挤压画布）
    const clamped = Math.max(180, Math.min(480, Math.round(w)))
    if (clamped !== get().sidebarWidth) set({ sidebarWidth: clamped })
  },

  updateNodeData: (id, patch) => {
    // P2 修复（2026-09，F-3）：shallow diff 短路——SSE 事件流高频回写（node_progress 等）
    // 每次全量替换 data 引用会触发 refLines 重算 + .zyboard 防抖落盘连锁 + 全 store
    // 订阅者重渲染。patch 值与现值全等时直接 return（引用不变，订阅者天然跳过）
    const node = get().nodes.find((n) => n.id === id)
    if (node) {
      const changed = Object.entries(patch).some(([k, v]) => node.data[k] !== v)
      if (!changed) return
    }
    set((s) => ({
      nodes: s.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)),
    }))
  },

  deleteNode: (id) => {
    set((s) => ({
      nodes: s.nodes.filter((n) => n.id !== id),
      edges: s.edges.filter((e) => e.source !== id && e.target !== id),
    }))
  },

  /** U2/A4（2026-11-04）：删除 wf 节点 + 可撤销。
   *  快照被删节点与级联边 → toast「已删除 N 个节点」带「撤销」按钮 → 点击原样
   *  回填（id 不换，历史产物 url 引用无损）。单步 undo 栈（后删覆盖前删）——
   *  删除后反悔一次的场景足够，不做完整 undo 历史（过度设计）。
   *  A4 防线：选中含产物已成功的节点时先 askConfirm 确认（防误删成片/定妆图）。
   *  返回 true=已删除，false=用户取消 */
  deleteNodesWithUndo: (ids, opts) => {
    const { nodes, edges } = get()
    const targets = nodes.filter((n) => n.type === 'wf' && ids.includes(n.id))
    if (targets.length === 0) return Promise.resolve(false)
    const idSet = new Set(targets.map((n) => n.id))
    const cascEdges = edges.filter((e) => idSet.has(e.source) || idSet.has(e.target))
    const snap = { nodes: targets, edges: cascEdges }
    const restore = () => {
      const cur = get()
      // 幂等回填：仅加回当前已不存在的（撤销后用户又手动删过的不复活）
      const backN = snap.nodes.filter((n) => !cur.nodes.some((x) => x.id === n.id))
      const backE = snap.edges.filter((e) => !cur.edges.some((x) => x.id === e.id))
      if (backN.length === 0 && backE.length === 0) return
      set({ nodes: [...cur.nodes, ...backN], edges: [...cur.edges, ...backE] })
    }
    const doDelete = () => {
      const cur = get()
      const delSet = new Set(snap.nodes.map((n) => n.id))
      set({
        nodes: cur.nodes.filter((n) => !delSet.has(n.id)),
        edges: cur.edges.filter((e) => !delSet.has(e.source) && !delSet.has(e.target)),
      })
      canvasToast(
        targets.length === 1
          ? `已删除「${String((targets[0].data as { title?: string }).title ?? targets[0].id)}」`
          : `已删除 ${targets.length} 个工作流节点`,
        'ok',
        { label: '撤销', onClick: restore },
      )
      return true
    }
    if (opts?.confirmOnHasOutput) {
      const withOutput = targets.filter((n) => {
        const d = n.data as Record<string, unknown> | undefined
        return (d?.status === 'success') || Array.isArray(d?.videoHistory) && (d?.videoHistory as unknown[]).length > 0 || Array.isArray(d?.imageOutputs) && (d?.imageOutputs as unknown[]).length > 0
      })
      if (withOutput.length > 0) {
        // A4 防线弹窗是异步的 → 返回 Promise
        return (async () => {
          const ok = await useDialogStore.getState().askConfirm({
            title: '删除含生成产物的节点',
            message: `选中的 ${withOutput.length} 个节点已有生成产物（${withOutput.length === 1 ? '定妆图/镜头视频' : '视频/图片'}），删除后画板引用即消失（磁盘文件保留，可从产物面板找回）。确认删除？`,
            danger: true,
          })
          if (!ok) return false
          return doDelete()
        })()
      }
    }
    return Promise.resolve(doDelete())
  },

  connectNodes: (sourceId, targetId, sourceHandle, targetHandle, edgeType, weight) => {
    const { edges, nodes } = get()
    // 扁平架构铁律：只有 wf 节点之间允许连线（文件节点无手柄，AI 工具层同校验）
    const src = nodes.find((n) => n.id === sourceId)
    const tgt = nodes.find((n) => n.id === targetId)
    if (!src || !tgt) return { ok: false, reason: 'not_wf', message: `节点不存在：${!src ? sourceId : targetId}` }
    if (src.type !== 'wf' || tgt.type !== 'wf') return { ok: false, reason: 'not_wf', message: '只有工作流节点之间允许连线（文件节点无手柄）' }
    if (src.id === tgt.id) return { ok: false, reason: 'error', message: '不能连接节点自身' }
    const srcType = (src.data as { nodeType?: string } | undefined)?.nodeType
    // 边类型：显式指定优先（AI canvas_connect），否则按 sourceHandle 推断（image 命名 handle 即该语义）
    let resolved =
      edgeType ??
      (CANVAS_SOURCE_HANDLES.find((h) => h.id === sourceHandle)?.id as CanvasEdgeType | undefined) ??
      'context'
    // 2026-11-04 手柄删 context 后的对齐修复：image/video 源的命名手柄里没有
    // context（text/audio 保留单一无名 handle=上下文注入载体）。此前兜底/显式传
    // context 都会给 image/video 源补写 sourceHandle='context'——指向不存在的
    // handle，React Flow 边悬空不渲染。源端类型归一：image/video 上的 context
    // 一律映射为 reference（通用参考语义最接近），text/audio 不变。
    if (resolved === 'context' && (srcType === 'image' || srcType === 'video')) {
      resolved = 'reference'
    }
    // P1 修复（2026-09）：shot 边目标必须为 stitch 成片节点（PRD 铁律，之前仅靠 prompt 约束无运行时校验）——
    // 非法目标直接拒绝建边（跟随铁律校验的 return false 模式），toast 告知具体原因
    // （AI 工具层同报 E_CONNECT_SHOT_TARGET，双层兜底）
    if (resolved === 'shot' && (tgt.data as { nodeType?: string })?.nodeType !== 'stitch') {
      canvasToast('shot（镜头顺序）边只能连到 stitch 成片节点', 'warn')
      return { ok: false, reason: 'shot_target', message: 'shot（镜头顺序）边只能连到 stitch 成片节点' }
    }
    // 第三阶段-10：shot 边源必须为 video 节点——image 节点拉 shot 手柄到 stitch
    // 此前可建边（仅被 executor 静默过滤，无提示），UI 层补源端校验双端闭环
    if (resolved === 'shot' && (src.data as { nodeType?: string })?.nodeType !== 'video') {
      canvasToast('shot（镜头顺序）边的源必须是 video 视频节点（成片只串接视频镜头）', 'warn')
      return { ok: false, reason: 'shot_source', message: 'shot（镜头顺序）边的源必须是 video 视频节点（成片只串接视频镜头）' }
    }
    const w = weight ?? 100
    const color = handleColorOf(resolved)
    // R72 手柄对位：image/video 源节点有命名语义手柄——边从对应颜色手柄出线
    // （AI canvas_connect 不传 sourceHandle 时补写，视觉上线色=手柄色=边类型；
    //  srcType 已在上方 context 归一处声明）
    let effSourceHandle = sourceHandle ?? undefined
    if (!effSourceHandle && (srcType === 'image' || srcType === 'video')) {
      effSourceHandle = resolved
    }
    // P0 修复：去重比较必须用补写后的 effSourceHandle——之前比较原始入参（null），
    // AI 不传 handle 时补写后落盘的边永远匹配不上 → 重复边无限堆叠（成片镜头时间轴
    // 出现同 id 双份节点 → React duplicate key + 双份 <video> 卡顿）
    const dup = edges.some(
      (e) =>
        e.source === sourceId &&
        e.target === targetId &&
        (e.sourceHandle ?? null) === (effSourceHandle ?? null) &&
        (e.targetHandle ?? null) === (targetHandle ?? null) &&
        ((e.data as { edgeType?: string } | undefined)?.edgeType ?? 'context') === resolved,
    )
    if (dup) return { ok: true, reason: 'dup', message: '边已存在（幂等）' }
    const edge: Edge = {
      id: `e_${sourceId}_${targetId}_${Date.now().toString(36)}`,
      source: sourceId,
      target: targetId,
      sourceHandle: effSourceHandle,
      targetHandle: targetHandle ?? undefined,
      type: EDGE_TYPE,
      data: { edgeType: resolved, weight: w },
      markerEnd: { type: MarkerType.ArrowClosed, color },
    }
    // P2 验收修复：shot 边落线时给无编号的 video 源节点自动补 shotIndex——
    // AI 手动 canvas_add_nodes 加的镜头节点没写编号（storyboard 路径才有），
    // 无编号节点在成片排序中落到 9999 段尾且无「镜N」徽标。增量兜底：
    // 场次内取已有最大值 +1（同 shotGroup 无编号视为同场次追加）
    if (resolved === 'shot' && (src.data as { nodeType?: string })?.nodeType === 'video') {
      const srcData = src.data as { shotIndex?: number; shotGroup?: string }
      if (typeof srcData.shotIndex !== 'number') {
        const group = srcData.shotGroup ?? ''
        let maxIdx = 0
        for (const n of nodes) {
          if (n.type !== 'wf') continue
          const d = n.data as { nodeType?: string; shotIndex?: number; shotGroup?: string }
          if (d?.nodeType === 'video' && typeof d.shotIndex === 'number' && (d.shotGroup ?? '') === group) {
            maxIdx = Math.max(maxIdx, d.shotIndex)
          }
        }
        set((s) => ({
          nodes: s.nodes.map((n) =>
            n.id === sourceId ? { ...n, data: { ...n.data, shotIndex: maxIdx + 1 } } : n,
          ),
        }))
      }
    }
    set({ edges: [...edges, edge] })
    return { ok: true }
  },

  updateEdgeData: (id, patch) => {
    const { edges } = get()
    const cur = edges.find((e) => e.id === id)
    if (!cur) return false
    // shot 边目标必须为 stitch（与 connectNodes 同铁律——齿轮面板切换不可绕过）
    if (patch.edgeType === 'shot' && (get().nodes.find((n) => n.id === cur.target)?.data as { nodeType?: string })?.nodeType !== 'stitch') {
      canvasToast('shot（镜头顺序）边只能连到 stitch 成片节点', 'warn')
      return false
    }
    // 第三阶段-10：shot 边源必须为 video（与 connectNodes 源端校验同铁律，齿轮面板不可绕过）
    if (patch.edgeType === 'shot' && (get().nodes.find((n) => n.id === cur.source)?.data as { nodeType?: string })?.nodeType !== 'video') {
      canvasToast('shot（镜头顺序）边的源必须是 video 视频节点（成片只串接视频镜头）', 'warn')
      return false
    }
    // edgeType 变更时同步 sourceHandle（视觉上线色=手柄色=边类型，与 connectNodes 补写逻辑对齐）
    const newType = patch.edgeType
    const color = newType ? handleColorOf(newType) : undefined
    const srcType = (get().nodes.find((n) => n.id === cur.source)?.data as { nodeType?: string } | undefined)?.nodeType
    set({
      edges: edges.map((e) =>
        e.id === id
          ? {
              ...e,
              data: { ...(e.data as object), ...patch },
              ...(newType && (srcType === 'image' || srcType === 'video') ? { sourceHandle: newType } : {}),
              ...(newType && color ? { markerEnd: { type: MarkerType.ArrowClosed, color } } : {}),
            }
          : e,
      ),
    })
    return true
  },

  removeEdge: (id) => {
    set({ edges: get().edges.filter((e) => e.id !== id) })
  },

  removeEdges: (ids) => {
    if (ids.length === 0) return
    const kill = new Set(ids)
    set({ edges: get().edges.filter((e) => !kill.has(e.id)) })
  },

  clearWfGraph: () => {
    set((s) => ({
      nodes: s.nodes.filter((n) => n.type !== 'wf'),
      edges: [],
    }))
  },

  removeNodeMediaEntry: async (nodeId, kind, index, deleteFile) => {
    const { nodes } = get()
    const node = nodes.find((n) => n.id === nodeId)
    if (!node || node.type !== 'wf') return
    const arrKey = kind === 'image' ? 'imageOutputs' : 'videoHistory'
    const selKey = kind === 'image' ? 'selectedImageIndex' : 'selectedVideoIndex'
    const arr = (node.data as Record<string, unknown> | undefined)?.[arrKey] as Array<{ url?: string }> | undefined
    if (!Array.isArray(arr) || index < 0 || index >= arr.length) return
    const entry = arr[index]
    const url = entry?.url ?? ''
    // 1) 从历史数组移除 + 选中下标钳位（单条 patch 一次 updateNodeData，随订阅落盘）
    const rest = arr.filter((_, i) => i !== index)
    const curSel = Number((node.data as Record<string, unknown>)[selKey] ?? 0)
    const nextSel = Math.max(0, Math.min(rest.length - 1, curSel > index ? curSel - 1 : curSel))
    const patch: Record<string, unknown> = { [arrKey]: rest, [selKey]: nextSel }
    // 显示=发送（2026-11-06 用户定稿）：删除的是当前选中条目 → 主 url/image
    // 切到剩余选中那条（outputUrl 是下游上传取值，必须与展示一致）
    if ((node.data as Record<string, unknown>).outputUrl === url && rest.length > 0) {
      patch.outputUrl = rest[nextSel]?.url ?? ''
      if (kind === 'image') patch.image = { url: rest[nextSel]?.url ?? '', source: 'generated' }
    }
    if (deleteFile && url) {
      // 2) 磁盘文件删除：校验不被任何**其他**节点引用（粗粒度全文扫描，宁可拒删）
      //    ——zyfile:/// 绝对 URL 取 design/assets/ 相对段，走 desktopAPI 删
      const others = nodes.filter((n) => n.id !== nodeId)
      const fileName = url.split('/').pop() ?? ''
      if (fileName && others.some((n) => JSON.stringify(n.data ?? {}).includes(fileName))) {
        canvasToast('该产物文件正被其他节点引用，仅从历史移除（未删磁盘文件）', 'warn')
      } else {
        try {
          const desktop = (window as unknown as {
            desktopAPI?: { deleteFile: (root: string, rel: string) => Promise<void>; exists: (root: string, rel: string) => Promise<boolean> }
          }).desktopAPI
          const rootPath = useAppStore.getState().project?.rootPath ?? ''
          const m = decodeURIComponent(url).match(/design\/assets\/[^/?]+$/)
          if (desktop && rootPath && m) {
            if (await desktop.exists(rootPath, m[0])) await desktop.deleteFile(rootPath, m[0])
          }
        } catch (err) {
          console.error('[removeNodeMediaEntry] 删磁盘文件失败:', err)
          canvasToast('磁盘文件删除失败（已从历史移除）', 'warn')
        }
      }
    }
    get().updateNodeData(nodeId, patch)
  },
}))

/* ============================================================
 * 上游引用行同步（批次 D 简化）：连线后把引用文本写入下游节点 prompt
 * 「图像节点1（角色参考）=图1」「音频节点1=音1」——最终 prompt 用户与 AI 均可直接编辑。
 * 实现为 edges/nodes 订阅：覆盖拖线、AI canvas_connect、删线、删节点全部路径。
 * 行格式与算法见 lib/canvas/refLines.ts（legacy 设计画布共用）。
 * ============================================================ */
useBoardStore.subscribe((state, prev) => {
  if (state.nodes === prev.nodes && state.edges === prev.edges) return
  // hydrate 完成跳变沿不重复写（hydrate set 的 nodes/edges 均为重建引用，同步一次无害但跳过更稳）
  if (state.hydrated !== prev.hydrated) return
  let changed = false
  const nextNodes = state.nodes.map((n): BoardNode => {
    if (n.type !== 'wf' || !isMediaNode(n.data.nodeType)) return n
    const want = buildRefLines(n.id, state.nodes, state.edges)
    const next = applyRefLines((n.data.prompt as string) || '', want)
    if (next === null) return n
    changed = true
    return { ...n, data: { ...n.data, prompt: next } }
  })
  if (changed) useBoardStore.setState({ nodes: nextNodes })
})

/* ── R72 AI 建图自动分层重排 ──
 * AI canvas_connect 逐条连线（无 position 知识），铺完的图靠本钩子收敛：
 * 连续新增 ≥3 条边（AI 批量建图特征；用户手动单连不触发，不打扰用户布局），
 * 最后一条边后 2.2s 防抖，触发拓扑分层重排（layoutExistingNodes）——
 * 视觉从左到右 = 上下游。删线清空重置计数。 */
let autoLayoutTimer: ReturnType<typeof setTimeout> | null = null
let edgeStreak = 0
/** P2 修复（2026-09，F-5）：streak 期间新增边的端点集合——重排仅作用于这些
 * 端点涉及的 wf 节点（连通分量），用户手动摆放的其他 wf 节点不再被卷入。 */
let streakEdgeEndpoints = new Set<string>()

useBoardStore.subscribe((state, prev) => {
  if (state.edges === prev.edges) return
  if (state.hydrated !== prev.hydrated) return
  if (!state.hydrated) return
  if (state.edges.length > prev.edges.length) {
    edgeStreak += state.edges.length - prev.edges.length
    // F-5：记录本 streak 新增边的端点（按 id 对比 prev 中不存在的边）
    const prevIds = new Set(prev.edges.map((e) => e.id))
    for (const e of state.edges) {
      if (!prevIds.has(e.id)) {
        streakEdgeEndpoints.add(e.source)
        streakEdgeEndpoints.add(e.target)
      }
    }
  } else {
    edgeStreak = 0  // 删线/清空：重置
    streakEdgeEndpoints = new Set()
    if (autoLayoutTimer) { clearTimeout(autoLayoutTimer); autoLayoutTimer = null }
    return
  }
  // AI 批量建图特征：连续 ≥3 条新边且 ≥3 个 wf 节点
  if (edgeStreak < 3) return
  const wfNodes = state.nodes.filter((n) => n.type === 'wf')
  if (wfNodes.length < 3) return
  if (autoLayoutTimer) clearTimeout(autoLayoutTimer)
  autoLayoutTimer = setTimeout(() => {
    autoLayoutTimer = null
    edgeStreak = 0
    const cur = useBoardStore.getState()
    // F-5：仅重排 streak 端点涉及的 wf 节点（用户手动摆放的其他节点保持原位）
    const nodes = cur.nodes.filter(
      (n) => n.type === 'wf' && streakEdgeEndpoints.has(n.id),
    ) as import('@xyflow/react').Node[]
    streakEdgeEndpoints = new Set()
    if (nodes.length < 3) return
    const laid = layoutExistingNodes(nodes, cur.edges, {
      x: Math.min(...nodes.map((n) => n.position.x)),
      y: Math.min(...nodes.map((n) => n.position.y)),
    })
    const byId = new Map(laid.map((n) => [n.id, n]))
    useBoardStore.setState({
      nodes: cur.nodes.map((n) => {
        const r = byId.get(n.id)
        return r ? { ...n, position: r.position } : n
      }),
    })
  }, 2200)
})

/* ── .zyboard 防抖持久化 ──
 * 监听 nodes/edges/closedRecords/viewport 变化，800ms 防抖写入项目根目录。
 * - hydrated=false（项目切换加载中）不落盘，防止旧画板污染新项目
 * - hydrate 完成时的 set 会触发一次写回，内容与刚读取的一致，无害
 */
let boardSaveTimer: ReturnType<typeof setTimeout> | null = null

useBoardStore.subscribe((state, prev) => {
  if (
    state.nodes === prev.nodes &&
    state.edges === prev.edges &&
    state.closedRecords === prev.closedRecords &&
    state.viewport === prev.viewport
  ) {
    return
  }
  if (!state.hydrated) return
  if (boardSaveTimer) clearTimeout(boardSaveTimer)
  boardSaveTimer = setTimeout(() => {
    boardSaveTimer = null
    const project = useAppStore.getState().project
    if (!project) return
    project
      .writeFile(BOARD_FILE, JSON.stringify(serializeBoard(useBoardStore.getState())))
      .catch(() => {
        // 写盘失败（只读目录等）：静默，画板仍在内存中可用
      })
  }, 800)
})

/* ============================================================
 * .zyflow 自动分组写盘引擎（2026-11-04 方案：连通分量 = 文件）
 *
 * 心智模型：文件是画板状态的**派生物**。每次写盘按 edges 计算 wf 节点
 * 连通分量，每个分量落一个 .zyflow 文件：
 * - 节点连上 → 两组并一组，文件立即自动合并（文件名认代表节点）
 * - 断线 → 组立即拆分：大的组保留原文件名（srcFlow 多数沿用），
 *   小的组按代表节点标题起新名
 * - 孤立单节点 → 单节点文件（标题命名）
 * - 撤销连线 → edges 回滚，下次写盘自然恢复原分组（不独立记账）
 *
 * 分级防抖（2026-11-04 用户定稿：立即，不留 5 秒等待）：
 * - 结构变化（连线/断线/wf 节点增删）→ 0ms 立即落盘——用户操作后
 *   文件树即时反映分组变化。0ms 仍走 setTimeout：同步代码块内的批量
 *   连线（AI canvas_connect N 条）连续 set 被 clearTimeout 合并成
 *   一次写盘，天然无中间态。
 * - 纯内容变化（拖位置/改 prompt/SSE 执行态回写）→ 800ms 防抖——
 *   帧级高频流不改变分组结构，与 .zyboard 同节奏合并落盘。
 *
 * 三道安全边界：
 * 1. 新名防覆盖：起新文件名前查树上 .zyflow 全集——手工创建、从未铺开
 *    的同名文件不被自动分组覆盖（重名避让递增）。
 * 2. 删除守卫（消失组清理）：只删「受管集（本机制写过的）∩ 已无节点引用
 *    （srcFlow 无认领）∩ 本轮无写入计划」的文件。closeFlows 归档的文件
 *    主动移出受管集；用户手工文件永不在受管集中。
 * 3. 串行化：写盘 promise 全部落定后按计划集判定删除，不存在"写一半判删"。
 *
 * hydrated=false（项目切换加载中）跳过，防旧画板污染新项目。
 * ============================================================ */
let flowSaveTimer: ReturnType<typeof setTimeout> | null = null
/** 受管文件集：本机制创建/写过的 .zyflow 相对路径（删除守卫的第一道） */
const flowManagedFiles = new Set<string>()
/** srcFlow 回写守卫：回写触发的再订阅短路，防写盘风暴 */
let flowWriting = false

/**
 * 分组文件名组装（2026-11-04 用户定稿：文件名永远跟随代表节点）——
 * **引擎写盘与 closeFlows 归档共用的唯一命名出口**（验收反馈 #2：两套独立
 * 实现规则有差 → 打开关闭各算一次名 → 文件名来回跳。统一后关闭归档名 ==
 * 活文件名，打开关闭不再变名）。
 * 组 → 文件名 = 目录前缀 + 代表节点基名 + .zyflow：
 * - 基名 freshBaseFor（shot/自定义标题优先 > 类型中文兜底）——名实一致：
 *   删掉代表节点/改标题/拆分后，文件名立即跟着新代表走，目录与画板对得上
 * - 目录前缀取组内 srcFlow 众数的目录（子目录 .zyflow 铺开后写回原目录，
 *   拖文件换目录后跟随新目录）；新组（无 srcFlow）落根目录
 * 占用判定 = 树上 .zyflow 全集（防覆盖手工文件）∪ 已分配组名，冲突避让递增；
 * 死文件（受管集无引用者）从占用集排除。
 * 自家现名豁免：候选名恰为组当前 srcFlow 多数名时（组代表未变），该文件本归
 * 此组——不避让直接回写，否则每轮写盘都会被自己的旧名挡成 -2。
 */
export function assignGroupFileNames(
  groups: FlowGroup[],
  allWfNodes: BoardNode[],
): Map<FlowGroup, string> {
  // 占用全集：树上现存（防覆盖手工文件）− 死文件（受管集无引用者，本轮清理——
  // 不遮蔽新名，避免大组被死名挡成 -2 不收敛）。引用判定用**全量板上节点**
  // 而非传入 groups：closeFlows 只关部分组时，未关闭组的活文件必须保持占用
  const taken = new Set<string>()
  collectZyflowPaths(useAppStore.getState().tree, taken)
  const referenced = new Set<string>()
  for (const n of allWfNodes) {
    const src = (n.data as { srcFlow?: string }).srcFlow
    if (src) referenced.add(src)
  }
  for (const rel of flowManagedFiles) {
    if (!referenced.has(rel)) taken.delete(rel)
  }
  const out = new Map<FlowGroup, string>()
  for (const g of groups) {
    const vote = groupSrcFlowVote(g)
    // 目录前缀：组来源文件所在目录（srcFlow 众数的目录段）
    const dir = vote?.src.includes('/') ? `${vote.src.slice(0, vote.src.lastIndexOf('/'))}/` : ''
    const base = freshBaseFor(g)
    let candidate = `${dir}${base}.zyflow`
    // 自家现名：srcFlow 多数名 == 候选名（代表节点没变，这就是本组的文件）
    const own = vote?.src === candidate
    let i = 2
    while ([...out.values()].includes(candidate) || (!own && taken.has(candidate))) {
      candidate = `${dir}${base}-${i}.zyflow`
      i++
      if (i > 999) break
    }
    taken.add(candidate)
    out.set(g, candidate)
  }
  return out
}

useBoardStore.subscribe((state, prev) => {
  if (state.nodes === prev.nodes && state.edges === prev.edges) return
  if (!state.hydrated) return
  if (state.hydrated !== prev.hydrated) return
  if (flowWriting) return
  // 没有任何 wf 节点变化则不动文件（制品节点编辑不触发 .zyflow 写盘）
  const wfChanged =
    state.nodes.some((n) => n.type === 'wf') || prev.nodes.some((n) => n.type === 'wf')
  if (!wfChanged) return
  // 分级防抖：结构变化（边数/节点数变化）立即 0ms；纯内容变化 800ms。
  // 结构变化判据：edges 数量变化 或 wf 节点数量变化——分组结果只依赖这两者
  const wfCount = (arr: typeof state.nodes) => arr.reduce((acc, n) => acc + (n.type === 'wf' ? 1 : 0), 0)
  const structural = state.edges.length !== prev.edges.length || wfCount(state.nodes) !== wfCount(prev.nodes)
  const delay = structural ? 0 : 800
  if (flowSaveTimer) clearTimeout(flowSaveTimer)
  flowSaveTimer = setTimeout(() => {
    flowSaveTimer = null
    const cur = useBoardStore.getState()
    const project = useAppStore.getState().project
    if (!project || !cur.hydrated || flowWriting) return
    const wfNodes = cur.nodes.filter((n) => n.type === 'wf')
    if (wfNodes.length === 0) {
      // 板上已无 wf 节点：受管集收尾——残留受管文件即死组（内容已被 closeFlows
      // 归档成新文件，或节点被用户删除），统一清掉后刷新树
      if (flowManagedFiles.size > 0) {
        const cleanup = [...flowManagedFiles]
        flowManagedFiles.clear()
        void Promise.allSettled(cleanup.map((rel) => project.deleteFile(rel).catch(() => {})))
          .then(() => void useAppStore.getState().refreshTree())
      }
      return
    }
    const rootPath = typeof project.rootPath === 'string' ? project.rootPath : ''

    // ① 连通分量分组（孤立节点自成一组）
    const groups = computeFlowGroups(wfNodes, cur.edges)
    // ② 文件名组装（与 closeFlows 共用唯一出口——名随代表/防覆盖/自家豁免）
    const nameOfGroup = assignGroupFileNames(groups, wfNodes)

    // ③ srcFlow 回写：组内节点 srcFlow 更新为本组文件名（下轮写盘的沿用锚点 +
    //    文件树打开态圆点依赖它）。同步 set 会再触发本订阅，flowWriting 短路防环
    let srcPatch: Map<string, string> | null = null
    for (const [g, name] of nameOfGroup) {
      for (const n of g.nodes) {
        if ((n.data as { srcFlow?: string }).srcFlow !== name) {
          if (!srcPatch) srcPatch = new Map()
          srcPatch.set(n.id, name)
        }
      }
    }
    if (srcPatch) {
      flowWriting = true
      try {
        useBoardStore.setState({
          nodes: cur.nodes.map((n) =>
            srcPatch!.has(n.id)
              ? { ...n, data: { ...n.data, srcFlow: srcPatch!.get(n.id) } }
              : n,
          ),
        })
      } finally {
        flowWriting = false
      }
    }

    // ④ 写盘 + ⑤ 消失组清理（写盘 promise 全部落定后按计划集判删——串行化）
    const finalNodes = useBoardStore.getState().nodes.filter((n) => n.type === 'wf')
    const finalEdges = useBoardStore.getState().edges
    const writeTasks: Array<Promise<void>> = []
    /** 本轮写入计划集（含失败目标——判删以计划为准，写失败不该连删） */
    const plannedNames = new Set<string>([...nameOfGroup.values()])
    let treeDirty = false
    for (const [g, rel] of nameOfGroup) {
      const idSet = g.ids
      const groupNodes = finalNodes.filter((n) => idSet.has(n.id))
      const groupEdges = finalEdges.filter((e) => idSet.has(e.source) && idSet.has(e.target))
      const flowData = serializeFlow(groupNodes, groupEdges, rootPath)
      writeTasks.push(
        project
          .writeFile(rel, JSON.stringify(flowData))
          .then(() => {
            if (!flowManagedFiles.has(rel)) treeDirty = true
            flowManagedFiles.add(rel)
          })
          .catch(() => {
            // 写盘失败静默（只读目录）
          }),
      )
    }
    // 消失组 = 受管 ∩ 无写入计划 ∩ 无节点 srcFlow 引用（三交集，缺一不删）
    const referenced = new Set<string>()
    for (const n of finalNodes) {
      const src = (n.data as { srcFlow?: string }).srcFlow
      if (src) referenced.add(src)
    }
    const deletes = [...flowManagedFiles].filter(
      (rel) => !plannedNames.has(rel) && !referenced.has(rel),
    )
    if (deletes.length > 0) {
      for (const rel of deletes) writeTasks.push(
        project
          .deleteFile(rel)
          .then(() => {
            flowManagedFiles.delete(rel)
            treeDirty = true
          })
          .catch(() => {
            // 删除失败（外部占用等）：保留登记，下轮重试
          }),
      )
    }
    if (writeTasks.length > 0) {
      void Promise.allSettled(writeTasks).then(() => {
        if (treeDirty) void useAppStore.getState().refreshTree()
      })
    }
  }, delay)
})
