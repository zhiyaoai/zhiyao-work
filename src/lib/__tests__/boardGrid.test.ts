/**
 * findGridSlot 网格定位回归测试（2026-09 提取自 useBoardStore.openFileToNode）。
 *
 * 提取目的：网格定位算法（固定 440×280 格、3 列、从视口中心起、重叠跳格）
 * 长期内嵌在 store 中不可测——本组用例锁定其公开行为契约，供重构护航。
 * 固定格策略：各类节点共用同一格宽保证左边线/上边线对齐（specW/specH
 * 不参与计算），用例均按固定格行为断言。
 */

import { describe, expect, it } from 'vitest'
import { findGridSlot, GRID_CELL_W, GRID_CELL_H, type GridRect } from '../boardGrid'

// 与线上常量一致（重复声明而非引用内部默认值，保证契约独立可见）
const GAP = 16
const COLS = 3
const MAX_ROWS = 8

// 视口中心取整坐标，使格原点为可读整数
const CX = 1000
const CY = 800
const OX = Math.floor(CX - GRID_CELL_W / 2) // 780
const OY = Math.floor(CY - GRID_CELL_H / 2) // 660

/** 第 i 格（行优先）左上角坐标 */
function cellOrigin(i: number): { x: number; y: number } {
  const col = i % COLS
  const row = Math.floor(i / COLS)
  return { x: OX + col * (GRID_CELL_W + GAP), y: OY + row * (GRID_CELL_H + GAP) }
}

/** 第 i 格的整格占用矩形 */
function cellRect(i: number): GridRect {
  const { x, y } = cellOrigin(i)
  return { x, y, x2: x + GRID_CELL_W, y2: y + GRID_CELL_H }
}

describe('findGridSlot 网格定位', () => {
  it('空画板：首个文件落在视口中心对应格（左上角贴近中心）', () => {
    const slot = findGridSlot(CX, CY, 420, 260, [])
    expect(slot).toEqual({ x: OX, y: OY })
  })

  it('三列排布顺序：连续打开文件左→右按序入格（格宽 440 + 间距 16）', () => {
    const occupied: GridRect[] = []
    const slots = [0, 1, 2].map((i) => {
      const slot = findGridSlot(CX, CY, 420, 260, occupied)
      expect(slot).toEqual(cellOrigin(i))
      occupied.push({ x: slot.x, y: slot.y, x2: slot.x + GRID_CELL_W, y2: slot.y + GRID_CELL_H })
      return slot
    })
    // 同一行：x 严格递增且间距 = 格宽 + 间距；y 对齐
    expect(slots[1].x - slots[0].x).toBe(GRID_CELL_W + GAP)
    expect(slots[2].x - slots[1].x).toBe(GRID_CELL_W + GAP)
    expect(slots.map((s) => s.y)).toEqual([OY, OY, OY])
  })

  it('第四个节点换行：满 3 列后下移一行（行距 = 格高 280 + 间距 16）', () => {
    const occupied = [0, 1, 2].map(cellRect)
    const slot = findGridSlot(CX, CY, 420, 260, occupied)
    expect(slot).toEqual({ x: OX, y: OY + GRID_CELL_H + GAP })
  })

  it('重叠跳格：旧节点压住首格时跳到后面空格（不压旧节点）', () => {
    // 只占第 0 格（如旧会话恢复的节点恰在中心格）
    const occupied = [cellRect(0)]
    const slot = findGridSlot(CX, CY, 420, 260, occupied)
    expect(slot).toEqual(cellOrigin(1))
    // 非整格重叠（与首格右下角交叠）同样触发跳格
    const partial: GridRect = { x: OX + GRID_CELL_W - 10, y: OY, x2: OX + GRID_CELL_W + 5, y2: OY + 20 }
    expect(findGridSlot(CX, CY, 420, 260, [partial])).toEqual(cellOrigin(1))
  })

  it('全部占用兜底：探测完 3 列 × 8 行仍无空格时回落原点（允许重叠，不崩溃）', () => {
    const allCells: GridRect[] = []
    for (let i = 0; i < COLS * MAX_ROWS; i++) allCells.push(cellRect(i))
    const slot = findGridSlot(CX, CY, 420, 260, allCells)
    expect(slot).toEqual({ x: OX, y: OY })
  })
})
