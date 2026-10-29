import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ReactFlow,
  Panel,
  ReactFlowProvider,
  useReactFlow,
  type NodeTypes,
  type EdgeTypes,
  type Node,
  type Connection,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Plus, Minus, X, Minimize2, Workflow } from 'lucide-react'
import {
  useBoardStore,
  NODE_SPECS,
  type BoardNode,
  type BoardNodeKind,
} from '@/store/useBoardStore'
import { useFlowGraphStore } from '@/store/useFlowGraphStore'
import { useAppStore } from '@/store/useAppStore'
import { CanvasNodeView, NodeCallbackContext, WFBoardThemeContext, type NodeCallbacks } from '@/components/canvas/workflow/WorkflowCanvas'
import { CanvasEdge, EDGE_TYPE } from '@/components/canvas/workflow/CanvasEdge'
import type { CanvasNodeType } from '@/lib/canvas/types'
import { createBlankArtifact, type BlankArtifactKind } from '@/lib/blankArtifacts'
import { KIND_META, NEW_FILE_ITEMS } from '../kindMeta'
import { canvasToast } from '../toast'
import { NodeFrame } from './NodeFrame'
import { BoardNodeEditor } from './NodeEditor'
import { EmptyState } from '../EmptyState'

const nodeTypes: NodeTypes = { board: NodeFrame, wf: CanvasNodeView }
const edgeTypes: EdgeTypes = { [EDGE_TYPE]: CanvasEdge }

/** 手动添加的工作流节点类型（画板右键菜单与空画板引导用；仅 wf 可连线） */
const WF_TYPES: Array<{ type: CanvasNodeType; label: string }> = [
  { type: 'text', label: '工作流·文本' },
  { type: 'image', label: '工作流·图像' },
  { type: 'video', label: '工作流·视频' },
  { type: 'audio', label: '工作流·音频' },
  { type: 'stitch', label: '工作流·成片' },
  { type: 'note', label: '工作流·便签' },
]

/**
 * 全屏纵深（C6 / PRD §5.3）：遮罩 + 节点内容全屏化
 * - 制品节点（有 path 且非 terminal/browser）：BoardNodeEditor——移植原版 EditorArea 编辑器
 *   （md→Markdown、xlsx/docx→Univer、pptx→PptEditor、xmind→MindmapViewer、code/html→CodeEditor、图片→预览）
 * - terminal / browser：NodeFrame 复用（XTerm / webview 本身即完整形态）
 * - 进入：双击节点标题栏；退出：Esc / 点遮罩 / ×（画布原实例 visibility 隐藏，无双实例输入分裂）
 */
function FullscreenOverlay() {
  const node = useBoardStore((s) => s.nodes.find((n) => n.id === s.fullscreenNodeId))
  const setFullscreenNode = useBoardStore((s) => s.setFullscreenNode)
  const active = !!node

  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const target = e.target as HTMLElement
      // 输入态（编辑器 content / 浏览器地址栏 / 行内重命名）的 Esc 由内部语义优先，不退出全屏
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return
      setFullscreenNode(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, setFullscreenNode])

  if (!node) return null
  const meta = KIND_META[node.data.kind]
  /** browser/terminal 复用 NodeFrame 完整形态；wf 节点无全屏纵深（内容即画布卡片本体） */
  const useEditor = !!node.data.path && node.data.kind !== 'terminal' && node.data.kind !== 'browser' && node.type !== 'wf'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-[2px]"
      onClick={() => setFullscreenNode(null)}
      role="dialog"
      aria-label={`${node.data.title} 全屏`}
    >
      <div
        className="relative flex h-full w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-zy-border bg-zy-bg-elev shadow-overlay"
        onClick={(e) => e.stopPropagation()}
      >
        {useEditor ? (
          <BoardNodeEditor path={node.data.path as string} />
        ) : (
          <NodeFrame id={node.id} data={node.data} selected={false} variant="fullscreen" />
        )}
      </div>
      <div className="absolute right-3 top-3 flex items-center gap-2">
        <span className="rounded-pill bg-zy-bg-elev/90 px-2.5 py-1 text-[11px] text-zy-text-dim shadow-xs backdrop-blur">
          {meta.label} · {node.data.title} · Esc 退出
        </span>
        <button
          onClick={() => setFullscreenNode(null)}
          className="flex h-8 w-8 items-center justify-center rounded-full border border-zy-border bg-zy-bg-elev/90 text-zy-text-dim shadow-xs backdrop-blur transition-colors hover:border-zy-danger hover:text-zy-danger"
          title="退出全屏"
          aria-label="退出全屏"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}

