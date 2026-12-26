/**
 * Canvas 图模型类型定义
 * 从 ZeroLu/open-canvas 移植，精简为 Zhiyao Work P0 所需核心类型
 * 参考：https://github.com/ZeroLu/open-canvas/blob/main/shared/lib/canvas/types.ts
 */

/** 节点类型：note=注释 / text=LLM文本 / image=文生图 / video=文生视频 / audio=音频 */
export type CanvasNodeType = 'text' | 'note' | 'image' | 'video' | 'audio' | 'stitch'

/** 节点执行状态 */
export type CanvasNodeStatus = 'idle' | 'queued' | 'running' | 'success' | 'error' | 'skipped'

/** 媒体来源：generated=AI生成 / uploaded=用户上传 */
export type CanvasMediaSource = 'generated' | 'uploaded'

/** 节点输入模式：generate=生成 / upload=上传 */
export type CanvasMediaInputMode = 'generate' | 'upload'

/** 图像场景：auto=自动判断 / text-to-image=文生图 / image-to-image=图生图 */
export type CanvasImageSceneMode = 'auto' | 'text-to-image' | 'image-to-image'

/** 视频参考模式：first_frame=首帧 / first_last_frames=首尾帧 / omni_reference=全参考 */
export type CanvasVideoReferenceMode =
  | 'auto'
  | 'first_frame'
  | 'first_last_frames'
  | 'omni_reference'

/** 边类型：决定链注入时上游输出注入下游哪个参考槽（对标 Midjourney --cref/--sref）
 *  R72 shot：成片时间轴顺序边——表达"谁在谁后面播"，与参考边（谁参考谁）正交。
 *  下游须为 stitch 成片节点；executor 按 (shotGroup, shotIndex) 排序串接 */
export type CanvasEdgeType =
  | 'character' | 'style' | 'scene' | 'prop'
  | 'reference' | 'continuity' | 'context'
  | 'shot'

/** 画布视口（缩放/平移状态） */
export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

/** 媒体资源（图片/视频/音频的输出） */
export interface CanvasNodeMedia {
  url: string
  source: CanvasMediaSource
  assetId?: string | null
  mimeType?: string | null
  thumbnailUrl?: string | null
  durationSec?: number | null
  size?: number | null
}

/** 节点基础数据（所有节点类型共享） */
export interface CanvasNodeBaseData extends Record<string, unknown> {
  title: string
  subtitle: string
  nodeType: CanvasNodeType
  prompt: string
  /** 选中的模型 id（ModelConfig 主键；后台配置，ensureNodeModel 自动填充首个可用）。
   *  历史遗留的 model 字符串占位（如 'nano-banana-pro'）已废弃——后端/UI 均只读 modelId */
  modelId?: string
  status: CanvasNodeStatus
  errorMessage: string | null
  lastRunId: string | null
  lastCompletedAt: string | null
  costCredits: number | null
}

/** text 节点数据（LLM 文本生成） */
export interface CanvasTextNodeData extends CanvasNodeBaseData {
  nodeType: 'text'
  plainText: string
}

/** note 节点数据（画布注释，不执行） */
export interface CanvasNoteNodeData extends CanvasNodeBaseData {
  nodeType: 'note'
  noteHtml: string
}

/** image 节点数据（文生图/图生图） */
export interface CanvasImageNodeData extends CanvasNodeBaseData {
  nodeType: 'image'
  image: CanvasNodeMedia | null
  imageOutputs: CanvasNodeMedia[]
  selectedImageIndex: number
  inputMode: CanvasMediaInputMode
  sceneMode: CanvasImageSceneMode
  aspectRatio: string
  resolution: string
  imageWeight: string
  styleReferenceWeight: string
  omniReferenceWeight: string
}

