import { create } from 'zustand'
import type { FileNode } from '@/types'
import type { LayerActivationState } from '@/lib/prompts'

/** P2-10 上下文守卫集中态（2026-11-01 P2-1 store 提纯：从 useAIStore.ts 模块级
 *  contextGuard 对象迁移为 zustand store，字段与初始值逐位不变，行为零变更）。
 *  迁移动机（PRD §8.1）：跨模块共享改 store 读写——compression.ts / loopGuard.ts
 *  等提纯模块与 useAIStore 通过此 store 交换状态，无需互相 import（避免环依赖）。
 *
 *  语义：本 store 是"上下文守卫"的运行时状态集合（缓存/计数器/触发标记），
 *  非 UI 状态——不持久化、不订阅渲染，消费方一律 getState() 命令式读写。
 *  字段注释从 useAIStore 原样搬移，用途/生命周期见各字段说明。 */

/** MCP 工具 schema 类型（与 useAIStore 的 McpToolSchema 结构一致；
 *  此处独立声明避免引回 useAIStore 造成环依赖） */
export interface McpToolSchemaEntry {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

interface ContextGuardState {
  /** 模块级缓存：避免每次 send 都重新读取 package.json
   * 项目切换时（projectName 变化）自动失效
   * hasPkgJson: false 表示该项目无 package.json（非 Node 项目），跳过后续读取 */
  cachedPkgContext: { projectName: string; context: string; hasPkgJson: boolean } | null

  /** P12 项目记忆（2026-10，对标 Claude Code/Cursor 项目记忆）：
   *  项目根 AGENTS.md 读取一次后全文缓存，每轮注入动态上下文。
   *  项目切换（projectName 变化）或文件被编辑（markFileModified/updateFileInContext 联动置 null）时失效重读；
   *  不存在 AGENTS.md → 空缓存（content='' 不注入），后续 send 零 I/O。 */
  cachedAgentsMd: { projectName: string; content: string } | null

  /** 模块级缓存：文件树序列化 + 文件清单（引用相等失效）
   * app.tree.children 引用不变时复用，避免每轮 ReAct 迭代重建。
   * 文件树仅在用户增删文件时变化（Zustand 产生新引用），ReAct 循环内引用恒定 → 缓存命中率≈100% */
  cachedTreeChildrenRef: FileNode[] | null | undefined
  cachedTreePart: string
  cachedFileListPart: string
  cachedFileListCondensed: string

  /** 模块级缓存：用户引用文件的符号概览（首轮读取后缓存，后续轮次复用避免重复 I/O）
   *  对标 Trae # 引用：首轮注入内容时顺带提取符号并缓存；后续轮次降级为符号概览（Pillar B），
   *  命中缓存则零 I/O。按 refsKey 失效：refs 集合变化或文件被编辑时重建。 */
  cachedRefSymbols: {
    refsKey: string
    entries: { path: string; linePart: string | null; abs: string; symbols: string; lineCount: number; failed: boolean }[]
  } | null

  /** 同文件重复全量读计数（按 conversationId 隔离，会话切换自动失效）
   *  【2026-11-03 P0 三重闸拆除后语义收窄】不再做分级拦截（拒内容/硬中断已删，
   *  见 docs/20261103_调研-上下文机制三重闸与竞品对标）。现仅一个消费方：
   *  count ≥ 2 = 缺页信号 → 该文件自动钉进 pinnedWorkset（ageToolResults 跳过）。
   *  竞品哲学：工具层从不拒绝服务，热页承认是热页。 */
  fileFullReadCount: Record<string, { count: number; convId: number | null }>

  /** 工作集钉住清单（PICHAY 式 page-fault pinning，2026-10 复盘三修复）：
   *  AI 重复读取同一文件 = 缺页信号（被老化的内容仍是工作集成员）→ 钉住该文件的
   *  read_file 历史结果，ageToolResults 跳过删除/截断（veryOld 摘要化也跳过）。
   *  治"回灌→老化→再读"拉锯：与其每次都让 AI 重新 fault-in，不如承认它是热页。
   *  LRU 上限 3 个（钉住本身有 token 代价，钉太多=没钉），按会话隔离自动失效。 */
  pinnedWorkset: Array<{ path: string; convId: number | null }>

