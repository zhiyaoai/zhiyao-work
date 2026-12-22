/**
 * 画板网格定位纯函数（2026-09 自 useBoardStore.openFileToNode 提取，
 * 与提取前零行为变更——算法、常量、探测上限逐行保真）。
 *
 * 2026-09 网格定位（替换空位搜索）：固定网格 440×280 一格（最大节点尺寸
 * + 边距），新文件从视口中心网格原点起按序入格：左→右 3 列，满 3 列换行。
 * 所有节点左边线/上边线严格对齐（不同类型尺寸差异只影响格子内右边距），
 * 视觉整齐。与现有节点重叠时跳过该格（找后面空格），避免压在旧节点上。
 */

/** 已占用矩形（画板节点包围盒，流坐标系，x2/y2 为右/下边界不含 padding） */
export interface GridRect {
  x: number
  y: number
  x2: number
  y2: number
}

/** 命中的空格左上角坐标（流坐标系） */
export interface GridSlot {
  x: number
  y: number
}

export interface FindGridSlotOpts {
  /** 格子宽（含边距），默认 440 */
  cellW?: number
  /** 格子高（含边距），默认 280 */
  cellH?: number
  /** 格间距，默认 16 */
  gap?: number
  /** 每行列数，默认 3 */
  cols?: number
  /** 搜索行数上限（探测耗尽仍无空格时按原点兜底），默认 8 */
  maxRows?: number
}

/** 默认格子尺寸（与提取前 openFileToNode 内常量一致） */
export const GRID_CELL_W = 440
export const GRID_CELL_H = 280
const DEFAULT_GAP = 16
const DEFAULT_COLS = 3
const DEFAULT_MAX_ROWS = 8

/**
 * 在固定网格中为新节点找一个不与 occupied 重叠的空格。
 *
 * 网格原点 = 视口中心 (cx, cy) 所在格的左上角（首节点左上角贴近中心）；
 * 逐格探测（左→右，满列换行），首个不重叠格命中；探测完 cols × maxRows
 * 格仍无空格时返回原点（兜底，允许与现有节点重叠）。
 *
 * specW/specH：新节点自身尺寸。当前网格策略为固定 440×280 格（与提取前
 * 一致，节点尺寸不参与计算——各类节点共用同一格宽保证对齐），参数保留
 * 供未来按尺寸定制格子；测试亦按固定格行为断言。
 */
export function findGridSlot(
  cx: number,
  cy: number,
  specW: number,
  specH: number,
  occupied: GridRect[],
  opts?: FindGridSlotOpts,
): GridSlot {
  const cellW = opts?.cellW ?? GRID_CELL_W
  const cellH = opts?.cellH ?? GRID_CELL_H
  const gap = opts?.gap ?? DEFAULT_GAP
  const cols = opts?.cols ?? DEFAULT_COLS
  const maxRows = opts?.maxRows ?? DEFAULT_MAX_ROWS
  // 网格原点 = 视口中心对应格（首节点左上角贴近中心）
  const originX = Math.floor(cx - cellW / 2)
  const originY = Math.floor(cy - cellH / 2)
  let x = originX
  let y = originY
  for (let i = 0; i < cols * maxRows; i++) {
    const col = i % cols
    const row = Math.floor(i / cols)
    const px = originX + col * (cellW + gap)
    const py = originY + row * (cellH + gap)
    const overlap = occupied.some(
      (o) => px < o.x2 && px + cellW > o.x && py < o.y2 && py + cellH > o.y,
    )
    if (!overlap) {
      x = px
      y = py
      break
    }
  }
  return { x, y }
}