/** video 节点数据（文生视频/图生视频） */
export interface CanvasVideoNodeData extends CanvasNodeBaseData {
  nodeType: 'video'
  video: CanvasNodeMedia | null
  videoHistory: CanvasNodeMedia[]
  selectedVideoIndex: number
  inputMode: CanvasMediaInputMode
  referenceMode: CanvasVideoReferenceMode
  aspectRatio: string
  resolution: string
  duration: string
  /** R71 尾帧链：最近一次生成的尾帧图本地路径（design/assets/xxx.png），
   * 下游拉 continuity 边时后端取尾帧注入首帧；refLines 依据它区分文案 */
  lastFramePath?: string | null
  /** R71 尾帧链：尾帧图网关源 URL（预填充复用 / path 失效时回源兜底） */
  lastFrameUrl?: string | null
  /** R71 尾帧链：尾帧图展示 URL（asset 端点，<img> 可直接渲染；上游参考缩略图用） */
  lastFrameDisplayUrl?: string | null
  /** R72 镜头序号（成片播放顺序；storyboard 工具自动填，可手动改） */
  shotIndex?: number
  /** R72 场次（一场戏一个分组；成片按组内 shotIndex 排序串接） */
  shotGroup?: string
  /** R72 质检标记（成片节点 stitch 时回写）：black_edge=段首黑帧 /
   *  download_failed=段下载失败。节点角标 ⚠，AI 可据此重生成该镜 */
  qualityFlags?: string[]
}

/** audio 节点数据（音频生成，远期） */
export interface CanvasAudioNodeData extends CanvasNodeBaseData {
  nodeType: 'audio'
  audio: CanvasNodeMedia | null
  inputMode: CanvasMediaInputMode
  soundLoop: boolean
  soundTempo: string
  soundKey: string
}

/** R72 stitch 成片节点数据（PRD-长视频拼接链路 §8.1）：
 *  接收 N 个视频镜头（shot 边），按 (shotGroup, shotIndex) 排序串接成片 */
export interface CanvasStitchNodeData extends CanvasNodeBaseData {
  nodeType: 'stitch'
  /** 成片产物 */
  video: CanvasNodeMedia | null
  /** 段间转场：cut=硬切（默认，无重编码）/ fade=叠化 0.3s */
  transition: 'cut' | 'fade'
  /** 统一调色开关（eq 统一 gamma/饱和度/对比度） */
  colorMatch: boolean
  /** 执行时快照：参与串接的镜头数 */
  shotCount: number
}

/** 节点数据联合类型 */
export type CanvasNodeData =
  | CanvasTextNodeData
  | CanvasNoteNodeData
  | CanvasImageNodeData
  | CanvasVideoNodeData
  | CanvasAudioNodeData
  | CanvasStitchNodeData

/** 序列化的节点（用于持久化和 React Flow 交互） */
export interface SerializedCanvasNode {
  id: string
  type: CanvasNodeType
  position: { x: number; y: number }
  width?: number
  height?: number
  data?: Record<string, unknown>
}

/** 序列化的边（节点连线，决定链注入关系） */
export interface SerializedCanvasEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
  type?: string
  /** 边类型：character=角色参考 / style=风格参考 / scene=场景参考 / prop=道具参考 / reference=通用参考图 / context=上下文注入（默认） */
  edgeType?: CanvasEdgeType
  /** 权重 0-100，控制该参考对下游的影响强度（对标 --cw/--sw），默认 100 */
  weight?: number
  data?: Record<string, unknown>
}

/** 序列化的画布图（完整持久化结构） */
export interface SerializedCanvasGraph {
  version: 1
  viewport: CanvasViewport
  nodes: SerializedCanvasNode[]
  edges: SerializedCanvasEdge[]
  /** 画板级默认媒体模型（覆盖全局默认；只存用户显式选过的类型） */
  boardDefaultModels?: Partial<Record<'image' | 'video' | 'audio', string>>
}

/** 画布文档摘要（列表页展示用） */
export interface CanvasPreviewSummary {
  nodeCount: number
  imageCount: number
  videoCount: number
  audioCount: number
  heroTitle: string | null
  textSnippet: string | null
}