  /** 事实注入分级计数（按 conversationId 隔离）
   *  70万token回测发现：软兜底天花板——AI 会忽略前2次软注入的事实消息，继续退化。
   *  分级策略：第1-2次软注入（给 AI 自纠机会），第3次硬中断（return true）。
   *  对标 Trae：软兜底哲学的补强——软提示可忽略，物理中断不可忽略。 */
  factInjectionCount: { count: number; convId: number | null }

  /** 同路径 list_directory 重复调用计数（按 conversationId 隔离）
   *  70万token回测发现：list_directory 被调 8+ 次，每次返回 33713 字符整树 ≈ 7.6万 token。
   *  系统提示已写"禁止递归遍历整个目录树"但退化态 AI 忽略——物理特征补强：
   *  第2次起不给树只给提示（不给内容无法忽略，逼 AI 用 read_file/search_codebase）。 */
  listDirCount: Record<string, { count: number; convId: number | null }>

  /** MCP 工具 schema 缓存（TTL 见 useAIStore MCP_CACHE_TTL）：send→callLLM 异步填充，
   *  getMcpToolSchema / getMcpSchemasSnapshot 同步读（含过期缓存），refreshMcpSchemas 清空 */
  mcpSchemasCache: McpToolSchemaEntry[] | null
  mcpCacheTs: number

  /** loadConversations 去重标记：模式切换/删除等场景可能并发触发多次 loadConversations，
   *  用此标记合并并发请求，避免请求风暴触发后端 429 限流 */
  loadConvInFlight: boolean

  /** P0-3 尾部优先加载：loadOlderMessages 并发防抖（滚动事件连发时合并请求） */
  loadOlderInFlight: boolean

  /** P1 分层提示词触发状态：
   *  layeredTriggerText：本轮 send 累计的任务文本（用户消息 + 近期消息），用于
   *    CANVAS_STORY_TRIGGERS / CANVAS_DIRECTOR_TRIGGERS 关键词匹配
   *  videoNodeTouched：本 send 生命周期内是否创建过 video 画布节点（L3 兜底信号——
   *    首轮用户没提"视频"但 AI 中途开始铺 video 分镜时，下一轮也注入导演式结构规范）
   *  两者为 send 闭包可写的模块级暂存（send 开始时重置；多任务并行下各自 send 互相
   *  覆盖的风险可接受——触发层是增益性提示词，多注入不影响正确性） */
  layeredTriggerText: string
  videoNodeTouched: boolean

  /** P2-3 分层激活窗口（2026-11-02，PRD §10.3）：
   *  旧语义"一旦命中持续生效"→ 窗口制（L2=10 轮/L3=5 轮，canvas_* 调用续期，
   *  反向关键词立即退出）。每 send 开始时置 null（与 layeredTriggerText 同生命周期）；
   *  主循环每轮调 resolveLayerActivation 消费上轮工具信号+本轮用户消息后写回。 */
  layerActivation: LayerActivationState

  /** P0 摘要缓存（buildLLMMessages 是同步纯函数，只能读模块状态）
   *  coveredMsgCount：摘要已覆盖的 UI 消息数快照；新一轮丢弃增量时合并旧摘要滚动更新 */
  compactSummaryCache: { convId: number | null; summary: string; coveredMsgCount: number; generatedAt: number } | null

  /** P1 工具结果 per-step 摘要（对标 OpenDev：>500 字符生成 2-3 行摘要）
   *  时机：隔轮降级——本轮原文完整进上下文（当轮决策最重要），次轮起替换为摘要（与 ageToolResults 语义一致但更智能）。
   *  保护名单（不摘要，保持精确性）：read_file（<L N> 行号前缀特征）、edit_file（<diff> 特征）。
   *  失败静默降级原文。摘要异步后台生成，不阻塞主循环。 */
  toolResultSummaries: Map<string, string>

