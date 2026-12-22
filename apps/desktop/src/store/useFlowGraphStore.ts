/**
 * 工作流执行引擎（第六十六轮 · 批次 C 扁平化）
 *
 * 扁平架构：工作流节点与文件节点同画布平铺——wf 节点（React Flow type='wf'）
 * 自带连线手柄可互连，文件节点无手柄。节点/边归 useBoardStore（.zyboard 持久化），
 * 本 store 只承载执行域：SSE 执行流、图片上传、模型预填、canvasBridge API 实现。
 *
 * 执行单元：
 * - executeGraph：画板上全部可执行 wf 节点（note 除外），后端分层并行
 * - executeNode：目标节点 + 全部上游依赖（后端复用上游已有输出）
 */

import { create } from 'zustand'
import type { Node, Edge } from '@xyflow/react'
import type { CanvasNodeType, CanvasNodeMedia, CanvasEdgeType } from '@/lib/canvas/types'
import { canvasBridge, type CanvasApi, type CanvasExecuteResult } from '@/lib/canvasBridge'
import { cancelCanvasNode } from '@/lib/canvas/localExecutor'
import { useBoardStore } from '@/store/useBoardStore'
import { useDialogStore } from '@/store/useDialogStore'
import { useAppStore } from '@/store/useAppStore'
import { useAuthStore } from '@/store/useAuthStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { API_BASE_URL } from '@/config/app'
import { safeRootPath } from '@/lib/fs'
import { layeredPositions, layoutExistingNodes } from '@/lib/canvas/layout'
import { executeCanvasLocal, isLocalExecutorAvailable } from '@/lib/canvas/localExecutor'

/** 节点类型 → 后端 model_type 映射
 *  text 节点用 chat 类模型（对齐设置页 wfModelLists.text 口径：chat/空 model_type）。
 *  stitch 成片节点不调模型（本地 ffmpeg 串接），映射为空 */
const NODE_TYPE_TO_MODEL_TYPE: Record<CanvasNodeType, string> = {
  text: 'chat',
  note: '',
  image: 'image',
  video: 'video',
  audio: 'audio',
  stitch: '',
}

/* ── P2-5 AbortController 全链贯通 ──
 * 活跃执行流的取消器表（流序号 → controller）。runGraph 启动注册、finally 注销；
 * cancelExec() abort 全部——fetch 断开（后端 SSE 生成器感知断连）+ 本地节点复位。
 * 模块级（非 store state）：controller 是副作用载体，state 只留 UI 布尔/ID 列表 */
let execSeq = 0
const activeAborts = new Map<number, AbortController>()

/** G（2026-11-04）：最近一批 AI 新增节点 id 集（addNodes/addNode/applyTemplate 写入）。
 *  autoLayout('recent') 只重排这批节点——AI 追加创作不破坏用户既有布局。
 *  内存态不落盘；每批整体替换（不跨批累积），跨轮合并整理应传 scope:'all' */
const lastBatchIds = new Set<string>()

/** AI 传入 modelId 的清洗（与 CanvasEditor 同规则）：只保留纯数字 id，非数字丢弃 */
function sanitizeModelId(data?: Record<string, unknown>): { data?: Record<string, unknown>; valid: boolean } {
  const raw = data?.modelId
  const valid =
    (typeof raw === 'string' && /^\d+$/.test(raw)) ||
    (typeof raw === 'number' && Number.isFinite(raw))
  if (valid) return { data, valid: true }
  if (!data || !('modelId' in data)) return { data, valid: false }
  return { data: { ...data, modelId: undefined }, valid: false }
}

interface FlowExecStore {
  /** 全局执行中（任一执行流进行时 true——顶栏执行按钮 loading 态） */
  executing: boolean
  executingNodeIds: string[]
  uploadingNodeIds: string[]
  /** 最近一次执行的节点 ID 集合（2026-11-06 任务栏工作流队列用）：runGraph 开始时
   *  写入（并集合并——并发流叠加），finally 不清——执行完保留终态可查，下次执行
   *  覆盖。节点实时状态不在此重复存（boardStore 已有，SSE 驱动刷新）。 */
  lastRunIds: string[]
  /** 清空执行队列显示（任务栏摘要卡「清除」按钮）——纯显示层，不影响节点状态 */
  clearLastRun: () => void
  /** 取消单个运行中的节点（队列条目停止按钮）——中断云端调用，节点标 error
   *  「已中止」，下游依赖自动跳过。未在执行中返回 false */
  cancelNode: (nodeId: string) => boolean

  /* ── 执行 ── */
  /** 执行画板上全部可执行 wf 节点（note 除外） */
  executeGraph: () => Promise<CanvasExecuteResult>
  /** 执行单节点（含全部上游依赖） */
  executeNode: (nodeId: string) => Promise<CanvasExecuteResult>
  /** P2-5：中止全部活跃执行流（abort fetch 断开 SSE；后端感知断连取消在跑任务）。
   *  执行中节点的生成按钮复用为停止按钮触发此 action */
  cancelExec: () => void
  /** 上传图片到 image 节点（inputMode 切 upload） */
  uploadImage: (nodeId: string, file: File) => Promise<void>
  /** 设置默认媒体模型（扁平架构无独立画布，board 作用域并入 global） */
  setDefaultModel: (kind: 'image' | 'video' | 'audio', modelId: string, scope: 'global' | 'board') => void
  /** 项目切换：复位执行态（节点/边持久化由 boardStore 负责） */
  resetExec: () => void
  /** 为节点自动选择该类型首个可用模型（节点已有 modelId 或 note/text 无需则跳过）——
   *  手动添加与 AI 添加统一走此入口（对齐 legacy CanvasEditor.addNode 行为） */
  ensureNodeModel: (nodeId: string) => void