/** 节点默认标题（中文） */
const DEFAULT_NODE_TITLE: Record<CanvasNodeType, { title: string; subtitle: string }> = {
  text: { title: '文本节点', subtitle: 'LLM 文本生成' },
  note: { title: '注释', subtitle: '画布备注' },
  image: { title: '图像节点', subtitle: '文生图 / 图生图' },
  video: { title: '视频节点', subtitle: '文生视频 / 图生视频' },
  audio: { title: '音频节点', subtitle: '音频生成' },
  stitch: { title: '成片节点', subtitle: '镜头串接成片' },
}

/** 创建节点默认数据 */
export function createDefaultCanvasNodeData(nodeType: CanvasNodeType): CanvasNodeData {
  const defaults = DEFAULT_NODE_TITLE[nodeType]
  const base = {
    title: defaults.title,
    subtitle: defaults.subtitle,
    prompt: '',
    status: 'idle' as CanvasNodeStatus,
    errorMessage: null,
    lastRunId: null,
    lastCompletedAt: null,
    costCredits: null,
  }

  if (nodeType === 'text') {
    return { ...base, nodeType, plainText: '' }
  }
  if (nodeType === 'note') {
    return { ...base, nodeType, noteHtml: '' }
  }
  if (nodeType === 'image') {
    return {
      ...base, nodeType,
      image: null,
      imageOutputs: [],
      selectedImageIndex: 0,
      inputMode: 'generate',
      sceneMode: 'auto',
      aspectRatio: '1:1',
      resolution: '1K',
      imageWeight: '',
      styleReferenceWeight: '',
      omniReferenceWeight: '',
      numVariants: 1,
    }
  }
  if (nodeType === 'audio') {
    return {
      ...base, nodeType,
      audio: null,
      inputMode: 'generate',
      soundLoop: false,
      soundTempo: '',
      soundKey: 'Any',
    }
  }
  if (nodeType === 'stitch') {
    return {
      ...base, nodeType,
      video: null,
      transition: 'cut',
      colorMatch: false,
      shotCount: 0,
    }
  }
  return {
    ...base, nodeType: 'video',
    video: null,
    videoHistory: [],
    selectedVideoIndex: 0,
    inputMode: 'generate',
    referenceMode: 'auto',
    aspectRatio: '16:9',
    resolution: '720p',
    duration: '5',
  }
}

/** 创建空画布图 */
export function createEmptyCanvasGraph(): SerializedCanvasGraph {
  return {
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [],
    edges: [],
  }
}

/** 生成画布预览摘要 */
export function summarizeCanvasGraph(graph: SerializedCanvasGraph): CanvasPreviewSummary {
  const nodes = graph.nodes ?? []
  return {
    nodeCount: nodes.length,
    imageCount: nodes.filter((n) => n.type === 'image').length,
    videoCount: nodes.filter((n) => n.type === 'video').length,
    audioCount: nodes.filter((n) => n.type === 'audio').length,
    heroTitle: nodes[0]?.data?.title as string | null ?? null,
    textSnippet: null,
  }
}

/** 规范化画布图（从 JSON 加载时确保结构完整） */
export function normalizeCanvasGraph(value: unknown): SerializedCanvasGraph {
  const record =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const viewport = (record.viewport ?? {}) as Record<string, unknown>
  return {
    version: 1,
    viewport: {
      x: Number(viewport.x || 0),
      y: Number(viewport.y || 0),
      zoom: Number(viewport.zoom || 1),
    },
    nodes: Array.isArray(record.nodes) ? (record.nodes as SerializedCanvasNode[]) : [],
    edges: Array.isArray(record.edges) ? (record.edges as SerializedCanvasEdge[]) : [],
    boardDefaultModels:
      record.boardDefaultModels && typeof record.boardDefaultModels === 'object' && !Array.isArray(record.boardDefaultModels)
        ? (record.boardDefaultModels as Partial<Record<'image' | 'video' | 'audio', string>>)
        : undefined,
  }
}
