/**
 * 分支链前端语义回归测试（PRD §9，P2-2）。
 *
 * 锁定契约（P1-4 消息树 + BranchSwitcher）：
 * 1. locateSibling：同 parent 兄弟按 id 升序导航，边界返回 null
 * 2. locateSibling：不同 parent 互不可达（分支隔离）
 * 3. siblingPosition：‹k/n› 序号计算
 * 4. 旧数据兼容：parent_id 全 null 的线性历史
 */

import { describe, expect, it } from 'vitest'
import { locateSibling, siblingPosition, type BranchLiteMessage } from '../branchChain'

/** 树形：u1 → a1(分支1) / a2(分支2) / a3(分支3)；a1→t4；a2→t5 */
const TREE: BranchLiteMessage[] = [
  { id: 1, parent_id: null },      // u1
  { id: 2, parent_id: 1 },         // a1（分支1 根）
  { id: 3, parent_id: 1 },         // a2（分支2 根）
  { id: 4, parent_id: 1 },         // a3（分支3 根）
  { id: 5, parent_id: 2 },         // t4（分支1 尾）
  { id: 6, parent_id: 3 },         // t5（分支2 尾）
]

describe('locateSibling（分支导航）', () => {
  it('三个分支并存：在 a1/a2/a3 间按序导航', () => {
    // a1(2) 右移 → a2(3)
    expect(locateSibling(TREE, 1, 2, 1)).toBe(3)
    // a2(3) 右移 → a3(4)
    expect(locateSibling(TREE, 1, 3, 1)).toBe(4)
    // a3(4) 右移 → 边界 null
    expect(locateSibling(TREE, 1, 4, 1)).toBeNull()
    // a3(4) 左移 → a2(3)
    expect(locateSibling(TREE, 1, 4, -1)).toBe(3)
    // a1(2) 左移 → 边界 null
    expect(locateSibling(TREE, 1, 2, -1)).toBeNull()
  })

  it('分支隔离：分支1 尾(t4) 的兄弟只在 parent=2 下', () => {
    // t4(5) 无兄弟（parent=2 下只有它）
    expect(locateSibling(TREE, 2, 5, 1)).toBeNull()
    expect(locateSibling(TREE, 2, 5, -1)).toBeNull()
    // t5(6) 不可从 t4 到达（不同 parent）
    expect(locateSibling(TREE, 3, 6, -1)).toBeNull()
  })

  it('消息不在集合（serverId 缺失/无效）返回 null', () => {
    expect(locateSibling(TREE, 1, undefined, 1)).toBeNull()
    expect(locateSibling(TREE, 1, 999, 1)).toBeNull()
  })

  it('旧数据兼容：parent 全 null 的线性历史，顶层消息互为兄弟可导航', () => {
    const LINEAR: BranchLiteMessage[] = [
      { id: 10, parent_id: null },
      { id: 11, parent_id: null },
      { id: 12, parent_id: null },
    ]
    expect(locateSibling(LINEAR, null, 10, 1)).toBe(11)
    expect(locateSibling(LINEAR, null, 12, -1)).toBe(11)
  })
})

describe('siblingPosition（‹k/n› 序号）', () => {
  it('三分支：a2 显示 2/3', () => {
    expect(siblingPosition(TREE, { serverId: 3, serverParentId: 1 })).toEqual({ k: 2, n: 3 })
  })

  it('无分支数据（serverParentId 缺失）显示 1/1', () => {
    expect(siblingPosition(TREE, { serverId: 2 })).toEqual({ k: 1, n: 1 })
  })

  it('不在集合的消息（链已切换）安全回退 1/1', () => {
    expect(siblingPosition(TREE, { serverId: 999, serverParentId: 1 })).toEqual({ k: 1, n: 1 })
  })
})
