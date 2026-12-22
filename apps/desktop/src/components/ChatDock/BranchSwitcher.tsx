import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { ChatMessage } from '@/types'
import { useAIStore } from '@/store/useAIStore'
import { apiFetch } from '@/store/useAuthStore'
import { locateSibling, type BranchLiteMessage } from './branchChain'

/**
 * P1-4 消息树：分支切换器（‹k/n›，对标 ChatGPT 分支导航）。
 *
 * 挂载条件：消息有 siblingCount > 1（同父兄弟分支存在）——即此处发生过
 * regenerate/edit 建分支。左右按钮在兄弟间移动；切换 = 后端 switch-branch
 * 更新 active_leaf_id（零删除）+ 前端按新链重拉会话。
 *
 * 兄弟定位：向聊天后端请求会话全部消息按 parent 分组一次（详情沿链只
 * 返回当前分支，兄弟分支的消息不在本地——需后端拉全量按 parentId 过滤）。
 * 此处用列表接口（limit=500，含非激活分支）拉全后按 parent 分组取兄弟
 * （P2-2：定位逻辑抽为 branchChain.ts 纯函数 locateSibling，供单测）。
 */
export function BranchSwitcher({ message }: { message: ChatMessage }) {
  const handleSwitch = async (dir: -1 | 1) => {
    const s = useAIStore.getState()
    if (s.currentConversationId == null || message.serverParentId == null) return
    try {
      // 拉会话消息（含非激活分支——沿链详情不含兄弟，用列表端点全量取）
      const data = await apiFetch<{ messages?: BranchLiteMessage[] }>(
        `/api/client/chat/conversations/${s.currentConversationId}?limit=500`,
        {},
        15000,
      )
      const nextId = locateSibling(data?.messages ?? [], message.serverParentId, message.serverId, dir)
      if (nextId == null) return
      await s.switchBranch(nextId)
    } catch (e) {
      console.error('[BranchSwitcher] 切换分支失败:', e)
    }
  }

  const k = message.siblingIndex ?? 1
  const n = message.siblingCount ?? 1
  if (n <= 1) return null

  return (
    <div className="mt-0.5 flex items-center gap-0.5 text-[10px] text-zy-text-dim">
      <button
        onClick={() => void handleSwitch(-1)}
        disabled={k <= 1}
        title="上一个分支"
        className="rounded p-0.5 transition-colors hover:bg-zy-bg-soft hover:text-zy-text disabled:opacity-30 disabled:hover:bg-transparent"
      >
        <ChevronLeft className="h-3 w-3" />
      </button>
      <span className="min-w-[26px] text-center font-medium tabular-nums">{k}/{n}</span>
      <button
        onClick={() => void handleSwitch(1)}
        disabled={k >= n}
        title="下一个分支"
        className="rounded p-0.5 transition-colors hover:bg-zy-bg-soft hover:text-zy-text disabled:opacity-30 disabled:hover:bg-transparent"
      >
        <ChevronRight className="h-3 w-3" />
      </button>
    </div>
  )
}