function BoardCanvasInner() {
  const nodes = useBoardStore((s) => s.nodes)
  const edges = useBoardStore((s) => s.edges)
  const onNodesChange = useBoardStore((s) => s.onNodesChange)
  const onEdgesChange = useBoardStore((s) => s.onEdgesChange)
  const setNodeState = useBoardStore((s) => s.setNodeState)
  const revealTarget = useBoardStore((s) => s.revealTarget)
  const clearReveal = useBoardStore((s) => s.clearReveal)
  const closeNode = useBoardStore((s) => s.closeNode)
  const addNode = useBoardStore((s) => s.addNode)
  const setViewport = useBoardStore((s) => s.setViewport)
  const setCanvasSize = useBoardStore((s) => s.setCanvasSize)
  const setFullscreenNode = useBoardStore((s) => s.setFullscreenNode)
  const hydrated = useBoardStore((s) => s.hydrated)
  const zoom = useBoardStore((s) => s.viewport.zoom)
  const { screenToFlowPosition, zoomTo, zoomIn, zoomOut, setViewport: applyViewport, fitView } = useReactFlow()
  const wrapperRef = useRef<HTMLDivElement>(null)
  /** 右键菜单（C6 / PRD 决策14：空白=新建节点 / 节点=操作；flow 坐标用于原地创建） */
  const [ctxMenu, setCtxMenu] = useState<{ screenX: number; screenY: number; flowX: number; flowY: number; nodeId?: string; fromConnect?: { source: string; sourceHandle: string | null } } | null>(null)
  // 易用性#2：拖线/框选期间全画板禁选文本——浏览器对 mousedown 后的拖动会启动
  // 原生文本选择（划选节点卡片/消息文字），观感脏且拖完残留高亮。连接起止
  // 之间挂 state 类，CSS 对容器整体 user-select:none（结束时恢复）
  const [connecting, setConnecting] = useState(false)

  /** 画布容器尺寸 → store（侧栏 openFileToNode 计算视口中心流坐标用） */
  useEffect(() => {
    const el = wrapperRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect()
      setCanvasSize(rect.width, rect.height)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [setCanvasSize])

  /** .zyboard hydrate 完成（false→true 跳变）→ 应用恢复的视口
   *  含项目切换重新 hydrate 场景；用户平移不触发（仅在跳变沿读取一次） */
  const prevHydrated = useRef(false)
  useEffect(() => {
    if (hydrated && !prevHydrated.current) {
      applyViewport(useBoardStore.getState().viewport)
    }
    prevHydrated.current = hydrated
  }, [hydrated, applyViewport])

  /** 新建节点：doc/sheet/ppt/code(txt) 直接产出真实空白文件并挂 path——节点即编辑器；
   *  txtBlank=true 时产出 .txt 纯文本文档（kind='code'，CodeMirror 直接编辑，
   *  编辑器整理#4——txt 无渲染语义不归 doc）；
   *  wf → 指定位置新建工作流节点（扁平架构：与文件节点同画布，可连线） */
  const createNodeAt = useCallback(
    (kind: BoardNodeKind, position: { x: number; y: number }, wfType?: CanvasNodeType, txtBlank?: boolean) => {
      // txtBlank 时 kind 可能已是 'code'（NEW_FILE_ITEMS 文本文档项），
      // 条件需同时覆盖两种调用形态（旧 doc+txtBlank / 新 code 直接建）
      if (kind === 'doc' || kind === 'sheet' || kind === 'ppt' || (kind === 'code' && txtBlank)) {
        const project = useAppStore.getState().project
        if (project) {
          // code 仅可由 txtBlank 携带进入 → artifactKind 收窄为 txt；其余映射自身
          const artifactKind: BlankArtifactKind =
            kind === 'code' || txtBlank ? 'txt' : kind
          // .txt 落盘节点 kind 统一用 code（与 kindForFile('.txt') 对齐），
          // 避免 kind='doc'+文件 .txt 的类型漂移（重命名迁移会重算为 code）
          const nodeKind = artifactKind === 'txt' ? 'code' : kind
          void createBlankArtifact(project, artifactKind).then((path) => {
            if (path) {
              addNode(nodeKind, position, { path, title: path.split('/').pop() })
              void useAppStore.getState().refreshTree()
            } else {
              canvasToast('文件创建失败，已改为空节点', 'error')
              addNode(kind, position)
            }
          })
          return
        }
      }
      if (kind === 'wf') {
        const id = addNode('wf', position, wfType ? { wfType } : undefined)
        // 自动选模型（对齐 AI 添加路径与 legacy 行为：取该类型首个可用模型）
        if (id) useFlowGraphStore.getState().ensureNodeModel(id)
        return
      }
      addNode(kind, position)
    },
    [addNode],
  )

  /** 在画布可视中心创建节点（节点中心对齐视口中心） */
  const addNodeAtCenter = useCallback(
    (kind: BoardNodeKind, wfType?: CanvasNodeType, txtBlank?: boolean) => {
      const rect = wrapperRef.current?.getBoundingClientRect()
      let position = { x: 80, y: 60 }
      if (rect) {
        const center = screenToFlowPosition({
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        })
        const spec = NODE_SPECS[kind]
        position = { x: center.x - spec.w / 2, y: center.y - spec.h / 2 }
      }
      createNodeAt(kind, position, wfType, txtBlank)
    },
    [createNodeAt, screenToFlowPosition],
  )

  /** 图标态节点点击展开（纯点击才触发，拖拽由 React Flow 移动阈值区分） */
  const onNodeClick = useCallback(
    (_: React.MouseEvent, node: Node) => {
      const bn = node as BoardNode
      if (bn.data.state === 'icon') setNodeState(bn.id, 'expanded')
    },
    [setNodeState],
  )

  /* ── 第六十六轮（批次 C 扁平化）：工作流节点与文件节点同画布平铺 ──
   * wf 节点（type='wf'，CanvasNodeView 渲染）自带连线手柄——只有 wf 节点之间
   * 允许连线；文件节点（NodeFrame）无手柄。节点/边统一在 boardStore，随 .zyboard 持久化 */

  /** 连线：仅 wf → wf（文件节点无手柄物理上连不出；此处再校验一层防 API 直调） */
  const onConnect = useCallback((conn: Connection) => {
    useBoardStore.getState().connectNodes(conn.source, conn.target, conn.sourceHandle, conn.targetHandle)
  }, [])

  /** 工作流子节点回调上下文（CanvasNodeView 内联属性编辑的宿主桥接） */
  const uploadingNodeIds = useFlowGraphStore((s) => s.uploadingNodeIds)
  const executingNodeIds = useFlowGraphStore((s) => s.executingNodeIds)
  const nodeCallbacks = useMemo<NodeCallbacks>(() => ({
    onChange: (id, patch) => useBoardStore.getState().updateNodeData(id, patch),
    onExecuteNode: (id) => {
      // P1 修复（2026-09）：executeNode 返回结构化失败原因（缺模型/上游未完成/
      // 执行异常），旧实现 void 丢弃——用户点生成按钮被闸门拦截时毫无反馈。
      // 失败时 toast 告知（成功时节点状态本身即反馈，不打扰）
      void useFlowGraphStore.getState().executeNode(id).then((r) => {
        if (!r.ok) canvasToast(r.message, 'error')
      })
    },
    onUploadImage: (id, file) => {
      void useFlowGraphStore.getState().uploadImage(id, file)
    },
    onSetDefaultModel: (kind, modelId, scope) => {
      useFlowGraphStore.getState().setDefaultModel(kind, modelId, scope)
    },
    uploadingNodeIds: new Set(uploadingNodeIds),
    executingNodeIds: new Set(executingNodeIds),
  }), [uploadingNodeIds, executingNodeIds])

  /** 双击展开态节点：视口聚焦该节点占满画面（镜头移动，空间不动）
   *  与双击画布空白（zoomTo 1 复位）互斥：pane 双击不走此回调；wf 节点双击是内容编辑，不抢 */
  const onNodeDoubleClick = useCallback(
    (_: React.MouseEvent, node: Node) => {
      if (node.type === 'wf') return
      const bn = node as BoardNode
      if (bn.data.state !== 'expanded') return
      fitView({ nodes: [{ id: bn.id }], duration: 300, padding: 0.2, maxZoom: 2 })
    },
    [fitView],
  )

  /** 消费侧栏 reveal 请求（双击目录文件锚定到画板位置）：fitView 聚焦后清空 */
  useEffect(() => {
    if (!revealTarget) return
    fitView({ nodes: [{ id: revealTarget.id }], duration: 300, padding: 0.2, maxZoom: 2 })
    clearReveal()
  }, [revealTarget, fitView, clearReveal])

  /**
   * Delete/Backspace：wf 节点=真删除（连边一并清）；制品节点=关闭归档（可重开）；
   * 选中的边=删除连线（易用性#1：选中线后可直接退格删，与 Figma 等画板工具一致）。
   * 禁用 React Flow 默认删除（deleteKeyCode={null}），避免节点直接消失违反「关闭≠删除」模型
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return
      const bs = useBoardStore.getState()
      // 边优先：有选中边时退格只删线（不动节点——点线选线、点节点选节点，
      // 两者互斥选中，不会同时存在误删）
      const selEdges = bs.edges.filter((ed) => ed.selected)
      if (selEdges.length > 0) {
        e.preventDefault()
        for (const ed of selEdges) bs.removeEdge(ed.id)
        return
      }
      const selected = bs.nodes.filter((n) => n.selected)
      if (selected.length === 0) return
      e.preventDefault()
      for (const n of selected) {
        if (n.type === 'wf') bs.deleteNode(n.id)
        else closeNode(n.id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeNode])

  /** 双击画布空白：复位 100% */
  const onWrapperDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement
      if (target.classList.contains('react-flow__pane')) zoomTo(1, { duration: 200 })
    },
    [zoomTo],
  )

  /** 空白右键：原地新建节点菜单（决策14 三入口之一） */
  const onPaneContextMenu = useCallback(
    (e: React.MouseEvent | MouseEvent) => {
      e.preventDefault()
      const pos = screenToFlowPosition({ x: e.clientX, y: e.clientY })
      setCtxMenu({ screenX: e.clientX, screenY: e.clientY, flowX: pos.x, flowY: pos.y })
    },
    [screenToFlowPosition],
  )

  /** 易用性（2026-09）：从手柄拖线到画布空白处松手 → 在落点弹新建节点菜单，
   *  创建节点后自动接上刚才拖出的那条线（沿用 handle 语义，如角色手柄→character 边）。
   *  onConnectStart 记录拖线源；onConnectEnd 落空（目标是 pane）时触发。
   *  与空白右键菜单复用同一 CtxMenu 渲染（ctxMenu.fromConnect 携带连线信息） */
  const pendingConnect = useRef<{ source: string; sourceHandle: string | null } | null>(null)
  const onConnectStart = useCallback(
    (_e: MouseEvent | TouchEvent, p: { nodeId?: string | null; handleId?: string | null }) => {
      setConnecting(true)
      if (p?.nodeId) pendingConnect.current = { source: p.nodeId, sourceHandle: p.handleId ?? null }
    },
    [],
  )
  const onConnectEnd = useCallback(
    (e: MouseEvent | TouchEvent) => {
      setConnecting(false)
      const pending = pendingConnect.current
      pendingConnect.current = null
      if (!pending) return
      // 只在真正落空（没有连到 handle）时弹菜单：事件目标是 pane 即画布空白
      const target = e.target as HTMLElement | null
      if (!target || !target.classList?.contains('react-flow__pane')) return
      const cx = 'clientX' in e ? e.clientX : (e as TouchEvent).changedTouches?.[0]?.clientX ?? 0
      const cy = 'clientY' in e ? e.clientY : (e as TouchEvent).changedTouches?.[0]?.clientY ?? 0
      const pos = screenToFlowPosition({ x: cx, y: cy })
      setCtxMenu({
        screenX: cx, screenY: cy, flowX: pos.x, flowY: pos.y,
        fromConnect: pending,
      })
    },
    [screenToFlowPosition],
  )

  /** 节点右键：节点操作菜单（全屏/最小化/关闭） */
  const onNodeContextMenu = useCallback(
    (e: React.MouseEvent | MouseEvent, node: Node) => {
      e.preventDefault()
      setCtxMenu({ screenX: e.clientX, screenY: e.clientY, flowX: 0, flowY: 0, nodeId: node.id })
    },
    [],
  )

  // Esc / 点击任意处关闭右键菜单
  useEffect(() => {
    if (!ctxMenu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu])

  const isEmpty = nodes.length === 0
  /** 框选批量操作（C6 / PRD §5.3）：多选 ≥2 时顶部浮现操作条（wf 节点不参与归档/最小化，Delete 键删除） */
  const selectedNodes = nodes.filter((n) => n.selected && n.type !== 'wf')
  const selectedCount = selectedNodes.length
  const minimizeSelected = () => {
    selectedNodes.filter((n) => n.data.state === 'expanded').forEach((n) => setNodeState(n.id, 'icon'))
  }
  const closeSelected = () => {
    selectedNodes.forEach((n) => closeNode(n.id))
  }

  return (
    <div
      ref={wrapperRef}
      className={`relative h-full w-full ${connecting ? 'wf-connecting' : ''}`}
      onDoubleClick={onWrapperDoubleClick}
    >
      <WFBoardThemeContext.Provider value={true}>
      <NodeCallbackContext.Provider value={nodeCallbacks}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnectStart={onConnectStart}
        onConnectEnd={onConnectEnd}
        onConnect={onConnect}
        onNodeClick={onNodeClick}
        onNodeDoubleClick={onNodeDoubleClick}
        onPaneContextMenu={onPaneContextMenu}
        onNodeContextMenu={onNodeContextMenu}
        onPaneClick={() => {
          setCtxMenu(null)
        }}
        onMove={(_, vp) => setViewport(vp)}
        minZoom={0.25}
        maxZoom={4}
        snapToGrid
        snapGrid={[8, 8]}
        selectionKeyCode="Shift"
        deleteKeyCode={null}
        panOnScroll
        zoomOnScroll={false}
        zoomActivationKeyCode="Control"
        proOptions={{ hideAttribution: true }}
      >
        {/* 背景点阵已去除（2026-10 反馈#1：画布纯色背景）。
            index.css 的 .react-flow__background 规则保留无妨——无 Background 组件即无渲染 */}

        {/* agent 头像排已移至 ChatDock 对话坞内（2026-10 demo v9 反馈#4：
            顶栏右上 agent 去掉、头像排并入对话框输入区上方——右键编辑/新建
            仍走 ChatDock 内 AgentDock 的同款交互，AgentDock 不再画布悬浮 */}

        {/* 框选批量操作条：多选 ≥2 时顶部中央浮现（PRD §5.3 框选批量最小化/关闭） */}
        {selectedCount >= 2 && (
          <Panel position="top-center">
            <div className="flex items-center gap-1 rounded-pill border border-zy-border bg-zy-bg-elev/95 px-2 py-1 shadow-xs backdrop-blur">
              <span className="px-1 text-[11px] text-zy-text-dim">已选 {selectedCount} 个节点</span>
              <button
                onClick={minimizeSelected}
                className="flex h-6 items-center gap-1 rounded-pill px-2 text-[11px] font-medium text-zy-text-soft transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
                title="最小化选中节点为图标"
              >
                <Minimize2 className="h-3 w-3" />
                最小化
              </button>
              <button
                onClick={closeSelected}
                className="flex h-6 items-center gap-1 rounded-pill px-2 text-[11px] font-medium text-zy-text-soft transition-colors hover:bg-zy-danger/10 hover:text-zy-danger"
                title="关闭选中节点（归档可重开）"
              >
                <X className="h-3 w-3" />
                关闭
              </button>
            </div>
          </Panel>
        )}

        {/* 右下角：缩放控件（zoom 由 onMove → setViewport 同步，双击空白复位 100%） */}
        <Panel position="bottom-right">
          <div className="flex items-center overflow-hidden rounded-md border border-zy-border bg-zy-bg-elev/95 shadow-xs backdrop-blur">
            <button
              onClick={() => zoomOut({ duration: 150 })}
              className="flex h-[26px] w-[26px] items-center justify-center text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
              title="缩小画板"
              aria-label="缩小画板"
            >
              <Minus className="h-3 w-3" />
            </button>
            <span className="w-10 text-center font-mono text-[11px] font-medium tabular-nums text-zy-text" title="当前缩放比例">
              {Math.round(zoom * 100)}%
            </span>
            <button
              onClick={() => zoomIn({ duration: 150 })}
              className="flex h-[26px] w-[26px] items-center justify-center text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
              title="放大画板"
              aria-label="放大画板"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        </Panel>
      </ReactFlow>
      </NodeCallbackContext.Provider>
      </WFBoardThemeContext.Provider>

      {isEmpty && <EmptyState />}

      {/* 右键菜单：空白=新建节点 / 节点=操作（C6 决策14） */}
      {ctxMenu && (
        <div
          className="fixed z-40 min-w-44 rounded-md border border-zy-border bg-zy-bg-elev p-1 shadow-overlay"
          style={{
            left: Math.min(ctxMenu.screenX, window.innerWidth - 190),
            top: Math.min(ctxMenu.screenY, window.innerHeight - (ctxMenu.nodeId ? 120 : 360)),
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {ctxMenu.nodeId ? (
            (() => {
              const node = nodes.find((n) => n.id === ctxMenu.nodeId)
              if (!node) return null
              // wf 节点：删除语义（连边一并清）；无最小化/全屏（卡片即内容）
              if (node.type === 'wf') {
                // 活文件语义：该节点来源文件（菜单项 1 只关它）
                const nodeSrcFlow = (node.data as { srcFlow?: string }).srcFlow
                // 打开中的工作流文件数（多文件并存时显示"关当前"选项）
                const openFlowFiles = new Set(
                  nodes
                    .filter((n) => n.type === 'wf')
                    .map((n) => (n.data as { srcFlow?: string }).srcFlow)
                    .filter((v): v is string => !!v),
                )
                return (
                  <>
                    <div className="truncate px-2 pb-1 pt-0.5 text-[10px] uppercase tracking-wide text-zy-text-dim">
                      {node.data.title}
                    </div>
                    <CtxItem label="删除节点（含连线）" danger onClick={() => { useBoardStore.getState().deleteNode(node.id); setCtxMenu(null) }} />
                    <div className="mx-1 my-1 border-t border-zy-border/60" />
                    <div className="px-2 pb-1 pt-0.5 text-[10px] uppercase tracking-wide text-zy-text-dim">工作流</div>
                    {/* 活文件关闭三选项（第三阶段-11 重做）。文件已实时保存——
                        关闭只是从画板移除，随时双击文件树重开（含产物资源） */}
                    {nodeSrcFlow && (
                      <CtxItem
                        label={`关闭此工作流（${nodeSrcFlow.split('/').pop()}）`}
                        icon={<Workflow className="h-3.5 w-3.5 text-zy-cyan/70" />}
                        onClick={() => {
                          void (async () => {
                            const r = await useBoardStore.getState().closeFlows('current', nodeSrcFlow)
                            if (r) canvasToast(`已关闭 ${r.count} 个节点（${r.files[0]}）`)
                            else canvasToast('没有找到该文件的工作流节点', 'warn')
                          })()
                          setCtxMenu(null)
                        }}
                      />
                    )}
                    <CtxItem
                      label="关闭所有工作流"
                      icon={<Workflow className="h-3.5 w-3.5 text-zy-cyan/70" />}
                      onClick={() => {
                        void (async () => {
                          const r = await useBoardStore.getState().closeFlows('all')
                          if (r) {
                            canvasToast(
                              r.files.length > 1
                                ? `已关闭 ${r.count} 个节点，分存 ${r.files.length} 个文件（${r.files.map((f) => f.split('/').pop()).join('、')}）`
                                : `已关闭 ${r.count} 个节点（${r.files[0]}）`,
                            )
                          } else canvasToast('画板没有可关闭的工作流节点', 'warn')
                        })()
                        setCtxMenu(null)
                      }}
                    />
                    {openFlowFiles.size > 1 || !nodeSrcFlow ? (
                      <CtxItem
                        label="合并所有工作流为新文件"
                        icon={<Workflow className="h-3.5 w-3.5 text-zy-cyan/70" />}
                        onClick={() => {
                          void (async () => {
                            const r = await useBoardStore.getState().closeFlows('merge')
                            if (r) canvasToast(`已合并 ${r.count} 个节点到 ${r.files[0]}`)
                            else canvasToast('画板没有可合并的工作流节点', 'warn')
                          })()
                          setCtxMenu(null)
                        }}
                      />
                    ) : null}
                  </>
                )
              }
              return (
                <>
                  <div className="truncate px-2 pb-1 pt-0.5 text-[10px] uppercase tracking-wide text-zy-text-dim">
                    {node.data.title}
                  </div>
                  {node.data.state === 'expanded' && (
                    <>
                      <CtxItem label="全屏纵深" onClick={() => { setFullscreenNode(node.id); setCtxMenu(null) }} />
                      <CtxItem label="最小化为图标" onClick={() => { setNodeState(node.id, 'icon'); setCtxMenu(null) }} />
                    </>
                  )}
                  <CtxItem label="关闭（归档可重开）" danger onClick={() => { closeNode(node.id); setCtxMenu(null) }} />
                </>
              )
            })()
          ) : (
            <>
              <div className="px-2 pb-1 pt-0.5 text-[10px] uppercase tracking-wide text-zy-text-dim">新建</div>
              {NEW_FILE_ITEMS.map((item) => (
                <CtxItem
                  key={item.label}
                  icon={<item.icon className="h-3.5 w-3.5 text-zy-text-dim" />}
                  label={item.label}
                  onClick={() => {
                    createNodeAt(item.kind, { x: ctxMenu.flowX, y: ctxMenu.flowY }, undefined, item.txt)
                    setCtxMenu(null)
                  }}
                />
              ))}
              <div className="mx-1 my-1 border-t border-zy-border/60" />
              <div className="px-2 pb-1 pt-0.5 text-[10px] uppercase tracking-wide text-zy-text-dim">工作流节点</div>
              {WF_TYPES.map((t) => (
                <CtxItem
                  key={t.type}
                  icon={<Workflow className="h-3.5 w-3.5 text-zy-accent/70" />}
                  label={t.label}
                  onClick={() => {
                    const newId = addNode('wf', { x: ctxMenu.flowX, y: ctxMenu.flowY }, { wfType: t.type })
                    if (newId) {
                      useFlowGraphStore.getState().ensureNodeModel(newId)
                      // 拖线落空创建：自动接上刚才拖出的线（沿用 handle 语义；去重/校验由 connectNodes 兜底）
                      if (ctxMenu.fromConnect) {
                        useBoardStore.getState().connectNodes(
                          ctxMenu.fromConnect.source, newId, ctxMenu.fromConnect.sourceHandle, null,
                        )
                      }
                    }
                    setCtxMenu(null)
                  }}
                />
              ))}
              <div className="mx-1 my-1 border-t border-zy-border/60" />
              <CtxItem
                label="整理文件节点布局"
                onClick={() => {
                  const n = useBoardStore.getState().tidyBoardNodes()
                  canvasToast(n > 0 ? `已整理 ${n} 个文件节点` : '画板没有文件节点')
                  setCtxMenu(null)
                }}
              />
              {ctxMenu.fromConnect && (
                <>
                  <div className="mx-1 my-1 border-t border-zy-border/60" />
                  <div className="px-2 py-1 text-[10px] text-zy-text-dim">创建后自动连接拖线来源</div>
                </>
              )}
            </>
          )}
        </div>
      )}

      <FullscreenOverlay />
    </div>
  )
}

/** 右键菜单条目 */
function CtxItem({ icon, label, danger, onClick }: { icon?: React.ReactNode; label: string; danger?: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors ${
        danger
          ? 'text-zy-danger hover:bg-zy-danger/10'
          : 'text-zy-text-soft hover:bg-zy-bg-soft hover:text-zy-text'
      }`}
    >
      {icon}
      {label}
    </button>
  )
}

/** 画板画布：平移/缩放/框选/网格吸附 + 节点三态交互 */
export function BoardCanvas() {
  return (
    <ReactFlowProvider>
      <BoardCanvasInner />
    </ReactFlowProvider>
  )
}
