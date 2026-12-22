import { useBoardStore } from '@/store/useBoardStore'

/**
 * artifact 流式播放器（PRD §7 —— C1 真实流式生成闭环）
 *
 * 职责：把工具执行器已拿到的完整制品内容按节奏分片流入画板节点，
 * 替代旧「生成中骨架条 + 完成后一次性读文件」的假流式。
 * - delta 频率：TICK 30ms ≈ 33 次/秒（远超 PRD 硬性要求 ≥ 1 次/秒）
 * - 时长自适应：总时长 = clamp(1600ms, 内容长度 × 16ms, 7000ms)，
 *   短文档不至于一闪而过，长文档不至于拖沓
 * - 中止：外部 AbortSignal（用户停止生成）或节点被关闭 → 停止分片，
 *   内容停留在当前位置（截断态）
 * - 仅驱动 doc 类型节点逐字渲染；其他类型走各自形态（C2 渲染器），
 *   不在本层处理
 */

/** 分片 tick 间隔（ms）——兼作渲染合帧上限（16ms 内的 delta 天然合并为一次渲染） */
const TICK_MS = 30
/** 最短播放时长（ms）：保证可见的流式过程 */
const MIN_DURATION_MS = 1600
/** 最长播放时长（ms）：超长文档封顶，不阻塞后续轮次太久 */
const MAX_DURATION_MS = 7000
/** 每字符播放时长（ms），用于自适应总时长 */
const MS_PER_CHAR = 16

/** 进行中的流（nodeId → 中止控制器），供节点关闭/停止生成时中断 */
const active = new Map<string, AbortController>()

/** 中断指定节点的流式播放（节点关闭时调用；内容停留在已流出位置） */
export function abortArtifactStream(nodeId: string): void {
  const ctrl = active.get(nodeId)
  if (ctrl) {
    ctrl.abort()
    active.delete(nodeId)
  }
}

/**
 * 分片流入画板节点。
 * 前置：调用方需先 beginNodeStream(nodeId) 置节点进入流式态。
 * @returns true = 播放完成；false = 被中止（外部 signal / 节点被关闭）
 */
export async function streamArtifactContent(
  nodeId: string,
  content: string,
  opts?: { signal?: AbortSignal },
): Promise<boolean> {
  // 同节点重复触发：先终止旧流
  abortArtifactStream(nodeId)

  const board = useBoardStore.getState()
  const node = board.nodes.find((n) => n.id === nodeId)
  // 只驱动 doc 类型（其他类型节点形态由 C2 渲染器负责，此处不越权）
  if (!node || node.data.kind !== 'doc') return false

  const ctrl = new AbortController()
  active.set(nodeId, ctrl)
  const external = opts?.signal
  const onExternalAbort = () => ctrl.abort()
  external?.addEventListener('abort', onExternalAbort)

  const total = content.length
  if (total === 0) {
    active.delete(nodeId)
    external?.removeEventListener('abort', onExternalAbort)
    return true
  }

  const durationMs = Math.min(MAX_DURATION_MS, Math.max(MIN_DURATION_MS, total * MS_PER_CHAR))
  const ticks = Math.max(1, Math.round(durationMs / TICK_MS))
  const charsPerTick = Math.ceil(total / ticks)

  return new Promise<boolean>((resolve) => {
    let pos = 0
    const cleanup = () => {
      clearInterval(timer)
      active.delete(nodeId)
      external?.removeEventListener('abort', onExternalAbort)
    }
    const timer = setInterval(() => {
      // 中止（用户停止生成）或节点已被关闭/移除：停在当前位置
      if (ctrl.signal.aborted || !useBoardStore.getState().nodes.some((n) => n.id === nodeId)) {
        cleanup()
        resolve(false)
        return
      }
      if (pos >= total) {
        cleanup()
        resolve(true)
        return
      }
      const next = Math.min(total, pos + charsPerTick)
      useBoardStore.getState().appendNodeStream(nodeId, content.slice(pos, next))
      pos = next
    }, TICK_MS)
  })
}
