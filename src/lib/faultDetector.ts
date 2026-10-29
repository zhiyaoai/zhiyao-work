/**
 * 故障模式检测器（第六十四轮 P2）
 *
 * 对齐 AgentLens 的 5 种命名循环模式。落地取舍：
 * - error_recurrence（同错复发）：同 tool 失败消息连续 ≥3 次——即使参数微调
 *   错误不变也触发。这是 edit_document 5 连败的真实形态（签名不完全相同，
 *   现有死循环守卫按全签名比较抓不到）。★ 核心检测
 * - batch_oversize（批次过大）：单批次 >15 个调用 → 建议拆分。轻量提示
 * - 死循环（全签名相同）：已由 useAIStore 既有守卫覆盖（3 次成功/5 次含失败），不重复
 * - 编辑振荡 / 进度塌陷：签名识别复杂、误报率高，暂缓（环形缓冲数据已落盘，
 *   后续离线分析可补）
 *
 * 纯函数设计：扫 toolTrace 的环形缓冲快照，返回告警列表；
 * 由 useAIStore 在批次执行完后调用，决定落盘（toolTraceGuard）与注入 AI 流。
 */

import type { LogEvent } from './toolTrace'

export interface FaultAdvice {
  kind: 'error_recurrence' | 'batch_oversize'
  tool: string
  count: number
  /** 注入 AI 流的纠正提示（internal user 消息）；batch_oversize 返回空串=仅落盘不注入 */
  advice: string
}

/** 同错复发检测：取环形缓冲里最近 N 个 tool_end 事件，
 *  按 tool 分组找「连续失败且消息相同」的尾巴段 ≥threshold 时告警 */
export function detectErrorRecurrence(events: LogEvent[], threshold = 3): FaultAdvice[] {
  // 只看 tool_end；按发生序（环形缓冲天然有序）
  const ends = events.filter((e) => e.type === 'tool_end')
  // 每 tool 取最近的连续失败段
  const byTool = new Map<string, Array<{ success: boolean; message: string }>>()
  for (const e of ends) {
    const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>
    const tool = typeof d.tool === 'string' ? d.tool : ''
    if (!tool) continue
    const rec = { success: d.success === true, message: String(d.message ?? '') }
    const list = byTool.get(tool) ?? []
    list.push(rec)
    byTool.set(tool, list)
  }
  const out: FaultAdvice[] = []
  for (const [tool, recs] of byTool) {
    // 从尾部向前收集连续失败
    let run = 0
    while (run < recs.length && !recs[recs.length - 1 - run].success) run++
    if (run < threshold) continue
    // 连续失败段内：主导错误消息出现次数（容错参数微调导致的消息轻微差异——取完全相同计数）
    const tail = recs.slice(-run)
    const msgCounts = new Map<string, number>()
    for (const r of tail) msgCounts.set(r.message, (msgCounts.get(r.message) ?? 0) + 1)
    let topMsg = ''
    let topCount = 0
    for (const [m, c] of msgCounts) {
      if (c > topCount) { topMsg = m; topCount = c }
    }
    if (topCount < threshold) continue
    out.push({
      kind: 'error_recurrence',
      tool,
      count: topCount,
      advice: [
        `[系统观测] 检测到 ${tool} 连续失败 ${run} 次，其中相同错误「${topMsg.slice(0, 200)}」出现 ${topCount} 次——当前重试策略无效。`,
        `请立即：1) 调用 query_logs（tool: "${tool}"）查看完整调用参数与链路详情；2) 更换方法而非重复相同调用（如 edit_document 锚点失败 → 先 parse_document 读最新结构再选锚点）；3) 若前置条件不满足，先补齐前置步骤。`,
      ].join('\n'),
    })
  }
  return out
}

/** 批次过大检测：单批次工具调用数超阈值。
 *  批次 D 后画板为唯一外壳：画板工作流的批量连线/批量加节点是产品语义
 *  （一镜挂 4-5 条参考边 × 多镜一次铺完），通用 15 阈值误报——放宽到 40。 */
export function detectBatchOversize(callCount: number, threshold = 40): FaultAdvice[] {
  if (callCount <= threshold) return []
  return [{
    kind: 'batch_oversize',
    tool: '(batch)',
    count: callCount,
    advice: ``,  // 仅落盘告警，不注入（避免打断执行流）
  }]
}
