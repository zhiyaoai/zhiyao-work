import type { ChatMessage } from '@/types'

/**
 * P1-4 消息树：分支兄弟定位纯函数（BranchSwitcher 消费，P2-2 提出供单测）。
 *
 * 输入：会话全量消息（含非激活分支——沿链详情不含兄弟，需列表端点全量取）、
 * 当前消息的 serverParentId/serverId、移动方向。
 * 输出：目标兄弟的 DB id（无移动空间返回 null）。
 */

/** 列表端点返回的轻量消息形状（仅分支定位所需字段） */
export interface BranchLiteMessage {
  id: number
  parent_id: number | null
}

/**
 * 定位相邻兄弟分支：同 parent 下按 id 升序排列，取当前 index ± dir。
 * 兼容旧数据（parent_id 全 null）：所有 null-parent 消息互为兄弟（线性序列）。
 */
export function locateSibling(
  all: BranchLiteMessage[],
  serverParentId: number | null,
  serverId: number | undefined,
  dir: -1 | 1,
): number | null {
  if (serverId == null) return null
  const siblings = all
    .filter((m) => m.parent_id === serverParentId)
    .sort((a, b) => a.id - b.id)
  const curIdx = siblings.findIndex((m) => m.id === serverId)
  if (curIdx < 0) return null
  const next = siblings[curIdx + dir]
  return next != null ? next.id : null
}

/** ‹k/n› 序号计算（BranchSwitcher 渲染）：1-based 当前序 + 兄弟总数 */
export function siblingPosition(
  all: BranchLiteMessage[],
  message: Pick<ChatMessage, 'serverId' | 'serverParentId'>,
): { k: number; n: number } {
  if (message.serverId == null || message.serverParentId == null) return { k: 1, n: 1 }
  const siblings = all
    .filter((m) => m.parent_id === message.serverParentId)
    .sort((a, b) => a.id - b.id)
  const curIdx = siblings.findIndex((m) => m.id === message.serverId)
  if (curIdx < 0) return { k: 1, n: 1 }
  return { k: curIdx + 1, n: siblings.length }
}
