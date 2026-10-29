/**
 * 画板桥接层（canvasBridge · 扁平架构）
 *
 * AI 通过 canvas_* 工具操控画板上的工作流节点：
 * - get_snapshot：获取 wf 节点/边快照
 * - add_node：添加节点
 * - update_node：更新节点属性
 * - delete_node：删除节点
 * - connect：连接两个节点（建立链注入关系）
 * - execute：执行工作流
 * - apply_template：应用模板
 *
 * 桥接方式：CanvasWorkbench 挂载即注册 useFlowGraphStore 的 API——
 * 画板即画布永远 ready，无需 ensureBoard 自动建板。
 */

import type { Node, Edge } from '@xyflow/react'
import type { CanvasNodeType, CanvasEdgeType } from './canvas/types'

/** execute 的结构化结果：让调用方（tools.ts）能区分失败原因走对恢复路径 */
export type CanvasExecuteResult =
  | { ok: true }
  | {
      ok: false
      /** P2-7 细化（2026-09）：旧版全报 no_model——AI 拿到"没配模型"去改配置，
       * 而真实原因可能是"正在执行中"或"没选目录"，自我修复走错方向。
       * 枚举对因：busy=等 / no_project=选目录 / no_model=配模型 /
       * upstream_pending=先跑上游 / not_executable=选对节点 / not_ready=等挂载 /
       * cancelled=已停止 / error=真异常 */
      reason: 'cancelled' | 'no_model' | 'not_ready' | 'busy' | 'no_project' | 'upstream_pending' | 'not_executable' | 'error' | 'unsupported'
      message: string
    }

/** 画板操作接口（由 useFlowGraphStore 注册） */
export interface CanvasApi {
  getSnapshot: () => { nodes: Node[]; edges: Edge[] }
  addNode: (type: CanvasNodeType, data?: Record<string, unknown>, position?: { x: number; y: number }) => string | null
  addNodes: (nodes: Array<{ type: CanvasNodeType; data?: Record<string, unknown>; position?: { x: number; y: number } }>, autoLayout?: boolean) => string[]
  updateNode: (id: string, patch: Record<string, unknown>) => boolean
  deleteNode: (id: string) => boolean
  connect: (sourceId: string, targetId: string, sourceHandle?: string | null, targetHandle?: string | null, edgeType?: CanvasEdgeType | null, weight?: number | null) => boolean
  execute: () => Promise<CanvasExecuteResult>
  applyTemplate: (graph: { nodes: Array<{ id: string; type: string; data: Record<string, unknown>; position?: { x: number; y: number } }>; edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle?: string; edgeType?: string; edge_type?: string; weight?: number }> }) => Record<string, string>
  /** 一键整理：全部节点按当前连线关系重排为拓扑分层布局 */
  autoLayout: () => boolean
}

class CanvasBridge {
  private api: CanvasApi | null = null

  setApi(api: CanvasApi | null) {
    this.api = api
  }

  /** 条件清理——仅当当前 api 是自己注册的才清空（多宿主并存期防互踩） */
  clearApi(api: CanvasApi) {
    if (this.api === api) this.api = null
  }

  isReady(): boolean {
    return this.api !== null
  }

  getSnapshot() {
    if (!this.api) return null
    const { nodes, edges } = this.api.getSnapshot()
    return {
      node_count: nodes.length,
      edge_count: edges.length,
      // P1 修复（2026-09）：E-6 分层输出——bridge 返回原始节点 data（完整字段），
      // 默认精简 / include_details 指定节点完整的瘦身逻辑由工具 handler 层做
      nodes: nodes.map((n) => ({
        id: n.id,
        type: n.type,
        title: (n.data as Record<string, unknown>)?.title || '',
        status: (n.data as Record<string, unknown>)?.status || 'idle',
        data: (n.data ?? {}) as Record<string, unknown>,
      })),
      edges: edges.map((e) => ({
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle ?? null,
        targetHandle: e.targetHandle ?? null,
        edgeType: ((e.data as Record<string, unknown> | undefined)?.edgeType as CanvasEdgeType | undefined) ?? null,
        weight: ((e.data as Record<string, unknown> | undefined)?.weight as number | undefined) ?? null,
      })),
    }
  }

  addNode(type: CanvasNodeType, data?: Record<string, unknown>, position?: { x: number; y: number }): string | null {
    if (!this.api) return null
    return this.api.addNode(type, data, position)
  }

  addNodes(nodes: Array<{ type: CanvasNodeType; data?: Record<string, unknown>; position?: { x: number; y: number } }>, autoLayout?: boolean): string[] {
    if (!this.api) return []
    return this.api.addNodes(nodes, autoLayout)
  }

  updateNode(id: string, patch: Record<string, unknown>): boolean {
    if (!this.api) return false
    return this.api.updateNode(id, patch)
  }

  deleteNode(id: string): boolean {
    if (!this.api) return false
    return this.api.deleteNode(id)
  }

  connect(sourceId: string, targetId: string, sourceHandle?: string | null, targetHandle?: string | null, edgeType?: CanvasEdgeType | null, weight?: number | null): boolean {
    if (!this.api) return false
    return this.api.connect(sourceId, targetId, sourceHandle, targetHandle, edgeType, weight)
  }

  async execute(): Promise<CanvasExecuteResult> {
    if (!this.api) return { ok: false, reason: 'not_ready', message: '画板未就绪' }
    return this.api.execute()
  }

  applyTemplate(graph: CanvasApi['applyTemplate'] extends (g: infer G) => Record<string, string> ? G : never): Record<string, string> {
    if (!this.api) return {}
    return this.api.applyTemplate(graph)
  }

  autoLayout(): boolean {
    if (!this.api) return false
    return this.api.autoLayout()
  }
}

export const canvasBridge = new CanvasBridge()