  /* ── canvasBridge ── */
  /** 构建画板级 CanvasApi（CanvasWorkbench 挂载即注册，永远 ready） */
  createBridgeApi: () => CanvasApi
  /** 一键整理画板全部 wf 节点为拓扑分层布局（canvas_auto_layout 工具入口） */
  autoLayoutGraph: (scope?: 'all' | 'recent') => number
}

export const useFlowGraphStore = create<FlowExecStore>((set, get) => {
  /* ── 内部：画板上的 wf 节点 ── */
  const wfNodes = (): Node[] => useBoardStore.getState().nodes.filter((n) => n.type === 'wf')

  /* ── 内部：为新节点自动选择模型（新建节点即预填，与执行时 checkAndFillModels 同优先级：
   *  前台设置默认 > 后台组内默认 > 自定义直连 > 列表第一个） ── */
  const autoSelectModel = async (nodeId: string, modelType: string) => {
    // 口径归一化：ensureNodeModel 传入的是后端 model_type（text 节点为 'chat'），
    // 而 resolveWfDefaultModelId 用工作流类型口径（'text'/'image'/...）。
    // 未归一化时 'chat' 落空三元链滑进 audio 分支 → 默认模型读不到（2026-10 反馈 #1）
    const kind = modelType === 'chat' ? 'text' : modelType
    // 先同步预填本地已知默认（设置已配置时无需等网络请求）
    const preset = useSettingsStore.getState().resolveWfDefaultModelId(kind as 'text' | 'image' | 'video' | 'audio')
    if (preset) {
      useBoardStore.getState().updateNodeData(nodeId, { modelId: preset })
      return
    }
    // 本地无默认（如未登录/未拉取设置）：退化为该类型第一个可用模型
    try {
      const token = useAuthStore.getState().token
      const r = await fetch(`${API_BASE_URL}/api/client/models/by-type?type=${modelType}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      const res = await r.json()
      const models: Array<{ id: number }> = res?.data?.models ?? []
      if (models.length > 0) {
        useBoardStore.getState().updateNodeData(nodeId, { modelId: String(models[0].id) })
      }
    } catch {
      /* ignore */
    }
  }

  /* ── 内部：SSE 事件 → 节点状态更新（从 CanvasEditor.handleSSEEvent 移植） ── */
  const handleSSEEvent = (evt: Record<string, unknown>) => {
    const type = evt.type as string

    if (type === 'layer_start') {
      const layerNodeIds = (evt.node_ids as string[] | undefined) ?? []
      const layerIdx = evt.layer as number
      const bs = useBoardStore.getState()
      for (const nodeId of layerNodeIds) {
        const n = bs.nodes.find((x) => x.id === nodeId)
        if (!n || n.type !== 'wf') continue
        const data = n.data as Record<string, unknown>
        if (data.status === 'pending') {
          bs.updateNodeData(nodeId, { status: 'queued', layer: layerIdx })
        } else {
          bs.updateNodeData(nodeId, { layer: layerIdx })
        }
      }
      return
    }
    if (type === 'layer_done') return

    const nodeId = evt.node_id as string
    if (!nodeId) return

    const bs = useBoardStore.getState()
    const n = bs.nodes.find((x) => x.id === nodeId)
    if (!n || n.type !== 'wf') return
    const data = n.data as Record<string, unknown>

    if (type === 'node_start') {
      bs.updateNodeData(nodeId, { status: 'running' })
      return
    }
    if (type === 'node_success') {
      const outputUrl = (evt.output_url as string | undefined) ?? undefined
      const outputUrlsRaw = (evt.output_urls as string[] | undefined) ?? []
      const outputUrls = outputUrlsRaw.length > 0 ? outputUrlsRaw : (outputUrl ? [outputUrl] : [])
      const localPathsRaw = (evt.local_paths as (string | null)[] | undefined) ?? []
      const patch: Record<string, unknown> = {
        status: 'success',
        outputUrl,
        outputUrls,
        localPath: evt.local_path,
        localPaths: localPathsRaw,
        plainText: evt.plain_text,
        consistencyScore: evt.consistency_score,
        // R71 尾帧链：视频节点回填尾帧产物（path 供预填充复用 + refLines 区分
        // 「尾帧链」/「延长模式」文案；url 供后端回源下载兜底；display 为可直接
        // <img> 渲染的 asset 端点——上游参考缩略图用，mp4 URL 无法当 img 显示。
        // 后端发相对路径（/api/client/...），此处补 API_BASE_URL 成完整 URL；
        // 本地编排器发 zyfile:// 完整 URL，原样透传不拼接）
        lastFramePath: (evt.last_frame_path as string | undefined) ?? null,
        lastFrameUrl: (evt.last_frame_url as string | undefined) ?? null,
        lastFrameDisplayUrl: (() => {
          const u = evt.last_frame_display_url as string | undefined
          if (!u) return null
          return u.startsWith('zyfile://') ? u : `${API_BASE_URL}${u}`
        })(),
        progress: undefined,
        retry: undefined,
        lastCompletedAt: new Date().toISOString(),
        errorMessage: null,
      }
      if (n.data.nodeType === 'image' && outputUrls.length > 0) {
        const prev = (data.imageOutputs as CanvasNodeMedia[] | undefined) ?? []
        const newMedia: CanvasNodeMedia[] = outputUrls.map((u) => ({ url: u, source: 'generated' }))
        patch.imageOutputs = [...prev, ...newMedia]
        // 显示=发送（2026-11-06 用户定稿）：选中指向本批次最新一张（批次末尾），
        // 且 outputUrl/image 同步为该张——节点展示哪张，下游上传哪张
        patch.selectedImageIndex = prev.length + newMedia.length - 1
        const latest = newMedia[newMedia.length - 1]
        patch.outputUrl = latest.url
        patch.image = latest
      }
      if (n.data.nodeType === 'video' && outputUrl) {
        const prev = (data.videoHistory as CanvasNodeMedia[] | undefined) ?? []
        const media: CanvasNodeMedia = { url: outputUrl, source: 'generated' }
        patch.videoHistory = [...prev, media]
        patch.selectedVideoIndex = prev.length
        patch.video = media
      }
      if (n.data.nodeType === 'stitch' && outputUrl) {
        // R72 成片节点：产物走 video 媒体（复用 video 预览渲染）；记 shotCount
        patch.video = { url: outputUrl, source: 'generated' } as CanvasNodeMedia
        patch.shotCount = (evt.shot_count as number | undefined) ?? data.shotCount ?? 0
      }
      bs.updateNodeData(nodeId, patch)
      // R72 质检标记回写：quality_flags {上游node_id: [flag...]} → 上游视频节点
      // wfData.qualityFlags（节点角标 ⚠，AI 可感知并对标记段重生成）
      const qf = evt.quality_flags as Record<string, string[]> | undefined
      if (qf && Object.keys(qf).length > 0) {
        const cur = useBoardStore.getState()
        for (const [upId, flags] of Object.entries(qf)) {
          if (Array.isArray(flags) && flags.length > 0) {
            cur.updateNodeData(upId, { qualityFlags: flags })
          }
        }
      }
      return
    }
    if (type === 'node_quality_flags') {
      const qf = evt.quality_flags as Record<string, string[]> | undefined
      if (qf && Object.keys(qf).length > 0) {
        const cur = useBoardStore.getState()
        for (const [upId, flags] of Object.entries(qf)) {
          if (Array.isArray(flags) && flags.length > 0) {
            cur.updateNodeData(upId, { qualityFlags: flags })
          }
        }
      }
      return
    }
    if (type === 'node_progress') {
      const progressVal = (evt.progress as number) ?? 0
      const retryVal = (evt.retry as number) ?? 0
      bs.updateNodeData(nodeId, { status: 'running', progress: progressVal, retry: retryVal })
      return
    }
    if (type === 'node_skip') {
      // P2-6：跳过不再伪装成 success——旧实现置绿色成功点，用户误以为生成了
      // （点开无产物被误导）；AI 快照同样看到 success 走错判断。独立 skipped 态：
      // UI 灰色徽标 + AI 可感知（canvas_get_snapshot 透传 status='skipped'）
      bs.updateNodeData(nodeId, { status: 'skipped', errorMessage: null, progress: undefined, retry: undefined })
      return
    }
    if (type === 'node_error') {
      bs.updateNodeData(nodeId, { status: 'error', errorMessage: evt.error, progress: undefined, retry: undefined })
      return
    }
  }

  /* ── 内部：通用执行（SSE 流式回写节点状态） ── */
  const runGraph = async (subNodes: Node[], subEdges: Edge[], nodeIdsToRun: string[]): Promise<CanvasExecuteResult> => {
    const project = useAppStore.getState().project
    if (!project) {
      // P2-7：无项目目录 ≠ 缺模型——AI 应引导用户选目录而非改模型配置
      return { ok: false, reason: 'no_project' as const, message: '请先选择工作目录，生成结果会保存到 design/assets/ 目录下。' }
    }
    const rootPath = safeRootPath(project)
    const assetsDir = rootPath ? `${rootPath}/design/assets` : 'design/assets'
    const graph = {
      nodes: subNodes.map((n) => ({
        id: n.id,
        type: (n.data.nodeType ?? 'text') as string,
        position: n.position,
        data: n.data,
      })),
      edges: subEdges.map((e) => {
        const d = (e.data ?? {}) as { edgeType?: string; weight?: number }
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.sourceHandle ?? undefined,
          targetHandle: e.targetHandle ?? undefined,
          edgeType: d.edgeType ?? 'context',
          weight: d.weight ?? 100,
        }
      }),
    }

    const bs = useBoardStore.getState()
    for (const id of nodeIdsToRun) {
      const n = bs.nodes.find((x) => x.id === id)
      if (n && n.type === 'wf' && n.data.nodeType !== 'note') {
        bs.updateNodeData(id, { status: 'pending', errorMessage: undefined })
      }
    }
    // P1 修复（2026-09 并发合并）：旧实现 set({ executingNodeIds: nodeIdsToRun })
    // 整体覆盖——executeNode(B) 执行中再点 A 的生成，A 流启动会清掉 B 的执行态
    // （B 按钮恢复可点 → 可触发第三流），且任一流 finally 清空殃及另一流。
    // 改为合并去重 + finally 只移除本流节点，UI 执行态与真实并发一致
    set((s) => ({
      executing: true,
      executingNodeIds: [...new Set([...s.executingNodeIds, ...nodeIdsToRun])],
      lastRunIds: [...new Set([...s.lastRunIds, ...nodeIdsToRun])],
    }))

    // 自定义子模型直连已退役（2026-11-03）：生成节点恒用后台 ModelConfig，
    // custom_models 不再构建上报（原为 modelId="custom"/"custom:<cmId>" 节点直连用）

    // P2-5：注册取消器——cancelExec() abort 此 fetch（SSE 断开，后端感知断连）
    const seq = ++execSeq
    const ac = new AbortController()
    activeAborts.set(seq, ac)
    try {
      // 2026-10 架构修复：画板执行统一走本地编排器（下载落盘/ffmpeg 在本机，
      // 云端只代理生成 API 与计费）。旧云端 /execute 依赖"后端与用户文件同机"，
      // 云端部署后必断，已从后端删除。网页版无本地文件系统，画板生成类
      // 功能不可用（产品决策：网页版最小功能化，不硬做服务端托管模式）
      if (!isLocalExecutorAvailable()) {
        for (const id of nodeIdsToRun) {
          const n = useBoardStore.getState().nodes.find((x) => x.id === id)
          if (!n || n.type !== 'wf') continue
          useBoardStore.getState().updateNodeData(id, {
            status: 'error',
            errorMessage: '画板生成需要本地文件系统，请下载桌面版使用（网页版支持对话等纯云端功能）',
          })
        }
        return { ok: false as const, reason: 'unsupported' as const, message: '网页版不支持画板生成，请使用桌面版' }
      }
      await executeCanvasLocal(subNodes, subEdges, nodeIdsToRun, handleSSEEvent, ac.signal)
      // 终态兜底：漏收终态事件的节点复位 error
      {
        const cur = useBoardStore.getState()
        for (const id of nodeIdsToRun) {
          const n = cur.nodes.find((x) => x.id === id)
          if (!n || n.type !== 'wf') continue
          const stt = (n.data as Record<string, unknown>)?.status
          if (stt === 'pending' || stt === 'running' || stt === 'queued') {
            cur.updateNodeData(id, { status: 'error', errorMessage: '连接中断（未收到该节点的执行结果）' })
          }
        }
      }
      return { ok: true as const }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // P2-5：用户主动取消——本流节点复位为已取消（非错误），返回 cancelled
      if (e instanceof DOMException && e.name === 'AbortError') {
        const cur = useBoardStore.getState()
        for (const id of nodeIdsToRun) {
          const n = cur.nodes.find((x) => x.id === id)
          if (!n || n.type !== 'wf') continue
          const stt = (n.data as Record<string, unknown>)?.status
          if (stt === 'pending' || stt === 'running' || stt === 'queued') {
            cur.updateNodeData(id, { status: 'error', errorMessage: '已取消', progress: undefined, retry: undefined })
          }
        }
        return { ok: false as const, reason: 'cancelled' as const, message: '已停止执行' }
      }
      // 网络异常：本流 pending/running 节点复位 error（限定本流 nodeIdsToRun——
      // 旧实现遍历全画板，会殃及并发其他执行流与上传中节点）
      const cur = useBoardStore.getState()
      for (const id of nodeIdsToRun) {
        const n = cur.nodes.find((x) => x.id === id)
        if (!n || n.type !== 'wf') continue
        const stt = (n.data as Record<string, unknown>)?.status
        if (stt === 'pending' || stt === 'running' || stt === 'queued') {
          cur.updateNodeData(id, { status: 'error', errorMessage: msg })
        }
      }
      return { ok: false as const, reason: 'error' as const, message: `执行出错: ${msg}` }
    } finally {
      activeAborts.delete(seq) // 本流注销（闭包 seq——并发流各有各的）
      // 只移除本流节点（并发流不受影响）；全部流结束后才复位 executing
      set((s) => {
        const rest = s.executingNodeIds.filter((id) => !nodeIdsToRun.includes(id))
        return { executing: rest.length > 0, executingNodeIds: rest }
      })
    }
  }

  /* ── 内部：模型预填（节点已有 > 全局默认；仍缺 → no_model）
   *  stitch 成片节点不调模型（本地 ffmpeg），跳过模型检查 ── */
  const checkAndFillModels = (nodeIds: string[]): { ok: true } | { ok: false; message: string } => {
    const settings = useSettingsStore.getState()
    const bs = useBoardStore.getState()
    const updates: Array<{ id: string; modelId: string }> = []
    let missing = 0
    for (const n of bs.nodes) {
      if (n.type !== 'wf' || !nodeIds.includes(n.id)) continue
      if (n.data.nodeType === 'note') continue
      // R72 成片节点：本地 ffmpeg 串接，不需要模型
      if (n.data.nodeType === 'stitch') continue
      // text 节点：走工作流文本默认模型（chat 类）；媒体节点：按类型取默认
      const kind = n.data.nodeType as 'text' | 'image' | 'video' | 'audio'
      const existing = (n.data as Record<string, unknown>)?.modelId as string | undefined
      if (existing) continue
      const resolved = settings.resolveWfDefaultModelId(kind)
      if (resolved) updates.push({ id: n.id, modelId: resolved })
      else missing++
    }
    for (const u of updates) bs.updateNodeData(u.id, { modelId: u.modelId })
    if (missing > 0) {
      return { ok: false, message: `${missing} 个节点未配置模型（全局默认也未设置），请先在设置中配置默认模型或为节点选择模型。` }
    }
    return { ok: true }
  }

  /* ── 内部：视口中心流坐标（AI addNode 无位置时的落点基准） ── */
  const viewCenter = (): { x: number; y: number } => {
    const { viewport, canvasSize } = useBoardStore.getState()
    const zoom = viewport.zoom || 1
    return {
      x: (canvasSize.w / 2 - viewport.x) / zoom,
      y: (canvasSize.h / 2 - viewport.y) / zoom,
    }
  }

  /* ── 内部：网格递进落点（canvas_add_node 无 position 时）──
   *  以视口中心为基准，按现有 wf 节点数递进填充 4 列网格；空画板时落在中心。 */
  const nextGridSlot = (): { x: number; y: number } => {
    const c = viewCenter()
    const count = useBoardStore.getState().nodes.filter((n) => n.type === 'wf').length
    const COLS = 4
    const col = count % COLS
    const row = Math.floor(count / COLS)
    return { x: c.x - 150 + col * 320, y: c.y - 110 + row * 280 }
  }

  return {
    executing: false,
    executingNodeIds: [],
    uploadingNodeIds: [],
    lastRunIds: [],

    clearLastRun: () => set({ lastRunIds: [] }),

    cancelNode: (nodeId) => cancelCanvasNode(nodeId),

    cancelExec: () => {
      // P2-5：abort 全部活跃流。fetch 立抛 AbortError → runGraph 的 catch 分支
      // 复位节点并清理执行态；后端 SSE 生成器收到断连，跑一半的任务被取消
      for (const ac of activeAborts.values()) ac.abort()
      activeAborts.clear()
    },

    executeGraph: async () => {
      // P2-7：执行中/无可执行节点都不是模型问题——busy/not_executable 分流
      if (get().executing) return { ok: false, reason: 'busy', message: '正在执行中，请稍候' }
      const executable = wfNodes().filter((n) => n.data.nodeType !== 'note')
      if (executable.length === 0) {
        return { ok: false, reason: 'not_executable', message: '画板上没有可执行的工作流节点' }
      }
      const ids = executable.map((n) => n.id)
      const fill = checkAndFillModels(ids)
      if (!fill.ok) return { ok: false, reason: 'no_model', message: fill.message }
      return runGraph(wfNodes(), useBoardStore.getState().edges, ids)
    },

    executeNode: async (nodeId) => {
      if (get().executingNodeIds.includes(nodeId)) {
        return { ok: false, reason: 'busy', message: '该节点正在执行' }
      }
      const all = wfNodes()
      const targetNode = all.find((n) => n.id === nodeId)
      if (!targetNode || targetNode.data.nodeType === 'note') {
        return { ok: false, reason: 'not_executable', message: '节点不可执行' }
      }
      // 收集目标节点 + 全部上游依赖（后端复用上游已有输出）
      const edges = useBoardStore.getState().edges
      const collectUpstream = (id: string, acc: Set<string>): void => {
        if (acc.has(id)) return
        acc.add(id)
        edges.filter((e) => e.target === id).forEach((e) => collectUpstream(e.source, acc))
      }
      const relevantIds = new Set<string>()
      collectUpstream(nodeId, relevantIds)
      const subNodes = all.filter((n) => relevantIds.has(n.id))
      const subEdges = edges.filter((e) => relevantIds.has(e.source) && relevantIds.has(e.target))
      const fill = checkAndFillModels([nodeId])
      if (!fill.ok) return { ok: false, reason: 'no_model', message: fill.message }

      // R72 依赖闸门（前端侧）：参考上游（character/style/scene/prop/reference/continuity）
      // 未产出时拦截——避免"定妆还没生成完就跑分镜"导致参考注入为空、角色漂移
      const REF_ETS = new Set(['character', 'style', 'scene', 'prop', 'reference', 'continuity'])
      const pendingUpstream = subEdges
        .filter((e) => e.target === nodeId
          && REF_ETS.has(((e.data ?? {}) as { edgeType?: string }).edgeType ?? 'context'))
        .map((e) => subNodes.find((n) => n.id === e.source))
        .filter((n): n is NonNullable<typeof n> => !!n
          && n.data.nodeType !== 'note'
          && n.data.status !== 'success'
          && !n.data.outputUrl)
      if (pendingUpstream.length > 0) {
        // 2026-11-06 用户定稿：拦截 → 二次确认弹窗 → 确认后未完成上游并入执行集
        //（自动按拓扑顺序跑完上游再跑目标节点；已产出上游复用不重跑）。
        // 人工点击与 AI（canvas_execute_node）共用本路径：弹窗全局渲染，用户
        // 确认即连带执行；取消则返回 cancelled（AI 收到后自然转述给用户）。
        const names = pendingUpstream.map((n) => n.data.title || '未命名').slice(0, 3).join('、')
        const confirmMsg = `上游「${names}」等 ${pendingUpstream.length} 个参考节点还没生成完成。确认后将连带执行这 ${pendingUpstream.length} 个上游节点，再执行本节点「${targetNode.data.title || '未命名'}」——共 ${pendingUpstream.length + 1} 个节点，按依赖顺序自动排队运行（已完成的自动跳过）。`
        const confirmed = await useDialogStore.getState().askConfirm({
          title: '连带执行上游依赖？',
          message: confirmMsg,
        })
        if (!confirmed) {
          return { ok: false as const, reason: 'cancelled' as const, message: '已取消执行' }
        }
        // 未完成上游并入 runSet：目标 + 未完成参考上游。边必须传全量闭包
        //（subEdges）——pending 上游自己的上游若已有产出，预填充后靠边解析
        // 注入输入；已产出节点不在 runSet → 预填充复用，不重跑不花钱
        const extraIds = new Set<string>([nodeId])
        for (const n of pendingUpstream) extraIds.add(n.id)
        return runGraph(subNodes, subEdges, [...extraIds])
      }
      return runGraph(subNodes, subEdges, [nodeId])
    },

    uploadImage: async (nodeId, file) => {
      const project = useAppStore.getState().project
      if (!project) return
      const rootPath = safeRootPath(project)
      if (!rootPath) {
        useBoardStore.getState().updateNodeData(nodeId, {
          status: 'error',
          errorMessage: '未打开本地项目目录，无法上传素材（网页版不支持本地素材上传，请使用桌面版）',
        })
        return
      }
      set((s) => ({ uploadingNodeIds: [...s.uploadingNodeIds, nodeId] }))
      useBoardStore.getState().updateNodeData(nodeId, { status: 'running', errorMessage: undefined })
      try {
        // 2026-10 架构下沉：图片直接落盘本地 design/assets（原先上传云端
        // assets 目录再经 /asset 端点回源展示，云端摸不到用户磁盘必断）。
        // 展示走 zyfile:// 本地协议，与本地编排器产物同口径
        const buf = await file.arrayBuffer()
        const bytes = new Uint8Array(buf)
        let bin = ''
        const CHUNK = 0x8000
        for (let i = 0; i < bytes.length; i += CHUNK) {
          bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
        }
        const ext = (file.name.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png'
        // 语义化命名（2026-11-04 方案 §1.1）：保留用户上传的原文件名（去非法字符，
        // 截断 40 字符）——产物面板/资源管理器里能认出是哪个上传；时间戳尾缀防重名覆盖
        const rawStem = (file.name.split('.').slice(0, -1).join('.') || 'upload')
          .replace(/[\\/:*?"<>|]/g, '-').replace(/[\u{1F000}-\u{1FFFF}]/gu, '').slice(0, 40) || 'upload'
        const rel = `design/assets/${rawStem}_${Date.now().toString(36)}.${ext}`
        const desktopAPI = (window as unknown as { desktopAPI?: { writeFileBase64: (root: string, rel: string, b64: string) => Promise<unknown> } }).desktopAPI
        if (!desktopAPI?.writeFileBase64) {
          throw new Error('当前环境不支持本地文件写入（desktopAPI 未注入，网页版请使用桌面版）')
        }
        await desktopAPI.writeFileBase64(rootPath, rel, btoa(bin))
        const displayUrl = `zyfile:///${rootPath.replace(/\\/g, '/')}/${rel}`
        const cur = useBoardStore.getState()
        const n = cur.nodes.find((x) => x.id === nodeId)
        const prev = ((n?.data as Record<string, unknown> | undefined)?.imageOutputs as CanvasNodeMedia[] | undefined) ?? []
        const m: CanvasNodeMedia = { url: displayUrl, source: 'uploaded' }
        cur.updateNodeData(nodeId, {
          status: 'success',
          errorMessage: null,
          outputUrl: displayUrl,
          imageOutputs: [...prev, m],
          selectedImageIndex: prev.length,
          image: m,
          inputMode: 'upload',
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        useBoardStore.getState().updateNodeData(nodeId, { status: 'error', errorMessage: msg })
      } finally {
        set((s) => ({ uploadingNodeIds: s.uploadingNodeIds.filter((x) => x !== nodeId) }))
      }
    },

    setDefaultModel: (_kind, modelId, scope) => {
      // 扁平架构无独立画布：board 作用域并入全局默认
      void scope
      useSettingsStore.getState().setDefaultMediaModel(
        _kind,
        modelId,
      )
    },

    resetExec: () => set({ executing: false, executingNodeIds: [], uploadingNodeIds: [], lastRunIds: [] }),

    autoLayoutGraph: (scope: 'all' | 'recent' = 'all') => {
      // 一键整理：把画板 wf 节点按当前连线关系重排为拓扑分层布局。
      // G（2026-11-04）作用域：'all' 全图（旧行为）；'recent' 只重排 lastBatchIds
      // 记录的最近一批 AI 新增节点，以该子图当前包围盒左上为锚点平移回原位——
      // 用户手动微调过的旧节点坐标零变化。返回影响节点数（0=无可布局节点）。
      const bs = useBoardStore.getState()
      let wfNodes = bs.nodes.filter((n) => n.type === 'wf')
      if (scope === 'recent') {
        wfNodes = wfNodes.filter((n) => lastBatchIds.has(n.id))
        if (wfNodes.length === 0) return 0
      }
      if (wfNodes.length === 0) return 0
      const anchor = {
        x: Math.min(...wfNodes.map((n) => n.position.x)),
        y: Math.min(...wfNodes.map((n) => n.position.y)),
      }
      const c = scope === 'recent' ? { x: anchor.x + 170, y: anchor.y + 110 } : viewCenter()
      const laid = layoutExistingNodes(wfNodes, bs.edges, { x: c.x - 170, y: c.y - 110 })
      // layout 返回泛型 Node[]；这里仅改 position，原对象结构未变，安全回写 BoardNode[]
      useBoardStore.setState({ nodes: [...bs.nodes.filter((n) => n.type !== 'wf'), ...(laid as typeof wfNodes)] })
      return wfNodes.length
    },

    ensureNodeModel: (nodeId) => {
      const n = useBoardStore.getState().nodes.find((x) => x.id === nodeId)
      if (!n || n.type !== 'wf') return
      const t = n.data.nodeType ?? 'text'
      const modelType = NODE_TYPE_TO_MODEL_TYPE[t]
      // note 无执行语义；text 若已有 modelId 或该类型无需模型则跳过
      if (!modelType) return
      if ((n.data as Record<string, unknown>)?.modelId) return
      void autoSelectModel(nodeId, modelType)
    },

    /* canvasBridge API：直接操作画板（节点/边在 boardStore，永远 ready） */
    createBridgeApi: () => ({
      getSnapshot: () => {
        // AI 认知中的 type 是画布节点类型（text/image/…），非 React Flow 的 'wf'
        const nodes = useBoardStore.getState().nodes
          .filter((n) => n.type === 'wf')
          .map((n) => ({ ...n, type: (n.data.nodeType ?? 'text') as string }))
        const edges = useBoardStore.getState().edges
        return { nodes, edges }
      },
      addNode: (type, data, position) => {
        const { data: sanitized } = sanitizeModelId(data)
        // 无 position 时的落点：视口中心为基准的网格递进（第 N 个 wf 节点排入网格），
        // 不再全部堆在中心同一坐标——AI 逐个添加多个节点时天然散开成网格，
        // 连线完成后可再调 canvas_auto_layout 整理为拓扑分层布局。
        const pos = position ?? nextGridSlot()
        const id = useBoardStore.getState().addNode('wf', pos, {
          wfType: type,
          wfData: sanitized,
        })
        if (id) {
          get().ensureNodeModel(id)
          lastBatchIds.clear()
          lastBatchIds.add(id)
        }
        return id
      },
      addNodes: (batchNodes, autoLayout = true) => {
        const bs = useBoardStore.getState()
        const c = viewCenter()
        // R72 语义分层布局（替代网格）：按节点类型分层列——
        // text/image（资产/定妆）一列、video（分镜）一列、stitch（成片）最右、
        // note 单独一列；同列纵向排列。AI 铺板顺序即视觉上下游（左→右），
        // 连线完成后 auto_layout 会再按真实拓扑精排。
        const typeCol: Record<string, number> = { text: 0, image: 1, video: 2, stitch: 3, note: 4, audio: 1 }
        // I（2026-11-04）行高动态两档（替代固定 420px）：video 含 prompt+16:9 预览
        // 实际高 400-550px（420 会重叠）、image 定妆 ~250px（420 间距浪费）。
        // 取值依据见方案 §10-8：节点样式改动时需同步此耦合
        const ROW_H_TALL = 520
        const ROW_H_SHORT = 280
        const isTallRow = (t: string) => t === 'video' || t === 'audio' || t === 'stitch'
        const ids: string[] = []
        lastBatchIds.clear()
        if (autoLayout) {
          const colCount = Math.max(
            1,
            new Set(batchNodes.map((bn) => typeCol[bn.type] ?? 1)).size,
          )
          // 各列 y 累计偏移（同列按节点实际行高两档累加，消除重叠/浪费）
          const colY = new Map<number, number>()
          batchNodes.forEach((bn) => {
            const { data: sanitized } = sanitizeModelId(bn.data)
            const col = typeCol[bn.type] ?? 1
            const yOff = colY.get(col) ?? 0
            const pos = bn.position ?? {
              x: c.x - (colCount * 360) / 2 + col * 360,
              y: c.y - 120 + yOff,
            }
            colY.set(col, yOff + (isTallRow(bn.type) ? ROW_H_TALL : ROW_H_SHORT))
            const id = bs.addNode('wf', pos, { wfType: bn.type, wfData: sanitized })
            if (id) {
              ids.push(id)
              lastBatchIds.add(id)
              get().ensureNodeModel(id)
            }
          })
          return ids
        }
        batchNodes.forEach((bn) => {
          const { data: sanitized } = sanitizeModelId(bn.data)
          const pos = bn.position ?? { x: c.x - 150 + Math.random() * 80, y: c.y - 110 + Math.random() * 60 }
          const id = bs.addNode('wf', pos, { wfType: bn.type, wfData: sanitized })
          if (id) {
            ids.push(id)
            lastBatchIds.add(id)
            get().ensureNodeModel(id)
          }
        })
        return ids
      },
      updateNode: (nodeId, patch) => {
        // 写入契约（2026-09 假阳性修复）：节点不存在必须返回 false——此前无条件
        // return true，AI 传错 node_id 得到 ✅ 但写入落空（update_node 的
        // E_NODE_NOT_FOUND 检查是死代码），"返回成功=已落 store"契约失守
        const hit = useBoardStore.getState().nodes.some((n) => n.id === nodeId)
        if (!hit) return false
        useBoardStore.getState().updateNodeData(nodeId, patch)
        return true
      },
      deleteNode: (nodeId) => {
        const hit = useBoardStore.getState().nodes.some((n) => n.id === nodeId)
        if (!hit) return false
        // A4/U2（2026-11-04）：走 deleteNodesWithUndo——画板出「撤销」toast，
        // AI 误删可一键恢复（与手动删除同款交互）
        void useBoardStore.getState().deleteNodesWithUndo([nodeId])
        return true
      },
      connect: (sourceId, targetId, sourceHandle, targetHandle, edgeType, weight) => {
        return useBoardStore.getState().connectNodes(sourceId, targetId, sourceHandle, targetHandle, edgeType, weight)
      },
      updateEdgeData: (id, patch) => {
        return useBoardStore.getState().updateEdgeData(id, patch)
      },
      removeEdge: (id) => {
        useBoardStore.getState().removeEdge(id)
      },
      executeNode: (nodeId) => get().executeNode(nodeId),
      execute: () => get().executeGraph(),
      autoLayout: (scope = 'all' as const) => get().autoLayoutGraph(scope),
      applyTemplate: (graph, confirmClear) => {
        const bs = useBoardStore.getState()
        // H（2026-11-04）运行时防线：apply_template 是替换语义（清空全部 wf 节点），
        // 与 append 写入的 E_APPEND_ON_WRITTEN 同构的破坏性写入确认——此前仅靠
        // 提示词软约束，AI 一次理解偏差 = 用户画板被清空。画板已有 wf 节点且
        // 未传 confirm_clear 时拦截（列明将被清除的节点数与标题前 3 个），
        // 空画板直接放行零摩擦。
        const existingWf = bs.nodes.filter((n) => n.type === 'wf')
        if (existingWf.length > 0 && confirmClear !== true) {
          return {
            error: 'E_APPLY_WILL_CLEAR' as const,
            node_count: existingWf.length,
            titles: existingWf
              .map((n) => String((n.data as { title?: string } | undefined)?.title ?? n.id))
              .slice(0, 3),
          }
        }
        // 替换语义：清空现有全部 wf 节点与边，再铺模板（文件节点不受影响）
        bs.clearWfGraph()
        lastBatchIds.clear()
        const c = viewCenter()
        const idMap = new Map<string, string>()
        // 拓扑分层布局（共用算法，见 lib/canvas/layout.ts）：资产定妆图（入度0）一列在左，
        // 每往下游一层右移一列，同层纵向对齐。执行顺序与视觉流向一致。
        const posMap = layeredPositions(graph.nodes, graph.edges, { x: c.x - 170, y: c.y - 110 })
        graph.nodes.forEach((n) => {
          const { data: sanitized } = sanitizeModelId(n.data)
          const pos = n.position ?? posMap.get(n.id) ?? { x: c.x - 150, y: c.y - 110 }
          const id = bs.addNode('wf', pos, { wfType: n.type as CanvasNodeType, wfData: sanitized })
          if (id) {
            idMap.set(n.id, id)
            lastBatchIds.add(id)
            get().ensureNodeModel(id)
          }
        })
        for (const e of graph.edges) {
          const src = idMap.get(e.source)
          const tgt = idMap.get(e.target)
          if (!src || !tgt) continue
          const et = (((e as { edge_type?: string }).edge_type ?? e.edgeType) ?? 'context') as CanvasEdgeType
          // R72：image/video 源节点均有多语义手柄——sourceHandle 携带边类型（线从对应颜色手柄出）
          const srcType = graph.nodes.find((n) => n.id === e.source)?.type
          const srcHasHandles = srcType === 'image' || srcType === 'video'
          bs.connectNodes(src, tgt, srcHasHandles ? et : undefined, undefined, et, e.weight)
        }
        // 旧 ID → 新 ID 映射（调用方回传 AI——铺板后 AI 手里的模板 ID 全部作废，
        // 不回传则 AI 后续 connect/update_node 只能靠 snapshot 反查）
        return Object.fromEntries(idMap)
      },
    }),
  }
})

/** canvasBridge 工具便捷转发（AI 工具层判断用） */
export { canvasBridge }
