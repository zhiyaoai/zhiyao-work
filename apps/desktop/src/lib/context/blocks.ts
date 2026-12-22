// P3 上下文块结构化（PRD §11.1）：buildVolatileContext 拼装时的块元数据。
// 设计约束：
// - blocks 与 content 同源生成（同一次拼装），保证面板显示的 token/顺序
//   与实际注入模型的内容逐块对应；
// - 纯数据类型 + 纯函数，无 store 依赖（P2 提纯纪律）；
// - 移除（会话级排除集）与钉住（pinnedWorkset 复用）的裁决在 useAIStore
//   组装层做，本文件只提供类型与展示辅助。

/** 上下文块类型（面板分组与图标） */
export type ContextBlockKind =
  | 'env'          // 环境事实（日期/活动文件）
  | 'refs'         // 用户引用文件（拖入/选区）
  | 'read-files'   // 已读文件清单
  | 'symbols'      // 已读文件符号概览（首轮）
  | 'canvas-read'  // 画板节点已查索引
  | 'canvas-registry' // 画板资产注册表

/** 单个注入块的结构化元数据 */
export interface ContextBlock {
  /** 块类型（分组渲染） */
  kind: ContextBlockKind
  /** 展示名（如「用户引用文件」「已读文件清单」） */
  name: string
  /** 块内条目数（文件数/节点数/行数——env 类为 1） */
  itemCount: number
  /** 估算 token（estimateTokens 实测，展示用） */
  estTokens: number
  /** 原文（面板展开可看——截断展示由 UI 层做） */
  content: string
  /** 移除键（会话级排除集用；空 = 不可移除，如环境事实） */
  removableKey: string | null
  /** 钉住键（pinnedWorkset 复用；空 = 不可钉住） */
  pinnablePath: string | null
}

/** buildVolatileContext 的结构化返回值 */
export interface VolatileContextResult {
  /** 拼装文本（与旧返回值逐字节一致——消费方零改动） */
  content: string
  /** 块元数据（与 content 同源，P3 面板数据源） */
  blocks: ContextBlock[]
}

/** 消耗归因四分类（PRD §11.3，对标 Claude Code /usage） */
export interface TokenUsageBreakdown {
  /** 常驻底座：system 消息（主提示词 + 稳定上下文） */
  base: number
  /** 历史重发：user/assistant 历史消息 */
  history: number
  /** 工具结果：tool 角色消息 */
  toolResults: number
  /** 摘要调用：压缩摘要/降级摘要的 LLM 调用 */
  summaries: number
  /** 缓存命中（20261102 A4）：本会话累计 cached_tokens（prompt cache 命中部分，
   *  命中计费 0.1×）。不参与四分类分摊（是 input 的抵扣项而非独立类），
   *  面板独立一行显示命中率 */
  cached: number
}

export const EMPTY_USAGE_BREAKDOWN: TokenUsageBreakdown = {
  base: 0,
  history: 0,
  toolResults: 0,
  summaries: 0,
  cached: 0,
}

/** 归因建议（>10% 单类给一行，PRD §11.3） */
export function usageAdvice(b: TokenUsageBreakdown): string[] {
  const total = b.base + b.history + b.toolResults + b.summaries
  if (total <= 0) return []
  const advice: string[] = []
  const pct = (v: number) => Math.round((v / total) * 100)
  if (pct(b.base) > 10) advice.push(`常驻底座占 ${pct(b.base)}%——已读文件符号概览/画板注册表等结构内容随轮次常驻，属正常缓存前缀；若异常增大检查 AGENTS.md 与文件清单规模`)
  if (pct(b.history) > 10) advice.push(`历史重发占 ${pct(b.history)}%——长会话全量重发是主要成本；开启上下文压缩（自动生效）或新开会话可降低`)
  if (pct(b.toolResults) > 10) advice.push(`工具结果占 ${pct(b.toolResults)}%——大文件读取/命令输出占上下文；优先用 offset/limit 分段读与 search_codebase 定位`)
  if (pct(b.summaries) > 10) advice.push(`摘要调用占 ${pct(b.summaries)}%——压缩频繁触发（上下文窗口偏小或工具结果过大）；检查单文件读取尺寸`)
  // 20261102 A4：缓存建议分支——命中率 <50% 且 history 占比 >10% 时提示
  // 检查网关缓存支持/前缀稳定性（服务端 A1-A3 链路已建，命中低=网关不回传或前缀不稳）
  if (b.cached >= 0 && total > 0) {
    const inputTotal = b.base + b.history + b.toolResults
    const hitRate = inputTotal > 0 ? b.cached / inputTotal : 0
    if (hitRate < 0.5 && pct(b.history) > 10 && inputTotal > 10000) {
      advice.push(`缓存命中率 ${Math.round(hitRate * 100)}%——历史重发占比高且缓存未生效：检查网关是否透传缓存字段（cached_tokens），或前缀是否字节级稳定`)
    }
  }
  return advice
}
