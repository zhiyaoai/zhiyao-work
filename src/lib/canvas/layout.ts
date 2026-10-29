/**
 * 工作流拓扑分层布局（AI 编排的默认布局策略）
 *
 * 目标：节点按连线方向整齐排列——资产定妆图（入度 0）一列在左，
 * 每往下游一层右移一列，同层节点纵向对齐，视觉流向与执行顺序一致。
 *
 * 两处共用：
 * - canvas_apply_template（AI 铺完整图）
 * - canvas_auto_layout（建完图后一键整理已堆叠/散乱的节点）
 */
import type { Edge, Node } from '@xyflow/react'

/** 列宽/行高（含节点 + 间距；wf 节点宽约 280-300px，video 节点高可达 400-550px） */
export const LAYER_COL_W = 360
export const LAYER_ROW_H = 420

/** 计算每个节点的拓扑深度（入度 0 → 0，往下游每层 +1；环保护）
 *  返回 nodeId → depth。孤立节点（无边）深度 0（视作资产层）。 */
export function topoDepths(nodes: Array<{ id: string }>, edges: Array<{ source: string; target: string }>): Map<string, number> {
  const outEdges = new Map<string, string[]>()
  for (const e of edges) {
    if (!outEdges.has(e.source)) outEdges.set(e.source, [])
    outEdges.get(e.source)!.push(e.target)
  }
  const depthOf = new Map<string, number>()
  const calcDepth = (id: string, seen: Set<string>): number => {
    if (depthOf.has(id)) return depthOf.get(id)!
    if (seen.has(id)) return 0
    seen.add(id)
    let d = 0
    for (const t of outEdges.get(id) ?? []) {
      d = Math.max(d, calcDepth(t, seen) + 1)
    }
    return d
  }
  for (const n of nodes) depthOf.set(n.id, calcDepth(n.id, new Set()))
  return depthOf
}

/** 依据拓扑深度计算每个节点的整齐落点（相对原点 0,0；按 origin 平移）
 *  同层内保持传入顺序稳定纵排；同层垂直居中对齐。
 *  R72 修正：topoDepths 的原始深度是"到最远下游的距离"（下游越大），
 *  而布局要求"上游在左"——用 maxDepth - depth 反转，入度 0 的资产层落最左列，
 *  成片等末端节点落最右列（视觉流向 = 执行流向 = 从左到右）。 */
export function layeredPositions(
  nodes: Array<{ id: string }>,
  edges: Array<{ source: string; target: string }>,
  origin: { x: number; y: number },
): Map<string, { x: number; y: number }> {
  const depths = topoDepths(nodes, edges)
  // 反转：raw 大（离末端近）→ 列号小（左）
  const maxDepth = Math.max(0, ...nodes.map((n) => depths.get(n.id) ?? 0))
  const colOf = new Map<string, number>()
  for (const n of nodes) {
    colOf.set(n.id, maxDepth - (depths.get(n.id) ?? 0))
  }
  const layers = new Map<number, string[]>()
  for (const n of nodes) {
    const d = colOf.get(n.id) ?? 0
    if (!layers.has(d)) layers.set(d, [])
    layers.get(d)!.push(n.id)
  }
  const depthKeys = [...layers.keys()].sort((a, b) => a - b)
  const pos = new Map<string, { x: number; y: number }>()
  for (const n of nodes) {
    const d = colOf.get(n.id) ?? 0
    const idxInLayer = layers.get(d)?.indexOf(n.id) ?? 0
    const layerRows = layers.get(d)?.length ?? 1
    const x = origin.x + depthKeys.indexOf(d) * LAYER_COL_W
    const y = origin.y + idxInLayer * LAYER_ROW_H - (layerRows - 1) * LAYER_ROW_H / 2
    pos.set(n.id, { x, y })
  }
  return pos
}

/** 把已有节点整体整理为拓扑分层布局（保留每列内的相对顺序 = 画板上现有 y 序）
 *  供 canvas_auto_layout 使用：不区分新旧节点，全量重排。 */
export function layoutExistingNodes(nodes: Node[], edges: Edge[], origin: { x: number; y: number }): Node[] {
  // 同层内按现有 y 坐标排序（保持用户已建立的空间感）
  const sorted = [...nodes].sort((a, b) => (a.position?.y ?? 0) - (b.position?.y ?? 0))
  const pos = layeredPositions(sorted, edges, origin)
  return nodes.map((n) => {
    const p = pos.get(n.id)
    return p ? { ...n, position: p } : n
  })
}