  /** P0-1 稳定上下文缓存（2026-11-01，对标 Claude Code 稳定前缀）：
   *  buildStableContext 的结果缓存——项目名/根路径/技术栈/AGENTS.md/文件树/
   *  首轮文件清单等跨轮不变内容。key 含 projectName 与树引用，项目切换或
   *  文件树变更（Zustand 新引用）时自动失效重建。
   *  稳定内容固化在第二条 system → 主 system+稳定上下文+历史前缀跨轮字节级
   *  一致 → Anthropic/OpenAI prompt cache 命中（cache 价 0.1×）。 */
  cachedStableContext: { key: string; content: string } | null
  /** 稳定缓存失效判据的树引用快照（cachedStableContext.key 不含树身份，
   *  引用变化 = 文件树内容变化 → 必须重建） */
  cachedStableTreeRef: FileNode[] | null

  /** P1-1 清理前抢救（2026-11-01，对标 Anthropic Memory Tool）：
   *  三级丢弃首次触发时暂存待丢弃消息签名，主循环注入"请抢救关键事实"
   *  指令并跳过一次丢弃窗口；AI 把关键信息写进回复后，下一轮才真正丢弃。
   *  null = 无待抢救；consumedCount 防重（每会话最多抢救 2 次——无限抢救
   *  会让预算永不过渡，上下文无限膨胀） */
  pendingDrop: { convId: number | null; signatures: string[]; messageCount: number } | null
  salvageUsed: number

  /** P1-2 预算口径补全（2026-11-01）：最近一次压缩摘要调用的 token 用量
   *  （summarizeDroppedMessages 写入，主循环读后清零累入 totalTokensConsumed）
   *  ——此前摘要调用游离在预算外，长会话多次压缩的真实成本不可见。
   *  C2（20261102）：预算熔断已退役，此值仅供观测统计（消耗归因 summaries 类） */
  lastSummaryUsage: number
}

/** 上下文守卫集中态 store（P2-1）：命令式读写入口，不用于 UI 渲染订阅 */
export const useContextGuardStore = create<ContextGuardState>()(() => ({
  cachedPkgContext: null,
  cachedAgentsMd: null,
  cachedTreeChildrenRef: undefined,
  cachedTreePart: '',
  cachedFileListPart: '',
  cachedFileListCondensed: '',
  cachedRefSymbols: null,
  fileFullReadCount: {},
  pinnedWorkset: [],
  factInjectionCount: { count: 0, convId: null },
  listDirCount: {},
  mcpSchemasCache: null,
  mcpCacheTs: 0,
  loadConvInFlight: false,
  loadOlderInFlight: false,
  layeredTriggerText: '',
  videoNodeTouched: false,
  layerActivation: { baseActiveUntil: null, storyActiveUntil: null, directorActiveUntil: null },
  compactSummaryCache: null,
  toolResultSummaries: new Map<string, string>(),
  cachedStableContext: null,
  cachedStableTreeRef: null,
  pendingDrop: null,
  salvageUsed: 0,
  lastSummaryUsage: 0,
}))

/**
 * 兼容旧用法的稳定对象句柄（迁移期）：useAIStore 原以模块级 const contextGuard = {...}
 * 直接读写字段。zustand 语义下每次 set 产生新 state 对象，直接把 contextGuard
 * 指向 getState() 会拿到过期快照。本 Proxy 句柄把任意属性读写代理到
 * store 实时 state/set 上——读写语义与原对象完全一致（属性赋值触发 set 合并），
 * useAIStore 内约 130 处读写无需改动（行为零变更迁移）。
 */
export const contextGuard: ContextGuardState = new Proxy({} as ContextGuardState, {
  get(_t, prop: string) {
    return (useContextGuardStore.getState() as unknown as Record<string, unknown>)[prop]
  },
  set(_t, prop: string, value) {
    useContextGuardStore.setState({ [prop]: value } as Partial<ContextGuardState>)
    return true
  },
})
