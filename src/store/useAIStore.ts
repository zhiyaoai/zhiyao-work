import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { ChatMessage, ChatMode, ChatPhase, PlanItem, ApprovalMode, ToolStep, AppMode, ChatRole, ServerMessage, FileNode } from '@/types'
import { useSettingsStore } from './useSettingsStore'
import { buildSystemPrompt, estimateTokens } from '@/lib/llm'
import { resetIndex, indexFile } from '@/lib/codeIndex'
import { debugLog } from '@/lib/tools'
import { loadLocalMcpSchemas } from '@/lib/mcpLocal'

import { OFFICE_PROMPT, CODE_PROMPT, CANVAS_PROMPT_GATE, CANVAS_PROMPT_BASE, CANVAS_PROMPT_STORY, CANVAS_PROMPT_DIRECTOR, CANVAS_STORY_TRIGGERS, CANVAS_DIRECTOR_TRIGGERS, PLAN_PHASE_PROMPT, TODO_RULES_PROMPT, TERM_VIDEO_SEGMENT, resolveLayerActivation, LAYER_TRIGGER_SCAN_LIMIT, STORY_ACTIVE_WINDOW, DIRECTOR_ACTIVE_WINDOW } from '@/lib/prompts'
// P8：Agent 白名单联动注入判定用（OFFICE_TOOLS=办公组工具名；代码侧=文件组+终端组）
import { OFFICE_TOOLS } from '@/lib/tools/handlers/office'
import { TERMINAL_TOOLS } from '@/lib/tools/handlers/terminal'
import { FILE_OPS_TOOLS } from '@/lib/tools/handlers/fileOps'

/** 代码侧工具名集合（P8：Agent enabled_tools 含任一即注入 CODE_PROMPT）。
 *  文件组 + 终端组同源展开（与 useAgentStore TOOL_GROUPS 的 file/terminal 组一致）；
 *  CODE_PROMPT 描述的 search_codebase/read_file/edit_file/run_command/git_changes 全覆盖。 */
const CODE_SIDE_TOOLS: readonly string[] = [
  ...FILE_OPS_TOOLS,
  ...TERMINAL_TOOLS,
]


import { useAppStore } from './useAppStore'
import { useBoardStore, kindForFile } from './useBoardStore'
import { useDialogStore } from './useDialogStore'
// P2-1：区间合并纯函数群搬移至 lib/context/intervals.ts（机械搬移，行为零变更）
import {
  mergeSegmentInto,
  segmentsCoverAll,
  segmentsToContent,
  sliceFromSegments,
  type FileSegment,
} from '@/lib/context/intervals'
// P2-1：压缩纯函数群搬移至 lib/context/compression.ts（getState() 读取改为
// 显式参数注入——会话环境经 compressionEnv 在 send 主循环集中构造，行为零变更）
import {
  estimateMessageTokens,
  ageToolResults,
  buildLLMMessages,
  summarizeDroppedMessages,
  scheduleToolResultSummary,
  parsePlan,
  type LLMMessage,
} from '@/lib/context/compression'
// 兼容旧 import 路径（useAIStore 再导出，消费方不动）
export { mergeSegmentInto, segmentsCoverAll, segmentsToContent, sliceFromSegments }
export type { FileSegment }
export { estimateMessageTokens, ageToolResults, buildLLMMessages, parsePlan, dropOrphanToolResults, mergeConsecutiveMessages, compressMessage } from '@/lib/context/compression'
export type { LLMMessage } from '@/lib/context/compression'
// P2-1：签名熔断状态机（原 send 闭包散落计数器抽离，行为零变更）
import { createLoopGuard, LoopGuardBreak } from '@/lib/agent/loopGuard'
export { createLoopGuard, MAX_SAME_CALLS, MAX_SAME_ANY_CALLS } from '@/lib/agent/loopGuard'
import { streamArtifactContent } from '@/lib/artifactStream'
import { artifactPreviewText } from '@/lib/artifactPreview'
import { toolTraceEvent, toolTraceGuard, queryRingBuffer } from '@/lib/toolTrace'
import { trackToolCall, trackTaskDone } from '@/lib/telemetry'
import { detectErrorRecurrence, detectBatchOversize } from '@/lib/faultDetector'
import { TIMEOUTS } from '@/lib/constants'
import { useAuthStore, fetchCreditBalance, apiFetch } from './useAuthStore'
// M1 模板标签：buildLLMMessages 展开 {{tpl:id}} 标记（useAgentStore 仅依赖 useAuthStore 与
// tools handlers，本文件已 import tools——无循环初始化风险）
import { useAgentStore, expandTemplateTags } from './useAgentStore'
// P2-5：stop() 联动取消工作流执行流（useFlowGraphStore 依赖 useBoardStore 等，
// 本文件已依赖同一批 store——无循环）
import { useFlowGraphStore } from './useFlowGraphStore'
import { useCommandOutputStore } from './useCommandOutputStore'
import { API_BASE_URL } from '@/config/app'
// P1 直连（2026-11-02）：自定义模型 BYOK 主进程直连——事件流封装/注入素材拉取/历史上报
import {
  directStreamChat,
  fetchPlatformChatContext,
  reportDirectTurn,
  isDesktop,
} from '@/lib/llmDirect'
import {
  executeOne,
  formatToolResultsForFC,
  parseThinking,
  getToolsSchema,
  parseStructuredToolCalls,
  resetSearchCodebaseFlag,
  normalizeToolArgs,
  type ToolCall,
  type ToolResult,
  type StructuredToolCall,
} from '@/lib/tools'
// P3 上下文管理（PRD §11）：块结构化类型 + 消耗归因
import type { ContextBlock, VolatileContextResult, TokenUsageBreakdown } from '@/lib/context/blocks'
import { EMPTY_USAGE_BREAKDOWN } from '@/lib/context/blocks'

interface Conversation {
  id: number
  title: string
  model_name: string | null
  mode: string
  message_count: number
  created_at: string
  updated_at: string
}

/** 运行中的命令 */
interface RunningCommand {
  processId: number
  command: string
  startedAt: number
  /** 运行状态：running=保活进程仍在跑；exited=进程已退出（pty:exit 反向联动写入） */
  status?: 'running' | 'exited'
  /** 进程退出码（status === 'exited' 时有效） */
  exitCode?: number
  /** 进程退出时间戳 */
  endedAt?: number
}

/** 上下文文件缓存条目（对标 Trae context 字段的文件条目）
 *  content：完整缓存时为全文；partial 时为最近一次读到的切片（向后兼容旧消费方）。
 *  segments（方案 A）：行段读增量合并的真相源——治大文件分段读乒乓死循环：
 *  旧单切片模型下读后半会覆盖前半，前后半永远无法同时缓存；区间模型下
 *  前后半各存一段，并集覆盖 [0, totalLines) 时自动升级为完整缓存（partial=false） */
export type ContextFileEntry = {
  content: string
  readAt: string
  modified: boolean
  stale?: boolean
  partial?: boolean
  cachedLines?: number
  cachedTokens?: number
  cachedSymbols?: string
  /** 已读行区间集合（不相交、按 start 升序）；升级完整缓存或编辑重写后清除 */
  segments?: FileSegment[]
  /** 文件总行数（行段真读时确定；segments 并集覆盖 [0, totalLines) 判定升级） */
  totalLines?: number
}

/** 任务会话快照（多任务并行，对标 Trae SOLO 任务面板）：任务切走时的独立状态槽 */
interface TaskSession {
  id: string
  /** 标题（首条用户消息摘要，UI 展示用） */
  title: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  currentConversationId: number | null
  currentPlan: PlanItem[]
  phase: ChatPhase
  totalTokens: number
  conversations: Conversation[]
  conversationContext: AIState['conversationContext']
  pendingUserChoice: AIState['pendingUserChoice']
}

/** 从当前顶层状态提取任务槽快照字段 */
function captureSessionSnapshot(s: Pick<AIState,
  'messages' | 'currentConversationId' | 'currentPlan' |
  'phase' | 'totalTokens' | 'conversations' | 'conversationContext' | 'pendingUserChoice'
>) {
  return {
    messages: s.messages,
    currentConversationId: s.currentConversationId,
    currentPlan: s.currentPlan,
    phase: s.phase,
    totalTokens: s.totalTokens,
    conversations: s.conversations,
    conversationContext: s.conversationContext,
    pendingUserChoice: s.pendingUserChoice,
  }
}

/** 从任务消息派生标题：首条用户消息前 18 字符 */
function deriveTaskTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === 'user' && m.content.trim())
  return first ? first.content.trim().slice(0, 18) : '空任务'
}

/**
 * 多任务并行：找出「正在后台流式」的任务 id（工具层 context 更新的路由依据）。
 * 后台流式 = streamingTasks 里有登记，且不是当前激活任务；无则返回 null（前台/无流式，写顶层）
 */
function findBackgroundStreamingTask(s: Pick<AIState, 'tasks' | 'activeTaskId' | 'streamingTasks'>): string | null {
  for (const id of Object.keys(s.streamingTasks)) {
    if (id !== s.activeTaskId) return id
  }
  return null
}

interface AIState {
  messages: ChatMessage[]
  isStreaming: boolean
  /** 对话模式：normal=省 token（激进压缩），lossless=无损（保留完整上下文） */
  chatMode: ChatMode
  /**
   * 命令审批模式（默认 manual）：
   * - manual: 手动审批（标准模式），modify 级命令逐条弹窗审批
   * - auto:   自动审批（信任模式），modify 级自动放行，dangerous 仍拦截
   * - full:   全部自动审批，所有命令可执行（含 dangerous），完全交给 AI
   */
  approvalMode: ApprovalMode
  /** 设置命令审批模式 */
  setApprovalMode: (v: ApprovalMode) => void
  currentPlan: PlanItem[]
  /** 待用户选择的问题（ask_user 工具触发，对标 Trae 交互卡片） */
  pendingUserChoice: { question: string; options: string[]; allowSupplement: boolean } | null
  /** 设置待用户选择（ask_user 工具调用） */
  setPendingUserChoice: (choice: { question: string; options: string[]; allowSupplement: boolean } | null) => void
  /**
   * 待注入输入框的预定义 Prompt（场景入口组/空状态命令点击触发）。
   * 存 store 而非组件 state：触发方（EmptyStateLayout 等）与输入框（MessageInput）
   * 分属不同子树，跨组件传递；MessageInput 消费后置回 null。
   */
  pendingPromptInjection: string | null
  /** 设置待注入 Prompt（消费方 MessageInput 读取后置 null） */
  setPendingPromptInjection: (prompt: string | null) => void
  /**
   * 待审批命令（modify 级命令需用户确认）。
   * resolve 存在 store 而非组件 state：审批期间切换模式 AIPanel 卸载/重挂载不会丢失 resolve，
   * 新挂载的 AIPanel 从 store 读取并重新渲染审批卡片，避免"已审批却超时拒绝"。
   * kind（第六十三轮 P0）：'command' 命令审批（默认）/ 'delete' 文件删除审批——
   * 删除用户文件是 dangerous 级不可逆操作，auto 模式也拦截，卡片用专属 UI。
   */
  pendingCommandApproval: { command: string; resolve: (ok: boolean) => void; kind?: 'command' | 'delete' } | null
  /** 设置待审批命令（tools.ts 调用，传入 resolve 回调） */
  setPendingCommandApproval: (v: { command: string; resolve: (ok: boolean) => void; kind?: 'command' | 'delete' } | null) => void
  /**
   * AI 本会话创建的文件登记表（第六十三轮 P0）：path → true。
   * delete_file 分级审批的判定依据——删自己本会话创建的文件（草稿/中间产物清理）
   * 免审直接执行，不打断模型自我纠错；删会话前已存在的用户文件走 dangerous 级审批。
   * 不用 fileChanges（type='create'）判定：recordFileChange 直接覆盖，AI create 后
   * 再 edit 同一文件记录就变 'edit'，而「create 草稿 → edit 修改 → delete 推倒重来」
   * 恰是最需要免审的自我纠错路径。会话级生命周期：clearMessages 时清零。
   */
  aiCreatedFiles: Record<string, true>
  /** 登记 AI 本会话创建的文件（create_file/create_docx 等成功后调用） */
  markAiCreated: (path: string) => void
  /** 用户选择/补充后继续执行 */
  resolveUserChoice: (answer: string) => void
  abortController: AbortController | null
  totalTokens: number

  /** 运行中的命令列表 */
  runningCommands: RunningCommand[]

  /** 对话历史 */
  conversations: Conversation[]
  currentConversationId: number | null
  /**
   * P0-3 尾部优先加载：更早历史补拉游标（before_id 分页）。
   * null = 无更早消息（或未加载会话）；beforeId = 当前已加载最早一条的
   * 后端 id，loadOlderMessages 拉取 id < beforeId 的下一页。
   */
  olderMessagesCursor: { convId: number; beforeId: number | null; hasMore: boolean } | null

  /** 对话阶段状态机（对标 Trae，direction B 重构）
   * 替代旧版「插入执行指令消息」的 control 流程
   * 每轮 callLLM 前根据 phase 动态拼装 system prompt，避免执行指令污染 LLM 上下文
   */
  phase: ChatPhase
  setPhase: (p: ChatPhase) => void

  /** P1-5 Agent：当前激活的 Agent ID（@Agent 触发，null 表示不使用 Agent） */
  activeAgentId: number | null
  /** P1-5 Agent：当前激活的 Agent 名称（UI 显示） */
  activeAgentName: string | null
  /** P1-5 Agent：设置激活的 Agent */
  setActiveAgent: (agentId: number | null, agentName: string | null) => void

  /**
   * 已读文件上下文（对标 Trae context 字段）
   * 独立于 messages 流，避免被消息级老化压缩导致 AI 失忆重复读
   * 结构：{ files: { "src/App.tsx": { content, readAt, modified, segments } } }
   */
  conversationContext: { files: Record<string, ContextFileEntry> }
  /** 更新已读文件到 context（read_file 成功后调用）。
   *  opts.range（方案 A）：行段读区间——增量合并进 segments，
   *  并集无缝覆盖 [0, totalLines) 时自动升级为完整缓存（partial=false，content=全文） */
  updateFileInContext: (path: string, content: string, opts?: { partial?: boolean; cachedLines?: number; range?: { start: number; end: number; totalLines: number } }) => void
  /** 标记文件已修改（edit_file 成功后调用，AI 下次需要重读） */
  markFileModified: (path: string) => void
  /** 读取已缓存文件（read_file 执行前去重检查用；多任务路由同 updateFileInContext）。
   *  返回完整缓存条目或 undefined；命中条件（!partial && !modified && !stale）由调用方判定 */
  getFileFromContext: (path: string) => ContextFileEntry | undefined
  /** 删除文件时从 context 移除陈旧引用（delete_file 成功后调用） */
  removeFileFromContext: (path: string) => void
  /** 清空 context（新对话/切换对话时调用） */
  resetContext: () => void
  /** 从后端恢复 context（loadConversations 时调用） */
  restoreContext: (ctx: { files: Record<string, ContextFileEntry> } | null) => void
  /** 任务级隔离：把所有旧任务文件标记为 stale（新任务开始时调用，全文不再注入只留清单） */
  markAllFilesStale: () => void
  /** 同文件重复全量读计数自增（read_file 真读分支调用）；按 conversationId 隔离，会话切换自动重置 */
  bumpFullReadCount: (path: string) => number
  /** 查询路径是否钉住（工作集成员：ageToolResults 对其跳过老化删除） */
  isPathPinned: (path: string) => boolean
  /** P3 面板钉住切换：手动加入/移出工作集（已钉住则取消） */
  pinContextFile: (path: string) => void
  /** 查询同文件重复全量读计数（未读过返回 0） */
  getFullReadCount: (path: string) => number
  /** 同路径 list_directory 重复调用计数自增；按 conversationId 隔离，会话切换自动重置 */
  bumpListDirCount: (path: string) => number
  /** 查询同路径 list_directory 重复调用计数（未调用过返回 0） */
  getListDirCount: (path: string) => number

  // ============ 画板节点已读索引（对标 conversationContext 的画板域版本） ============
  /**
   * canvas_get_snapshot include_details 查过的节点登记表（会话级，不老化）。
   * 治"消息老化失忆 → 重调快照取回"的连环读取循环：code 域已读文件走
   * conversationContext 持久层，画板域此前无等价物——详情查询结果进 messages
   * 后几轮即被老化截断（KEEP=6），AI 彻底失忆只能再拍快照。
   * 结构：{ [nodeId]: { title, promptChars, readAt } }
   */
  canvasNodeReadIndex: Record<string, { title: string; promptChars: number; readAt: string }>
  /** 登记已查详情的画板节点（canvas_get_snapshot include_details 命中后调用） */
  markCanvasNodesRead: (nodes: Array<{ id: string; title: string; promptChars: number }>) => void

  // ============ P3 上下文管理（2026-11-02，PRD §11） ============
  /** 最近一轮 buildVolatileContext 的块清单（注入清单面板数据源；
   *  每轮请求组装时刷新，非流式期间展示上一轮快照） */
  contextBlocks: ContextBlock[]
  /** 会话级上下文块排除集（面板"移除×"写入；removableKey 命中即跳过注入）。
   *  新会话（resetContext / 新 send 换 convId）时清空 */
  excludedContextKeys: string[]
  /** 切换排除（面板移除×/恢复点击） */
  toggleContextBlock: (key: string) => void
  /** P3 消耗归因四分类（base/history/toolResults/summaries，PRD §11.3）：
   *  主循环 token 累计点分类写入；设置页面板渲染 + usageAdvice 建议 */
  usageBreakdown: TokenUsageBreakdown

  // ============ 多任务并行（对标 Trae SOLO 任务面板） ============
  /**
   * 任务会话列表。一个任务 = 一套独立对话状态快照（消息/计划/文档/上下文/阶段）。
   * 顶层状态（messages 等）恒等于激活任务的实时内容；切走时快照回写自己的槽位。
   * activeTaskId 为 null = 主会话（未用过任务功能时的旧行为，完全兼容）
   */
  tasks: TaskSession[]
  /** 当前激活任务 id（null = 主会话） */
  activeTaskId: string | null
  /** 各任务独立流式状态（并行流式互不阻塞：任务 A 生成中不影响任务 B 发送） */
  streamingTasks: Record<string, boolean>
  /** 各任务独立的 AbortController */
  abortControllers: Record<string, AbortController | null>

  // ============ 项目对话隔离（多项目并行 2026-10-30） ============
  /**
   * 各项目独立的对话现场槽（key = project.rootPath）。
   * 切项目时归档当前对话 → 恢复目标项目对话，实现「本次对话」互不可见。
   * 与 projectBuckets 同生命周期：切走存档、切回复现、关闭项目移除。
   */
  projectSessions: Record<string, {
    messages: ChatMessage[]
    currentConversationId: number | null
    currentPlan: PlanItem[]
    totalTokens: number
    conversationContext: AIState['conversationContext']
    aiCreatedFiles: Record<string, true>
    canvasNodeReadIndex: AIState['canvasNodeReadIndex']
    inputDraft: string
  }>
  /** 切换项目对话现场（openProject 调用）：归档旧项目对话，恢复目标项目对话（无则全新） */
  switchProjectSession: (fromRoot: string | null, toRoot: string) => void
  /** 移除项目对话槽（closeProject 调用） */
  dropProjectSession: (rootPath: string) => void

  /** 新建任务：当前会话存入槽位（不丢失），顶层清空为全新任务 */
  newTask: () => Promise<void>
  /** 切换任务：当前会话快照回写槽位，恢复目标任务到顶层；后台流式继续写原任务槽 */
  switchTask: (taskId: string) => Promise<void>
  /** 删除任务（删激活任务时切到同模式最近任务，无剩余则回到空主会话） */
  removeTask: (taskId: string) => Promise<void>
  /** 输入草稿：跨组件（TaskSwitcher 独立组件无法访问 MessageInput 的 text state）判断输入框是否有未发送内容，切换/新建/删除任务前据此弹确认 */
  inputDraft: string
  setInputDraft: (text: string) => void
  /** 手动压缩当前上下文：保留近端消息 + 文件清单化（stale），返回压缩前后估算 token */
  compactContext: () => { removedMessages: number; estTokensBefore: number; estTokensAfter: number }

  /** P2-14: 自动上下文压缩通知标记——buildLLMMessages 压缩时设置，UI 监听后 toast 提示 */
  contextCompacted: { droppedCount: number; timestamp: number } | null

  setChatMode: (mode: ChatMode) => void
  clearMessages: () => void
  stop: () => void

  send: (content: string, references?: string[], options?: { agentId?: number; images?: string[]; branchParentMessageId?: number | null }) => Promise<void>
  updateMessage: (id: string, patch: Partial<ChatMessage>) => void
  /** 重试指定 AI 回复：删除该消息及其后所有消息，用原 user 消息重新触发 send */
  regenerateMessage: (messageId: string) => void
  /** 编辑用户消息：替换为新内容，删除该消息及其后所有 AI 回复，重新触发 send */
  editUserMessage: (messageId: string, newContent: string) => void
  /**
   * P1-4 消息树：切换分支（‹k/n› 切换器）。调后端 switch-branch 更新
   * active_leaf_id 后按新链重新拉取会话详情（本地重建沿链消息列表）。
   */
  switchBranch: (leafMessageId: number) => Promise<void>
  /** P3-C1：继续生成被中断的 AI 回复（用 continue 指令续写） */
  continueGeneration: (messageId: string) => void
  /** 更新计划步骤状态 */
  updatePlanStep: (id: string, status: PlanItem['status']) => void
  /** 工具调用：批量设置/更新计划待办（对标 Trae TodoWrite 工具） */
  setPlanTodos: (todos: { id: string; text: string; status?: PlanItem['status'] }[]) => void

  /** 终止运行中的命令 */
  killCommand: (processId: number) => Promise<void>

  /** 对话历史管理 */
  loadConversations: () => Promise<void>
  loadConversation: (id: number) => Promise<void>
  /**
   * P0-3 尾部优先加载：向上滚动补拉更早历史（before_id 游标分页）。
   * 游标状态 olderMessagesCursor 为 null 时无更早消息（入口隐藏）。
   */
  loadOlderMessages: () => Promise<void>
  /** 仅拉取某会话消息列表做预览（2026-10 UI 项 1 弹窗右栏）：不切换当前会话、
   *  不写入 store 状态——纯读操作，只取用户消息，供对话历史弹窗展示定位列表 */
  fetchConversationPreview: (id: number) => Promise<Array<{ id: string; role: 'user'; content: string }>>
  newConversation: () => void
  deleteConversation: (id: number) => Promise<void>
  /** 重命名对话（乐观更新本地 + PATCH 后端标题） */
  renameConversation: (id: number, title: string) => Promise<void>
}

function genId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

// P1-4 消息树（2026-11-01）：truncateServerMessages 与 parseServerMsgId 已删除——
// regenerate/edit 改走分支锚点重发（parent_message_id），旧分支保留可切回，
// 不再物理截断；local 消息 id 的 server- 前缀解析已内联至使用处（loadConversation
// 等直接 replace('server-', '')）。

// P2-1（2026-11-01）：contextGuard 集中态迁移至 useContextGuardStore（zustand，
// 字段与初始值逐位不变）；contextGuard 为代理旧用法的稳定对象句柄——属性读写
// 实时转发 store state/set，useAIStore 内既有读写代码零改动（行为零变更）。
// 消费方（useContextGuardStore.ts）与字段语义详见该文件注释。
import { contextGuard } from './useContextGuardStore'

/** 文件树噪音目录（不进树/不进清单）
 * 提为模块级常量：避免每次 buildContext 重建 Set */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'target', '.cache', '__pycache__', '.venv', 'venv', '.electron-data'])

/** P0-1（2026-11-01）：buildContext 拆分为稳定/易变两部分——
 *  buildStableContext()：跨轮不变内容（项目名/根路径/技术栈/AGENTS.md/文件树/
 *    首轮文件清单），缓存固化在第二条 system，构成 prompt cache 稳定前缀
 *  buildVolatileContext()：每轮变化内容（日期/活动文件/已读清单/引用符号/
 *    画板索引/资产注册表），组装进消息流尾部（最后一条 user 消息前置块），
 *    不再作为 system——旧方案每轮变化的第二条 system 会打断缓存前缀，
 *    整段历史每轮全价重发（P0-1 的根因修复） */

/** 构建稳定项目上下文（缓存：key = projectName + 树引用，失效自动重建） */
async function buildStableContext(): Promise<string> {
  const app = useAppStore.getState()
  const treeRef = (app.tree?.children ?? null) as FileNode[] | null
  const cacheKey = `${app.projectName ?? ''}|${app.project?.rootPath ?? ''}|${treeRef === null ? 'none' : 'tree'}`
  // 树内容变更会换引用 → key 不变但内容变：引用也纳入失效判断
  if (
    contextGuard.cachedStableContext &&
    contextGuard.cachedStableContext.key === cacheKey &&
    contextGuard.cachedStableTreeRef === treeRef
  ) {
    return contextGuard.cachedStableContext.content
  }

  const parts: string[] = []
  if (app.projectName) {
    parts.push(`# 项目上下文\n项目名称: ${app.projectName}\n`)
  }

  // 对标 Trae：注入项目根绝对路径，AI 一看就知道完整路径
  // 工具调用约定：path 用相对项目根的路径（不含项目名前缀）
  if (app.project?.rootPath) {
    parts.push(`## 工作区根\n${app.project.rootPath}\n（工具调用 path 参数使用相对项目根的路径，如 "src/index.ts"，不含项目名前缀）\n`)
  }

  // 注入技术栈信息（使用缓存避免重复读取 package.json）
  if (app.project) {
    if (contextGuard.cachedPkgContext && contextGuard.cachedPkgContext.projectName !== app.projectName) {
      contextGuard.cachedPkgContext = null
    }
    if (contextGuard.cachedPkgContext) {
      if (contextGuard.cachedPkgContext.context) {
        parts.push(contextGuard.cachedPkgContext.context)
      }
    } else {
      contextGuard.cachedPkgContext = { projectName: app.projectName ?? '', context: '', hasPkgJson: true }
      try {
        const pkgRaw = await app.readFile('package.json')
        const pkg = JSON.parse(pkgRaw)
        const deps = Object.keys(pkg.dependencies ?? {})
        const devDeps = Object.keys(pkg.devDependencies ?? {})
        const scripts = pkg.scripts ?? {}

        const pm = app.project.rootPath
          ? await detectPackageManager(app.project.rootPath)
          : 'npm'

        const techStack: string[] = []
        if (deps.includes('react')) techStack.push('React')
        if (deps.includes('vue')) techStack.push('Vue')
        if (deps.includes('next')) techStack.push('Next.js')
        if (deps.includes('vite')) techStack.push('Vite')
        if (devDeps.includes('typescript')) techStack.push('TypeScript')
        if (deps.includes('tailwindcss') || devDeps.includes('tailwindcss')) techStack.push('Tailwind CSS')
        if (deps.includes('express')) techStack.push('Express')
        if (deps.includes('fastapi')) techStack.push('FastAPI')

        const ctxParts: string[] = []
        ctxParts.push(`## 技术栈\n- 语言/框架: ${techStack.length > 0 ? techStack.join(', ') : '未知'}\n- 包管理器: ${pm}\n`)
        const entry = pkg.main ?? (devDeps.includes('vite') ? 'src/main.tsx' : 'index.js')
        ctxParts.push(`- 入口文件: ${entry}\n`)

        const scriptList = Object.entries(scripts)
          .slice(0, 10)
          .map(([k, v]) => `  - ${pm} run ${k}: ${String(v).slice(0, 80)}`)
          .join('\n')
        if (scriptList) {
          ctxParts.push(`## 可用脚本\n\`\`\`\n${scriptList}\n\`\`\`\n`)
        }
        contextGuard.cachedPkgContext.context = ctxParts.join('\n')
      } catch {
        contextGuard.cachedPkgContext.hasPkgJson = false
      }
    }
  }

  // P12 项目记忆（2026-10，对标 Claude Code CLAUDE.md / Cursor .cursorrules）：
  // 项目根 AGENTS.md 是用户为项目沉淀的协作规范（架构约定/代码风格/命令偏好），
  // 每轮全文注入动态上下文——AI 生成的代码/命令自动遵守项目约定，无需每轮重复交代。
  // 缓存策略与 cachedPkgContext 同构：项目切换失效；AGENTS.md 不存在 → exists=false 零 I/O。
  if (contextGuard.cachedAgentsMd && contextGuard.cachedAgentsMd.projectName !== app.projectName) {
    contextGuard.cachedAgentsMd = null
  }
  if (app.project && !contextGuard.cachedAgentsMd) {
    contextGuard.cachedAgentsMd = { projectName: app.projectName ?? '', content: '' }
    try {
      const mdRaw = await app.readFile('AGENTS.md')
      const trimmed = mdRaw.trim()
      if (trimmed) contextGuard.cachedAgentsMd.content = trimmed
    } catch {
      /* 不存在或读取失败 → 保持空缓存，后续 send 零 I/O */
    }
  }
  if (contextGuard.cachedAgentsMd?.content) {
    parts.push(`# 项目记忆（AGENTS.md——用户为本项目沉淀的协作规范，生成代码/命令必须遵守）\n${contextGuard.cachedAgentsMd.content}\n`)
  }

  // 文件树结构 + 文件清单（缓存：app.tree.children 引用不变时复用，Bug 8 优化）
  // 对标 Trae：跳过根节点（项目名），直接序列化子项，避免 AI 把项目名当作路径前缀。
  // 噪音目录（node_modules/.git/构建产物）不进树：曾因 node_modules 走满 3 层深度
  // 吃掉树的宽度预算（每层 50 项），真实源码被挤出树外 → AI 拿不到路径只能盲猜
  const treeChildren = app.tree?.children ?? null
  if (treeChildren !== contextGuard.cachedTreeChildrenRef) {
    contextGuard.cachedTreeChildrenRef = treeChildren
    const visibleTop = treeChildren?.filter(c => !(c.kind === 'dir' && SKIP_DIRS.has(c.name))) ?? []
    if (visibleTop.length > 0) {
      const treeStr = visibleTop.slice(0, 50).map(c => serializeTree(c, 0)).join('\n')
      contextGuard.cachedTreePart = `## 项目文件结构（顶层，相对项目根）\n\`\`\`\n${treeStr}\n\`\`\`\n`
    } else {
      contextGuard.cachedTreePart = ''
    }

    // 扁平文件清单索引（read_file 路径反查表，从源头消灭路径盲猜）：
    // 树有深度（3 层）与宽度（每层 50 项）截断，深层/宽目录文件不可见；
    // 用户消息常只给裸文件名，AI 无法从树反查完整路径时会盲猜根路径连续失败。
    // 清单按路径扁平列出全部源码文件，AI 按文件名肉眼定位后直接用完整相对路径调 read_file。
    const MAX_FILE_LIST = 300
    const fileList: string[] = []
    const walkFiles = (nodes: FileNode[] | undefined): void => {
      if (!nodes || fileList.length >= MAX_FILE_LIST) return
      for (const n of nodes) {
        if (fileList.length >= MAX_FILE_LIST) break
        if (n.kind === 'dir') {
          if (!SKIP_DIRS.has(n.name)) walkFiles(n.children)
        } else if (n.path) {
          fileList.push(n.path)
        }
      }
    }
    walkFiles(visibleTop)
    if (fileList.length > 0) {
      const truncatedNote = fileList.length >= MAX_FILE_LIST ? `\n...（文件较多已截断，未列出的用 search_files 按文件名搜索）` : ''
      contextGuard.cachedFileListPart = `## 文件清单（相对路径索引。用户消息提到文件名时，先在此反查完整路径再 read_file，禁止盲猜路径）\n${fileList.join('\n')}${truncatedNote}\n`
      // P1-2 精简清单（非首轮用）：按顶层目录分组计数，~100 token
      // 首轮已给全量清单供定位；后续轮次只需目录概要，定位具体文件改用 search_files
      const dirCounts = new Map<string, number>()
      for (const p of fileList) {
        const sep = p.indexOf('/')
        const top = sep > 0 ? p.slice(0, sep) : '(根目录)'
        dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1)
      }
      const condensedLine = [...dirCounts.entries()].map(([d, n]) => `${d}/ (${n})`).join(' | ')
      contextGuard.cachedFileListCondensed = `## 文件清单（精简概要；首轮已提供完整路径索引，定位具体文件用 search_files）\n${condensedLine}\n`
    } else {
      contextGuard.cachedFileListPart = ''
      contextGuard.cachedFileListCondensed = ''
    }
  }
  if (contextGuard.cachedTreePart) parts.push(contextGuard.cachedTreePart)
  // P0-1：文件清单（全量路径索引）属稳定内容——固化进缓存前缀（首轮/后续同版）。
  // 旧"首轮全量/后续精简"的动态切换会破坏第二条 system 的跨轮一致性（缓存失效根因），
  // 全量清单 ~2.5K token 命中缓存后计费 ≈0.25K 等价，稳定性的价值远大于名义 token。
  if (contextGuard.cachedFileListPart) parts.push(contextGuard.cachedFileListPart)

  const content = parts.join('\n')
  contextGuard.cachedStableContext = { key: cacheKey, content }
  contextGuard.cachedStableTreeRef = treeRef
  return content
}

/** 构建易变上下文（每轮重建；组装进消息流尾部，不作为 system）。
 *  P3（2026-11-02，PRD §11.1）结构化返回：content 与 blocks 同源生成——
 *  blocks 是注入清单面板（ContextPanel）的数据源，content 与旧返回值逐字节一致。 */
async function buildVolatileContext(references?: string[], iteration: number = 0): Promise<VolatileContextResult> {
  const app = useAppStore.getState()
  const parts: string[] = []
  const blocks: ContextBlock[] = []
  // P3 会话级排除集（面板"移除×"）：命中 removableKey 的块不进 content，
  // 但元数据照登（面板需显示"已移除"状态与恢复入口）
  const excluded = useAIStore.getState().excludedContextKeys
  /** P3 块记录器：push 文本的同时登记块元数据（token 面板数据源） */
  const push = (block: Omit<ContextBlock, 'estTokens' | 'content'>, text: string): void => {
    if (block.removableKey !== null && excluded.includes(block.removableKey)) {
      blocks.push({ ...block, estTokens: 0, content: '' })
      return
    }
    parts.push(text)
    blocks.push({ ...block, estTokens: estimateTokens(text), content: text })
  }
  // 环境事实（P5，2026-10-31）：注入当前日期——竞品标配；"最新/今天"类问题
  // 判断与 web_search 时效过滤都依赖它。P0-1 移入易变尾部（日期每日变化，不能进稳定前缀）。
  const now = new Date()
  const week = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()]
  const pad = (n: number) => String(n).padStart(2, '0')
  push({ kind: 'env', name: '环境事实', itemCount: 1, removableKey: null, pinnablePath: null },
    `# 环境事实\n今天是 ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}（星期${week}），时区 Asia/Shanghai\n`)

  // 对标 Trae：活动文件只注入相对路径，不注入绝对路径
  // 旧方案注入绝对路径（root + '/' + activeTab），AI 易复制绝对路径作为 read_file 参数 → E_PATHS_FORMAT
  // Trae 原则：上下文只展示相对路径形式的文件信息，切断 AI 复制绝对路径的源头
  if (app.activeTab) {
    push({ kind: 'env', name: `活动文件 ${app.activeTab}`, itemCount: 1, removableKey: 'active-tab', pinnablePath: null },
      `## 当前活动文件\nPath: ${app.activeTab}\n（read_file 直接用此相对路径，如 "${app.activeTab}"）\n`)
  }

  // 用户显式引用的文件（拖入对话的文件）——对标 Trae # 引用机制（Pillar D）：
  // 用户显式拖入 = 强信号"要看这个文件内容"。首轮直接注入内容（token 上限内），
  // 省去 read_file 往返；后续轮次降级为符号概览（与已读文件一致，Pillar B），
  // AI 需要细节时按需 read_file（P1-1 缓存去重）。旧方案仅注入路径，AI 必须花一轮 read_file。
  const refs = references ?? []
  if (refs.length > 0) {
    const root = app.project?.rootPath ?? ''
    const absOf = (r: string) => root ? `${root.replace(/[/\\]+$/, '')}/${r.replace(/^[/\\]+/, '')}` : r
    // 解析行号：r 可能是纯路径（拖入文件）或 path:fromLine-toLine（选区 chip，对标 Trae #Selection）
    const parseRef = (r: string) => {
      const m = r.match(/^(.*):(\d+(?:-\d+)?)$/)
      return m ? { path: m[1], linePart: m[2] } : { path: r, linePart: null as string | null }
    }
    const refsKey = refs.join('\n')

    if (iteration === 0) {
      // 首轮：注入内容（per-file token cap + 总预算），同时提取符号缓存供后续轮次复用
      const MAX_PER_FILE_TOKENS = 1500
      const MAX_TOTAL_TOKENS = 6000
      let usedTokens = 0
      const refBlocks: string[] = []
      const cachedEntries: { path: string; linePart: string | null; abs: string; symbols: string; lineCount: number; failed: boolean }[] = []

      for (const r of refs) {
        const { path, linePart } = parseRef(r)
        const abs = absOf(path)
        let content = ''
        let failed = false
        try {
          content = await app.readFile(path)
        } catch {
          failed = true
        }

        if (failed || !content) {
          cachedEntries.push({ path, linePart, abs, symbols: '', lineCount: 0, failed: true })
          refBlocks.push(`### ${r}\nPath: ${abs}\n(${failed ? '读取失败' : '空文件或不存在'}，用 read_file 重试)`)
          continue
        }

        // 增量建索引（副作用：search_codebase 可零 I/O 命中此文件）
        indexFile(path, content)

        const lines = content.split(/\r?\n/)
        const symbols = extractFileSymbols(content, path)
        cachedEntries.push({ path, linePart, abs, symbols, lineCount: lines.length, failed: false })

        // 选区引用（path:fromLine-toLine）：首轮只注入用户选中的行段，而非全文（对标 Trae #Selection）
        if (linePart) {
          const [fStr, tStr] = linePart.split('-')
          const fromLine = parseInt(fStr, 10)
          const toLine = tStr ? parseInt(tStr, 10) : fromLine
          const seg = lines.slice(fromLine - 1, toLine).join('\n')
          const segTokens = estimateTokens(seg)
          const budgetLeft = MAX_TOTAL_TOKENS - usedTokens
          if (segTokens <= budgetLeft) {
            usedTokens += segTokens
            refBlocks.push(`### ${r}\nPath: ${abs}\n用户选区（第 ${fromLine}-${toLine} 行，共 ${toLine - fromLine + 1} 行；如需上下文用 read_file "${path}" offset=${fromLine} limit=${toLine - fromLine + 1} 续读）\n\`\`\`\n${seg}\n\`\`\``)
          } else {
            usedTokens += estimateTokens(symbols)
            refBlocks.push(`### ${r}\nPath: ${abs}\n选区过大（${toLine - fromLine + 1} 行），仅注入符号概览；用 read_file "${path}" offset=${fromLine} limit=${toLine - fromLine + 1} 读取选区\n\n**符号概览:**\n${symbols}`)
          }
          continue
        }

        const tokens = estimateTokens(content)
        const budgetLeft = MAX_TOTAL_TOKENS - usedTokens
        const fileCap = Math.min(MAX_PER_FILE_TOKENS, budgetLeft)

        if (tokens <= fileCap) {
          usedTokens += tokens
          refBlocks.push(`### ${r}\nPath: ${abs}\n\`\`\`\n${content}\n\`\`\``)
        } else {
          // 超 cap：符号概览 + 头部摘录（~60 行）
          const HEAD_LINES = 60
          const headContent = lines.slice(0, HEAD_LINES).join('\n')
          const headTokens = estimateTokens(headContent)
          if (headTokens <= fileCap) {
            usedTokens += headTokens
            refBlocks.push(`### ${r}\nPath: ${abs}\n${lines.length} 行（超 ${MAX_PER_FILE_TOKENS} token 上限，注入符号概览 + 前 ${HEAD_LINES} 行；完整内容用 read_file + offset/limit 续读）\n\n**符号概览:**\n${symbols}\n\n**前 ${HEAD_LINES} 行:**\n\`\`\`\n${headContent}\n\`\`\``)
          } else {
            usedTokens += estimateTokens(symbols)
            refBlocks.push(`### ${r}\nPath: ${abs}\n${lines.length} 行（文件较大，仅注入符号概览；用 read_file + offset/limit 按需读取）\n\n**符号概览:**\n${symbols}`)
          }
        }
      }

      contextGuard.cachedRefSymbols = { refsKey, entries: cachedEntries }
      push({ kind: 'refs', name: `用户引用文件 ×${refBlocks.length}`, itemCount: refBlocks.length, removableKey: 'refs', pinnablePath: refs[0] ?? null },
        `## 用户引用文件（已注入内容，无需重复 read_file 除非需要更多细节）\n${refBlocks.join('\n\n')}\n`)
    } else {
      // 后续轮次：符号概览 + 路径（与已读文件一致，省 token）；首轮已注入完整内容
      // 缓存失效条件：refs 集合变化，或任一引用文件被 AI 编辑过（conversationContext 标记 modified）
      const ctxFilesMap = useAIStore.getState().conversationContext.files
      const anyRefModified = refs.some((r) => ctxFilesMap[r]?.modified)
      if (anyRefModified || contextGuard.cachedRefSymbols?.refsKey !== refsKey) {
        contextGuard.cachedRefSymbols = null
      }

      let entries = contextGuard.cachedRefSymbols?.entries ?? null
      if (!entries) {
        // 缓存未命中（安全网：首轮被跳过或刚失效）：按需读取并缓存
        entries = []
        for (const r of refs) {
          const { path, linePart } = parseRef(r)
          const abs = absOf(path)
          try {
            const content = await app.readFile(path)
            indexFile(path, content)
            entries.push({ path, linePart, abs, symbols: extractFileSymbols(content, path), lineCount: content.split(/\r?\n/).length, failed: false })
          } catch {
            entries.push({ path, linePart, abs, symbols: '', lineCount: 0, failed: true })
          }
        }
        contextGuard.cachedRefSymbols = { refsKey, entries }
      }

      const refLines = entries.map((e) => {
        if (e.failed) return `- ${e.abs}${e.linePart ? `:${e.linePart}` : ''}（读取失败，用 read_file 重试）`
        const display = e.linePart ? `${e.path}:${e.linePart}` : e.path
        if (e.symbols) return `### ${display}\nPath: ${e.abs} (${e.lineCount} 行${e.linePart ? `，用户选区 ${e.linePart}` : ''})\n${e.symbols}`
        return `- ${e.abs} (${e.lineCount} 行，无可识别符号)`
      })
      push({ kind: 'refs', name: `用户引用文件（符号）×${entries.length}`, itemCount: entries.length, removableKey: 'refs', pinnablePath: refs[0] ?? null },
        `## 用户引用文件（首轮已注入符号概览；如需实现细节用 read_file 读取，命中缓存不耗 I/O）\n${refLines.join('\n\n')}\n`)
    }
  }

  // 对标 Trae：已读文件上下文——首轮注入符号概览，后续轮次只保留文件清单
  // Trae 4 层架构：符号信息通过检索层（search_codebase 查 codeIndex）按需获取，
  // 而非每轮通过注入层重发。Pillar A 的 codeIndex 已就位，符号概览的职责可移交检索层。
  // 效果：每轮省 3000-5000 token（10 文件时），18 轮省 ~54000-90000 token。
  const ai = useAIStore.getState()
  const ctxFiles = ai.conversationContext.files
  // P1-5（20261102 二阶 PRD）：已读清单上限 20 条（按最近读取排序截断）——
  // 长会话 30+ 文件时清单每行 30-80 token 全价重发，超出部分对近期决策无增量
  // （被截断的文件需要时按路径 read_file 即回）。上限内维持原序（最近读取优先）。
  const MAX_READ_LIST = 20
  const ctxPathsAll = Object.keys(ctxFiles).sort((a, b) => (ctxFiles[b].readAt ?? '').localeCompare(ctxFiles[a].readAt ?? ''))
  const ctxPaths = ctxPathsAll.slice(0, MAX_READ_LIST)
  if (ctxPaths.length > 0) {
    const lines = ctxPaths.map(p => {
      const f = ctxFiles[p]
      const lineCount = f.cachedLines ?? f.content.split(/\r?\n/).length
      let status: string
      if (f.modified) status = '已修改，需重新读取最新内容'
      else if (f.stale) status = '旧任务文件（内容未注入）'
      else if (f.partial) {
        // 方案 D：分段读场景下"前 N 行"是谎言（可能读的是后半段）——基于 segments 如实描述
        const segs = f.segments
        const total = f.totalLines ?? lineCount
        status = segs && segs.length > 0
          ? `已读行段: ${segs.map(sg => `${sg.start + 1}-${sg.end}`).join(', ')} / 共 ${total} 行；已读行段重读命中缓存不耗 I/O，未读行段用 read_file offset/limit 续读`
          : `已部分读取（前 ${lineCount} 行 / 共 ${total} 行），需更多内容用 offset 续读`
      }
      else status = iteration === 0 ? '符号概览见下方；完整内容已存于上下文缓存（read_file 重读命中缓存，不耗 I/O）' : '完整内容已存于上下文缓存（read_file 重读命中缓存，不耗 I/O）；结构信息用 search_codebase 查询'
      return `- ${p} (${lineCount}行, ${status})`
    })
    push({ kind: 'read-files', name: `已读文件清单 ×${ctxPaths.length}`, itemCount: ctxPaths.length, removableKey: 'read-files', pinnablePath: ctxPaths[0] ?? null },
      `## 已读取文件清单（无需重复读取，除非标记"已修改"）\n${lines.join('\n')}\n`)

    // 符号概览：仅首轮注入（帮 AI 规划），后续轮次交给检索层（search_codebase 查 codeIndex）
    // 方案 D：partial 文件解除排除——符号已基于已读行段并集提取（见 updateFileInContext），
    // 注入并注明来源，AI 可据此规划未读行段的续读；不再因"部分读取"整体隐藏符号
    if (iteration === 0) {
      const symbolParts = ctxPaths
        .filter(p => !ctxFiles[p].modified && !ctxFiles[p].stale && ctxFiles[p].cachedSymbols)
        .sort((a, b) => (ctxFiles[b].readAt ?? '').localeCompare(ctxFiles[a].readAt ?? ''))
        .map(p => `### ${p}${ctxFiles[p].partial ? '（符号基于已读行段）' : ''}\n${ctxFiles[p].cachedSymbols}`)
      if (symbolParts.length > 0) {
        push({ kind: 'symbols', name: `已读文件符号概览 ×${symbolParts.length}`, itemCount: symbolParts.length, removableKey: 'symbols', pinnablePath: null },
          `## 已读文件符号概览（结构索引；需实现细节用 read_file 读取，命中缓存不耗 I/O）\n${symbolParts.join('\n\n')}\n`)
      }
    }
  }

  // 画板节点已读索引（画板域的 conversationContext 等价物，2026-09）：详情查询结果
  // 在 messages 里超预算压缩时会被截断，此处常驻注入"哪些节点已查过、prompt 规模"——
  // AI 失忆时看得到"节点X已查（2100字）"而不是彻底空白的记忆，避免为确认
  // 已知信息重拍快照（每次全量重发 40K+）。未查过的节点才是合法查询对象。
  const aiStore = useAIStore.getState()
  const readIdx = aiStore.canvasNodeReadIndex
  const readNodeIds = Object.keys(readIdx)
  if (readNodeIds.length > 0) {
    const readLines = readNodeIds.map(id => {
      const e = readIdx[id]
      return `- ${id}「${e.title}」（prompt ${e.promptChars} 字，详情已查过——重查无新信息，仅当 prompt 被改写后才需再查）`
    })
    push({ kind: 'canvas-read', name: `画板已查节点 ×${readNodeIds.length}`, itemCount: readNodeIds.length, removableKey: 'canvas-read', pinnablePath: null },
      `## 画板节点已查索引（include_details 已查过详情的节点；不要为确认已知信息重拍快照）\n${readLines.join('\n')}\n`)
  }

  // P1-A 资产注册表（2026-09，GCM/CoAgent 移植）：画板域的 repo map 等价物。
  // 背景：几十资产×几十镜头的长片场景，快照全量读是 token 灾难（150 万事故中
  // 6 次快照排查 ~15 万）；前沿做法是"结构常驻目录层 + 内容按需切片"。
  // 派生视图零新状态——从 canvasBridge 现算（buildContext 每轮调用一次，纯读），
  // 每资产/镜头一行：id | 类型 | 标题 | 状态 +（镜头）时长/序号/分组 + 参考边计数。
  // AI 规划"给镜头3-7连扫地机"查表拿 id 即可，不需要知道任何 prompt 内容；
  // 只有需要改写内容时才走 include_details 切片。
  try {
    // 延迟 import 防环（canvasBridge → handlers → useAIStore）
    const { canvasBridge: cb } = await import('@/lib/canvasBridge')
    if (cb.isReady()) {
      const snap = cb.getSnapshot()
      if (snap && snap.node_count > 0) {
        // 边计数：按 target 聚合参考边（character/style/scene/prop/reference）——
        // "这个镜头挂了几个参考"是连线规划的常见问题
        const refEdgeCount = new Map<string, number>()
        const contEdgeUp = new Map<string, string>()
        for (const e of snap.edges) {
          const et = e.edgeType ?? 'context'
          if (et === 'character' || et === 'style' || et === 'scene' || et === 'prop' || et === 'reference') {
            refEdgeCount.set(e.target, (refEdgeCount.get(e.target) ?? 0) + 1)
          } else if (et === 'continuity') {
            contEdgeUp.set(e.target, e.source)
          }
        }
        const lines: string[] = []
        for (const n of snap.nodes) {
          const d = n.data as Record<string, unknown>
          const st = String(n.status ?? 'idle')
          const base = `- ${n.id} [${n.type}]「${n.title}」${st !== 'idle' ? ` ${st}` : ''}`
          if (n.type === 'video') {
            const dur = d?.duration ?? '?'
            const idx = d?.shotIndex ?? ''
            const grp = typeof d?.shotGroup === 'string' && d.shotGroup ? `/${d.shotGroup}` : ''
            const refs = refEdgeCount.get(n.id)
            const up = contEdgeUp.get(n.id)
            lines.push(`${base} 时长${dur}s${idx !== '' ? ` 第${idx}镜` : ''}${grp}${refs ? ` ${refs}参考` : ' 无参考'}${up ? ` 首帧←${up.slice(0, 10)}` : ''}`)
          } else if (n.type === 'image') {
            const refs = refEdgeCount.get(n.id)
            lines.push(`${base}${refs ? `（被 ${refs} 节点参考）` : '（未被引用）'}`)
          } else if (n.type === 'stitch') {
            lines.push(`${base}（成片）`)
          } else {
            lines.push(base)
          }
        }
        if (lines.length > 0) {
          const cull = snap.node_count > 60 ? `\n（共 ${snap.node_count} 节点，列表超 60 已截断——未列出的用 canvas_get_snapshot 查）` : ''
          push({ kind: 'canvas-registry', name: `画板资产注册表 ×${Math.min(snap.node_count, 60)}`, itemCount: Math.min(snap.node_count, 60), removableKey: 'canvas-registry', pinnablePath: null },
            `## 画板资产注册表（结构目录，常驻；规划连线/找节点查此表用 id，**内容改写才需 canvas_get_snapshot include_details**）\n${lines.slice(0, 60).join('\n')}${cull}\n`)
        }
      }
    }
  } catch { /* canvas 未就绪时静默跳过 */ }

  return { content: parts.join('\n'), blocks }
}

/** 检测项目使用的包管理器 */
async function detectPackageManager(rootPath: string): Promise<string> {
  try {
    const desktopAPI = (window as Window & {
      desktopAPI?: { exists: (root: string, rel: string) => Promise<boolean> }
    }).desktopAPI
    if (desktopAPI) {
      if (await desktopAPI.exists(rootPath, 'pnpm-lock.yaml')) return 'pnpm'
      if (await desktopAPI.exists(rootPath, 'yarn.lock')) return 'yarn'
      if (await desktopAPI.exists(rootPath, 'bun.lockb')) return 'bun'
    }
  } catch {
    /* ignore */
  }
  return 'npm'
}

function serializeTree(node: { name: string; kind: string; children?: unknown[] }, depth: number, maxDepth: number = 3): string {
  const indent = '  '.repeat(depth)
  let line = `${indent}${node.name}${node.kind === 'dir' ? '/' : ''}`
  const children = (node as { children?: Array<{ name: string; kind: string; children?: unknown[] }> }).children

  // 超过最大深度时只显示目录名和子项数量
  if (depth >= maxDepth) {
    if (children && children.length > 0) {
      line += ` (${children.length} 项...)`
    }
    return line
  }

  if (children && children.length > 0) {
    const childStr = children
      .slice(0, 50)
      .map((c) => serializeTree(c, depth + 1, maxDepth))
      .join('\n')
    line += '\n' + childStr
    if (children.length > 50) line += `\n${'  '.repeat(depth + 1)}... 还有 ${children.length - 50} 项`
  }
  return line
}

/** 提取文件顶层符号概览（函数/类/接口/类型/导出常量）
 *  对标 Trae：在注入文件内容前先注入符号摘要，让 AI 快速了解文件结构，
 *  长文件可不必读全文即可决策。基于正则，轻量无 AST 依赖。
 *  返回格式：每行一个符号 "- kind name [line N]"，最多 40 个符号。 */
function extractFileSymbols(content: string, filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  const lines = content.split(/\r?\n/)
  const symbols: Array<{ kind: string; name: string; line: number }> = []
  const MAX_SYMBOLS = 40

  // TS/JS/TSX/JSX：提取 export function/class/const、function、class、interface、type
  const JS_PATTERNS: Array<{ kind: string; re: RegExp }> = [
    { kind: 'export function', re: /^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'export async function', re: /^export\s+(?:default\s+)?async\s+function\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'function', re: /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'export class', re: /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'class', re: /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'interface', re: /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
    { kind: 'type', re: /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/ },
    { kind: 'export const', re: /^export\s+const\s+([A-Za-z_$][\w$]*)/ },
  ]
  // Python：提取 def / async def / class
  const PY_PATTERNS: Array<{ kind: string; re: RegExp }> = [
    { kind: 'class', re: /^class\s+([A-Za-z_][\w]*)/ },
    { kind: 'async def', re: /^async\s+def\s+([A-Za-z_][\w]*)/ },
    { kind: 'def', re: /^def\s+([A-Za-z_][\w]*)/ },
  ]

  let patterns: Array<{ kind: string; re: RegExp }> = []
  let isPython = false
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) {
    patterns = JS_PATTERNS
  } else if (ext === 'py') {
    patterns = PY_PATTERNS
    isPython = true
  } else {
    return '' // 不支持的语言不提取
  }

  for (let i = 0; i < lines.length && symbols.length < MAX_SYMBOLS; i++) {
    const ln = lines[i].replace(/\t/g, '  ')
    // 只提取顶层/近顶层符号（缩进 <= 2 空格），避免方法/嵌套函数噪声
    const indentMatch = ln.match(/^( {0,2})\S/)
    if (!indentMatch) continue
    for (const { kind, re } of patterns) {
      const m = ln.match(re)
      if (m) {
        // P2 修复（2026-10，复盘-6）：Python 类附类体字段摘要（pydantic 模型字段 /
        // SQLAlchemy 列），AI 不读文件即知字段名——治"符号概览不够细逼 AI 重读文件"的根因。
        // 提取器与 lib/codeIndex.extractPyClassFields 同源逻辑（此处为注入层轻量副本，
        // 避免引入 store→lib 的循环依赖）
        let name = m[1]
        if (isPython && kind === 'class') {
          const fields: string[] = []
          const classIndent = (lines[i].match(/^ */) ?? [''])[0].length
          for (let j = i + 1; j < lines.length; j++) {
            const fln = lines[j]
            if (!fln.trim()) continue
            const fIndent = (fln.match(/^ */) ?? [''])[0].length
            if (fIndent <= classIndent) break
            if (/^\s*(async\s+)?def\s|^\s*class\s/.test(fln)) continue
            const fm = /^ {1,8}([a-z_][\w]*)\s*:\s*([^=#\n]+?)(?:\s*=\s*(?:Field\(|mapped_column\(|Column\(|[\w"'{}\[\]()., ]+))?$/.exec(fln)
            if (fm && fm[2] && !fm[1].startsWith('_')) {
              fields.push(`${fm[1]}: ${fm[2].trim().slice(0, 40)}`)
              if (fields.length >= 10) break
            }
          }
          if (fields.length > 0) name = `${name} {${fields.join(', ')}}`
        }
        symbols.push({ kind, name, line: i + 1 })
        break // 每行只匹配一个模式
      }
    }
  }

  if (symbols.length === 0) return ''
  return symbols.map((s) => `- ${s.kind} ${s.name} [line ${s.line}]`).join('\n')
}

// ============================================================
// MCP 工具 schema 拉取（带 30 秒缓存，避免每次 send 都请求）
// ============================================================

interface McpToolSchema {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

// MCP schema 缓存 TTL（缓存本体在 contextGuard.mcpSchemasCache / mcpCacheTs，P2-10）
const MCP_CACHE_TTL = 30_000

/** 拉取当前用户所有启用的 MCP 服务器工具 schema（带缓存）。失败时返回空数组，不阻塞对话。
 * 2026-10-30 本地直连改造：改走 Electron 主进程（mcpListTools），不再请求后端。 */
async function loadMcpToolSchemas(): Promise<McpToolSchema[]> {
  // 缓存命中
  if (contextGuard.mcpSchemasCache && Date.now() - contextGuard.mcpCacheTs < MCP_CACHE_TTL) {
    return contextGuard.mcpSchemasCache
  }
  try {
    const schemas = (await loadLocalMcpSchemas()) as McpToolSchema[]
    contextGuard.mcpSchemasCache = schemas
    contextGuard.mcpCacheTs = Date.now()
    return schemas
  } catch (e) {
    console.warn('[MCP] 本地拉 tools 异常:', e)
    return []
  }
}

/** 手动刷新 MCP schema 缓存（Settings 中保存或连接后调用） */
export function refreshMcpSchemas() {
  contextGuard.mcpSchemasCache = null
  contextGuard.mcpCacheTs = 0
}

/** P1 修复（2026-09）：T-1 同步读取单个 MCP 工具 schema（function.parameters，JSON Schema 格式）。
 * 供 tools.ts validateToolArgs 做 MCP 工具本地参数校验（mcp__ 前缀此前直接跳过校验）。
 * 策略：缓存命中才返回（缓存由 send→callLLM 的 loadMcpToolSchemas 异步填充；过期缓存
 * 仍可用——设置变更时 refreshMcpSchemas 会清空）；未命中返回 undefined，调用方跳过
 * 校验不阻塞，由远端 MCP 服务器自校验兜底。 */
export function getMcpToolSchema(name: string): { required?: string[]; properties?: Record<string, unknown> } | undefined {
  if (!contextGuard.mcpSchemasCache) return undefined
  const found = contextGuard.mcpSchemasCache.find((s) => s.function.name === name)
  return found?.function.parameters as { required?: string[]; properties?: Record<string, unknown> } | undefined
}

/** P2 修复（2026-09，T-2）：同步读取全部 MCP 工具 schema（含过期缓存）。
 * 供 getToolCatalog 派生 MCP 目录分组上报后端（admin 工具管理页此前看不到 MCP 工具）。
 * 缓存未命中返回空数组——目录上报是 fire-and-forget，无缓存时静默缺组不影响主流程 */
export function getMcpSchemasSnapshot(): McpToolSchema[] {
  return contextGuard.mcpSchemasCache ?? []
}

// ============ P1 分层提示词（2026-09，PRD P-1/P-3）：L2/L3 触发状态 ============
// 触发状态（layeredTriggerText / videoNodeTouched）已收敛至 contextGuard（P2-10）

/** P1 分层提示词：本批工具调用是否涉及创建/更新 video 画布节点 */
function tc0_canvasAddVideo(toolCalls: Array<{ tool: string; args: Record<string, unknown> }>): boolean {
  return toolCalls.some((tc) => {
    if (tc.tool === 'canvas_add_node' || tc.tool === 'canvas_add_nodes') {
      // 单节点：args.type / args.node_type；批量：args.nodes[].type
      const single = tc.args.type ?? tc.args.node_type
      if (typeof single === 'string' && single === 'video') return true
      const nodes = tc.args.nodes
      if (Array.isArray(nodes)) {
        return nodes.some((n) => {
          if (n && typeof n === 'object') {
            const t = (n as Record<string, unknown>).type
            if (typeof t === 'string' && t === 'video') return true
          }
          return false
        })
      }
      return false
    }
    if (tc.tool === 'canvas_update_node') {
      // 更新已有节点为 video 类型（罕见但可能）
      const t = tc.args.type ?? tc.args.node_type
      if (typeof t === 'string' && t === 'video') return true
      // P2-A（2026-09）：带 rewrite_prompt/append_prompt 的更新 = AI 正在写/改长
      // prompt（改写镜头脚本场景的触发盲区——任务文本不含触发词、也没建新 video
      // 节点，L3 不注入则 AI 没有六段/模板知识就开写）。下游 updateNode 的
      // node_id 是否 video 无法在此判定（工具层信息），增益性提示词宁可误注入
      return typeof tc.args.rewrite_prompt === 'string' || typeof tc.args.append_prompt === 'string'
    }
    // 批量改写通道（P1-C）同上：带 prompt 写入的批次视为 L3 信号
    if (tc.tool === 'canvas_batch_update') {
      const ups = tc.args.updates
      return Array.isArray(ups) && ups.some((u) => {
        if (u && typeof u === 'object') {
          const r = u as Record<string, unknown>
          return typeof r.rewrite_prompt === 'string' || typeof r.append_prompt === 'string'
        }
        return false
      })
    }
    // 导演式结构相关的分镜工具也视为 L3 信号
    return tc.tool === 'canvas_script_to_storyboard'
  })
}

/**
 * P1 状态持久化：刷新后从 sessionStorage 恢复对话列表与计划
 * - 仅持久化 modeSessions（字段名历史遗留，实为「唯一画板会话的消息快照」）、
 *   currentConversationId、currentPlan 到 sessionStorage
 * - 不持久化顶层 messages（避免 sessionStorage 过大）；刷新后通过 loadConversation(currentConversationId) 从后端补全
 * - 不持久化 isStreaming / abortController / runningCommands 等运行时状态（刷新即重置为初值）
 */
export const useAIStore = create<AIState>()(
  persist((set, get) => ({
  messages: [],
  isStreaming: false,
  chatMode: 'normal',
  /** AI 自建文件登记表初始为空（会话级，clearMessages 清零） */
  aiCreatedFiles: {},
  /** 命令审批模式：默认 manual（手动审批），可选 auto（自动放行 modify）/full（全部自动放行） */
  approvalMode: 'manual' as ApprovalMode,
  currentPlan: [],
  pendingUserChoice: null,
  /** 待注入输入框的预定义 Prompt（场景入口点击触发，运行时状态，不持久化） */
  pendingPromptInjection: null,
  setPendingPromptInjection: (prompt: string | null) => set({ pendingPromptInjection: prompt }),
  /** 命令审批：初始无待审批命令（运行时状态，不持久化） */
  pendingCommandApproval: null,
  abortController: null,
  totalTokens: 0,
  runningCommands: [],
  conversations: [],

  // 多任务并行（对标 Trae SOLO 任务面板）：activeTaskId=null 即主会话，行为与旧版完全一致
  tasks: [],
  activeTaskId: null,
  streamingTasks: {},
  abortControllers: {},

  // 项目对话隔离（多项目并行 2026-10-30）：初始无任何项目槽
  projectSessions: {},
  switchProjectSession: (fromRoot, toRoot) => {
    if (fromRoot === toRoot) return
    const s = get()
    // 1) 归档旧项目对话（顶层是激活项目对话的真相源）
    const sessions = { ...s.projectSessions }
    if (fromRoot) {
      sessions[fromRoot] = {
        messages: s.messages,
        currentConversationId: s.currentConversationId,
        currentPlan: s.currentPlan,
        totalTokens: s.totalTokens,
        conversationContext: s.conversationContext,
        aiCreatedFiles: s.aiCreatedFiles,
        canvasNodeReadIndex: s.canvasNodeReadIndex,
        inputDraft: s.inputDraft,
      }
    }
    // 2) 拒绝未决审批/选择（全局瞬态，不跨项目保留——Promise 悬挂会 60s 超时自动拒）
    if (s.pendingCommandApproval) s.pendingCommandApproval.resolve(false)
    // 3) 恢复目标项目对话（无记录 = 全新会话）
    const target = sessions[toRoot]
    set({
      projectSessions: sessions,
      messages: target?.messages ?? [],
      currentConversationId: target?.currentConversationId ?? null,
      currentPlan: target?.currentPlan ?? [],
      totalTokens: target?.totalTokens ?? 0,
      conversationContext: target?.conversationContext ?? { files: {} },
      aiCreatedFiles: target?.aiCreatedFiles ?? {},
      canvasNodeReadIndex: target?.canvasNodeReadIndex ?? {},
      inputDraft: target?.inputDraft ?? '',
      pendingUserChoice: null,
      pendingCommandApproval: null,
    })
  },
  dropProjectSession: (rootPath) =>
    set((s) => {
      const { [rootPath]: _drop, ...rest } = s.projectSessions
      return { projectSessions: rest }
    }),
  contextCompacted: null,
  /** 输入草稿：MessageInput 的 text 同步到此，供 TaskSwitcher 切任务前确认 */
  inputDraft: '',
  currentConversationId: null,
  /** P0-3 尾部优先加载：更早历史补拉游标（null=无更早消息） */
  olderMessagesCursor: null as { convId: number; beforeId: number | null; hasMore: boolean } | null,
  /** 对话阶段状态机：初始 idle，send 时切到 planning/executing */
  phase: 'idle',
  /** P1-5 Agent：当前激活的 Agent ID（@Agent 触发，null 表示不使用 Agent） */
  activeAgentId: null as number | null,
  /** P1-5 Agent：当前激活的 Agent 名称（用于 UI 显示） */
  activeAgentName: null as string | null,

  /**
   * 已读文件上下文（对标 Trae context 字段）
   * 独立于 messages 流，避免被消息级老化压缩导致 AI 失忆重复读
   */
  conversationContext: { files: {} } as {
    files: Record<string, ContextFileEntry>
  },
  // ============ P3 上下文管理（2026-11-02，PRD §11）============
  /** 最近一轮块清单（注入面板数据源；每轮请求组装时刷新） */
  contextBlocks: [] as ContextBlock[],
  /** 会话级排除集（面板移除×写入） */
  excludedContextKeys: [] as string[],
  /** 消耗归因四分类（主循环 token 累计点分类写入） */
  usageBreakdown: EMPTY_USAGE_BREAKDOWN,
  /** 面板移除/恢复切换（removableKey 命中即下轮起跳过注入） */
  toggleContextBlock: (key: string) => set((s) => ({
    excludedContextKeys: s.excludedContextKeys.includes(key)
      ? s.excludedContextKeys.filter((k) => k !== key)
      : [...s.excludedContextKeys, key],
  })),
  /** 画板节点已读索引（会话级）：include_details 查过的节点登记，防消息老化失忆后连环重拍快照 */
  canvasNodeReadIndex: {},
  /** 登记已查详情的画板节点（覆盖式更新 readAt/promptChars；节点删除后旧条目无害残留，快照未命中即失效） */
  markCanvasNodesRead: (nodes) => set((s) => {
    if (nodes.length === 0) return {}
    const now = new Date().toISOString()
    const next = { ...s.canvasNodeReadIndex }
    for (const n of nodes) next[n.id] = { title: n.title, promptChars: n.promptChars, readAt: now }
    return { canvasNodeReadIndex: next }
  }),
  /** 更新已读文件到 context（read_file 成功后调用；重读自动复活 stale）。
   *  opts.partial：部分读取（截断/offset）也缓存——防大文件死亡螺旋（消息老化后完全失忆）。
   *  opts.range（方案 A）：行段读区间——增量合并进旧 segments（旧缓存 modified/stale 时作废），
   *  并集无缝覆盖 [0, totalLines) 时自动升级为完整缓存：治"前半读后半丢"的乒乓死循环。 */
  updateFileInContext: (path, content, opts) => set((s) => {
    // P12 联动：AGENTS.md 被保存（编辑器/工具写入）→ 项目记忆缓存失效，下一轮重读最新内容
    if (path === 'AGENTS.md' && contextGuard.cachedAgentsMd) contextGuard.cachedAgentsMd = null
    const writeEntry = (old: ContextFileEntry | undefined): ContextFileEntry => {
      const now = new Date().toISOString()
      const range = opts?.range
      if (range && range.end > range.start && range.totalLines > 0) {
        // 方案 A：行段读 → 区间合并。旧缓存被修改过/标 stale 时旧区间作废（内容已变）
        const prevSegs = old && !old.modified && !old.stale && old.segments ? old.segments : []
        const segs = mergeSegmentInto(prevSegs, { start: range.start, end: range.end, lines: content.split(/\r?\n/) })
        if (segmentsCoverAll(segs, range.totalLines)) {
          // 并集覆盖全文件 → 升级完整缓存（前后半都已读过 = 已拥有全文，无需再读）
          const full = segmentsToContent(segs)
          return { content: full, readAt: now, modified: false, stale: false, partial: false, cachedLines: range.totalLines, cachedTokens: estimateTokens(full), cachedSymbols: extractFileSymbols(full, path), segments: undefined, totalLines: range.totalLines }
        }
        // 部分覆盖：content 保留最近切片（兼容旧消费方），segments 为真相源；
        // 符号/token 基于已读并集计算（符号概览如实反映已读部分，不误导）
        const unionContent = segmentsToContent(segs)
        return { content, readAt: now, modified: false, stale: false, partial: true, cachedLines: opts?.cachedLines ?? range.end, cachedTokens: estimateTokens(unionContent), cachedSymbols: extractFileSymbols(unionContent, path), segments: segs, totalLines: range.totalLines }
      }
      // 全量写（create_file/edit_file/全量读）：直接完整缓存，旧区间作废
      return { content, readAt: now, modified: false, stale: false, partial: opts?.partial ?? false, cachedLines: opts?.cachedLines, cachedTokens: estimateTokens(content), cachedSymbols: extractFileSymbols(content, path), segments: undefined, totalLines: undefined }
    }
    // 多任务并行：后台任务流式中读的文件 → 写入该任务自己的 context 槽，避免污染前台任务
    const bgTask = findBackgroundStreamingTask(s)
    if (bgTask) {
      return {
        tasks: s.tasks.map((t) => {
          if (t.id !== bgTask) return t
          const files = { ...t.conversationContext.files }
          files[path] = writeEntry(files[path])
          return { ...t, conversationContext: { files } }
        }),
      }
    }
    const files = { ...s.conversationContext.files }
    files[path] = writeEntry(files[path])
    return { conversationContext: { files } }
  }),
  /** 标记文件已修改（edit_file 成功后调用，AI 下次需要重读） */
  markFileModified: (path) => set((s) => {
    // P12 联动：AGENTS.md 被编辑 → 项目记忆缓存失效，下一轮 buildContext 重新读取
    if (path === 'AGENTS.md' && contextGuard.cachedAgentsMd) contextGuard.cachedAgentsMd = null
    // 多任务并行：后台任务流式中改的文件 → 标到该任务自己的 context 槽
    const bgTask = findBackgroundStreamingTask(s)
    if (bgTask) {
      return {
        tasks: s.tasks.map((t) => {
          if (t.id !== bgTask) return t
          const files = { ...t.conversationContext.files }
          if (files[path]) files[path] = { ...files[path], modified: true }
          return { ...t, conversationContext: { files } }
        }),
      }
    }
    const files = { ...s.conversationContext.files }
    if (files[path]) {
      files[path] = { ...files[path], modified: true }
    }
    return { conversationContext: { files } }
  }),
  /** 读取已缓存文件（read_file 执行前去重检查；多任务路由同 updateFileInContext）
   *  返回完整缓存条目或 undefined */
  getFileFromContext: (path) => {
    const s = get()
    const bgTask = findBackgroundStreamingTask(s)
    if (bgTask) {
      const t = s.tasks.find((x) => x.id === bgTask)
      return t?.conversationContext.files[path]
    }
    return s.conversationContext.files[path]
  },
  /** 删除文件时从 context 移除陈旧引用（delete_file 成功后调用） */
  removeFileFromContext: (path) => set((s) => {
    // 多任务并行：后台任务流式中删除的文件 → 从该任务自己的 context 槽移除
    const bgTask = findBackgroundStreamingTask(s)
    if (bgTask) {
      return {
        tasks: s.tasks.map((t) => {
          if (t.id !== bgTask) return t
          if (!t.conversationContext.files[path]) return t
          const files = { ...t.conversationContext.files }
          delete files[path]
          return { ...t, conversationContext: { files } }
        }),
      }
    }
    if (!s.conversationContext.files[path]) return s
    const files = { ...s.conversationContext.files }
    delete files[path]
    return { conversationContext: { files } }
  }),
  /** 清空 context（新对话/切换对话时调用） */
  resetContext: () => {
    contextGuard.cachedRefSymbols = null
    // 画板已读索引同步清零（会话级生命周期，与新会话的画板状态无关）
    // P3：块清单/排除集/归因随会话清零（面板展示与新会话对齐）
    set({ conversationContext: { files: {} }, canvasNodeReadIndex: {}, contextBlocks: [], excludedContextKeys: [], usageBreakdown: EMPTY_USAGE_BREAKDOWN })
  },
  /** 从后端恢复 context（loadConversations 时调用） */
  restoreContext: (ctx) => {
    // 对标 Trae 索引层：切换会话时清空检索索引，避免上一会话的索引条目污染新会话；
    // 新会话的文件会在 read_file/create_file/edit_file 时惰性重建索引
    resetIndex()
    contextGuard.cachedRefSymbols = null
    set({ conversationContext: ctx ?? { files: {} } })
  },
  /** 任务级隔离（对标 Trae 新任务上下文清理）：旧任务文件标 stale，全文不再注入只留清单；AI 重读时自动复活 */
  markAllFilesStale: () => set((s) => {
    const files: typeof s.conversationContext.files = {}
    for (const [p, f] of Object.entries(s.conversationContext.files)) {
      files[p] = { ...f, stale: true }
    }
    return { conversationContext: { files } }
  }),
  /** 同文件重复全量读计数自增（按 conversationId 隔离：会话切换自动重置，无需多处清理）
   *  复盘三修复：count ≥ 2 = 缺页信号 → 同步钉住进工作集（ageToolResults 对其跳过老化） */
  bumpFullReadCount: (path) => {
    const convId = get().currentConversationId
    const entry = contextGuard.fileFullReadCount[path]
    let count: number
    if (!entry || entry.convId !== convId) {
      contextGuard.fileFullReadCount[path] = { count: 1, convId }
      count = 1
    } else {
      entry.count += 1
      count = entry.count
    }
    if (count >= 2) {
      // 缺页钉住（LRU 淘汰最旧，上限 3；跨会话条目视为过期一并清出）
      const ws = contextGuard.pinnedWorkset.filter((e) => e.convId === convId)
      const idx = ws.findIndex((e) => e.path === path)
      if (idx >= 0) ws.splice(idx, 1)
      ws.push({ path, convId })
      contextGuard.pinnedWorkset = ws.slice(-3)
    }
    return count
  },
  /** 查询路径是否被钉住（工作集成员：老化跳过） */
  isPathPinned: (path) => {
    const convId = get().currentConversationId
    return contextGuard.pinnedWorkset.some((e) => e.convId === convId && e.path === path)
  },
  /** P3 面板钉住切换（注入清单 📌 按钮）：手动加入/移出工作集（LRU 上限 3，
   *  与 bumpFullReadCount 的缺页钉住同池——已钉住则取消钉住） */
  pinContextFile: (path) => {
    const convId = get().currentConversationId
    const ws = contextGuard.pinnedWorkset.filter((e) => e.convId === convId)
    const idx = ws.findIndex((e) => e.path === path)
    if (idx >= 0) ws.splice(idx, 1)
    else ws.push({ path, convId })
    contextGuard.pinnedWorkset = ws.slice(-3)
  },
  /** 查询同文件重复全量读计数（未读过或跨会话返回 0） */
  getFullReadCount: (path) => {
    const convId = get().currentConversationId
    const entry = contextGuard.fileFullReadCount[path]
    if (!entry || entry.convId !== convId) return 0
    return entry.count
  },
  /** 同路径 list_directory 重复调用计数自增（按 conversationId 隔离：会话切换自动重置） */
  bumpListDirCount: (path) => {
    const convId = get().currentConversationId
    const entry = contextGuard.listDirCount[path]
    if (!entry || entry.convId !== convId) {
      contextGuard.listDirCount[path] = { count: 1, convId }
      return 1
    }
    entry.count += 1
    return entry.count
  },
  /** 查询同路径 list_directory 重复调用计数（未调用过或跨会话返回 0） */
  getListDirCount: (path) => {
    const convId = get().currentConversationId
    const entry = contextGuard.listDirCount[path]
    if (!entry || entry.convId !== convId) return 0
    return entry.count
  },

  setChatMode: (mode) => set({ chatMode: mode }),
  /** 设置命令审批模式（manual=手动逐条审批 / auto=自动放行 modify / full=全部自动放行） */
  setApprovalMode: (v) => set({ approvalMode: v }),
  setPhase: (p) => set({ phase: p }),
  /** 设置待审批命令（tools.ts 的 requestCommandApproval 调用） */
  setPendingCommandApproval: (v) => set({ pendingCommandApproval: v }),
  /** 登记 AI 本会话创建的文件（create_* 工具成功后调用，delete_file 分级审批判定用） */
  markAiCreated: (path) => set((s) => ({ aiCreatedFiles: { ...s.aiCreatedFiles, [path]: true } })),
  clearMessages: () => {
    const s = get()
    if (s.pendingCommandApproval) s.pendingCommandApproval.resolve(false)
    set({ messages: [], currentPlan: [], pendingUserChoice: null, pendingCommandApproval: null, totalTokens: 0, currentConversationId: null, phase: 'idle', conversationContext: { files: {} }, aiCreatedFiles: {} })
  },
  setActiveAgent: (agentId, agentName) => set({ activeAgentId: agentId, activeAgentName: agentName }),

  // 历史说明：早期产品有 Work/Code/Design 三模式（swapSession 随切换换会话），
  // 收敛为画板唯一外壳后已删除。现在没有"模式"概念，只有 Agent；多任务隔离由
  // streamingTasks/tasks 槽位承担

  stop: () => {
    // 任务感知（多任务并行）：优先中止当前激活任务自己的流；主会话回退全局 ctrl
    const s = get()
    // 清理待审批命令：停止时立即拒绝未决审批，避免审批卡片残留 + ReAct 循环状态不一致
    // （否则 requestCommandApproval 的 Promise 会 pending 到 60s 超时，审批卡片残留，
    //  且用户此时点击批准/拒绝时 isStreaming 已 false，命令执行结果无法正确处理）
    if (s.pendingCommandApproval) {
      s.pendingCommandApproval.resolve(false)
    }
    const ctrl = (s.activeTaskId ? s.abortControllers[s.activeTaskId] : null) ?? s.abortController
    ctrl?.abort()
    // P2-5：AI 对话 stop 联动工作流取消——canvas_execute 触发的 SSE 执行流
    // 与对话流独立（fetch 不走 ctrl），停止对话时同步 abort 工作流，
    // 否则"停止"后 20 镜头仍在后台烧积分跑完
    try { useFlowGraphStore.getState().cancelExec() } catch { /* 画板未挂载时 store 亦存在，安全 */ }
    // 终止所有运行中的命令进程（用户点击停止时立即生效）
    const running = get().runningCommands
    if (running.length > 0) {
      const desktopAPI = (window as Window & {
        desktopAPI?: { killCommandPty: (pid: number) => Promise<boolean> }
      }).desktopAPI
      if (desktopAPI) {
        for (const cmd of running) {
          desktopAPI.killCommandPty(cmd.processId).catch(() => {})
        }
      }
    }
    // P0-2：立即把执行中工具步骤定性为 interrupted——转圈 UI 立即停，
    // 且 ReAct 循环里工具结果回来后不会把该状态覆盖回 done/error。
    // 同时覆盖顶层 messages 与激活任务的 messages（多任务并行时消息挂在 task 上）
    const markRunningStepsInterrupted = () => {
      const interrupt = (msgs: ChatMessage[]): ChatMessage[] | null => {
        const withRunning = msgs.filter((m) => m.toolSteps?.some((p) => p.status === 'running'))
        if (withRunning.length === 0) return null
        const ids = new Set(withRunning.map((m) => m.id))
        return msgs.map((m) =>
          ids.has(m.id)
            ? {
                ...m,
                toolSteps: m.toolSteps!.map((p) =>
                  p.status === 'running' ? { ...p, status: 'interrupted' as const, summary: '已被用户停止' } : p,
                ),
              }
            : m,
        )
      }
      set((prev) => {
        const topMessages = interrupt(prev.messages)
        const tid = prev.activeTaskId
        const task = tid ? prev.tasks.find((t) => t.id === tid) : null
        const taskMessages = task ? interrupt(task.messages) : null
        if (!topMessages && !taskMessages) return {}
        return {
          ...(topMessages ? { messages: topMessages } : {}),
          ...(taskMessages && task
            ? { tasks: prev.tasks.map((t) => (t.id === task.id ? { ...t, messages: taskMessages } : t)) }
            : {}),
        }
      })
    }
    markRunningStepsInterrupted()
    // 中止时重置 phase 到 idle（direction B：phase 状态机复位）。
    // 只重置前台可见状态；后台任务的 phase 由其流式结束时自行复位
    // 同时清理当前激活任务的流式登记，避免 UI 残留"生成中"指示器
    if (s.activeTaskId && s.streamingTasks[s.activeTaskId]) {
      const { [s.activeTaskId]: _st, ...restStreaming } = s.streamingTasks
      const { [s.activeTaskId]: _ac, ...restControllers } = s.abortControllers
      set({ isStreaming: false, abortController: null, runningCommands: [], phase: 'idle', pendingCommandApproval: null, streamingTasks: restStreaming, abortControllers: restControllers })
    } else {
      set({ isStreaming: false, abortController: null, runningCommands: [], phase: 'idle', pendingCommandApproval: null })
    }
  },

  // P1-10: 输入草稿 setter（供 MessageInput 同步 text，TaskSwitcher 据此在切任务前确认）
  setInputDraft: (text) => set({ inputDraft: text }),

  // ============ 多任务并行（对标 Trae SOLO 任务面板） ============

  newTask: async () => {
    const s = get()
    // P1-10: 输入框有未发送内容时弹确认，避免误切导致输入丢失
    if (s.inputDraft.trim() && !(await useDialogStore.getState().askConfirm({ title: '新建任务', message: '当前输入框有未发送内容，新建任务将丢失，确定继续？' }))) return
    // 主会话（无任务槽）流式中先停止：主会话流只能写顶层/模式缓存，切走会错乱
    if (!s.activeTaskId && s.isStreaming) get().stop()
    const now = Date.now()
    let tasks = s.tasks
    // 当前会话有内容 → 存入槽位（激活任务原地更新；主会话则新开槽），不丢失
    if (s.activeTaskId) {
      tasks = tasks.map((t) => t.id === s.activeTaskId
        ? { ...t, ...captureSessionSnapshot(s), title: t.title === '空任务' ? deriveTaskTitle(s.messages) : t.title, updatedAt: now }
        : t)
    } else if (s.messages.length > 0 || s.currentConversationId) {
      tasks = [...tasks, { id: `task-${now}`, title: deriveTaskTitle(s.messages), createdAt: now, updatedAt: now, ...captureSessionSnapshot(s) }]
    }
    const newId = `task-${now + 1}`
    // 切走前拒绝当前待审批命令：审批是全局瞬态状态，不随任务快照保留，
    // 否则 Promise 会 pending 到 60s 超时→自动拒绝，用户却从未看到审批卡片
    if (s.pendingCommandApproval) s.pendingCommandApproval.resolve(false)
    set({
      tasks: [...tasks, { id: newId, title: '空任务', createdAt: now, updatedAt: now, messages: [], currentConversationId: null, currentPlan: [], phase: 'idle', totalTokens: 0, conversations: s.conversations, conversationContext: { files: {} }, pendingUserChoice: null }],
      activeTaskId: newId,
      // 顶层清空为全新任务会话
      messages: [],
      currentConversationId: null,
      currentPlan: [],
      phase: 'idle',
      totalTokens: 0,
      pendingUserChoice: null,
      pendingCommandApproval: null,
      conversationContext: { files: {} },
    })
  },

  switchTask: async (taskId) => {
    const s = get()
    if (taskId === s.activeTaskId || !s.tasks.some((t) => t.id === taskId)) return
    // P1-10: 输入框有未发送内容时弹确认
    if (s.inputDraft.trim() && !(await useDialogStore.getState().askConfirm({ title: '切换任务', message: '当前输入框有未发送内容，切换任务将丢失，确定继续？' }))) return
    if (!s.activeTaskId && s.isStreaming) get().stop() // 主会话流式保护
    const now = Date.now()
    // 当前会话快照回写自己的槽位（后台流式任务继续写该槽，不受切换影响）
    const tasks = s.activeTaskId
      ? s.tasks.map((t) => t.id === s.activeTaskId
        ? { ...t, ...captureSessionSnapshot(s), title: t.title === '空任务' ? deriveTaskTitle(s.messages) : t.title, updatedAt: now }
        : t)
      : s.tasks
    const target = tasks.find((t) => t.id === taskId)
    if (!target) return
    // 切走前拒绝当前待审批命令：审批是全局瞬态状态，不随任务快照保留
    if (s.pendingCommandApproval) s.pendingCommandApproval.resolve(false)
    // 切任务时清空编辑器选区（对标 Trae：选区是任务内瞬态上下文，跨任务不残留）
    useAppStore.getState().setEditorSelection(null)
    set({
      tasks,
      activeTaskId: taskId,
      messages: target.messages,
      currentConversationId: target.currentConversationId,
      currentPlan: target.currentPlan,
      phase: target.phase,
      totalTokens: target.totalTokens,
      conversations: target.conversations,
      conversationContext: target.conversationContext,
      pendingUserChoice: target.pendingUserChoice,
      pendingCommandApproval: null,
    })
  },

  removeTask: async (taskId) => {
    const s = get()
    // P1-10: 删的是当前激活任务时，输入框若有未发送内容需确认
    if (taskId === s.activeTaskId && s.inputDraft.trim() && !(await useDialogStore.getState().askConfirm({ title: '删除任务', message: '当前输入框有未发送内容，删除当前任务将丢失，确定继续？', danger: true }))) return
    // 该任务若在流式 → 中止它
    if (s.streamingTasks[taskId]) s.abortControllers[taskId]?.abort()
    const { [taskId]: _st, ...streamingTasks } = s.streamingTasks
    const { [taskId]: _ac, ...abortControllers } = s.abortControllers
    const tasks = s.tasks.filter((t) => t.id !== taskId)
    if (taskId !== s.activeTaskId) {
      set({ tasks, streamingTasks, abortControllers })
      return
    }
    // 删除的是激活任务：切到最近更新的任务，全无则回主会话
    // 切走前拒绝当前待审批命令：审批是全局瞬态状态，不随任务快照保留
    if (s.pendingCommandApproval) s.pendingCommandApproval.resolve(false)
    const next = tasks
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (next) {
      set({
        tasks, streamingTasks, abortControllers, activeTaskId: next.id,
        messages: next.messages, currentConversationId: next.currentConversationId,
        currentPlan: next.currentPlan,
        phase: next.phase, totalTokens: next.totalTokens, conversations: next.conversations,
        conversationContext: next.conversationContext, pendingUserChoice: next.pendingUserChoice, pendingCommandApproval: null,
      })
    } else {
      set({
        tasks, streamingTasks, abortControllers, activeTaskId: null,
        messages: [], currentConversationId: null, currentPlan: [],
        phase: 'idle', totalTokens: 0, pendingUserChoice: null, pendingCommandApproval: null, conversationContext: { files: {} },
      })
    }
  },

  compactContext: () => {
    const s = get()
    // 估算函数：chars/4（中英混合的经验近似）
    const est = (msgs: ChatMessage[]) => Math.ceil(msgs.reduce((n, m) => n + (m.content?.length ?? 0) + (m.thinking?.length ?? 0), 0) / 4)
    // P1-5（20261102 二阶 PRD）：压缩地板改 token 预算制（对标 Cline 保尾 20K /
    // opencode 15K）。旧 KEEP=6 条计数制的漏洞：每条工具结果可达 16K 字符，
    // 6 条 = 最高 ~24K token 地板（实测压后仍 78-80K 的大头之一）；且极小尾部
    // （连续短消息）6 条才 ~200 token，丢掉了本可保留的近期工作记忆。
    // 预算制：从尾部往前累计到 20K token 截断；下限 6 条（预算未满也保 6 条近事），
    // 上限不限（单条超大时至少保 2 条——正在用的上下文不丢）。
    const KEEP_TOKENS = 20000
    const KEEP_MIN = 6
    const estTokensBefore = est(s.messages)
    let tailTokens = 0
    let keepCount = 0
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i]
      const mt = Math.ceil(((m.content?.length ?? 0) + (m.thinking?.length ?? 0)) / 4)
      if (tailTokens + mt > KEEP_TOKENS && keepCount >= KEEP_MIN) break
      tailTokens += mt
      keepCount++
      if (keepCount >= s.messages.length) break
    }
    keepCount = Math.max(2, keepCount)
    const removedMessages = Math.max(0, s.messages.length - keepCount)
    const kept = s.messages.slice(-keepCount)
    // 文件上下文清单化：全文不再注入，保留路径清单供 AI 按需重读（buildContext 对 stale 只注入清单）
    const files: AIState['conversationContext']['files'] = {}
    for (const [p, f] of Object.entries(s.conversationContext.files)) {
      files[p] = { ...f, stale: true }
    }
    set({ messages: kept, conversationContext: { files } })
    return { removedMessages, estTokensBefore, estTokensAfter: est(kept) }
  },

  killCommand: async (processId: number) => {
    if (typeof window !== 'undefined' && 'desktopAPI' in window) {
      const desktopAPI = (window as Window & {
        desktopAPI: { killCommandPty: (pid: number) => Promise<boolean> }
      }).desktopAPI
      await desktopAPI.killCommandPty(processId)
    }
    set((s) => ({ runningCommands: s.runningCommands.filter((c) => c.processId !== processId) }))
  },

  // send 是 ReAct 循环主入口（巨函数）：包含 LLM 调用 + 工具批量执行 + SSE 流式响应处理。
  // 后续可拆分为：runReactLoop（迭代循环）/ executeToolBatch（工具批量执行）/ handleStreamResponse（SSE 流解析，已保守提取为下方 handleStreamChunk 闭包）。
  // 注意：内部大量闭包捕获 streamMode/setMsgs/getMsgs/ctrl/isBg 等局部状态，进一步拆分需将这些上下文显式参数化，避免破坏行为。
  send: async (content, references, options) => {
    // 多任务并行：只阻塞「当前任务」的流式（任务 A 生成中不影响切到任务 B 发送）
    const s0 = get()
    const taskStreaming = s0.activeTaskId ? !!s0.streamingTasks[s0.activeTaskId] : s0.isStreaming
    if (taskStreaming) return

    // 对标 Trae Work：流式期间切换任务不终止对话（任务切换 ≠ 历史上的"模式切换"）
    const streamTaskId = s0.activeTaskId
    let streamConvId = s0.currentConversationId
    // P3A 轮次分组：本次对话 ID——同一次 send 内所有工具批次的 checkpoint 共享，
    // 「修改轮次」UI 按此归为一轮（用户语义：一轮 = 一次对话）
    const sendRoundId = genId()
    // P5② 遥测：本任务工具批次计数（executeToolBatch 每次调用 +1，收尾上报平均步数）
    let taskStepCount = 0
    // P6① 预览胶水：文件落盘后 reload 本地预览节点的防抖句柄
    let previewReloadTimer: ReturnType<typeof setTimeout> | null = null

    /**
     * 流式读写目标两路解析：
     * - 'task'：发起任务已被切走 → 读写 tasks[streamTaskId] 槽位（后台任务继续自己的会话）
     * - 'top' ：仍是前台 → 读写顶层状态
     */
    const resolveTarget = (): 'top' | 'task' => {
      if (streamTaskId !== null && streamTaskId !== get().activeTaskId) return 'task'
      return 'top'
    }
    const isBg = () => resolveTarget() !== 'top'
    const getMsgs = (): ChatMessage[] => {
      const t = resolveTarget()
      if (t === 'task') return get().tasks.find((x) => x.id === streamTaskId)?.messages ?? []
      return get().messages
    }
    const getPhase = (): ChatPhase => {
      const t = resolveTarget()
      if (t === 'task') return get().tasks.find((x) => x.id === streamTaskId)?.phase ?? 'idle'
      return get().phase
    }
    const getPlan = (): PlanItem[] => {
      const t = resolveTarget()
      if (t === 'task') return get().tasks.find((x) => x.id === streamTaskId)?.currentPlan ?? []
      return get().currentPlan
    }
    /** 更新消息（路由到任务槽 / 顶层 messages），extra 为非路由的顶层字段 */
    const setMsgs = (updater: (msgs: ChatMessage[]) => ChatMessage[], extra?: Record<string, unknown>) => {
      const t = resolveTarget()
      if (t === 'top') {
        set((s) => ({ messages: updater(s.messages), ...extra }))
      } else {
        const cur = get().tasks.find((x) => x.id === streamTaskId)?.messages ?? []
        set((prev) => ({
          tasks: prev.tasks.map((x) => x.id === streamTaskId ? { ...x, messages: updater(cur) } : x),
          ...extra,
        }))
      }
    }
    /** 更新 phase（路由到任务槽 / 顶层） */
    const setPhaseStream = (p: ChatPhase) => {
      const t = resolveTarget()
      if (t === 'top') {
        set({ phase: p })
      } else {
        set((prev) => ({ tasks: prev.tasks.map((x) => x.id === streamTaskId ? { ...x, phase: p } : x) }))
      }
    }
    /** 更新 currentPlan + 同步消息中的 plan 字段 */
    const updatePlanStream = (id: string, status: PlanItem['status']) => {
      const plan = getPlan()
      const updatedPlan = plan.map((p) => (p.id === id ? { ...p, status, done: status === 'done' } : p))
      const updatedMsgs = getMsgs().map((m) =>
        m.plan ? { ...m, plan: m.plan.map((p) => (p.id === id ? { ...p, status, done: status === 'done' } : p)) } : m,
      )
      const t = resolveTarget()
      if (t === 'top') {
        set({ currentPlan: updatedPlan, messages: updatedMsgs })
      } else {
        set((prev) => ({
          tasks: prev.tasks.map((x) => x.id === streamTaskId ? { ...x, currentPlan: updatedPlan, messages: updatedMsgs } : x),
        }))
      }
    }

    /** 对话正常结束时兜底：将残留的 running 步骤标记为 done（对标 Trae）
     *
     * 问题：系统提示让 AI "直接输出总结结束循环"，但 todo_write 是 currentPlan 唯一写入者。
     * AI 标记最后一步 running 后直接输出总结 → 循环 break 时无人将 running→done → 残留 running 项。
     * 修复：在正常结束 break 前调用此函数，把 running→done。pending 项保持不变（AI 未开始，不误标完成）。
     * 仅在正常结束路径调用（不覆盖 abort/budget/death-loop/ask_user 等异常退出）。 */
    const syncPlanOnComplete = () => {
      const plan = getPlan()
      const hasRunning = plan.some((p) => p.status === 'running')
      if (!hasRunning) return
      const updatedPlan = plan.map((p) =>
        p.status === 'running' ? { ...p, status: 'done' as const, done: true } : p,
      )
      const updatedMsgs = getMsgs().map((m) =>
        m.plan ? { ...m, plan: m.plan.map((p) => (p.status === 'running' ? { ...p, status: 'done' as const, done: true } : p)) } : m,
      )
      const t = resolveTarget()
      if (t === 'top') {
        set({ currentPlan: updatedPlan, messages: updatedMsgs })
      } else {
        set((prev) => ({
          tasks: prev.tasks.map((x) => x.id === streamTaskId ? { ...x, currentPlan: updatedPlan, messages: updatedMsgs } : x),
        }))
      }
      debugLog('[ReAct] 对话正常结束，自动将残留 running 步骤标记为 done')
    }

    /** 死循环跳出时向用户注入可见说明消息（此前仅 console.warn，界面无感知——
     *  用户看到「对话已结束」却不知任务为何没完成，实测 create_docx 缺参重试 5 次）
     *  n=连续次数；allSuccess=是否全部为成功调用；sigs=批量调用签名（tool:args|…） */
    const pushLoopGuardMessage = (n: number, allSuccess: boolean, sigs: string) => {
      const sigList = sigs.split('|').slice(0, 3).map((s) => {
        const cut = s.length > 120 ? s.slice(0, 120) + '…' : s
        return '- `' + cut + '`'
      }).join('\n')
      const content = [
        `⚠ 检测到 AI 连续 ${n} 次重复相同的${allSuccess ? '成功' : ''}工具调用（疑似死循环），已自动停止本次任务。`,
        '',
        `重复的调用：`,
        sigList,
        sigs.split('|').length > 3 ? `- …等共 ${sigs.split('|').length} 个` : '',
        '',
        allSuccess
          ? 'AI 反复执行同一操作且每次都成功，却没有推进任务（未理解工具结果，或反复读取等不到想要的数据）。可将本条反馈给 AI 让其换一种方式（如改用 include_details 传正确 ID 一次查齐），或换个说法重新描述需求。'
          : 'AI 反复以相同参数重试且一直失败（大概率参数或前置条件不满足）。建议查看上方工具步骤的失败原因，修正后再试。若是浏览器操作失败：先 browser_snapshot 获取 [N] 编号，再带 index 参数调用 browser_click / browser_type。',
      ].filter((x) => x !== undefined).join('\n')
      setMsgs((msgs) => [...msgs, {
        id: genId(),
        role: 'assistant',
        content,
        createdAt: Date.now(),
        status: 'done' as const,
      } as ChatMessage])
    }

    /** parsePlan 解析结果写入：currentPlan + 同步到 lastAssistant 消息（task/top 分流） */
    const updatePlanFromParse = (planWithStatus: PlanItem[]) => {
      const lastAssistant = [...getMsgs()].reverse().find((m) => m.role === 'assistant')
      if (!lastAssistant) return
      const updatedMsgs = getMsgs().map((m) => (m.id === lastAssistant.id ? { ...m, plan: planWithStatus } : m))
      const t = resolveTarget()
      if (t === 'top') {
        set({ currentPlan: planWithStatus, messages: updatedMsgs })
      } else {
        set((prev) => ({
          tasks: prev.tasks.map((x) => x.id === streamTaskId ? { ...x, currentPlan: planWithStatus, messages: updatedMsgs } : x),
        }))
      }
    }

    const token = useAuthStore.getState().token
    if (!token) {
      const msg: ChatMessage = {
        id: genId(),
        role: 'assistant',
        content: '请先登录后再使用 AI 助手。',
        createdAt: Date.now(),
        status: 'error',
      }
      setMsgs((msgs) => [...msgs, msg])
      return
    }

    const settings = useSettingsStore.getState()
    const modelId = settings.selectedModelId
    // 自定义模型：经后端直连转发（不查 model_id、不进 KeyPool、不消耗积分）。
    // 按 activeChatCustomId 从列表取当前主对话模型；配置校验：model/baseUrl 必填
    const customModel =
      modelId === 'custom'
        ? settings.customModels.find((m) => m.id === settings.activeChatCustomId) ?? null
        : null
    if (modelId === 'custom' && (!customModel?.model || !customModel?.baseUrl)) {
      const msg: ChatMessage = {
        id: genId(),
        role: 'assistant',
        content: '自定义模型配置不完整：请在设置 → 自定义模型中填写模型名和 Base URL。',
        createdAt: Date.now(),
        status: 'error',
      }
      setMsgs((msgs) => [...msgs, msg])
      return
    }

    // P3-2（20261102 二阶 PRD）恢复会话首次 send 的新鲜度提示：
    // loadConversation 恢复的消息带历史快照（文件当时的行数/内容），恢复后磁盘可能
    // 已变。首次 send 检测到恢复态（首条消息是 server- 前缀=从后端加载）时把
    // 提示拼进本轮触发文本——AI 开局即知"历史是快照，动手前 read_file 拿真现状"，
    // 不再靠"行数字符数对不上"侦探推理。volatile 位置（随本轮消息走，不留历史）。
    const isRestoredSession = getMsgs().some((m) => m.id.startsWith('server-'))
    const freshnessNotice = isRestoredSession
      ? '\n\n〔会话恢复提示〕以上历史是从持久化恢复的快照：其中提到的文件内容/行数是当时状态，与当前磁盘可能不一致（文件可能在恢复前被修改过）。涉及"继续改某个文件"时，先 read_file 该文件确认当前实际内容再动手，不要依据历史快照中的行号直接 edit_file。'
      : ''

    // 添加用户消息
    const userMsg: ChatMessage = {
      id: genId(),
      role: 'user',
      content,
      createdAt: Date.now(),
      references,
      status: 'done',
      // w3-3 多模态：粘贴/截图图片随消息携带（UI 缩略图 + LLM 多模态输入）
      ...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
    }
    setMsgs((msgs) => [...msgs, userMsg], { isStreaming: true })

    // 长输入存档（2026-09 对齐 Cursor 落盘引用 + Codex 用户消息豁免压缩）：
    // >800 字的用户消息原文写 .zyctx/{msgId}.md。三级压缩截断时标记带路径——
    // AI 可 read_file 随时恢复全文，长剧本/长文档任务不再因 ReAct 多轮后
    // 上下文压缩而不可逆失忆（实测：24 集剧本 4748 字被截到 300 字，
    // storyboard 传参失去原文依据）。异步落盘不阻塞发送；失败静默退化为旧行为
    if (content.length > 800) {
      const proj = useAppStore.getState().project
      if (proj) {
        const rel = `.zyctx/user-${userMsg.id}.md`
        void proj
          .writeFile(rel, content)
          .then(() => {
            // 回填 archivedPath（消息已在 store，走 update 式替换）
            const cur = getMsgs()
            const idx = cur.findIndex((m) => m.id === userMsg.id)
            if (idx >= 0 && !cur[idx].archivedPath) {
              setMsgs((msgs) => msgs.map((m) => (m.id === userMsg.id ? { ...m, archivedPath: rel } : m)))
            }
          })
          .catch(() => {
            /* 写盘失败（只读目录/无权限）：退化为无存档纯截断，不阻塞对话 */
          })
      }
    }

    // P1 分层提示词（2026-09）：L2/L3 触发文本初始化——本轮用户消息 + 本会话已有消息
    // （追问/历史上下文中命中关键词同样需要 L2/L3，如用户先问"帮我画张图"再追问"改成连续剧情"）。
    // 简单拼接 messages 的 content 即可（关键词匹配不需要精确分词）。
    // P2-3 触发扫描降本（2026-11-02，PRD §10.4）：8000→3000 字——关键词匹配只需覆盖
    // 近期轮次，8000 字全量扫描在长会话中每次 send 都 O(n) 白扫
    const priorTexts = getMsgs().slice(-10).map((m) => m.content).join('\n')
    contextGuard.layeredTriggerText = `${content.trim()}\n${priorTexts}`.slice(0, LAYER_TRIGGER_SCAN_LIMIT)
    contextGuard.videoNodeTouched = false
    // P2-3 分层激活窗口重置：与 layeredTriggerText 同生命周期（每 send 开始清零）。
    // 反向词只看本轮新用户消息（resolveLayerActivation 消费，防历史里的"代码"永久压制）
    // P2-1 扩展：L1 BASE 轨道同生命周期（画板域知识按需注入）
    const newUserContentForLayers = content.trim()
    contextGuard.layerActivation = { baseActiveUntil: null, storyActiveUntil: null, directorActiveUntil: null }

    // 剧本路由硬守卫状态（2026-09）：scriptDetected = 任务文本命中剧本类特征
    // （复用 L2 STORY 触发词 + 长度门槛——短指令"画只猫"不是剧本）；
    // storyboardRouteSatisfied = 已调过 canvas_script_to_storyboard 或守卫已触发过
    // （每任务只提醒一次，防连环打断）
    const scriptDetectedInUserMsg = content.trim().length > 200
      && CANVAS_STORY_TRIGGERS.some((kw) => content.includes(kw))
    let storyboardRouteSatisfied = false

    // F1 预注入路由指令（2026-09-21 trace 实证修正）：旧守卫在首个手工建节点
    // 执行后注入提醒——对 AI 而言切 storyboard = 在刚铺的节点上叠重复节点，
    // 继续手工路径反而是理性选择，守卫沦为马后炮（121 万 token 实测未拦截）。
    // 改为任务开始时预注入：剧本检测命中即在用户消息后紧跟高显著性路由指令，
    // 让 AI 第一个画板操作前就看到；成功路由则零打扰
    if (scriptDetectedInUserMsg) {
      // 长输入存档提示（2026-09）：剧本原文已落盘 .zyctx/，路由指令直接带路径——
      // canvas_script_to_storyboard 的 script 参数应传**完整剧本**，若上下文压缩
      // 已截断你看到的原文，先 read_file 存档路径恢复全文再传参
      const archiveHint = content.length > 800
        ? `\n\n[原文存档] 用户消息超 800 字，完整原文已存档为 .zyctx/user-${userMsg.id}.md（若你在上下文中看到"...(已压缩，原文 N 字符)"标记，read_file 该路径恢复全文——storyboard 的 script 参数须传完整剧本，不得用截断版）。`
        : ''
      const routePreDirective: ChatMessage = {
        id: genId(),
        role: 'user',
        content: `[系统指令·强制路由] 检测到剧本类任务。你的第一个画板写操作**必须是 canvas_script_to_storyboard**（整段剧本传入 script 参数）：它由后端单次 LLM 完成节拍估算+拆段+全部镜头 prompt+资产定妆解析（不占你的对话 token），前端连带铺建定妆图与全部参考边，轮数从 30+ 压到 ~8 轮（每轮全量重读 ~40K 上下文，轮数即成本）。**storyboard 铺完后（含用户指定自定义模板/风格的场景）**：保留它铺的节点骨架与连线，用 canvas_update_node 的 append_prompt 按用户模板逐节点改写 prompt——这是正常加工，**不违反本指令**；"绕过"仅指用 add_node 手工重建 storyboard 已铺的结构。**禁止 delete+add 重建**（实测删除重建循环烧掉 10+ 轮）——结构不对就 update 单点修，仅多余节点才 delete。执行顺序无歧义：改写期间无需停下确认；全部 prompt 就绪后输出摘要等用户回复"执行"，再 canvas_execute（拓扑分层自动先定妆后分镜，一次调用推进全图）。例外（需在回复中说明理由后才可手工建节点）：(a) storyboard 刚刚明确失败（E_LLM_PARSE/超时）；(b) 用户指定特殊分段/节奏。${archiveHint}`,
        createdAt: Date.now(),
        status: 'done',
        internal: true,
      }
      setMsgs((msgs) => [...msgs, routePreDirective])
      debugLog('[ReAct] 剧本路由守卫：任务开始即预注入强制路由指令')
    }

    // 任务级隔离（P1-A3，对标 Trae 新任务上下文清理）：
    // 旧启发式（消息>15字即判新任务）误伤正常追问——长任务里任何 >15 字的追问
    // （"帮我看看为什么这个不对"）都会把全部已读文件标 stale，context 清单随即诱导重读。
    // 收紧为两个信号之一才判新任务：
    // a) 显式新任务短语；b) 长消息 + 完全不涉及已读文件（追问通常点名已知文件）
    // → 旧任务文件标 stale：全文不再注入（省 token + 避免跨任务干扰），仅保留清单；AI 重读自动复活
    const trimmed = content.trim()
    const CONTINUE_RE = /^(继续|接着|下一步|然后|好的|可以|执行|开始|批准|同意|继续生成|go on|continue|yes|ok|approved?)[。，,.!！\s]*$/i
    const NEW_TASK_RE = /(新任务|新的任务|另一个任务|另外一个任务|换个任务|新的需求|另一个需求|接下来帮我做(一个|另一)|现在做(一个|另一))/
    const hasPrevTask = getMsgs().some((m) => m.role === 'assistant' && m.status === 'done')
    if (hasPrevTask && !CONTINUE_RE.test(trimmed)) {
      const ctxFiles = get().conversationContext.files
      const hasFresh = Object.values(ctxFiles).some((f) => !f.stale)
      // 闭环B修复：旧启发式 `trimmed.length > 15 && !mentionsKnownFile` 误伤正常追问——
      // "这段代码为什么报错""帮我重构一下"等 >15 字且未点名文件的追问被判新任务，
      // 全部文件标 stale → buildContext 只注入清单 → read_file 去重不命中 stale → 诱导重读。
      // 收紧为只认显式新任务短语；追问/调试/重构均为同任务延续，不清理上下文。
      // 跨任务隔离改由结构化 TaskSession（每任务独立 context）承担，不再依赖启发式。
      const isNewTask = NEW_TASK_RE.test(trimmed)
      if (hasFresh && isNewTask) {
        get().markAllFilesStale()
        debugLog('[Context] 检测到显式新任务，旧任务文件降级为仅清单（stale）')
      }
    }

    // direction B：固定 planning 起点（对标 TraeWork 自动执行工作流）
    // AI 自判复杂度：简单问答直接回答；复杂任务先 todo_write 建待办 → 自动切 executing 执行，
    // 全程无需用户批准，进度由右侧栏任务摘要实时展示
    setPhaseStream('planning')

    // 构建系统上下文（项目信息、技术栈、引用文件、已读文件符号概览）
    // 对标 Trae：context 必须每轮迭代重建（而非 send 时一次性快照）——
    // 快照不包含迭代中 read_file 新读的文件，消息老化（TAIL_KEEP≈1.5 轮）后 AI 失忆重读。
    // 每轮重建时新读文件的符号概览同步注入，AI 始终有结构索引可用。
    // P3：返回 { content, blocks }——blocks 刷进 store（注入清单面板数据源）；
    //     content 沿旧路径消费（buildLLMMessages 的 volatileContext 形参仍收 string）
    const buildContextFresh = async (iteration: number = 0): Promise<string> => {
      const { content, blocks } = await buildVolatileContext(references, iteration)
      // P3-2：恢复会话首轮 volatile 追加新鲜度提示（volatile 位置随本轮走，不进历史）
      const withNotice = iteration === 0 && freshnessNotice ? content + freshnessNotice : content
      useAIStore.setState({ contextBlocks: blocks })
      return withNotice
    }

    /**
     * 根据 phase 动态拼装 system prompt（direction B 核心）
     * 执行指令不进入 messages 数组，避免多轮后变成上下文噪声
     * 每轮 callLLM 前重新调用，确保 phase 变化立即反映到 system prompt
     *
     * P1 分层提示词（2026-09，PRD P-1/P-3）：画布指引按任务类型分层注入——
     * L1 BASE 常驻（执行纪律/节点边类型/连线纪律/工作流）；
     * L2 STORY（连续叙事/漫剧/成片关键词命中）与 L3 DIRECTOR（导演式 video prompt 关键词
     * 或会话中已创建过 video 节点）按需追加。触发判定基于本轮任务累计的用户/AI 文本
     * （sendText + 迭代中 assistant 内容）。
     *
     * P2-3 分层激活窗口（2026-11-02，PRD §10.3）：旧"一旦命中持续生效"改为窗口制——
     * L2 触发后 STORY_ACTIVE_WINDOW（10）轮、L3 触发后 DIRECTOR_ACTIVE_WINDOW（5）轮内无
     * canvas_* 调用则退出；反向关键词（代码/编译/bug/测试等）立即退出。
     * 状态由主循环每轮 resolveLayerActivation 更新（消费上轮工具信号+本轮用户消息），
     * buildSystemContent 只读 contextGuard.layerActivation 渲染注入。
     * P2-3 TERM 单插值（PRD §10.2）：术语口径只保留在 L2；L2 未注入而 L3 命中时
     * 在 L3 前补插值，双 L 同轮不再重复 ~2.5K token。
     *
     * P0-2 单协议化（2026-11-01）：fcEnabled 判定删除——工具调用统一走原生 FC。
     * supports_fc=false 的模型由服务端清空 tools（chat.py），客户端自然收不到
     * tool_calls 事件，降级为无工具纯对话，无需前端开关。
     */
    const buildSystemContent = (): string => {
      const phase = getPhase()
      const parts = [buildSystemPrompt()]

      // 画板工作台为唯一外壳：注入场景能力指引。
      // P2-1（20261102 二阶）：L0 GATE 常驻（安全纪律+探测声明 ~100字）；
      // L1 BASE 画板域知识（节点/边类型/连线范式 ~2.5K）改为状态机按需注入——
      // 纯编码/办公任务不再每轮背负画板手册。注意：Agent 人设由后端注入
      // （chat.py P1-5 链路，前端只传 agentId），此处不注入任何 Agent 人设
      parts.push(CANVAS_PROMPT_GATE)

      // 分层注入：P2-3 激活窗口判定（状态机结果，主循环每轮更新）
      const layerAct = contextGuard.layerActivation
      const baseActive = layerAct.baseActiveUntil !== null
      const storyActive = layerAct.storyActiveUntil !== null
      const directorActive = layerAct.directorActiveUntil !== null
      if (baseActive) {
        parts.push(CANVAS_PROMPT_BASE)
      }
      if (storyActive) {
        parts.push(CANVAS_PROMPT_STORY)
      }
      if (directorActive) {
        // P2-3：L2 已含 TERM_VIDEO_SEGMENT——仅 L3 单独注入时补，避免同轮双插值
        if (!storyActive) parts.push(TERM_VIDEO_SEGMENT)
        parts.push(CANVAS_PROMPT_DIRECTOR)
      }

      // P8 修复（2026-10）：CODE/OFFICE 指引按 Agent 工具白名单联动注入。
      // 旧实现无条件追加两段（约 1.8K token）——知小红（办公组）也背编码工作流、
      // 知小黄（画布组）也背 PPT 速查表，指引描述的工具该 Agent 根本调不了，
      // 纯耗上下文与缓存前缀。判定口径：
      // - 无 Agent / enabled_tools=null（继承全部）→ 两段都注入（旧行为）
      // - 白名单含任一代码侧工具（search_codebase/run_command/git_changes 等）→ 注 CODE
      // - 白名单含任一办公工具（create_docx/parse_document 等）→ 注 OFFICE
      const enabledTools = options?.agentId != null
        ? useAgentStore.getState().agents.find((a) => a.id === options.agentId)?.enabled_tools ?? null
        : null
      if (enabledTools == null) {
        parts.push(CODE_PROMPT)
        parts.push(OFFICE_PROMPT)
      } else {
        const hasCodeTool = CODE_SIDE_TOOLS.some((t) => enabledTools.includes(t))
        const hasOfficeTool = OFFICE_TOOLS.some((t) => enabledTools.includes(t))
        if (hasCodeTool) parts.push(CODE_PROMPT)
        if (hasOfficeTool) parts.push(OFFICE_PROMPT)
      }

      // 计划/执行双阶段（phase 状态机，对标 TraeWork 自动执行）：
      // planning 引导 AI 自判复杂度——复杂任务 todo_write 建待办后自动开始执行，简单问答直接回答；
      // executing 注入执行指令驱动计划落地。全程无审批弹框、无批准消息，进度由画板侧栏任务视图展示
      if (phase === 'planning') {
        parts.push(PLAN_PHASE_PROMPT)
        parts.push(TODO_RULES_PROMPT)
      } else if (phase === 'executing') {
        parts.push('计划已确认。请立即开始按计划执行，使用对应的工具调用，不要等待确认。')
      }

      // Pull 式上下文指示（画板模式：项目上下文按需拉取）
      parts.push('[上下文获取] 项目信息和技术栈已在下方动态上下文中提供。文件内容**未预注入**——需要查看文件内容时请调 read_file，需要搜索代码时请调 search_codebase/search_files，需要了解项目结构时请调 list_directory。修改文件前必须先 read_file 读取当前内容。')

      parts.push('[完成判断] 你拥有充分的迭代空间完成任务。当你确认任务已完成时，直接输出最终总结，不再调用任何工具即可结束循环。如果发现自己在重复同一操作，请改变策略或总结当前进展。')

      // 注：不在此追加 context——动态上下文单独作为第二条 system 消息（命中 prompt caching）
      return parts.join('\n\n')
    }

    const ctrl = new AbortController()
    // P1 修复（2026-09）：R-3 流超时误标为用户停止——120s 流超时 abort 与用户主动
    // abort 都产生 AbortError，外层 catch 无法区分。此标志在 callLLM 的流超时回调中
    // 置 true（每次 callLLM 调用开始时复位），外层 catch 据此分流：
    // AbortError && streamTimedOut → 按错误处理（网络中断）；否则视为用户主动停止
    let streamTimedOut = false
    // 多任务并行：流式状态/ctrl 按任务登记（主会话 streamTaskId=null 沿用顶层字段）
    if (streamTaskId !== null) {
      set((prev) => ({
        abortController: ctrl,
        isStreaming: true,
        streamingTasks: { ...prev.streamingTasks, [streamTaskId]: true },
        abortControllers: { ...prev.abortControllers, [streamTaskId]: ctrl },
      }))
    } else {
      set({ abortController: ctrl, isStreaming: true })
    }

    const currentModel = settings.serverModels.find((m) => m.id === modelId)
    const temperature = currentModel?.temperature ?? 0.7
    // 生成上限：用模型配置的 max_tokens（后台可调），回退 16384。后端会再次 cap 防超限。
    // 自定义模型：用设置页配置的 maxTokens
    const genMaxTokens = customModel
      ? (customModel.maxTokens || 16384)
      : (currentModel?.max_tokens ?? 16384)

    // ============ 工具调用循环（ReAct Loop，多步并行执行模式） ============
    // 对标 Trae：每轮可并行执行多个工具调用，实时反馈全部结果，AI 根据结果决策下一步
    // 核心原则：做好 AI 信息输入输出，决策权交给 AI。不做过度检测，只用最基本的兜底。
    // 对标 Trae Agent：无硬迭代上限，靠 token 预算 + 任务完成判断 + 死循环检测三重退出
    // MAX_ITERATIONS 仅作极端保底（防止 API 异常导致无限循环），实际退出由智能条件控制
    // P4 软上限（对标 Trae Agent max_steps=200）：500→300 硬保底；270 时注入一次性收尾提示，
    // 给 AI 约 30 轮主动总结窗口（软收尾优先于硬中断，避免任务被截断）
    const MAX_ITERATIONS = 300
    const SOFT_STEP_LIMIT = 270
    /** 上下文 token 上限（C1 双约束 + P1-1 缓存感知，20261102 二阶 PRD §3）：
     * 触发线 = min(窗口 − 8K 输出预留, 窗口 × 触发率)。
     * 触发率随缓存状态自适应（P0 实测 2026-11-02：中转网关 cached_tokens=0 全价）：
     * - 缓存在工作（最近 3 轮累计 cached/input ≥ 0.3）→ 0.92（对齐 Claude Code，
     *   命中部分 0.1×，上下文用满的边际成本低，压早了反而多付摘要调用）
     * - 无缓存（< 0.3）→ 0.80（gemini-cli 无缓存参照是 0.5，过激伤长任务连贯；
     *   80% 是我们实测过的旧线；无缓存时每轮全价，压早省的钱 > 摘要调用成本）
     * 窗口大小来自后台模型配置（128K 只是回退值，非固定）。lossless 恒 0.94
     * （该模式语义是"尽量不压"，不受缓存状态影响）。 */
    const modelWindowRaw = customModel
      ? (customModel.contextWindow || 128000)
      : (currentModel?.context_window ?? 128000)
    const modelWindow = Math.max(32000, modelWindowRaw || 128000)
    // P1-1：最近 3 轮缓存命中率（usageBreakdown.cached 是 A4 建的会话累计）
    const _bd = useAIStore.getState().usageBreakdown
    const _cacheRate = (_bd.base + _bd.history + _bd.toolResults) > 0
      ? _bd.cached / (_bd.base + _bd.history + _bd.toolResults)
      : 0
    const _cachedAwareRatio = _cacheRate >= 0.3 ? 0.92 : 0.80
    const MAX_CONTEXT_TOKENS =
      get().chatMode === 'lossless'
        ? Math.floor(modelWindow * 0.94)
        : Math.min(modelWindow - 8000, Math.floor(modelWindow * _cachedAwareRatio))
    /** C2（20261102）：任务级 token 预算体系已退役（MAX_TOTAL_TOKEN_BUDGET /
     * effectiveBudgetLimit / budgetWarningSent / 审批卡整体删除）——
     * totalTokensConsumed 保留仅供 debugLog 统计（消耗归因面板另有 usageBreakdown） */
    let totalTokensConsumed = 0

    /** 死循环兜底：
     * 1. 连续 3 次完全相同的成功调用 → 跳出（AI 在无效重复读取）
     * 2. 连续 5 次相同签名的工具调用（含失败）→ 跳出（AI 在无意义重试，如反复 edit_file 失败）
     * 对标 Trae：区分"成功死循环"（AI 未理解结果）和"失败死循环"（AI 无法取得正确上下文）
     * P2-1（2026-11-01）：签名状态机抽至 lib/agent/loopGuard.ts（createLoopGuard 工厂），
     * 本闭包持有实例；计数器语义/阈值/触发时序与原散落变量完全一致（行为零变更）。
     * onBreak 执行终断副作用后抛 LoopGuardBreak，主循环 record 调用处 catch 转 break */
    const loopGuard = createLoopGuard({
      // 成功死循环第 4 次（干预质询后仍相同）/失败死循环第 5 次 → 终断文案后抛 LoopGuardBreak
      onBreak: (reason) => {
        if (reason === 'success-loop') {
          toolTraceGuard({
            guard: 'loop',
            count: 4,
            signatures: pendingBreakSigList,
            message: `干预质询后仍发起相同调用（第 4 次），判定死循环，终止`,
            level: 'error',
          })
          pushLoopGuardMessage(4, true, pendingBreakSigs)
        } else {
          toolTraceGuard({
            guard: 'loop',
            count: 5,
            signatures: pendingBreakSigList,
            message: `连续 5 次相同调用（${lastFailureLoopAllSuccess ? '全部成功，AI 未理解工具结果' : '含失败'}），判定死循环`,
            level: 'error',  // 失败死循环比成功死循环更严重
          })
          // 文案修正（2026-09）：本分支统计的是「同签名重调」而非「重试失败」——
          // 纯幂等读取（canvas_get_snapshot）被幂等豁免放行到本阈值时，5 次调用
          // 可能全部 success:true，旧文案「反复以相同参数重试且一直失败」对用户
          // 是误导排障方向。按最近批次实际成功状态分流出准确文案
          pushLoopGuardMessage(5, lastFailureLoopAllSuccess, pendingBreakSigs)
        }
      },
      // 成功死循环第 3 次 → 注入干预质询（第 4 次仍相同将终止）
      onIntervene: () => {
        toolTraceGuard({
          guard: 'loop',
          count: 3,
          signatures: pendingBreakSigList,
          message: `连续 3 次完全相同的成功调用，注入干预质询（第 4 次仍相同将终止）`,
          level: 'warn',
        })
        const interventionMsg: ChatMessage = {
          id: genId(),
          role: 'user',
          content: `[系统观测·干预] 你已连续 3 次发起**完全相同**的工具调用（相同工具+相同参数，结果也相同）。重复读取不会产生新信息。请在下一条回复中：①明确说明为什么需要再次执行相同调用；②基于已有的调用结果改用不同方案推进。若第 4 次仍是相同调用，任务将被自动终止。`,
          createdAt: Date.now(),
          status: 'done',
          internal: true,
        }
        setMsgs((msgs) => [...msgs, interventionMsg])
        debugLog('[ReAct] P1-2：签名干预质询注入（第 4 次相同调用将终止）')
      },
    })
    // 本轮批次签名暂存（onBreak/onIntervene 回调读取——原内联代码直接用局部变量）
    let pendingBreakSigs = ''
    let pendingBreakSigList: string[] = []
    // 失败死循环文案分流标志（lastFailureLoopAllSuccess 在 executeToolBatch 后更新）
    let lastFailureLoopAllSuccess = false
    // 变参连续读取计数（2026-09）：canvas_get_snapshot 幂等豁免后的软提醒依据
    let idempotentReadStreak = 0
    // 变参连环快照的累计上下文重发量（token 双阈值依据）：每轮快照全量重读，
    // 慢模型长上下文下按次计数不够严——累计烧过阈值提前升级通牒
    let idempotentReadTokenBurn = 0
    // thinking 膨胀事实注入（2026-09）：幂等读取轮伴随超长 thinking——分析不改变
    // 画板状态也不产生新信息（实测连环快照任务 10+ 轮大段 thinking 烧 40 万+）。
    // 只注入事实不做指令，连续 2 轮才触发（单轮长思考可能是正常的复杂审核）
    let idempotentThinkingBloatStreak = 0
    // P2-B（2026-09）：写入类失败重试 streak——canvas_update_node/batch_update/
    // add_node 等写入工具连续失败（invalid_json 失败回传不算——那在 parse 层）。
    // 背景：150 万事故中 6 节点改写 15 次失败重试（转义劣化/E_APPEND 乒乓混算），
    // 失败原因逐条回传但 AI "原样重发"惯性打破不了——2 次即注入换路径指引，
    // 4 次终止。任一轮写入成功即清零。
    let writeFailStreak = 0

    // P2-3 分层激活状态机（prompts.ts resolveLayerActivation）：主循环每轮
    // callLLM 前消费"上轮执行的工具名"（canvas_* 续期）+"本轮用户新消息"
    // （反向词立即退出/正向词激活）。prevLayerTools 在工具批次组装处写入——
    // 状态机在下一轮请求组装时消费，天然形成"执行信号 → 下轮判定"的时序。
    let prevLayerTools: string[] = []

    /** 空响应检测：连续 N 次迭代"无实质推理" → 注入事实信息
     * 三类无实质推理都计入：
     *   (a) 卡住：content=0 + thinking=0 + 无工具调用（模型完全停转）
     *   (b) 空转：content=0 + thinking=0 + 有工具调用（模型不思考就发工具，如反复 read_file 回环）
     *   (c) 伪空转：thinking=0 + 0<content<阈值 + 有工具调用（仅短过渡话术不思考就发工具，
     *       如"现在让我读取…"复读但不沉淀结论）——退化态常以此形态绕过 (b) 的 content=0 门禁
     * 豁免：thinking>0 + 有工具调用 = 正常 FC（AI 思考后直接调工具）→ 不计入
     * 豁免：content≥阈值（有实质文本输出）→ 不计入
     * 对标 Trae Agent base_agent.py L265；ZyWork 变体：判据是"有没有在思考"而非"有没有工具调用"
     * 只注入事实（连续次数 + 当前迭代进度），不注入建议或指令——决策权交给 AI
     * 第四十四轮修正：执行了工具 = 有进展，不计入（详见 checkBudgetAndLoops 内注释） */
    let consecutiveEmptyResponseCount = 0
    const EMPTY_RESPONSE_THRESHOLD = 3
    const PSEUDO_EMPTY_CONTENT_THRESHOLD = 200

    /** 探索预算：连续只读不写的轮次计数。≥阈值注入事实提示，引导 AI 停止漫无目的探索。
     *  对标 Trae：避免无语义检索时靠遍历耗尽 token（31 轮×34k 的根因）。
     *  仅计数 read_file/list_directory/search_codebase/search_files 这类纯探索工具；
     *  一旦出现写/改/执行类工具即清零。每段连续探索只注入一次提示（streak 断裂后重置标志） */
    let consecutiveExploreTurns = 0
    const EXPLORE_BUDGET_THRESHOLD = 5
    let exploreWarningSent = false

    /** 解析失败回传预算（w1-6）：FC arguments 非法 JSON / 文本标签提取失败时，
     *  把失败事实注入 internal user 消息让模型修正重发（模型本不知道自己的调用被丢弃）。
     *  每次注入消耗一次预算，超限后放弃回传走正常结束——防止模型持续产出坏 JSON 的死循环 */
    let parseRetryCount = 0
    const MAX_PARSE_RETRIES = 2
    /** 第四十五轮：批次参数丢失后的下一轮强制单工具（tool_choice 强制）。
     *  实测模型收到"单独重新发送"指引后仍反复重发同样的并行批次（连续 3+ 轮）——
     *  上下文里躺着它自己上一条多调用 assistant 消息，下一轮输出会镜像自己的历史
     *  模式（in-context 惯性），文本指令打不破；协议可以：tool_choice 强制后模型
     *  物理上只能发射一个调用，单调用无批次参数序列化窗口，参数不再丢失。
     *  一次性生效（请求发出前取用即清）；后端不支持该参数则无害忽略（退化为现状） */
    let forceToolNext: string | null = null

    /** 校验失败熔断（第二十八轮）：连续 N 轮「整批工具全部因参数校验被拒」时停止 ReAct 循环。
     *  背景：实测 GLM 参数漂移死循环——23 迭代 22 失败烧掉 30% token 预算（447k/1.5M）。
     *  判据刻意收窄：只计 E_MISSING_ARG/E_SCHEMA（工具未执行、无信息增量），执行类失败
     *  （文件不存在等 AI 可自纠错误）不计数；任一轮有成功调用即清零。阈值 4 = 给足自纠
     *  机会（每轮失败原因都会回传模型）。熔断 ≠ 杀状态：历史与已执行结果保留，用户可继续。 */
    let consecutiveValidationFailRounds = 0
    const VALIDATION_FAIL_BREAK_THRESHOLD = 4
    // 第六十四轮 P2：同错复发告警防抖（每 tool 只注入一次；会话级，随 send 生命周期重置）
    const recurrenceAdviceSent = new Set<string>()

    /** 构造解析失败回传消息（internal：不进 UI 只进模型上下文，参照探索预算提示模式） */
    const buildParseFailureMsg = (failures: string[]): ChatMessage => ({
      id: genId(),
      role: 'user',
      // 第四十三轮：尾部指引中性化——原文案"请检查格式（参数必须是严格合法的 JSON…）"
      // 预设了失败原因都是 JSON 语法错误；空串/{} 参数丢失场景（模型自认为参数已传）下
      // 该指引会把模型带偏去改格式，而非按 error 里的"单独重发"自纠。各失败原因的
      // 准确指引已包含在每条 failure 文案内，这里只做中性收尾不预设原因
      content: `[事实] 你上一轮发出的 ${failures.length} 个工具调用未被执行：\n${failures
        .map((f, i) => `${i + 1}. ${f}`)
        .join('\n')}\n请根据上述原因修正后重新发起这些调用；已成功执行的调用无需重复。`,
      createdAt: Date.now(),
      status: 'done',
      internal: true,
    })

    /** 批量执行工具调用（保守拆分：从 send 巨函数提取，不改变行为）
     * 闭包捕获 streamMode / setMsgs / set / get / getPlan / updatePlanStream / ctrl / loopGuard（P2-1 签名熔断实例）
     * 覆盖：步骤创建 → 中止检查 → 计划标记 → 终端展示 → 并行执行 → 状态更新 → 文件树刷新 → 结果消息
     * sig 传入用于死循环签名更新（loopGuard.reportSuccess）；中止时返回 aborted=true 由调用方 break 主循环 */
    async function executeToolBatch(
      toolCallsToExecute: Array<ToolCall & { fcId?: string }>,
      assistantId: string,
      sig: string,
    ): Promise<{ aborted: boolean; validationFailCount: number; totalCalls: number; successCalls: number }> {
      // ============ 并行工具执行 ============
      // 对标 Trae：工具步骤内嵌在当前 AI 消息上折叠展示，不再推独立「操作完成」消息
      taskStepCount += 1
      const stepStartTimes = new Map<string, number>()
      const stepIds = toolCallsToExecute.map((tc) => {
        const id = genId()
        const argDisplay = (tc.args.path ?? tc.args.command ?? '') as string
        const step: ToolStep = {
          id,
          tool: tc.tool,
          arg: argDisplay,
          status: 'running',
          startedAt: Date.now(),
        }
        // 记录开始时间（执行完成时算 durationMs，对标 Trae 耗时展示）
        stepStartTimes.set(id, Date.now())
        // 把 step 挂到当前 assistant 消息
        setMsgs((msgs) =>
          msgs.map((m) =>
            m.id === assistantId
              ? { ...m, toolSteps: [...(m.toolSteps ?? []), step] }
              : m,
          )
        )
        return id
      })

      // P0-3: 执行前再次检查中止信号
      if (ctrl.signal.aborted) {
        for (const id of stepIds) {
          setMsgs((msgs) =>
            msgs.map((m) =>
              m.toolSteps?.some((p) => p.id === id)
                ? {
                    ...m,
                    toolSteps: m.toolSteps!.map((p) =>
                      p.id === id ? { ...p, status: 'error', summary: '已取消执行' } : p,
                    ),
                  }
                : m,
            )
          )
        }
        return { aborted: true, validationFailCount: 0, totalCalls: toolCallsToExecute.length, successCalls: 0 }
      }

      // 注：不自动标记 todo 状态——todo_write 工具是唯一写入者（对标 Trae）
      // 旧代码在此自动标记 pending→running 和 running→done，
      // 导致"一次工具调用就标完成"——实际步骤可能需要多次工具调用+验证

      // run_command：先在终端显示命令文本（让用户知道在执行什么）
      for (const tc of toolCallsToExecute) {
        if (tc.tool === 'run_command' && typeof tc.args.command === 'string' && tc.args.command) {
          const cleanCommand = tc.args.command.replace(/`/g, '').trim().replace(/[,.]$/, '')
          const cwd = useAppStore.getState().project?.rootPath ?? useAppStore.getState().projectName ?? '~'
          useCommandOutputStore.getState().pushChunk({
            pid: 0,
            chunk: `\nPS ${cwd}> ${cleanCommand}\n`,
            stream: 'stdout',
            timestamp: Date.now(),
          })
        }
      }

      // 实时跟随（对标 Trae 工具面板）：按本轮工具类型自动切换右侧面板展示。
      // run_command → 终端（AI 控制台实例，实时输出流）；文件类工具 → 任务摘要（含文件编辑区）。
      // 旧代码此处 setBottomView('terminal') 是死链——底部终端已迁移到右侧面板，从未生效
      {
        const app = useAppStore.getState()
        if (app.followMode) {
          const tools = new Set(toolCallsToExecute.map((tc) => tc.tool))
          if (tools.has('run_command')) {
            app.showAiConsole()
          } else if (
            [...tools].some((t) =>
              ['read_file', 'edit_file', 'write_file', 'create_file', 'delete_file', 'list_directory', 'search_files'].includes(t),
            )
          ) {
            // openPanelTab 复用/创建 task 实例并激活（直接 set state，不经过 setActivePanelTab，不退出跟随）
            app.openPanelTab('task')
          }
        }
      }

      // LLM 参数形态容错：slides/bullets/nodes 等 array/object 参数被模型序列化成
      // JSON 字符串时按 schema 递归解包（string "[...]"→array / "{...}"→object）。
      // 必须在画板桥接之前——流式预览 artifactPreviewText 与 Schema 校验都需要真实结构
      for (const tc of toolCallsToExecute) {
        if (normalizeToolArgs(tc.tool, tc.args, 'canvas')) {
          toolTraceEvent('参数形态自动解包', { tool: tc.tool, note: '字符串化 array/object 已按 schema 还原' })
        }
      }

      // P1 分层提示词（2026-09）：检测本批工具是否创建/更新 video 节点——
      // 命中则后续轮次注入 L3 导演式结构层（video prompt 编写规范必须在
      // AI 写 prompt 之前可见，首轮触发靠关键词，执行中途创建靠本标记兜底）
      if (tc0_canvasAddVideo(toolCallsToExecute)) {
        contextGuard.videoNodeTouched = true
      }

      // C1 制品流桥接：写文件类工具自动在画板打开节点 + generating 徽标（仅 canvas 外壳生效）
      // create_file 的文本内容（doc 类）走 artifact delta 分片流——逐字流入节点（PRD §7），
      // 与 executeOne 写盘并行播放；完成链路等流播完再清徽标（消灭假流式骨架条）
      // 扩展（AI 自动生成可视化）：二进制制品工具（docx/excel/ppt/mindmap/chart）也自动开节点，
      // 参数转预览文本（artifactPreviewText）逐字流式——用户看到内容长出来，落盘后切真实渲染器
      const ARTIFACT_TOOLS = [
        'create_file', 'write_file', 'edit_file',
        'create_docx', 'edit_document',
        'create_excel', 'create_ppt', 'create_mindmap', 'generate_chart',
      ]
      const artifactNodeIds = new Map<string, { nodeId: string; path: string }>()
      const artifactStreams = new Map<string, Promise<boolean>>()
      // 批次 D 后画板为唯一外壳（原 shellMode==='canvas' 条件恒真，直接执行）
      {
        const board = useBoardStore.getState()
        if (board.hydrated) {
          toolCallsToExecute.forEach((tc, i) => {
            // path 别名容错与 executeOne 同规（file/file_name/doc_path 等），否则校验放行但画板开不了节点
            const PATH_KEYS = ['path', 'file', 'filepath', 'filename', 'file_name', 'doc_path', 'document_path', 'document', 'target']
            const path = (PATH_KEYS.map((k) => tc.args[k]).find((v) => typeof v === 'string' && v) ?? '') as string
            if (!path || !ARTIFACT_TOOLS.includes(tc.tool)) return
            const stepId = stepIds[i]
            const fileName = path.split(/[\\/]/).pop() ?? path
            const kind = kindForFile(fileName)
            const nodeId = board.openFileToNode(path, kind, fileName)
            if (nodeId) {
              board.setNodeGenerating(nodeId, true)
              artifactNodeIds.set(stepId, { nodeId, path })
              // artifact delta：参数转预览文本分片流入（内容已在参数中，
              // 无需等服务端；播放与写盘/打包并行，视觉上逐字出稿）
              // doc/md 纯文本直接流；docx/excel/ppt/mindmap 结构化参数转 markdown 预览流
              const preview =
                kind === 'doc' && !/\.docx$/i.test(path)
                  ? (typeof tc.args.content === 'string' ? tc.args.content : '')
                  : artifactPreviewText(tc.tool, tc.args)
              if (preview) {
                board.beginNodeStream(nodeId)
                artifactStreams.set(
                  nodeId,
                  streamArtifactContent(nodeId, preview, { signal: ctrl.signal }),
                )
              }
            }
          })
        }
      }

      /* C1 徽标泄漏修复（2026-11-03 转圈 bug）：setNodeGenerating(true) 之后
       * 的任何异常路径（用户停止 → ctrl.abort 使 executeOne/流抛错、流超时、
       * 工具批次抛错上抛）此前直接跳过下方清理段——generating=true 的节点
       * 永久卡「生成中」边框呼吸 + 内容区不读盘（NodeFrame generating 分支
       * 优先级高于读盘），重启前无解。清理必须放 finally：正常/中止/异常三路
       * 全部到达，徽标零泄漏。
       * results 声明在 try 外（初始 null）：finally 需读取判空区分「批次已跑完」
       * 与「中止/异常提前抛出」；两赋值分支后紧跟非空断言收敛类型。 */
      type ExecResult = Awaited<ReturnType<typeof executeOne>>
      let results: ExecResult[] | null = null
      try {

      // 工具执行调度（第四十一轮）：浏览器工具串行保序，其余照旧并行。
      // browser_* 共享同一 webview 页面资源——并行注入脚本会互相踩踏（上一个动作的
      // probeAfter 稳定性采样与下一个动作的事件注入交错执行，结果全乱；实测模型并行
      // 发 click+type+wait 后收到踩踏结果，反复重试直至熔断，还自行总结出"每次只能
      // 调用一个工具"的错误经验）。串行保序同时是天然的批量动作链：模型一轮并行发
      // N 个浏览器动作 = N 次动作一轮 LLM 往返（省 N-1 轮全上下文重传，arXiv
      // 2511.19477 同源收益），每步之间由 probeAfter 内置条件等待管理时序。
      //
      // 第六十二轮：文件写类工具同样串行保序（mutation 链）——与浏览器链同源的
      // 共享资源竞态。edit_document 等是「读基线→编辑→写回」三步，并行写同一文件
      // = lost update：后写者覆盖先写者，先到的编辑无声丢失（实测一轮并行 16 个
      // edit_document 全败：覆盖丢锚点 → insert_blocks/delete_paragraph 的唯一
      // 匹配校验 400 → 重试 → 再覆盖 → 死循环）。create+edit、edit+delete 混批
      // 同理踩踏。读/搜索/web_search 无共享写冲突，保持并行不伤延迟。
      const execOne = (tc: ToolCall & { fcId?: string }) => executeOne(tc, 'canvas', ctrl.signal)
      type ExecResult = Awaited<ReturnType<typeof executeOne>>
      const MUTATING_FILE_TOOLS = new Set([
        'create_file', 'edit_file', 'delete_file',
        'create_docx', 'create_excel', 'create_ppt', 'create_mindmap',
        'edit_document', 'convert_document',
      ])
      const isBrowserTool = (tc: ToolCall) => tc.tool.startsWith('browser_')
      const isMutatingTool = (tc: ToolCall) => MUTATING_FILE_TOOLS.has(tc.tool)
      if (toolCallsToExecute.some((tc) => isBrowserTool(tc) || isMutatingTool(tc))) {
        results = new Array(toolCallsToExecute.length)
        const runChain = async (predicate: (tc: ToolCall) => boolean): Promise<void> => {
          for (let i = 0; i < toolCallsToExecute.length; i++) {
            if (predicate(toolCallsToExecute[i])) {
              results![i] = await execOne(toolCallsToExecute[i])
            }
          }
        }
        const chains: Array<Promise<void>> = []
        if (toolCallsToExecute.some(isBrowserTool)) chains.push(runChain(isBrowserTool))
        if (toolCallsToExecute.some(isMutatingTool)) chains.push(runChain(isMutatingTool))
        const chainedIdx = new Set(
          toolCallsToExecute
            .map((tc, i) => (isBrowserTool(tc) || isMutatingTool(tc)) ? i : -1)
            .filter((i) => i >= 0),
        )
        const free = toolCallsToExecute
          .map((tc, i) =>
            chainedIdx.has(i)
              ? null
              : execOne(tc).then((r) => {
                  results![i] = r
                }),
          )
          .filter((p): p is Promise<void> => p !== null)
        await Promise.all([...chains, ...free])
      } else {
        results = await Promise.all(toolCallsToExecute.map(execOne))
      }
      // 类型收敛（try/finally 配套）：results 声明为可空是给 finally 判中止路径用的
      // （Promise.all 抛错时仍未赋值）；此处两分支均已赋值，断言收敛回非空类型，
      // 下方 15+ 处消费点免逐处判空。运行时不可达，纯类型层。
      if (!results) throw new Error('unreachable: results 未赋值')

      // C1 完成链路：流收尾/废壳清理/清徽标已上移至本函数 finally 段（2026-11-03
      // 转圈 bug 修复）——正常/中止/异常三路全部到达，徽标零泄漏。

      // P3A（gap-roadmap）：批次含文件写入工具且执行完成后打 checkpoint——
      // 工具批次边界 = 步骤级回溯锚点（对标 Windsurf/Cursor 步骤 checkpoint）。
      // captureCheckpoint 内部自带去抖（无变更/基线未变跳过），只读批次不触发
      if (toolCallsToExecute.some((tc) => MUTATING_FILE_TOOLS.has(tc.tool))
        && results.some((r) => r.success)) {
        try {
          const { captureCheckpoint } = await import('@/lib/checkpoint')
          const succeededWrites = results
            .map((r, i) => ({ r, tool: toolCallsToExecute[i].tool }))
            .filter((x) => x.r.success && MUTATING_FILE_TOOLS.has(x.tool))
            .map((x) => x.tool)
          captureCheckpoint(
            'tool-batch',
            `写入 ${succeededWrites.length} 个文件（${[...new Set(succeededWrites)].join('、')}）`,
            sendRoundId,
          )
        } catch { /* checkpoint 失败不阻塞主流程 */ }

        // P6① 预览胶水·热重载联动：文件落盘后 600ms 防抖 reload 本地预览节点
        // （吸收同批次多次写盘；dev server HMR 正常时刷新无感知，HMR 失效时兜底）
        if (previewReloadTimer) clearTimeout(previewReloadTimer)
        previewReloadTimer = setTimeout(() => {
          previewReloadTimer = null
          import('@/lib/browserRegistry').then(({ reloadLocalPreviewViews }) => {
            reloadLocalPreviewViews()
          }).catch(() => { /* 无画板环境静默 */ })
        }, 600)
      }

      // P5② 遥测：工具调用成功率埋点（本地聚合，上报受「诊断数据」开关控制）
      for (let i = 0; i < results.length; i++) {
        trackToolCall(toolCallsToExecute[i].tool, results[i].success)
      }

      // 更新对应 step 的状态 + 收集超时命令 + 统计失败
      let anyFailed = false
      // 观测：批次汇总一行打尽（成功/失败清单），与每个工具的分组日志呼应
      // 第六十四轮：去 slice(0,120) 截断——用户报障贴出的 len=120 残缺信息根源在此。
      // toolTrace 内部已有 displayable() 深度安全展示（长值截断、对象限深），无需再截
      toolTraceEvent(
        `工具批次完成: ${results.filter((r) => r.success).length}/${results.length} 成功`,
        results.length > 0
          ? results.map((r) => `${r.success ? '✅' : '❌'} ${r.summary}${r.success ? '' : ` — ${r.message}`}`)
          : undefined,
      )
      for (let i = 0; i < results.length; i++) {
        const result = results[i]
        const stepId = stepIds[i]

        // 仅保活命令（进程真实仍在跑）登记为运行中；普通命令超时已被 kill，
        // 不登记（否则出现指向死进程的"运行中"条目与无效停止按钮）
        if (result.timedOut && result.stillRunning && result.processId && result.command) {
          set((s) => ({
            runningCommands: [
              ...s.runningCommands,
              { processId: result.processId!, command: result.command!, startedAt: Date.now() },
            ],
          }))
          // 长命令：在 AI 消息上挂 runningCommandHint，让用户/AI 知道命令仍在后台跑（可点击接管）
          setMsgs((msgs) =>
            msgs.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    runningCommandHint: [
                      ...(m.runningCommandHint ?? []),
                      { command: result.command!, pid: result.processId! },
                    ],
                  }
                : m,
            )
          )
        }

        // 更新 step 状态（内嵌在当前 AI 消息上）
        // P0-2：已被 stop() 定性为 interrupted 的步骤保持原状——用户已看到"已停止"，
        // 结果回来再翻回 done 会造成"点了停止又自己跑完"的错觉
        setMsgs((msgs) =>
          msgs.map((m) =>
            m.toolSteps?.some((p) => p.id === stepId)
              ? {
                  ...m,
                  toolSteps: m.toolSteps!.map((p) =>
                    p.id === stepId
                      ? p.status === 'interrupted'
                        ? p
                        : {
                          ...p,
                          status: result.success ? 'done' : 'error',
                          summary: result.summary,
                          detail: result.message,
                          durationMs: stepStartTimes.get(stepId) ? Date.now() - stepStartTimes.get(stepId)! : undefined,
                          // 信任放行标记透传到 UI（run_command 因信任模式自动放行时为 true）
                          trustBypass: result.trustBypass,
                        }
                      : p,
                  ),
                }
              : m,
          )
        )

        if (!result.success) {
          anyFailed = true
        }
      }

      // P0-2：工具执行期间用户点了停止——工具结果不再回传 AI、不再发起下一轮请求。
      // 旧逻辑会继续 callLLM（fetch 立刻失败抛 AbortError 走 catch），浪费一轮往返
      // 且消息尾部拼上「请求失败」误导文案
      if (ctrl.signal.aborted) {
        debugLog('[ReAct] 用户在工具执行期间中止，跳过后续轮次')
        return { aborted: true, validationFailCount: 0, totalCalls: results.length, successCalls: 0 }
      }

      // 失败结果通过 toolResultMsg 返回给 AI，AI 看到失败原因后自己决策
      // 不做失败收敛——决策权交给 AI，MAX_ITERATIONS 兜底
      if (anyFailed) {
        // 失败时清空成功调用计数器（允许 AI 重试同一调用）
        // 但保留失败计数用于"失败死循环"检测
        // P2-1：经 loopGuard 实例（lib/agent/loopGuard.ts），语义不变
        loopGuard.reportFailure()

        // P2-B 写入类失败 streak（2026-09）：同签名死循环闸（阈值5）对"每次换
        // 个节点试"的失败重试不敏感（参数各异永不命中）——150 万事故中 6 节点
        // 改写 15 次失败全是变参重试。本批含写入工具且全部失败 → streak++；
        // 2 次注入换路径指引；4 次终止（写入失败连续 4 轮 = 原样重发惯性确认）。
        // 部分成功（batch_update 摘要里至少一个 ✅）不算失败轮
        const writeTools = ['canvas_update_node', 'canvas_batch_update', 'canvas_add_node', 'canvas_add_nodes', 'canvas_connect']
        const hasWriteCall = toolCallsToExecute.some((tc) => writeTools.includes(tc.tool))
        // 部分成功（batch_update 摘要里至少一个 ✅）不算失败轮
        const anyWriteSuccess = results.some((r) => r.success)
        if (hasWriteCall && !anyWriteSuccess) {
          writeFailStreak++
          const failSigs = toolCallsToExecute.map((tc) => tc.tool).join(', ')
          if (writeFailStreak === 2) {
            toolTraceGuard({
              guard: 'write_fail_streak',
              count: writeFailStreak,
              signatures: [failSigs],
              message: `连续 ${writeFailStreak} 轮写入工具全部失败（${failSigs}），注入换路径指引`,
              level: 'warn',
            })
            const writeFailMsg: ChatMessage = {
              id: genId(),
              role: 'user',
              content: `[系统观测] 你已连续 ${writeFailStreak} 轮写入画板节点失败。**禁止原样重发**——同样的参数大概率同样失败。按失败原因换路径：①JSON 转义/参数过长 → 缩短单段（rewrite_prompt ≤3000 字），或 canvas_batch_update 拆成更小批次；②E_APPEND_ON_WRITTEN → 该节点整体改写改用 rewrite_prompt（替换语义），不要 append；③节点不存在 → 先查系统上下文「画板资产注册表」拿正确 id。若两种路径都失败，输出当前进展与失败原文向用户求助。`,
              createdAt: Date.now(),
              status: 'done',
              internal: true,
            }
            setMsgs((msgs) => [...msgs, writeFailMsg])
          }
          if (writeFailStreak >= 4) {
            toolTraceGuard({
              guard: 'write_fail_streak',
              count: writeFailStreak,
              signatures: [failSigs],
              message: `连续 ${writeFailStreak} 轮写入失败，换路径指引无效，强制终止`,
              level: 'error',
            })
            const terminateMsg: ChatMessage = {
              id: genId(),
              role: 'user',
              content: `⚠ 检测到 AI 连续 ${writeFailStreak} 轮写入画板失败且未采纳换路径指引，已自动停止本次任务。建议：检查失败原因（参数过长/JSON 转义/节点不存在），或描述具体目标后重试。`,
              createdAt: Date.now(),
              status: 'done',
            }
            setMsgs((msgs) => [...msgs, terminateMsg])
            return { aborted: true, validationFailCount: 0, totalCalls: results.length, successCalls: 0 }
          }
        }
      } else {
        // 成功时更新签名用于重复检测（P2-1：经 loopGuard 实例）
        loopGuard.reportSuccess(sig)
        // 成功调用后重置"任何调用"计数（成功通常意味着 AI 获得了有用信息）
        // 注：不自动标记 done——todo_write 工具是唯一写入者（对标 Trae）
        if (toolCallsToExecute.some((tc) => ['canvas_update_node', 'canvas_batch_update', 'canvas_add_node', 'canvas_add_nodes'].includes(tc.tool))) {
          writeFailStreak = 0
        }
      }

      // 文件系统变更检测：任一 run_command 成功且修改了文件系统 → 刷新文件树
      for (let i = 0; i < results.length; i++) {
        if (results[i].success && toolCallsToExecute[i].tool === 'run_command') {
          const cmd = String(toolCallsToExecute[i].args.command ?? '').toLowerCase()
          const fsChangingPatterns = [
            /^(git\s+clone|git\s+pull|git\s+checkout|git\s+reset|git\s+stash|git\s+clean)/,
            /^(npm\s+install|npm\s+ci|npm\s+uninstall|npm\s+create|npm\s+init|npx\s+create)/,
            /^(pnpm\s+install|pnpm\s+add|pnpm\s+remove|pnpm\s+create|yarn\s+add|yarn\s+remove|yarn\s+create)/,
            /^(mkdir|touch|rm|del|copy|cp|move|mv|echo\s+.*>\s*)/,
            /^(curl\s+.*-o|wget\s+)/,
          ]
          if (fsChangingPatterns.some((p) => p.test(cmd))) {
            debugLog('[ReAct] 检测到文件系统变更命令，自动刷新文件树')
            // 批次 D 收敛：唯一模式，刷新 canvas slot 树
            useAppStore.getState().refreshTreeForMode('canvas')
            break
          }
        }
      }

      // 添加所有工具执行结果消息（发给 AI，UI 不展示 — 对标 Trae：工具结果只对 AI 可见）
      // P0-2：仅 FC 路径（role=tool + fcToolCallId 关联 assistant 的 tool_calls）
      for (let i = 0; i < results.length; i++) {
        const result = results[i]
        const tc = toolCallsToExecute[i]
        const toolResultMsg: ChatMessage = {
          id: genId(),
          role: 'tool',
          content: formatToolResultsForFC([result]),
          createdAt: Date.now(),
          status: 'done',
          fcToolCallId: tc.fcId,
          internal: true,
        }
        setMsgs((msgs) => [...msgs, toolResultMsg])
      }

      // 校验类失败计数（E_MISSING_ARG/E_SCHEMA）：主循环据此做「连续全批次校验失败」熔断。
      // 只统计参数校验拒绝——这类失败工具未执行、无信息增量，回传 4 轮仍不自纠即判死循环
      const validationFailCount = results.filter(
        (r) => !r.success && (r.errCode === 'E_MISSING_ARG' || r.errCode === 'E_SCHEMA'),
      ).length

      const successCalls = results.filter((r) => r.success).length

      return { aborted: false, validationFailCount, totalCalls: results.length, successCalls }
      } finally {
        /* C1 徽标零泄漏（与 try 同批修复）：以下清理此前只在"正常跑完"路径执行——
         * 中止/超时/异常上抛直接跳过，generating 徽标永久卡死（重启前无解）。
         * finally 保证三路全达：流收尾→endNodeStream→失败废壳查盘清理→清徽标。
         * 中止场景 results 仍为 null，此时只做徽标复位不查废壳
         * （查盘逻辑依赖 results，中止批次节点留观——文件若未落盘由用户手删）。 */
        if (artifactStreams.size > 0) {
          await Promise.allSettled(Array.from(artifactStreams.values()))
          const board = useBoardStore.getState()
          artifactStreams.forEach((_p, nodeId) => board.endNodeStream(nodeId))
        }
        // results !== null：两分支赋值路径覆盖；中止/异常提前抛出时仍为 null（只复位徽标不查废壳）。
        // 槽位判空：串行链 new Array(n) 中途抛错时部分槽位为 undefined（该工具未跑完），
        // 按"不确认成功"处理——查盘存在则留观，不存在则移除废壳。
        if (artifactNodeIds.size > 0 && results !== null) {
          try {
            const st = useAppStore.getState()
            const rootPath = st.project?.rootPath
            const desktopAPI = (window as unknown as {
              desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
            }).desktopAPI
            for (let i = 0; i < results.length; i++) {
              if (results[i]?.success) continue
              const rec = artifactNodeIds.get(stepIds[i])
              if (!rec) continue
              let onDisk = false
              if (desktopAPI && rootPath) {
                try {
                  onDisk = await desktopAPI.exists(rootPath, rec.path)
                } catch {
                  // 查盘失败按不存在处理：无法确认落盘的废壳宁可移除
                }
              }
              if (!onDisk) {
                artifactNodeIds.delete(stepIds[i])
                useBoardStore.getState().removeNodesByPath(rec.path)
              }
            }
          } catch { /* 清理失败不阻塞：最坏退化回徽标复位 */ }
        }
        artifactNodeIds.forEach((rec) => useBoardStore.getState().setNodeGenerating(rec.nodeId, false))
      }
    }

    /** 空响应检测（C2 预算体系退役后仅保留此段，20261102 PRD §5）：
     * token 预算线/审批卡已删除——对齐竞品（Claude Code 窗口制/Cline 美元制/余额制），
     * 唯一硬边界=服务端余额（扣费失败终止已有）+ 签名熔断（死循环守卫已有）。
     * 返回 true 表示需 break 主循环（当前恒 false——空响应是软注入不 break） */
    function checkBudgetAndLoops(
      fullContent: string,
      streamThinking: string,
      iteration: number,
      lastAssistant: ChatMessage | undefined,
      hasToolCalls: boolean,
      toolResultChars: number = 0,
    ): boolean {
      // 空响应检测：连续 N 次"无实质推理" → 注入事实信息
      // 第四十四轮修正："执行了工具 = 有进展"——原判据把"content=0 + thinking=0 + 有工具调用"
      // 计入空转，这是文本协议时代的设计假设（那时模型必须输出文本标签才能调工具）。
      // FC 模式下模型合法地"直接发工具不说话"：浏览器任务正是 snapshot→click 循环，
      // thinking=0 + content=0 是健康形态。实测知乎创作中心操作 15 轮全部命中
      // isRealEmpty（thinking 恒为 0），事实注入 ×5，每次还指示"请基于已获取的信息
      // 给出结论"——对进行中的任务等于命令收尾：纯噪声 + 每次注入多付一轮全上下文重传。
      // 真正的循环已有专属守卫：相同签名熔断 / 只探索不产出预算 / 解析失败回传 / token 预算。
      // 保留"无调用且无结果"（完全停滞）分支作为纵深防御——当前流程下无调用的迭代在
      // w1-6/自然结束分支更早退出循环，此分支预期不可达，防未来流程变更时误放行。
      const madeProgress = hasToolCalls || toolResultChars > 0
      const noThinking = streamThinking.length === 0
      const isRealEmpty = fullContent.length === 0 && noThinking && !madeProgress
      const isPseudoEmpty = noThinking && fullContent.length > 0 && fullContent.length < PSEUDO_EMPTY_CONTENT_THRESHOLD && !madeProgress
      if (isRealEmpty || isPseudoEmpty) {
        consecutiveEmptyResponseCount++
        if (consecutiveEmptyResponseCount >= EMPTY_RESPONSE_THRESHOLD) {
          // 软兜底：每 3 次连续空响应注入一次事实消息，给 AI 自纠机会
          // 回退硬中断：16 轮回测证明硬中断（return true）会误杀合法探索
          // （AI 在读文件/搜索但无 thinking，属正常快速探索而非死亡螺旋）
          // 保留 debugLog 观测注入次数，便于后续分析退化模式
          const convId = get().currentConversationId
          if (contextGuard.factInjectionCount.convId !== convId) {
            contextGuard.factInjectionCount = { count: 0, convId }
          }
          contextGuard.factInjectionCount.count += 1
          const injectionCount = contextGuard.factInjectionCount.count
          debugLog(`[ReAct] 事实注入 #${injectionCount}，连续空响应 ${consecutiveEmptyResponseCount} 次，迭代 ${iteration + 1}`)

          // 软注入（给 AI 自纠机会）。第四十四轮：触发前提已收敛为"无调用且无结果"，
          // 三种旧分支（有工具调用但无思考）不再可能触发，文案随之收敛
          const factMsg: ChatMessage = {
            id: genId(),
            role: 'user',
            content: isPseudoEmpty
              ? `[事实] 已连续 ${consecutiveEmptyResponseCount} 次迭代仅有短过渡话术，既无思考过程也无工具调用，疑似停滞。当前迭代 ${iteration + 1}。请基于已获取的信息给出结论或方案。`
              : `[事实] 已连续 ${consecutiveEmptyResponseCount} 次迭代既未收到文本内容、思考过程，也未收到工具调用。当前迭代 ${iteration + 1}。`,
            createdAt: Date.now(),
            status: 'done',
            internal: true,
          }
          setMsgs((msgs) => [...msgs, factMsg])
          consecutiveEmptyResponseCount = 0
        }
      } else {
        consecutiveEmptyResponseCount = 0
      }

      // C2（20261102）：预算线/审批卡/无人值守自动停整体退役——竞品的预算单位是
      // 钱（美元/ACU）或上下文窗口占用，没有一家用"内部 token 累计估算"做用户可见
      // 熔断线。删除后行为：长任务继续跑（成本由服务端余额约束——扣费失败终止已有、
      // 低位提醒一行）；死循环由签名熔断拦（3 次干预 4 次断，不变）。
      return false
    }

    /** 直连链路的 LLM 调用（BYOK）：主进程直发用户 base_url，事件流与后端 SSE 同构。
     *  与 callLLM 后端分支的差异点：
     *  ① 注入链在客户端拼接（platform-config 素材：平台提示词/白名单/rules——
     *     后端不再有转发环节可做注入，素材由后端下发、这里组装）；
     *  ② 历史不经后端保存，流终时 direct-report 上报（失败静默——不阻断对话）；
     *  ③ 无计费/无 KeyPool（用户自己的 Key）；无 402 处理。
     *  流式状态机（rAF 节流/工具进度/截断检测/中止语义）与后端分支逐字复用同一套。 */
    async function callLLMDirect(msgs: LLMMessage[], save: boolean, _skipUserSave: boolean, forcedTool?: string | null): Promise<{ content: string; toolCalls: StructuredToolCall[] | null; thinking: string; assistantId: string; usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null }> {
      streamTimedOut = false
      const assistantId = genId()
      setMsgs((msgs) => [
        ...msgs,
        { id: assistantId, role: 'assistant', content: '', createdAt: Date.now(), status: 'streaming' } as ChatMessage,
      ])

      // —— 注入链（客户端拼接）：平台底色提示词 → Agent 人设 → rules → workflow ——
      // 与后端 chat_stream 注入顺序一致（agent 前缀 → 平台底色 → rules → workflow 追加）
      const activeAgent = options?.agentId != null
        ? useAgentStore.getState().agents.find((a) => a.id === options.agentId)
        : undefined
      const platformCtx = await fetchPlatformChatContext(
        useAppStore.getState().project?.rootPath ?? null,
      )
      // 白名单过滤：平台 enabledTools → Agent enabledTools（MCP 工具由 Agent allowed_mcp 管，
      // 后端语义：mcp__ 前缀不受平台白名单限制）
      const mcpAllow = activeAgent?.allowed_mcp ?? null
      const mcpTools = (await loadMcpToolSchemas()).filter((s) => {
        if (mcpAllow == null) return true
        const rest = s.function.name.slice(5)
        const serverName = rest.slice(0, rest.indexOf('__'))
        return mcpAllow.includes(serverName)
      })
      let roundTools = [
        ...getToolsSchema('canvas'),
        ...mcpTools.map((s) => s as never),
      ]
      const roundToolNames = new Set(roundTools.map((t) => (t as { function: { name: string } }).function.name))
      if (platformCtx.enabledTools) {
        const kept = roundTools.filter((t) => {
          const name = (t as { function: { name: string } }).function.name
          return platformCtx.enabledTools!.includes(name) || name.startsWith('mcp__')
        })
        roundTools = kept
      }
      if (activeAgent && Array.isArray(activeAgent.enabled_tools)) {
        const agentTools = new Set(activeAgent.enabled_tools)
        roundTools = roundTools.filter((t) => {
          const name = (t as { function: { name: string } }).function.name
          if (name.startsWith('mcp__')) {
            if (mcpAllow == null || mcpAllow.length === 0) return true
            const parts = name.split('__')
            return parts.length >= 2 && mcpAllow.includes(parts[1])
          }
          return agentTools.size === 0 || agentTools.has(name)
        })
      }
      // 系统提示词拼接：Agent 人设块 + 平台底色 + 规则 → 前置到 messages（与后端注入等价）
      // buildSystemContent 已产出前端 system（含 L1/L2 分层与画板 GATE），后端注入的
      // 平台底色在其前面（_inject_agent_system_prompt + _inject_mode_system_prompt 语义）
      const injectBlocks: string[] = []
      if (activeAgent?.system_prompt) {
        injectBlocks.push(`【Agent: ${activeAgent.name}】\n${activeAgent.system_prompt}`)
      }
      if (platformCtx.systemPrompt) injectBlocks.push(platformCtx.systemPrompt)
      if (platformCtx.rulesText) injectBlocks.push(platformCtx.rulesText)
      const directMessages: Array<Record<string, unknown>> = []
      if (injectBlocks.length > 0) {
        // 注入块替换/前置第一条 system（buildSystemContent 首条恒为 system）
        const first = msgs[0]
        if (first && first.role === 'system') {
          directMessages.push({ role: 'system', content: [...injectBlocks, first.content].filter(Boolean).join('\n\n---\n\n') })
          directMessages.push(...msgs.slice(1).map(serializeDirectMessage))
        } else {
          directMessages.push({ role: 'system', content: injectBlocks.join('\n\n---\n\n') })
          directMessages.push(...msgs.map(serializeDirectMessage))
        }
      } else {
        directMessages.push(...msgs.map(serializeDirectMessage))
      }
      // OpenAI messages 序列化（与后端 _serialize_openai_messages 同构防御：
      // 非法 arguments→{}；images 升级为多模态 parts；tool_calls 透传）
      function serializeDirectMessage(m: LLMMessage): Record<string, unknown> {
        const out: Record<string, unknown> = { role: m.role, content: m.content ?? '' }
        const anyM = m as ChatMessage & { images?: string[]; tool_calls?: unknown[]; tool_call_id?: string }
        if (anyM.images && anyM.images.length > 0) {
          out.content = [
            { type: 'text', text: m.content ?? '' },
            ...anyM.images.map((img) => ({ type: 'image_url', image_url: { url: img } })),
          ]
        }
        if (anyM.tool_calls && Array.isArray(anyM.tool_calls)) {
          out.tool_calls = anyM.tool_calls
        }
        if (m.role === 'tool' && anyM.tool_call_id) {
          out.tool_call_id = anyM.tool_call_id
        }
        return out
      }

      // —— 流式状态机（与后端分支同构——rAF 节流 + handleStreamChunk 语义） ——
      let fullContent = ''
      let fullThinking = ''
      let structuredToolCalls: StructuredToolCall[] | null = null
      let streamUsage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null = null
      let streamFinishReason: string | null = null

      let rafId: number | null = null
      let contentDirty = false
      let thinkingDirty = false
      const flushStreamUpdate = (): void => {
        if (rafId !== null) return
        rafId = requestAnimationFrame(() => {
          rafId = null
          if (!contentDirty && !thinkingDirty) return
          const snapContent = contentDirty ? fullContent : undefined
          const snapThinking = thinkingDirty ? fullThinking : undefined
          contentDirty = false
          thinkingDirty = false
          setMsgs((msgs) =>
            msgs.map((m) =>
              m.id === assistantId
                ? {
                  ...m,
                  ...(snapContent !== undefined ? { content: snapContent } : {}),
                  ...(snapThinking !== undefined ? { thinking: snapThinking } : {}),
                }
                : m,
            ),
          )
        })
      }
      const cancelFlush = (): void => {
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null }
        contentDirty = false
        thinkingDirty = false
      }

      const handleDirectEvent = (json: Record<string, unknown>): void => {
        if (json.error) throw new Error(String(json.error))
        if (json.content && typeof json.content === 'string') {
          fullContent += json.content
          contentDirty = true
        }
        if (json.thinking && typeof json.thinking === 'string') {
          fullThinking += json.thinking
          thinkingDirty = true
        }
        if (contentDirty || thinkingDirty) flushStreamUpdate()
        const tp = json.tool_progress as { tool?: string; name?: string; args_len?: number } | undefined
        if (tp) {
          setMsgs((msgs) => msgs.map((m) => m.id === assistantId
            ? { ...m, toolProgress: { tool: tp.tool ?? tp.name ?? '', argsLen: tp.args_len } }
            : m))
        }
        const tcs = json.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }> | undefined
        if (tcs) {
          structuredToolCalls = tcs.map((tc) => ({
            ...tc,
            type: 'function',
            id: tc.id || `call_${genId()}`,
          }))
        }
        if (json.done) {
          cancelFlush()
          const usage = json.usage as { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number } | undefined
          if (usage && typeof usage.prompt_tokens === 'number') {
            streamUsage = {
              prompt_tokens: usage.prompt_tokens,
              completion_tokens: usage.completion_tokens ?? 0,
              ...(typeof usage.cached_tokens === 'number' && usage.cached_tokens > 0 ? { cached_tokens: usage.cached_tokens } : {}),
            }
          }
          if (typeof json.finish_reason === 'string') streamFinishReason = json.finish_reason
          setMsgs((msgs) =>
            msgs.map((m) =>
              m.id === assistantId
                ? {
                  ...m,
                  content: fullContent,
                  status: 'done' as const,
                  toolProgress: undefined,
                  ...(streamUsage ? { lastUsage: streamUsage } : {}),
                  ...(structuredToolCalls ? { fcToolCalls: structuredToolCalls } : {}),
                }
                : m,
            ),
            isBg() ? {} : { totalTokens: get().totalTokens + estimateTokens(fullContent) },
          )
        }
      }

      // 流超时守卫：120s 无事件中止（每个事件重置；与后端分支 resetStreamTimer 同语义）
      let streamTimer: ReturnType<typeof setTimeout> | null = null
      const resetStreamTimer = () => {
        if (streamTimer) clearTimeout(streamTimer)
        streamTimer = setTimeout(() => {
          streamTimedOut = true
          ctrl.abort() // 走统一 abort 通道（onAbort → directHandle.abort）
        }, 120000)
      }
      resetStreamTimer()
      const wrappedOnEvent = (data: Record<string, unknown>) => {
        resetStreamTimer()
        handleDirectEvent(data)
      }

      // 停止按钮联动：外部 abort（用户点停止/超时守卫）→ 直连 abort。
      // 注意声明顺序：directHandle 先声明（onAbort 闭包引用它），listener 后挂
      let directHandle: ReturnType<typeof directStreamChat>
      const onAbort = () => { directHandle?.abort() }
      ctrl.signal.addEventListener('abort', onAbort)

      directHandle = directStreamChat(
        {
          baseUrl: customModel!.baseUrl,
          apiKey: customModel!.apiKey,
          model: customModel!.model,
          messages: directMessages,
          temperature,
          maxTokens: genMaxTokens,
          tools: roundTools.length > 0 ? (roundTools as unknown as Array<Record<string, unknown>>) : null,
          toolChoice: forcedTool && roundToolNames.has(forcedTool)
            ? { type: 'function', function: { name: forcedTool } }
            : null,
          enableThinking: true,
          convKey: streamConvId != null ? String(streamConvId) : null,
        },
        wrappedOnEvent,
      )

      try {
        await directHandle.promise
      } catch (e) {
        cancelFlush()
        ctrl.signal.removeEventListener('abort', onAbort)
        const err = e as Error
        if (err.name === 'AbortError' || ctrl.signal.aborted) {
          // 用户主动停止/超时：保留已产出内容，标记 interrupted（与后端分支中止语义一致）
          setMsgs((msgs) => msgs.map((m) => m.id === assistantId
            ? { ...m, content: fullContent, status: 'interrupted' as const }
            : m))
        } else {
          throw err
        }
        return { content: fullContent, toolCalls: structuredToolCalls, thinking: fullThinking, assistantId, usage: streamUsage }
      } finally {
        if (streamTimer) clearTimeout(streamTimer)
        ctrl.signal.removeEventListener('abort', onAbort)
        cancelFlush()
      }

      // 截断检测（与后端分支同语义）。断言：structuredToolCalls 在 wrappedOnEvent 闭包中
      // 被赋值，TS 控制流分析不跟踪闭包变更（与后端分支同款注释）
      const finalToolCalls = structuredToolCalls as StructuredToolCall[] | null
      if (streamFinishReason === 'length' && fullContent) {
        const hasToolCalls = (finalToolCalls?.length ?? 0) > 0
        const truncNote = hasToolCalls
          ? '\n\n⚠️ _(输出达到 token 上限被截断，本轮工具调用的参数可能不完整——请重发该批工具调用)_'
          : '\n\n⚠️ _(输出达到 token 上限被截断，点击"继续生成"恢复)_'
        setMsgs((msgs) => msgs.map((m) => m.id === assistantId
          ? { ...m, content: fullContent + truncNote, status: 'interrupted' as const }
          : m))
      }

      // —— 历史上报（后端职责：鉴权 + 收集；不计费）——
      // 用户消息首轮上报（save 且本轮是首轮），助手回复每轮上报；失败静默
      if (save && !isBg()) {
        const convId = streamConvId
        const userMsgs = msgs.filter((m) => m.role === 'user' && !(m.content ?? '').trimStart().startsWith('<volatile_context>'))
        if (userMsgs.length > 0 && streamConvId == null) {
          // 首轮：先上报用户消息建会话（raw 标记版优先——模板胶囊历史可辨识）
          const raw = userMsgs[userMsgs.length - 1]
          const reported = await reportDirectTurn({
            conversationId: null,
            parentMessageId: options?.branchParentMessageId != null ? Number(options.branchParentMessageId) : null,
            role: 'user',
            content: raw.content ?? '',
            rawUserContent: content,
            context: get().conversationContext,
          })
          if (reported?.conversationId) {
            streamConvId = reported.conversationId
            // 前台同步会话列表（与后端分支 conversation_id 事件同构）
            set((s) => {
              const newConvoId = reported.conversationId!
              const exists = s.conversations.some((c) => c.id === newConvoId)
              let newConversations = s.conversations
              if (!exists && s.currentConversationId === null) {
                newConversations = [
                  {
                    id: newConvoId,
                    title: (content || '').slice(0, 20) || '新对话',
                    model_name: null,
                    mode: 'canvas',
                    message_count: 1,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  },
                  ...s.conversations,
                ]
              }
              return { currentConversationId: newConvoId, conversations: newConversations }
            })
          }
        } else if (streamConvId != null && userMsgs.length > 0) {
          // 后续轮次：工具结果以 user 角色进上下文，只上报本轮尾部新增（与后端 _persist_tail_tool_messages 语义近似——
          // 简化为上报本轮新 user 尾注；历史保真度足够恢复会话）
          const raw = userMsgs[userMsgs.length - 1]
          await reportDirectTurn({
            conversationId: streamConvId,
            parentMessageId: null,
            role: 'user',
            content: raw.content ?? '',
            context: get().conversationContext,
          })
        }
        void convId
        // 助手回复上报（含 thinking/usage/finish_reason）
        await reportDirectTurn({
          conversationId: streamConvId,
          parentMessageId: null,
          role: 'assistant',
          content: fullContent,
          thinking: fullThinking || undefined,
          toolCalls: structuredToolCalls ?? undefined,
          usage: streamUsage,
          finishReason: streamFinishReason,
        })
      }

      return { content: fullContent, toolCalls: structuredToolCalls, thinking: fullThinking, assistantId, usage: streamUsage }
    }

    /** 调用 LLM。自定义模型（BYOK）走 Electron 主进程直连（P1 2026-11-02 架构改造：
     *  Key 不出本机、不经后端转发，竞品 Cline/Roo 同款形态）；平台模型走后端
     *  chat/stream（鉴权+计费+KeyPool+历史保存）。两条链路产出同构事件流，
     *  handleStreamChunk 及 ReAct 循环对来源无感知。
     *  直连链路的后端职责：platform-config 下发注入素材 + direct-report 收集历史。 */
    async function callLLM(msgs: LLMMessage[], save: boolean, skipUserSave: boolean = false, forcedTool?: string | null): Promise<{ content: string; toolCalls: StructuredToolCall[] | null; thinking: string; assistantId: string; usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null }> {
      if (customModel && isDesktop()) {
        return await callLLMDirect(msgs, save, skipUserSave, forcedTool)
      }
      // P1 修复（2026-09）：R-3 每次调用复位流超时标志（一轮对话内会多次 callLLM，
      // 上一轮的超时状态不应影响本轮判定）
      streamTimedOut = false
      const assistantId = genId()
      setMsgs((msgs) => [
        ...msgs,
        { id: assistantId, role: 'assistant', content: '', createdAt: Date.now(), status: 'streaming' } as ChatMessage,
      ])

      // 请求超时：90 秒内无响应则中止（推理模型首个 token 可能较慢）
      const timeoutCtrl = new AbortController()
      const timeoutTimer = setTimeout(() => timeoutCtrl.abort(), TIMEOUTS.CHAT_STREAM)

      // 合并外部 abort 和超时 abort
      const onAbort = () => timeoutCtrl.abort()
      ctrl.signal.addEventListener('abort', onAbort)

      let res: Response
      // 第四十八轮：本轮工具名单提前构建——①请求体复用；②发送处校验 forcedTool 是否在
      // 名单内。模型可能幻觉调用 tools 之外的工具名（无 schema，arguments 必为 {}），
      // 若照发 tool_choice 强制该幻觉名，后端白名单过滤后必然 400 整请求阻断
      //
      // 2026-09-21 撤回动态裁剪（决策复盘，终态）：曾按"核心集+已用"裁剪 48→13/28
      // 图省 token，三点否决：①实测全量 48 工具 schema 仅 18.4K token/轮，且列表
      // 位置稳定 → 每轮全量命中 prompt cache（网关实测 cache_read≈90%），实际计费
      // ≈2K 等价/轮——裁剪的动态列表（全量→裁剪→中途加回）反而破坏缓存前缀，
      // 省名义 token 换真金白银的缓存 miss；②全合一画布无主次场景，浏览器/文档
      // 转换/查询类与画布/办公/代码同级（20260914 PRD），"边缘工具"是伪概念；
      // ③工具白名单的正确挂点是 Agent 体系的 enabled_tools（按 Agent 配置收敛），
      // 不是在 callLLM 里静态拍核心集。token 优化的正确杠杆是轮数（append 3000/
      // 批量并行/storyboard 路由引导），不是稳定底座
      // MCP 白名单（2026-10-30）：@Agent 对话时按其 allowed_mcp 过滤 MCP 工具
      // （null/未设 = 全部，语义同 enabled_tools；后端 chat 流也按 allowed_mcp
      // 二次过滤，前端过滤保证 schema 不泄露未授权工具给模型）
      const activeAgent = options?.agentId != null
        ? useAgentStore.getState().agents.find((a) => a.id === options.agentId)
        : undefined
      const mcpAllow = activeAgent?.allowed_mcp ?? null
      const mcpTools = (await loadMcpToolSchemas()).filter((s) => {
        if (mcpAllow == null) return true
        // 工具名格式 mcp__{server}__{tool}
        const rest = s.function.name.slice(5)
        const serverName = rest.slice(0, rest.indexOf('__'))
        return mcpAllow.includes(serverName)
      })
      const roundTools = [
        ...getToolsSchema('canvas'),
        ...mcpTools.map((s) => s as never),
      ]
      const roundToolNames = new Set<string>(
        roundTools.map((t) => (t as { function: { name: string } }).function.name),
      )
      if (forcedTool && !roundToolNames.has(forcedTool)) {
        console.warn(
          `[FC] 强制工具 ${forcedTool} 不在本轮工具集，疑似模型幻觉调用，跳过 tool_choice 强制`,
        )
      }
      try {
        res = await fetch(`${API_BASE_URL}/api/client/chat/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model_id: modelId === 'custom' ? 0 : modelId,
            // 自定义模型直连：后端用此配置转发（绕过模型库/KeyPool，倍率 0 不计费）
            ...(customModel
              ? {
                  custom_model: {
                    model: customModel.model,
                    base_url: customModel.baseUrl,
                    api_key: customModel.apiKey,
                    max_tokens: customModel.maxTokens || 16384,
                  },
                }
              : {}),
            messages: msgs,
            conversation_id: streamConvId,
            // P1-4 消息树：分支锚点（regenerate/edit 建分支时传被替换消息的父 id；
            // 普通追加不传——服务端默认取 active_leaf_id 线性延伸）
            ...(options?.branchParentMessageId != null
              ? { parent_message_id: options.branchParentMessageId }
              : {}),
            temperature,
            save,
            // ReAct 循环后续轮次跳过用户消息保存（已在第一轮保存用户问题，避免重复）
            skip_user_save: skipUserSave,
            // M1 模板标签持久化断层修复：messages 里的 user 消息已被 buildLLMMessages
            // 展开为模板全文（AI 需要全文）；此字段携带原始标记版（{{tpl:id}} 未展开），
            // 后端保存历史与标题优先用它——历史加载后 TemplateTaggedText 重新渲染胶囊。
            // 仅首轮携带（skipUserSave=true 的后续轮次后端不保存用户消息，无需重复传）
            ...(skipUserSave ? {} : { raw_user_content: content }),
            // 原生 function calling：发送工具定义，后端按协议转换
            // MCP 工具：合并用户已启用 MCP 服务器的 schema（mcp__{server}__{tool}）
            tools: roundTools,
            // 第四十七轮：撤掉常驻 parallel_tool_calls:false（四十三轮加的静态禁用）——
            // 后端已透传 FC 控制参数，若继续静态禁用会全局损失并行加速（后端实测 40-70%
            // 延迟回归）。终态 = 常驻并行（快）+ 丢参后动态 tool_choice 降级（准）：
            // 丢参批次由 parse 层拦截 → forceToolNext 设置 → 下一轮 tool_choice 强制
            // 单调用自愈（正是后端注释预留的"对话层动态降级"策略）
            // 第四十五轮：批次参数丢失后的 rut-breaker——上一轮并行批次 {} 丢参且模型
            // 无视"单独重发"指引时，强制本轮只发射指定工具（OpenAI tool_choice 协议，
            // GLM 兼容）。物理上杜绝并行批次，参数不再有丢失窗口；一次性参数（调用方
            // 取用即清）。第四十七轮后端已透传（此前硬编码 "auto" 静默丢弃此参数）
            ...(forcedTool && roundToolNames.has(forcedTool)
              ? { tool_choice: { type: 'function', function: { name: forcedTool } } }
              : {}),
            // 思考模式：GLM-5.x / GLM-4.5+ 等模型返回 reasoning_content
            enable_thinking: true,
            // 应用模式：后端据此注入模式专属系统提示词 + 工具白名单二次过滤
            mode: 'canvas' as const,
            // P1-5 Agent：@Agent 触发的 agent_id，后端注入 Agent system prompt
            agent_id: options?.agentId ?? null,
            // P1-8 Memory：当前项目路径，后端注入项目级规则
            project_path: useAppStore.getState().project?.rootPath ?? null,
            // 对标 Trae：已读文件上下文（后端持久化到 conversation.context）
            context: get().conversationContext,
            // 生成上限：取模型配置的 max_tokens（后台可调）。后端按厂商再次 cap 防超限
            max_tokens: genMaxTokens,
          }),
          signal: timeoutCtrl.signal,
        })
      } catch (e) {
        clearTimeout(timeoutTimer)
        ctrl.signal.removeEventListener('abort', onAbort)
        if (timeoutCtrl.signal.aborted && !ctrl.signal.aborted) {
          throw new Error('请求超时（90 秒内无响应），请检查网络或后端服务')
        }
        throw e
      }

      clearTimeout(timeoutTimer)
      // 修复（2026-10）：此处不再移除 abort 监听。90s 请求超时只管"等响应头"阶段
      // （上面 clearTimeout 已终结），但 onAbort 同时是 SSE 流阶段用户停止的唯一
      // 中断通道——响应头一到就拆桥，思考/输出过程中点停止会"没反应"
      // （ctrl.abort 无人转发 → timeoutCtrl 不 abort → reader 继续读流）。
      // 移除动作下沉到流读取 finally（本次 fetch 生命周期终点）。

      if (!res.ok) {
        // 抛错前移除监听（此路径不经流读取 finally；滞留监听虽因 timeoutCtrl 已废弃
        // 而无行为危害，但重试轮次会累积——补齐生命周期闭环）
        ctrl.signal.removeEventListener('abort', onAbort)
        const errText = await res.text().catch(() => '')
        // 402 积分不足：特殊处理，提示用户充值
        if (res.status === 402) {
          throw new Error('积分余额不足，请充值后再试。点击底部积分栏可购买积分包。')
        }
        throw new Error(`请求失败 ${res.status}: ${errText}`)
      }

      if (!res.body) {
        ctrl.signal.removeEventListener('abort', onAbort)
        throw new Error('响应体为空')
      }

      // 读取 SSE 流（流式超时：120 秒无新数据则中止，适配长推理模型）
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let fullContent = ''
      let fullThinking = ''
      let structuredToolCalls: StructuredToolCall[] | null = null
      let streamTimer: ReturnType<typeof setTimeout> | null = null
      // 真实 usage（done 事件回传，对标 Trae token_usage；预算追踪优先用真实值）
      let streamUsage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null = null
      // finish_reason：检测 max_tokens 截断（"length" = 被截断）
      let streamFinishReason: string | null = null

      // 对标 Trae：流式更新节流 — rAF 合并高频 SSE 增量，避免每个 chunk 触发 setMsgs → 全量重渲染
      // 效果：50 chunks/sec → ~60fps 刷新，减少 80%+ 的 setState 调用
      let rafId: number | null = null
      let contentDirty = false
      let thinkingDirty = false
      const flushStreamUpdate = (): void => {
        if (rafId !== null) return
        rafId = requestAnimationFrame(() => {
          rafId = null
          if (!contentDirty && !thinkingDirty) return
          const snapContent = contentDirty ? fullContent : undefined
          const snapThinking = thinkingDirty ? fullThinking : undefined
          contentDirty = false
          thinkingDirty = false
          setMsgs((msgs) =>
            msgs.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    ...(snapContent !== undefined ? { content: snapContent } : {}),
                    ...(snapThinking !== undefined ? { thinking: snapThinking } : {}),
                  }
                : m,
            ),
          )
        })
      }
      const cancelFlush = (): void => {
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null }
        contentDirty = false
        thinkingDirty = false
      }

      /** 处理 SSE 单行：解析 data 并更新流式状态（content/thinking/tool_calls/conversationId）
       * 保守拆分（不改变行为）：闭包捕获上方 let 声明（fullContent/fullThinking/structuredToolCalls/streamConvId），按引用修改
       * 原循环体内的 continue → 此处 return（等价：跳过当前行） */
      const handleStreamChunk = (line: string): void => {
        // SSE 解析健壮性：
        // 1. 去除 \r 后缀（兼容 CRLF 行尾，部分代理/网关会把 \n 转成 \r\n）
        // 2. 前缀匹配 data:（无空格），再用 slice(5).trim() 兼容 "data: xxx" 和 "data:xxx" 两种变体
        const cleanLine = line.replace(/\r$/, '')
        if (!cleanLine.startsWith('data:')) return
        const data = cleanLine.slice(5).trim()
        if (!data) return

        let json: { error?: string; conversation_id?: number; content?: string; thinking?: string; tool_calls?: StructuredToolCall[]; tool_progress?: { index?: number; name?: string; args_len?: number }; done?: boolean; credits?: number; credits_consumed?: number; usage?: { prompt_tokens?: number; completion_tokens?: number }; finish_reason?: string }
        try {
          json = JSON.parse(data)
        } catch {
          // JSON 解析失败：跳过该行，不中断流（可能是厂商心跳、异常分片或 [DONE] 标记）
          return
        }

        if (json.error) throw new Error(json.error)

        if (json.conversation_id) {
          streamConvId = json.conversation_id
          if (!isBg()) {
            // 前台：更新 currentConversationId + 对话列表
            set((s) => {
              const newConvoId = json.conversation_id ?? 0
              const exists = s.conversations.some((c) => c.id === newConvoId)
              let newConversations = s.conversations
              if (!exists && s.currentConversationId === null) {
                newConversations = [
                  {
                    id: newConvoId,
                    title: s.messages[0]?.content?.slice(0, 20) || '新对话',
                    model_name: null,
                    mode: 'canvas',
                    message_count: s.messages.length,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  },
                  ...s.conversations,
                ]
              }
              return { currentConversationId: newConvoId, conversations: newConversations }
            })
          }
        }
        if (json.content) {
          fullContent += json.content
          contentDirty = true
        }
        // 思考内容：GLM-5.x 的 reasoning_content，实时累加到 message.thinking
        if (json.thinking) {
          fullThinking += json.thinking
          thinkingDirty = true
        }
        // 对标 Trae：节流刷新 — rAF 合并本次 chunk 的 content/thinking 增量
        if (contentDirty || thinkingDirty) {
          flushStreamUpdate()
        }
        // 工具参数生成进度（大参数透传，后端每 512 字符一次已限频）：
        // 模型生成论文级超大 sections/append_blocks 参数期间 content/thinking 均无增量，
        // 不透传则前端零字节到达——转圈无反馈（用户实测焦虑点）
        if (json.tool_progress) {
          const tp = json.tool_progress
          setMsgs((msgs) => msgs.map((m) => m.id === assistantId
            ? { ...m, toolProgress: { tool: tp.name, argsLen: tp.args_len } }
            : m))
        }
        // 原生 function calling：接收结构化工具调用
        // 确保每个 tool_call 有唯一 id：部分 OpenAI 兼容服务（Ollama / LM Studio / 某些国产 API）
        // 不返回 id 字段，导致后端 normalize 时 tool 结果因 tool_call_id 为空被当作孤立消息丢弃，
        // AI 看不到工具返回 → 反复调用同一工具形成死循环。
        if (json.tool_calls) {
          structuredToolCalls = json.tool_calls.map((tc) => ({
            ...tc,
            id: tc.id || `call_${genId()}`,
          }))
          // 观测：SSE 收到原生 FC 工具调用（链路最上游，先于校验/执行）
          toolTraceEvent(
            `SSE 收到 ${structuredToolCalls.length} 个工具调用（原生FC）`,
            structuredToolCalls.map((tc) => ({ tool: tc.function?.name, argsLen: tc.function?.arguments?.length ?? 0 })),
          )
        }
        if (json.done) {
          // 对标 Trae：取消待刷新的 rAF — done 事件直接设置最终 content，避免 rAF 回调冗余覆盖
          cancelFlush()
          // 捕获真实 usage（对标 Trae：预算追踪优先真实值，估算仅回退）。
          // cached_tokens（OpenAI 兼容 prompt_tokens_details 字段）：缓存诊断——
          // 命中时历史重发按 ~1/10 计价，O(n²) 重发的计费焦虑解除；网关不回传
          // 该字段则静默（日志回显"缓存:未知"）
          if (json.usage && typeof json.usage.prompt_tokens === 'number') {
            const usageAny = json.usage as {
              prompt_tokens: number
              completion_tokens?: number
              cached_tokens?: number
              prompt_tokens_details?: { cached_tokens?: number }
            }
            // 20261102 A2：服务端 done 事件已透传顶层 cached_tokens（三协议统一映射）；
            // prompt_tokens_details 分支保留兼容（历史服务端/网关直连场景）
            const cachedRaw = usageAny.cached_tokens ?? usageAny.prompt_tokens_details?.cached_tokens
            streamUsage = {
              prompt_tokens: usageAny.prompt_tokens,
              completion_tokens: usageAny.completion_tokens ?? 0,
              ...(typeof cachedRaw === 'number' && cachedRaw > 0 ? { cached_tokens: cachedRaw } : {}),
            }
            if (typeof cachedRaw === 'number' && cachedRaw > 0 && usageAny.prompt_tokens > 0) {
              debugLog(
                `[缓存] prompt缓存命中 ${cachedRaw}/${usageAny.prompt_tokens} (${Math.round((cachedRaw / usageAny.prompt_tokens) * 100)}%)`,
              )
            }
          }
          // 捕获 finish_reason：检测 max_tokens 截断
          if (json.finish_reason) {
            streamFinishReason = json.finish_reason
          }
          // 后端在 done 消息中携带最新积分余额，直接更新（实时反馈）
          if (json.credits !== undefined) {
            useAuthStore.getState().updateUser({ credits: json.credits })
          }
          // 存储本次消耗的积分到消息上（成本可视化，ZyWork 独有）
          const consumed = json.credits_consumed
          setMsgs(
            (msgs) =>
              msgs.map((m) =>
                m.id === assistantId
                  ? {
                    ...m,
                    content: fullContent,
                    status: 'done' as const,
                    toolProgress: undefined,
                    ...(consumed !== undefined ? { creditsConsumed: consumed } : {}),
                    // 本轮真实 usage（B7：对话末尾上下文占用展示）
                    ...(streamUsage ? { lastUsage: streamUsage } : {}),
                    // 存储 fcToolCalls 供下一轮 LLM 请求使用
                    ...(structuredToolCalls ? { fcToolCalls: structuredToolCalls } : {}),
                  }
                  : m,
              ),
            // totalTokens 仅前台（后台任务 totalTokens 在任务槽由 executeOne 链路维护）
            isBg() ? {} : { totalTokens: get().totalTokens + estimateTokens(fullContent) },
          )
        }
      }

      const resetStreamTimer = () => {
        if (streamTimer) clearTimeout(streamTimer)
        streamTimer = setTimeout(() => {
          // P2-17 修复：超时时同时 abort controller，确保 ctrl.signal.aborted=true，
          // 调用方据此中止后续逻辑，避免执行不完整的工具调用
          // P1 修复（2026-09）：R-3 先置超时标志再 abort——外层 catch 据此区分
          // "流超时/网络中断"与"用户主动停止"，不再误标为 (已停止)
          streamTimedOut = true
          try { reader.cancel() } catch { /* ignore */ }
          try { ctrl.abort() } catch { /* ignore */ }
        }, 120000)
      }
      resetStreamTimer()

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          resetStreamTimer()
          buffer += decoder.decode(value, { stream: true })

          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            handleStreamChunk(line)
          }
        }
      } finally {
        if (streamTimer) clearTimeout(streamTimer)
        // 修复（2026-10）：流读取结束（自然完成/中止/超时）才移除 abort 转发监听，
        // 保证整个 SSE 阶段用户 stop() 都能即时中断 reader.read()
        ctrl.signal.removeEventListener('abort', onAbort)
        // 对标 Trae：流结束/中断时取消待刷新的 rAF，确保后续 setMsgs 不被 rAF 回调覆盖
        cancelFlush()
      }

      // 流自然结束但没收到 done 标记 — 可能在生成中途被截断
      if (fullContent && getMsgs().find((m) => m.id === assistantId)?.status === 'streaming') {
        setMsgs((msgs) =>
          msgs.map((m) =>
            m.id === assistantId
              ? { ...m, content: fullContent + '\n\n⚠️ _(回复已中断)_', status: 'interrupted' as const }
              : m,
          ),
        )
      }

      // 对标 Trae：max_tokens 截断检测——finish_reason="length" 表示输出被 token 上限截断。
      // P10.3 修复：带工具调用的截断此前无任何提示（旧条件 !structuredToolCalls 排除了 FC 场景），
      // 残缺 arguments 会被后端替换为 {} 后引发下轮空参数失败循环。现统一提示——
      // 纯文本：提示"继续生成"；带工具调用：提示本轮工具批次不完整需重发该批调用。
      // structuredToolCalls 在闭包 handleStreamChunk 中赋值，TS 控制流分析不跟踪闭包变更，需断言
      if (streamFinishReason === 'length' && fullContent) {
        const hasToolCalls = ((structuredToolCalls as StructuredToolCall[] | null)?.length ?? 0) > 0
        const truncNote = hasToolCalls
          ? '\n\n⚠️ _(输出达到 token 上限被截断，本轮工具调用的参数可能不完整——请重发该批工具调用)_'
          : '\n\n⚠️ _(输出达到 token 上限被截断，点击"继续生成"恢复)_'
        setMsgs((msgs) =>
          msgs.map((m) =>
            m.id === assistantId
              ? { ...m, content: fullContent + truncNote, status: 'interrupted' as const }
              : m,
          ),
        )
      }

      return { content: fullContent, toolCalls: structuredToolCalls, thinking: fullThinking, assistantId, usage: streamUsage }
    }

    try {
      // 每轮对话重置 search_codebase 使用标志（用于引导 AI 从盲读转向搜索优先）
      resetSearchCodebaseFlag()

      for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
        // 用户中止信号检查
        if (ctrl.signal.aborted) {
          debugLog('[ReAct] 用户已中止，退出循环')
          break
        }
        // P4 软上限收尾：接近迭代上限时注入一次性提示，引导 AI 主动总结（iteration=== 天然只触发一次）
        if (iteration === SOFT_STEP_LIMIT) {
          debugLog('[ReAct] 达到软迭代上限，注入收尾提示')
          const softLimitMsg: ChatMessage = {
            id: genId(),
            role: 'user',
            content: `[事实] 当前已执行 ${iteration + 1} 轮迭代，接近本任务迭代上限（${MAX_ITERATIONS} 轮）。请立即停止新的探索，基于已获取的全部信息给出最终结论或完成剩余必要修改。若任务确实无法在本轮完成，请总结当前进展与后续建议。`,
            createdAt: Date.now(),
            status: 'done',
            internal: true,
          }
          setMsgs((msgs) => [...msgs, softLimitMsg])
        }
        // 任务已被删除：退出循环，避免 AI 输出无处写入造成资源浪费
        if (streamTaskId !== null && !get().tasks.some((x) => x.id === streamTaskId)) {
          debugLog('[ReAct] 任务已被删除，退出循环')
          break
        }

        // 构建消息数组（滑动窗口管理上下文长度）
        // P0-1 缓存断点链（2026-11-01）：请求组装顺序改为——
        //   [system 主提示词] [system 稳定上下文(缓存)] [历史消息…] [<易变上下文+本轮消息>(尾部)]
        // 稳定上下文 = buildStableContext()（项目/树/AGENTS.md/首轮清单，缓存固化）；
        // 易变上下文 = buildContextFresh()（日期/活动文件/已读清单/画板索引，每轮变化）
        // 移入消息流尾部（最后一条 user 消息前置 <volatile_context> 块）——
        // 旧方案第二条 system 每轮变化会打断缓存前缀，整段历史每轮全价重发。
        // P0 auto-compact：带 collector 构建——若三级压缩将丢弃中间消息，异步生成 LLM 结构化摘要
        // 并写入 contextGuard.compactSummaryCache，随后重建 messages 注入摘要（替代"已省略 N 条"机械占位符）。
        // 摘要失败静默降级（占位符兜底）；coveredMsgCount 防止无新消息时重复调用
        const compactCollector: { dropped: LLMMessage[] } = { dropped: [] }
        const msgsSnapshot = getMsgs()
        // P2-3 分层激活状态机（每轮请求组装前执行一次）：
        // 消费上轮工具执行信号（prevLayerTools 含 canvas_* → 窗口续期）+
        // 本轮用户新消息（反向词退出/正向词激活）→ 结果写回 contextGuard.layerActivation，
        // buildSystemContent（下方每次调用）按结果渲染 L2/L3 注入。
        // PRD §10.4 缓存判定：关键词扫描在本函数内执行（3000 字上限已截断），
        // buildSystemContent 的多次重建（压缩重建/抢救重建）直接读状态不再重扫。
        const layerResult = resolveLayerActivation({
          prev: contextGuard.layerActivation,
          iteration,
          taskText: contextGuard.layeredTriggerText,
          newUserContent: newUserContentForLayers,
          executedTools: prevLayerTools,
          videoNodeTouched: contextGuard.videoNodeTouched,
        })
        // videoNodeTouched 一次性消费：它是"首轮用户没提视频但 AI 中途铺 video 分镜"的
        // L3 兜底激活信号。消费后置 false——否则粘性标志会在每次窗口过期后立刻重激活
        // L3，退出条件失效。后续存活交给 canvas_* 续期（建 video 节点本身就是 canvas 调用）
        contextGuard.videoNodeTouched = false
        const layerChanged =
          layerResult.baseActive !== (contextGuard.layerActivation.baseActiveUntil !== null)
          || layerResult.storyActive !== (contextGuard.layerActivation.storyActiveUntil !== null)
          || layerResult.directorActive !== (contextGuard.layerActivation.directorActiveUntil !== null)
        if (layerChanged) {
          debugLog(`[ReAct] P2-3 分层激活：L1=${layerResult.baseActive ? '注入' : '退出'} L2=${layerResult.storyActive ? '注入' : '退出'} L3=${layerResult.directorActive ? '注入' : '退出'}（iteration=${iteration}）`)
        }
        contextGuard.layerActivation = layerResult.next
        // 本轮工具名消费后清空（下轮写入新批次——首轮为空数组，纯初始化判定）
        prevLayerTools = []
        const stableCtx = await buildStableContext()
        const freshContext = await buildContextFresh(iteration)
        // P2-1：压缩会话环境注入（原 compression.ts 内 getState() 读取，行为零变更）——
        // chatMode（TAIL_KEEP 窗口）/convId（缓存归属）/isPathPinned（工作集钉住）/
        // expandTemplate（{{tpl:id}} 模板展开）/onCompacted（压缩 toast）/
        // buildReinjection（压缩后重注入包）
        const compressionEnv = {
          chatMode: get().chatMode,
          convId: get().currentConversationId,
          isPathPinned: (path: string) => useAIStore.getState().isPathPinned(path),
          // 20261102 B1：read_file veryOld 老化摘要带已读区间锚（segments 数据源）
          readIntervalsOf: (path: string) => useAIStore.getState().conversationContext.files[path]?.segments ?? null,
          expandTemplate: (content: string) => expandTemplateTags(content, useAgentStore.getState().agentTemplates),
          onCompacted: (droppedCount: number) => {
            useAIStore.setState({ contextCompacted: { droppedCount, timestamp: Date.now() } })
          },
          buildReinjection: () => buildCompactReinjection(5),
        }
        let messages = buildLLMMessages(msgsSnapshot, buildSystemContent(), MAX_CONTEXT_TOKENS, freshContext, { collector: compactCollector, silent: true, stableContext: stableCtx }, compressionEnv)
        // P1-1 清理前抢救（2026-11-01）：buildLLMMessages 暂存了 pendingDrop 且本轮
        // 跳过了丢弃——注入抢救指令（对标 Anthropic Memory Tool 清理前抢救），
        // AI 在下一条回复中记录仍需引用的关键事实；本条回复会留在 TAIL 窗口内，
        // 下一轮丢弃时这些事实随之保留。消耗一次抢救额度（每会话上限 2 次）。
        const pendingDrop = contextGuard.pendingDrop
        if (pendingDrop && pendingDrop.convId === get().currentConversationId) {
          contextGuard.pendingDrop = null
          contextGuard.salvageUsed++
          const salvageMsg: ChatMessage = {
            id: genId(),
            role: 'user',
            content: `[上下文清理预告] 以下早期内容（约 ${pendingDrop.messageCount} 条消息）即将从你的上下文中清理：${pendingDrop.signatures.map((s) => `\n  - ${s}`).join('')}\n请把其中你**仍需引用的关键事实**（已确定的决策、关键参数值、文件路径与行号、设定名称）用简洁条目记录到你的下一条回复中——下一条回复会被保留，这些事实随后仍可用。不要重新执行任何工具调用，直接输出抢救记录即可。`,
            createdAt: Date.now(),
            status: 'done',
            internal: true,
          }
          setMsgs((msgs) => [...msgs, salvageMsg])
          debugLog(`[ReAct] P1-1 清理前抢救 #${contextGuard.salvageUsed}：注入抢救指令（${pendingDrop.messageCount} 条即将清理）`)
          // 抢救指令已入消息流，重建本轮请求（新消息必须进本轮上下文 AI 才能看到）
          messages = buildLLMMessages(getMsgs(), buildSystemContent(), MAX_CONTEXT_TOKENS, freshContext, { silent: true, stableContext: stableCtx }, compressionEnv)
        }
        if (compactCollector.dropped.length > 0) {
          const convIdForCompact = get().currentConversationId
          const coveredMsgCount = contextGuard.compactSummaryCache?.convId === convIdForCompact ? contextGuard.compactSummaryCache.coveredMsgCount : 0
          if (msgsSnapshot.length > coveredMsgCount) {
            debugLog(`[ReAct] P0 auto-compact：${compactCollector.dropped.length} 条消息将被丢弃，生成 LLM 结构化摘要`)
            const summary = await summarizeDroppedMessages(compactCollector.dropped, convIdForCompact, callLLMLightweight)
            if (summary) {
              contextGuard.compactSummaryCache = { convId: convIdForCompact, summary, coveredMsgCount: msgsSnapshot.length, generatedAt: Date.now() }
              // 摘要就绪后重建（本次构建会读到新 cache，注入 LLM 摘要；silent 防 toast 双发——下方统一发）
              messages = buildLLMMessages(msgsSnapshot, buildSystemContent(), MAX_CONTEXT_TOKENS, freshContext, { silent: true, stableContext: stableCtx }, compressionEnv)
            } else {
              debugLog('[ReAct] P0 auto-compact：摘要生成失败，降级为机械占位符')
            }
            // P2-14：压缩发生时通知用户（dry-run 是 silent，这里统一补发）
            useAIStore.setState({ contextCompacted: { droppedCount: compactCollector.dropped.length, timestamp: Date.now() } })
          }
        }

        // 调用 LLM（每轮都保存 AI 回复到对话历史，后续轮次跳过用户消息保存避免重复）
        // 对标通用 AI Agent 实践：ReAct 循环中每轮 AI 回复都持久化，加载历史时能看到完整对话
        // LLM 临时性错误重试：502/503/504 等厂商网关故障时自动重试（基础设施层，非 AI 决策层）
        const MAX_LLM_RETRIES = 2
        const LLM_RETRY_DELAY_MS = 3000
        let llmRetryCount = 0
        let callResult: { content: string; toolCalls: StructuredToolCall[] | null; thinking: string; assistantId: string; usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null } | null = null
        while (callResult === null) {
          try {
            // 第四十五轮：一次性取用强制工具（取后即清——强制只作用于紧跟失败后的那一轮，
            // 模型恢复单调用节奏后不再干预）
            const forcedTool = forceToolNext
            forceToolNext = null
            callResult = await callLLM(messages, true, iteration > 0, forcedTool)
          } catch (e) {
            const err = e as Error
            // 502 Bad Gateway / 503 SERVICE_BUSY / 504 Gateway Time-out 都是厂商侧临时性故障
            const isRetryable = /502|503|504|SERVICE_BUSY|服务繁忙|Bad Gateway|Gateway Time-out/.test(err.message)
            if (isRetryable && llmRetryCount < MAX_LLM_RETRIES && !ctrl.signal.aborted) {
              llmRetryCount++
              debugLog(`[ReAct] LLM 厂商临时故障，${LLM_RETRY_DELAY_MS / 1000}秒后重试 ${llmRetryCount}/${MAX_LLM_RETRIES}`)
              setMsgs((msgs) =>
                msgs.filter((m, i) =>
                  !(m.status === 'streaming' && i === msgs.length - 1)
                )
              )
              await new Promise(resolve => setTimeout(resolve, LLM_RETRY_DELAY_MS))
              continue
            }
            throw err
          }
        }
        const { content: fullContent, toolCalls: structuredToolCalls, thinking: streamThinking, assistantId, usage: streamUsage } = callResult
        debugLog(`[ReAct] 迭代 ${iteration}, content 长度: ${fullContent.length}, FC工具调用: ${structuredToolCalls?.length ?? 0}, thinking: ${streamThinking.length} 字符`)

        // token 预算追踪（计费对齐口径，w5 修正——w4 净增量口径在无缓存网关下严重低估）：
        // 实测证据（deepseek-v4-flash 网关，2026-09-20）：后台每轮按全量重发计费
        // （~36K input/轮，21 轮 77 万 token），无 cached_tokens 回传 = 无 prompt cache。
        // 净增量口径（w4）只计新增消息，低估真实计费 ~17 倍——预算形同虚设。
        // 计费对齐口径：预算 = Σ 每轮"模型实际处理量"：
        // - 真实 usage 有效（prompt_tokens>0）：累加真实值（含全量重发，与计费一致；
        //   网关有缓存时真实 usage 通常已按折扣后计，仍与账单对齐）
        // - usage 缺失或 0（网关不回传）：累加本轮请求全量估算（无缓存网关下=真实计费；
        //   有缓存网关下高估 = 预算提前熔断，安全方向）
        // 注意：usage 0+0 不可当真值（w4 回归——旧代码 realTokens||est 会被 falsy 0
        // 挤到估算，改成判 streamUsage 后 0+0 也被采信，21 轮全程预算 0）
        const realTokens = streamUsage ? streamUsage.prompt_tokens + streamUsage.completion_tokens : 0
        const estTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0) + estimateTokens(fullContent)
        // P3 消耗归因（PRD §11.3）：estTokens 按消息角色分四类——base（system 消息：
        // 主提示词+稳定上下文）/ history（user/assistant）/ toolResults（tool）；
        // summaries 独立通道（lastSummaryUsage，L3506 单独累入 totalTokensConsumed——
        // realTokens 分摊时必须剔除，防双重计入）。realTokens>0 无法逐消息分解，
        // 按三类 est 占比分摊（总量与计费仍对齐）
        const estBd: TokenUsageBreakdown = { base: 0, history: 0, toolResults: 0, summaries: contextGuard.lastSummaryUsage, cached: 0 }
        for (const m of messages) {
          const t = estimateMessageTokens(m)
          if (m.role === 'system') estBd.base += t
          else if (m.role === 'tool') estBd.toolResults += t
          else estBd.history += t
        }
        const roundBd: TokenUsageBreakdown = realTokens > 0
          ? {
              base: Math.round(realTokens * estBd.base / Math.max(1, estBd.base + estBd.history + estBd.toolResults)),
              history: Math.round(realTokens * estBd.history / Math.max(1, estBd.base + estBd.history + estBd.toolResults)),
              toolResults: Math.round(realTokens * estBd.toolResults / Math.max(1, estBd.base + estBd.history + estBd.toolResults)),
              summaries: estBd.summaries,
              cached: 0,
            }
          : estBd
        const prevBd = useAIStore.getState().usageBreakdown
        useAIStore.setState({ usageBreakdown: {
          base: prevBd.base + roundBd.base,
          history: prevBd.history + roundBd.history,
          toolResults: prevBd.toolResults + roundBd.toolResults,
          summaries: prevBd.summaries + roundBd.summaries,
          // 20261102 A4：缓存命中独立累计（streamUsage.cached_tokens，服务端 A2 透传）。
          // cached 是 input 的抵扣项而非独立消耗类，不参与 realTokens 分摊——单独加
          cached: prevBd.cached + (streamUsage?.cached_tokens ?? 0),
        } })
        if (realTokens > 0) {
          totalTokensConsumed += realTokens
        } else {
          totalTokensConsumed += estTokens
        }
        // C2（20261102）：预算熔断已退役，totalTokensConsumed 仅统计观测
        if (contextGuard.lastSummaryUsage > 0) {
          totalTokensConsumed += contextGuard.lastSummaryUsage
          contextGuard.lastSummaryUsage = 0
        }
        debugLog(`[ReAct] token 累计（观测）: ${totalTokensConsumed}${streamUsage ? ` [真实usage: ${streamUsage.prompt_tokens}+${streamUsage.completion_tokens}${streamUsage.cached_tokens ? ` 缓存命中${streamUsage.cached_tokens}` : ''}]` : ' [估算]'}`)

        // 用户在流式输出期间中止
        if (ctrl.signal.aborted) {
          debugLog('[ReAct] 用户在 LLM 输出期间中止')
          break
        }

        const lastAssistant = [...getMsgs()].reverse().find((m) => m.role === 'assistant')

        // 思考过程：优先用流式 reasoning_content（GLM-5.x），回退到 <think> 标签解析
        if (lastAssistant && !streamThinking) {
          const tagThinking = parseThinking(fullContent)
          if (tagThinking) {
            setMsgs((msgs) =>
              msgs.map((m) => (m.id === lastAssistant.id ? { ...m, thinking: tagThinking } : m))
            )
          }
        }

        // 解析计划：仅当 currentPlan 为空时才用正则解析（todo_write 工具是唯一数据源，避免覆盖）
        // 对标 Trae：todo_write 工具调用 > parsePlan 正则解析，工具数据优先
        const existingPlan = get().currentPlan
        const parsedPlan = (existingPlan.length === 0) ? parsePlan(fullContent) : null
        if (lastAssistant && parsedPlan) {
          const planWithStatus = parsedPlan.map(p => ({ ...p, status: 'pending' as const }))
          // currentPlan + messages 均需路由（setMsgs 内部按 task/top 分流）
          updatePlanFromParse(planWithStatus)
        }

        // 原生 FC 结构化工具调用（P0-2 后唯一路径；文本标签解析已砍除）
        let toolCallsToExecute: Array<ToolCall & { fcId?: string }> = []
        // w1-6：解析失败明细（FC arguments 非法 JSON），回传 AI 自纠
        let parseFailures: string[] = []

        {
          const { parsed, failed } = parseStructuredToolCalls(structuredToolCalls ?? [])
          // 第四十五轮：批次参数丢失 → 下一轮 tool_choice 强制单调用（文本指引打不破
          // 模型重发同样并行批次的惯性，协议强制可以）；无论重试预算是否耗尽都设置——
          // 预算耗尽时注入分支静默，但强制仍能拯救下一轮
          const lostArgs = failed.find((f) => f.kind === 'empty_args')
          if (lostArgs) forceToolNext = lostArgs.name
          toolCallsToExecute = parsed.map((p) => ({ tool: p.tool, args: p.args, fcId: p.id }))
          debugLog(`[ReAct][FC] ${parsed.length} 个原生工具调用:`, parsed.map((p) => p.tool).join(', '))
          toolTraceEvent(
            `FC 解析: ${parsed.length} 个有效${failed.length > 0 ? `，${failed.length} 个未通过校验` : ''}`,
            parsed.map((p) => ({ tool: p.tool, argKeys: Object.keys(p.args ?? {}) })),
          )
          parseFailures = failed.map(
            (f) => `工具 ${f.name} 的调用未被执行：${f.error}。原始内容：${(f.rawArguments || '(空)').slice(0, 300)}`,
          )
        }

        // 第四十五轮：解析干净的一轮重置重试预算——预算语义从"整个会话累计 2 次"改为
        // "连续失败 2 次"。原语义下浏览器长会话中两次偶发批次丢参即永久耗尽预算，
        // 第三次失败时注入分支静默不触发，任务落入"自然结束"静默死亡（实测知乎发文
        // 任务：模型循环 3 轮丢参批次，前 2 轮有注入，第 3 轮无反馈直接结束）
        if (parseFailures.length === 0) parseRetryCount = 0

        if (toolCallsToExecute.length === 0) {
          // w1-6：工具调用全部解析失败 → 回传失败事实让模型修正重发（此前失败调用被静默丢弃，模型不自知）
          if (parseFailures.length > 0 && parseRetryCount < MAX_PARSE_RETRIES) {
            parseRetryCount++
            setMsgs((msgs) => [...msgs, buildParseFailureMsg(parseFailures)])
            debugLog(`[ReAct] ${parseFailures.length} 个工具调用全部解析失败，已回传 AI 重试 (${parseRetryCount}/${MAX_PARSE_RETRIES})`)
            continue
          }
          // 计划自动执行（对标 TraeWork）：AI 刚输出计划文本（无工具调用），
          // phase 切 executing 继续循环，下一轮 system prompt 注入执行指令——无审批等待
          if (parsedPlan && parsedPlan.length > 0) {
            debugLog('[ReAct] 计划已生成，自动进入执行阶段 (phase → executing)')
            setPhaseStream('executing')
            continue
          }
          // 对话即将正常结束（无工具调用且非计划/执行模式）→ 兜底同步 plan 状态：
          // 将残留 running 步骤标记为 done，避免"对话已完成但计划未完成"的 bug
          syncPlanOnComplete()
          // 没有工具调用 → 自然结束（对标 Trae：AI 自主判断完成）
          // P0-2：删意图继续检测与短回复检测——FC 下模型无 tool_calls 即真实结束，
          // 文本协议时代的"想继续但忘写标签"启发式对 FC 是误判噪声（每轮白注入）
          debugLog('[ReAct] AI 未输出工具调用，本轮自然结束')
          break
        }

        // ── 剧本路由硬守卫（2026-09）：L2 强制路由的代码层兜底 ──
        // 实测：AI 收到剧本后仍走手工路径（get_snapshot → add_nodes → 28 次
        // update_node），34 轮 127 万名义 token——其中 95 万是"28K 底座 × 34 轮"
        // 的过路费。走 script_to_storyboard 时后端一次 LLM 出全部分镜+定妆
        // （不占前端预算），前端程序化铺建，轮数坍缩到 ~8 轮。提示词约束
        // （L2"第一个工具调用必须是 canvas_script_to_storyboard"）被无视时，
        // 在首个画板写操作处注入一次事实提醒（不打断执行，AI 可自纠或说明理由）。
        // 触发条件：本会话内检测到剧本类输入 + 尚未调过 storyboard + 本批含
        // 画板建节点操作（add_nodes/add_node/apply_template）。
        if (
          !storyboardRouteSatisfied
          && toolCallsToExecute.some((tc) =>
            tc.tool === 'canvas_add_nodes' || tc.tool === 'canvas_add_node' || tc.tool === 'canvas_apply_template')
        ) {
          if (scriptDetectedInUserMsg) {
            const routeGuardMsg: ChatMessage = {
              id: genId(),
              role: 'user',
              content: `[系统观测] 检测到你在剧本类任务中手工建节点（add_nodes/add_node/apply_template）。系统规范要求：剧本文本类任务第一个画板操作必须是 canvas_script_to_storyboard——它由后端单次 LLM 完成节拍估算+拆段+全部镜头 prompt+资产定妆解析，前端连带铺建定妆图与全部参考边，轮数可从 30+ 压到 ~8 轮。除非 (a) 你刚试过它且明确失败（E_LLM_PARSE/超时），或 (b) 用户指定了特殊分段/节奏，否则请停止手工建节点，改调 canvas_script_to_storyboard。若你确有理由走手工路径，请在下一轮回复中说明后再继续。`,
              createdAt: Date.now(),
              status: 'done',
              internal: true,
            }
            setMsgs((msgs) => [...msgs, routeGuardMsg])
            toolTraceGuard({
              guard: 'oscillation',
              count: 1,
              signatures: toolCallsToExecute.map((tc) => `${tc.tool} (剧本路由未走 storyboard)`),
              message: `剧本类任务手工建节点，注入路由提醒`,
              level: 'warn',
            })
            debugLog('[ReAct] 剧本路由守卫：手工建节点 detected，注入提醒')
          }
          // 无论是否注入提醒，本会话不再重复触发（防连环打断）
          storyboardRouteSatisfied = true
        }
        if (toolCallsToExecute.some((tc) => tc.tool === 'canvas_script_to_storyboard')) {
          storyboardRouteSatisfied = true
        }

        // 死循环兜底：
        // 1. 连续 3 次相同成功调用 → 跳出
        // 2. 连续 5 次相同签名调用（含失败）→ 跳出（防止反复 edit_file 失败后重试）
        //
        // 关键：批量工具调用时，用"所有调用的排序签名组合"做比较
        // 避免 AI 一次发 4 个 read_file，第一个碰巧相同就误判死循环
        const batchSigs = toolCallsToExecute
          .map((tc) => `${tc.tool}:${JSON.stringify(tc.args)}`)
          .sort()
          .join('|')
        // P2-3 分层激活：暂存本批工具名（下一轮请求组装时 resolveLayerActivation
        // 消费——canvas_* 调用是 L2/L3 窗口续期信号）
        prevLayerTools = toolCallsToExecute.map((tc) => tc.tool)
        // 预先拆分：回调（onBreak/onIntervene）与 toolTraceGuard 用逐调用签名列表
        const batchSigList = batchSigs.split('|')
        // 幂等读取豁免（第七十轮）：纯幂等读取工具的重调不算死循环——AI 重调往往
        // 是因为上次结果已被老化截断，它在"等数据"不是"空转"。画板快照老化保留了
        // 节点摘要（见 ageSingleToolResult canvas_get_snapshot 分支），理论上不再需要
        // 重调；但若 AI 仍重调（如要某节点完整 prompt），这是合理行为。
        // 实测教训：豁免后连续重调会永久空转烧 token——所以只豁免"成功死循环"判定
        // （阈值3），失败死循环（阈值5）与迭代上限仍然兜底。
        const isIdempotentReadBatch = toolCallsToExecute.length > 0
          && toolCallsToExecute.every((tc) => tc.tool === 'canvas_get_snapshot')
        // P2-1：签名熔断状态机（lib/agent/loopGuard.ts createLoopGuard，send 闭包级
        // 实例见上方声明）。record 内部按序判定：成功同签名第 3 次 → onIntervene
        // （干预质询注入）；第 4 次 → onBreak('success-loop')（终断文案）；失败同签名
        // 第 5 次 → onBreak('any-loop')。onBreak 完成副作用后抛 LoopGuardBreak，
        // 此处 catch 转 break——与原内联 break 语义一致（终止主循环、历史保留）
        pendingBreakSigs = batchSigs
        pendingBreakSigList = batchSigList
        try {
          loopGuard.record(batchSigs, isIdempotentReadBatch)
        } catch (e) {
          if (!(e instanceof LoopGuardBreak)) throw e
          break
        }
    // 变参连续读取软提醒（2026-09）：纯 canvas_get_snapshot 批次被幂等豁免放行后，
    // AI 可能以不同 include_details 参数连续重刷（每轮全量返回、签名互异，两道
    // 死循环闸全部漏过——实测 6 连拍烧 24 万名义 token）。
    // 档位收紧（2026-09-21 二轮：4/6/7→2/3/4）：快照自防呆已落地（精简快照返回值
    // 附全部节点 ID 清单），第 2 次快照即持有自纠所需的全部信息——无需再留 3 轮
    // 容忍空窗（每轮空窗成本 = 全量重发 40K+，旧三档制守卫本身烧 12 万+ token）
    if (isIdempotentReadBatch) {
      idempotentReadStreak++
      idempotentReadTokenBurn += estTokens
      // thinking 膨胀事实注入（2026-09）：幂等读取 + 超长 thinking 是"用分析代替决策"
      // 的典型形态——读取和思考都不改变画板状态。连续 2 轮命中才注入事实（单轮
      // 豁免：storyboard 审核等场景的首次深度分析是合理的）
      if (streamThinking.length > 3000) {
        idempotentThinkingBloatStreak++
        if (idempotentThinkingBloatStreak === 2) {
          toolTraceGuard({
            guard: 'thinking_bloat',
            count: idempotentThinkingBloatStreak,
            signatures: batchSigList,
            message: `连续 ${idempotentThinkingBloatStreak} 轮快照读取伴随 ${Math.round(streamThinking.length / 1000)}K+ 字 thinking，注入事实`,
            level: 'warn',
          })
          const thinkingBloatMsg: ChatMessage = {
            id: genId(),
            role: 'user',
            content: `[系统观测] 你已连续两轮"快照读取 + ${Math.round(streamThinking.length / 1000)}K 字以上长篇思考"。读取不改变画板状态，思考也不会——你已两次拿到相同的信息，缺的是行动。请压缩后续思考直接行动：改写 prompt（data.prompt 覆盖）→ 补缺失连线（canvas_connect edges 一次传完）→ 输出铺板摘要等用户确认。若确实有未解决的困惑，用一段话向用户说明并求助，不要再读取加分析。`,
            createdAt: Date.now(),
            status: 'done',
            internal: true,
          }
          setMsgs((msgs) => [...msgs, thinkingBloatMsg])
        }
      } else {
        idempotentThinkingBloatStreak = 0
      }
      if (idempotentReadStreak === 2 || idempotentReadStreak === 3) {
        const isFinal = idempotentReadStreak === 3
        toolTraceGuard({
          guard: 'read_streak',
          count: idempotentReadStreak,
          signatures: batchSigList,
          message: `连续 ${idempotentReadStreak} 次快照读取（参数各异，累计约 ${Math.round(idempotentReadTokenBurn / 1000)}K token），注入${isFinal ? '最后通牒' : '强提醒'}`,
          level: isFinal ? 'error' : 'warn',
        })
        // 与「事实注入」同构：role=user + internal 软注入，给 AI 自纠机会
        const readStreakMsg: ChatMessage = {
          id: genId(),
          role: 'user',
          content: isFinal
            ? `[系统警告·最后通牒] 你已连续 ${idempotentReadStreak} 次调用 canvas_get_snapshot。快照是幂等读取，画板状态自上次读取以来没有任何变化——你缺的不是信息，是决策。**立即停止读取**，基于已有信息行动：上一次快照返回的 message 中已附全部节点 ID 清单，把需要的 ID 传入 include_details 一次查齐即可。若你无法决定下一步，直接输出当前进展摘要与你的困惑点向用户求助，不要再调用 canvas_get_snapshot（第 4 次将强制终止任务）。`
            : `[系统观测·强提醒] 你已连续 ${idempotentReadStreak} 次调用 canvas_get_snapshot。快照是幂等读取——画板没变，重读不会带来新信息，每次读取都是全量重读上下文的纯成本。你缺的不是信息而是决策：①上一次快照的 message 已附全部节点 ID——把它们传入 include_details 一次拿到所有完整 prompt；②若上下文里旧快照已老化——节点 id/type/title/status 摘要仍在历史消息中；③若不确定下一步——直接按"改写 prompt → 输出摘要 → 等执行确认"推进。请基于已有信息推进任务，不要再刷快照。`,
          createdAt: Date.now(),
          status: 'done',
          internal: true,
        }
        setMsgs((msgs) => [...msgs, readStreakMsg])
      }
      // token 双阈值：单任务连环快照累计烧过 100K token 时直接升级通牒（慢模型长
      // 上下文下按次计数不够严——每轮重发量大时提前拦截，与次数阈值并行生效）
      if (idempotentReadStreak < 3 && idempotentReadTokenBurn > 100000) {
        idempotentReadStreak = 3
        toolTraceGuard({
          guard: 'read_streak',
          count: idempotentReadStreak,
          signatures: batchSigList,
          message: `快照读取累计约 ${Math.round(idempotentReadTokenBurn / 1000)}K token 超过 100K 阈值，直接升级最后通牒`,
          level: 'error',
        })
        const burnUltimatumMsg: ChatMessage = {
          id: genId(),
          role: 'user',
          content: `[系统警告·最后通牒] 本次任务连环快照读取已累计消耗约 ${Math.round(idempotentReadTokenBurn / 1000)}K token（每次快照全量重读上下文）。上一次快照 message 中已附全部节点 ID——需要详情就把这些 ID 传入 include_details 一次查齐；否则立即基于已有信息行动或输出困惑点向用户求助。再次无进展的连环快照将强制终止任务。`,
          createdAt: Date.now(),
          status: 'done',
          internal: true,
        }
        setMsgs((msgs) => [...msgs, burnUltimatumMsg])
      }
      if (idempotentReadStreak >= 4) {
        // 两次提醒（2/3 前均已有机会）后仍重读——视为读取成瘾性死循环，强制终止。
        // 不走 pushLoopGuardMessage（那是同签名口径），此处按行为守卫单独截停
        toolTraceGuard({
          guard: 'read_streak',
          count: idempotentReadStreak,
          signatures: batchSigList,
          message: `连续 ${idempotentReadStreak} 次快照读取，两次提醒无效，强制终止`,
          level: 'error',
        })
        const terminateMsg: ChatMessage = {
          id: genId(),
          role: 'user',
          content: `⚠ 检测到 AI 连续 ${idempotentReadStreak} 次快照读取（三次提醒均未采纳），已自动停止本次任务。快照是幂等读取，反复读取不改变画板状态——AI 陷入了"读取替代决策"的行为循环。建议：反馈本条给 AI 让其基于已有信息直接行动，或描述具体目标后重试。`,
          createdAt: Date.now(),
          status: 'done',
        }
        setMsgs((msgs) => [...msgs, terminateMsg])
        break
      }
    } else {
      idempotentReadStreak = 0
      idempotentReadTokenBurn = 0
      idempotentThinkingBloatStreak = 0
    }

        // ============ 并行工具执行（已拆分为 executeToolBatch，保持行为一致） ============
        // 注：不自动标记 todo 状态——todo_write 工具是唯一写入者（对标 Trae）
        // 多写入者会导致状态闪烁（auto-mark 与 AI 的 todo_write 冲突）
        // 不做硬熔断（对标 Trae）：强行拦截 explore 工具会破坏信息输入完整性，
        // 导致 AI 基于不完整信息产出。死循环的根因是 formatSingleToolResult 二次截断
        // 制造 meta vs result_data 矛盾（见 tools.ts），治本应消除该矛盾而非掩盖。
        if (toolCallsToExecute.length > 0) {
          const { aborted: toolAborted, validationFailCount, totalCalls, successCalls } = await executeToolBatch(toolCallsToExecute, assistantId, batchSigs)
          if (toolAborted) break
          // 供失败死循环文案分流：本批次是否全部成功（同签名 5 连调但全成功 ≠ 重试失败）
          lastFailureLoopAllSuccess = successCalls === totalCalls
          // 第六十四轮 P2：故障模式检测（批次执行完、下轮请求前——AI 下轮即可看到纠正提示）
          // - error_recurrence：同 tool 同错连续 ≥3（参数微调错误不变——edit_document
          //   5 连败的真实形态，全签名死循环守卫抓不到）→ 落盘 + 注入指引（点名 query_logs）
          // - batch_oversize：单批次 >15 → 仅落盘告警
          // 防抖：同 tool 的 recurrence 告警只注入一次（每 tool 一条，防连环注入刷屏）
          {
            const advices = detectErrorRecurrence(queryRingBuffer({ limit: 200 }))
            for (const adv of advices) {
              toolTraceGuard({
                guard: 'oscillation',  // 事件类型复用：AgentLens 的"same error recurring"模式
                count: adv.count,
                signatures: [`${adv.tool} × ${adv.count} 同错`],
                message: `同错复发检测：${adv.tool} 连续失败中相同错误出现 ${adv.count} 次`,
                level: 'warn',
              })
              if (!recurrenceAdviceSent.has(adv.tool)) {
                recurrenceAdviceSent.add(adv.tool)
                const adviceMsg: ChatMessage = {
                  id: genId(),
                  role: 'user',
                  content: adv.advice,
                  createdAt: Date.now(),
                  status: 'done',
                  internal: true,
                }
                setMsgs((msgs) => [...msgs, adviceMsg])
                debugLog(`[ReAct] 故障检测注入：${adv.tool} 同错复发 ×${adv.count}`)
              }
            }
            for (const adv of detectBatchOversize(totalCalls)) {
              toolTraceGuard({
                guard: 'scope',
                count: adv.count,
                signatures: [`batch=${adv.count} calls`],
                message: `单批次工具调用 ${adv.count} 个，超出合理范围（>40）`,
                level: 'warn',
              })
            }
          }
          // P1 per-step 摘要：扫描本轮新增的大工具结果，后台生成 LLM 摘要（次轮起降级进上下文）
          // P2-1：callLLMLightweight 显式注入（compression.ts 不再读 useAIStore）
          for (const tm of getMsgs()) {
            if (tm.isToolResult) scheduleToolResultSummary(tm, callLLMLightweight)
          }
          // 校验失败熔断：整批全为参数校验拒绝（无成功、无执行类失败）→ 累计；否则清零。
          // 触发阈值即注入用户可见说明并终止循环——止损烧预算的死循环
          const allValidationRejected = totalCalls > 0 && validationFailCount === totalCalls
          if (allValidationRejected) {
            consecutiveValidationFailRounds++
            if (consecutiveValidationFailRounds >= VALIDATION_FAIL_BREAK_THRESHOLD) {
              const breakMsg: ChatMessage = {
                id: genId(),
                role: 'user',
                content: `[系统] 已连续 ${consecutiveValidationFailRounds} 轮工具调用全部因参数校验失败被拒（缺少必填参数/类型不符），且模型未能根据失败反馈自纠。为避免持续消耗 token 预算，本轮任务已自动停止。已执行的操作与对话历史均已保留——可在检查需求描述后重新发起，或直接重试（模型重新生成参数可能恢复正常）。`,
                createdAt: Date.now(),
                status: 'done',
              }
              setMsgs((msgs) => [...msgs, breakMsg])
              debugLog(`[ReAct] 校验失败熔断：连续 ${consecutiveValidationFailRounds} 轮整批校验拒绝，停止循环`)
              break
            }
          } else {
            consecutiveValidationFailRounds = 0
          }
        }

        // 探索预算计数（P1-3）：本轮工具若全是纯探索类（read/list/search）则累加，否则清零；
        // 连续 ≥阈值 轮只探索不产出 → 注入事实提示（每段探索只注入一次）
        // 2026-10-30 对标复盘：阈值 3→5（竞品无轮数机制，3 轮过严催促过早——正常任务读 3 个文件就触发）；
        // web_search 补入计数（原漏洞：连续联网搜索不触发探索预算）
        const EXPLORE_TOOLS = new Set(['read_file', 'list_directory', 'search_codebase', 'search_files', 'research', 'web_search'])
        const isExploreOnly = toolCallsToExecute.length > 0 && toolCallsToExecute.every((tc) => EXPLORE_TOOLS.has(tc.tool))
        if (isExploreOnly) {
          consecutiveExploreTurns++
          if (consecutiveExploreTurns >= EXPLORE_BUDGET_THRESHOLD && !exploreWarningSent) {
            exploreWarningSent = true
            const exploreMsg: ChatMessage = {
              id: genId(),
              role: 'user',
              content: `[事实] 已连续 ${consecutiveExploreTurns} 轮只做读取/搜索而未修改文件或产出结论。当前迭代 ${iteration + 1}。项目结构已在系统上下文中给出，已读文件内容仍在上下文中。现有信息通常已足够支撑方案或修改；若动手后发现关键内容缺失，随时回头补读（重读命中缓存回灌不耗 I/O）——这不算倒退。若确实缺少关键信息，请明确指出缺失点。`,
              createdAt: Date.now(),
              status: 'done',
              internal: true,
            }
            setMsgs((msgs) => [...msgs, exploreMsg])
          }
        } else {
          consecutiveExploreTurns = 0
          exploreWarningSent = false
        }

        // w1-6：部分调用解析失败 → 成功部分已执行完毕，失败部分回传 AI 补发（消息排在工具结果之后，顺序自然）
        if (parseFailures.length > 0 && parseRetryCount < MAX_PARSE_RETRIES) {
          parseRetryCount++
          setMsgs((msgs) => [...msgs, buildParseFailureMsg(parseFailures)])
          debugLog(`[ReAct] ${parseFailures.length} 个工具调用解析失败（其余已执行），已回传 AI 补发 (${parseRetryCount}/${MAX_PARSE_RETRIES})`)
        }

        // ask_user 工具已设置 pendingUserChoice：暂停循环等用户回答。
        // 不暂停会导致两个 bug：
        //  1) 循环继续把"已向用户提问"作为工具结果发给 LLM，AI 不等用户就继续推理
        //  2) 用户点选项 → resolveUserChoice → send(answer) 被开头的 taskStreaming 拦截，选择被丢弃
        // break 后 isStreaming/streamingTasks 被清理，resolveUserChoice 的 send 能正常启动新循环，
        // 用户答案作为新 user 消息注入，AI 在新循环中收到答案继续推理。
        if (get().pendingUserChoice) {
          debugLog('[ReAct] ask_user 已向用户提问，暂停循环等待用户回答')
          break
        }

        // forceBreakLoop 硬中断已拆（2026-11-03 P0）：三重闸移除后无任何写入点，
        // 死信号检测一并删除（调研报告 20261103_调研-上下文机制三重闸与竞品对标）
        // token 预算与空响应检查（已拆分为 checkBudgetAndLoops，保持行为一致）
        // 传入 hasToolCalls：FC 模式下有工具调用不算空响应（对标 Trae ReAct 语义）
        // P3：传入本轮工具结果总字符——结果丰富（≥2000 字符）的快速探索不计入伪空转
        const msgsForEmpty = getMsgs()
        const asstIdxForEmpty = msgsForEmpty.findIndex((m) => m.id === lastAssistant?.id)
        const toolResultChars = msgsForEmpty
          .slice(asstIdxForEmpty >= 0 ? asstIdxForEmpty + 1 : 0)
          .filter((m) => m.isToolResult || (m.content ?? '').includes('<tool_results>'))
          .reduce((n, m) => n + (m.content?.length ?? 0), 0)
        if (checkBudgetAndLoops(fullContent, streamThinking, iteration, lastAssistant, (structuredToolCalls?.length ?? 0) > 0, toolResultChars)) break

        // 继续循环，AI 会收到工具结果并继续推理
      }

      // 刷新对话列表
      void get().loadConversations()
      // 刷新积分余额（后端已扣费）
      void fetchCreditBalance().catch(() => {})
    } catch (e) {
      const err = e as Error
      const aborted = err.name === 'AbortError' || ctrl.signal.aborted
      // P1 修复（2026-09）：R-3 区分流超时与用户停止——AbortError && streamTimedOut
      // 为 120s 流超时（网络中断），按错误处理提示可重试；否则保持原"用户主动停止"行为
      const timedOut = aborted && streamTimedOut
      const lastAssistant = [...getMsgs()].reverse().find((m) => m.role === 'assistant')
      if (lastAssistant) {
        setMsgs((msgs) =>
          msgs.map((m) =>
            m.id === lastAssistant.id
              ? {
                  ...m,
                  status: timedOut ? 'error' : (aborted ? 'done' : 'error'),
                  content: m.content + (timedOut
                    ? '\n\n⚠️ 生成超时/网络中断，可重试'
                    : (aborted ? '\n\n_(已停止)_' : `\n\n⚠️ 请求失败: ${err.message}`)),
                }
              : m,
          )
        )
      }
      // 即使失败也刷新积分（可能部分扣费）
      void fetchCreditBalance().catch(() => {})
    }

    // P5② 遥测：任务完成埋点（步数 = 本任务工具批次次数；本地聚合，上报受开关控制）
    trackTaskDone(taskStepCount)

    // P0-3 本地兜底：任务收尾时防抖落盘会话快照（网络故障时离线恢复的种子）。
    // 3 秒防抖：连续多任务收尾只触发最后一次写盘
    scheduleSessionSnapshot()

    // direction B：循环结束，phase 重置为 idle（无论正常结束还是异常；task/top 分流）
    if (!isBg()) {
      set({ isStreaming: false, abortController: null, phase: 'idle' })
    } else {
      set((prev) => ({
        isStreaming: false,
        abortController: null,
      }))
    }

    // 多任务并行：流式结束清理本任务登记；全局 isStreaming 收敛为「前台任务是否在流式」
    set((prev) => {
      const streamingTasks = { ...prev.streamingTasks }
      const abortControllers = { ...prev.abortControllers }
      if (streamTaskId !== null) {
        delete streamingTasks[streamTaskId]
        delete abortControllers[streamTaskId]
      }
      const activeTaskId = get().activeTaskId
      const foregroundStreaming = activeTaskId
        ? !!streamingTasks[activeTaskId]
        : Object.keys(streamingTasks).length > 0
      const clearGlobal = foregroundStreaming ? {} : { abortController: null }
      if (resolveTarget() === 'task') {
        return {
          streamingTasks,
          abortControllers,
          isStreaming: foregroundStreaming,
          ...clearGlobal,
          tasks: prev.tasks.map((x) => (x.id === streamTaskId ? { ...x, phase: 'idle' as ChatPhase } : x)),
        }
      }
      return { streamingTasks, abortControllers, isStreaming: foregroundStreaming, ...clearGlobal, phase: 'idle' as ChatPhase }
    })
  },

  updateMessage: (id, patch) =>
    set((s) => ({
      messages: s.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    })),

  // 重试指定 AI 回复（mode-aware：用户在当前模式操作的就是顶层 messages）
  // P1-4 消息树（2026-11-01）：不再物理截断——本地截断后重发时带分支锚点
  // （parent_message_id=被重试 user 消息的后端父 id），新回复在服务端挂为
  // 兄弟分支；旧分支完整保留，可用 ‹k/n› 切换器随时切回。
  regenerateMessage: (messageId) => {
    const s = get()
    // 如果正在流式输出，先停止（避免 send 因 isStreaming 直接返回）
    if (s.isStreaming) s.stop()
    const msgs = s.messages
    const idx = msgs.findIndex((m) => m.id === messageId)
    if (idx < 0) return
    // 向前查找最近的普通 user 消息（跳过 toolResult 类型的 user 消息）
    let userIdx = -1
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && !msgs[i].isToolResult) {
        userIdx = i
        break
      }
    }
    if (userIdx < 0) return
    const userMsg = msgs[userIdx]
    // P1-4：分支锚点——被重试的 user 消息在服务端的 parent_id。旧分支 DB
    // 记录保留；新 user 挂同一 parent 成兄弟分支。user 消息来自本轮新建
    // （无 serverParentId）时锚点缺省（服务端取 active_leaf_id 兜底）
    const branchParent = userMsg.serverParentId ?? null
    // 删除该 user 消息及其后的所有消息，并清空当前计划（与新对话流程一致）
    set({ messages: msgs.slice(0, userIdx), currentPlan: [] })
    // 用原 user 消息内容重新触发 send（references 一并保留；send 内部按 mode 路由）
    void get().send(userMsg.content, userMsg.references, {
      branchParentMessageId: branchParent,
    })
  },

  // 编辑用户消息（mode-aware）：替换为新内容，删除原消息及其后的所有 AI 回复，重新触发 send
  // P1-4 消息树（2026-11-01）：同 regenerate——分支锚点重发，旧分支保留可切回
  editUserMessage: (messageId, newContent) => {
    const trimmed = newContent.trim()
    if (!trimmed) return
    const s = get()
    // 如果正在流式输出，先停止
    if (s.isStreaming) s.stop()
    const msgs = s.messages
    const idx = msgs.findIndex((m) => m.id === messageId)
    if (idx < 0) return
    const userMsg = msgs[idx]
    // P1-4：分支锚点（被编辑 user 的服务端 parent_id；编辑版作为兄弟分支落库）
    const branchParent = userMsg.serverParentId ?? null
    // 删除该消息及其后的所有消息，并清空当前计划
    set({ messages: msgs.slice(0, idx), currentPlan: [] })
    // 用新内容重新触发 send（保留原 references）
    void get().send(trimmed, userMsg.references, {
      branchParentMessageId: branchParent,
    })
  },

  // P1-4 消息树：切换分支（‹k/n› 切换器）。后端 switch-branch 仅改
  // active_leaf_id 指针（零删除），随后按新链重新拉取会话详情重建本地列表
  switchBranch: async (leafMessageId) => {
    const convId = get().currentConversationId
    if (convId == null) return
    try {
      await apiFetch(
        `/api/client/chat/conversations/${convId}/switch-branch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ leaf_message_id: leafMessageId }),
        },
        15000,
      )
      // 切换成功：按新链重拉（loadConversation 走激活分支模式）
      await get().loadConversation(convId)
    } catch (e) {
      console.error('[switchBranch] 切换分支失败:', e)
    }
  },

  continueGeneration: (messageId) => {
    // P3-C1：流式中断恢复——在 AI 消息后追加 "请继续" 指令重新触发 send
    const s = get()
    if (s.isStreaming) return
    const msgs = s.messages
    const idx = msgs.findIndex((m) => m.id === messageId)
    if (idx < 0) return
    // 截断到该消息（保留该 AI 回复），追加 "请继续" 指令
    const truncatedMsgs = msgs.slice(0, idx + 1)
    // 对标 Trae：继续生成仅截断消息列表，不清空 plan 工作状态。
    // 用户点击"继续"是恢复被中断的输出，plan 执行进度应保留；
    // 清空会导致 AI 丢失工作上下文，重新生成已完成的规划，浪费 token。
    set({ messages: truncatedMsgs })
    // 用 continue 指令续写（AI 会根据前一条 assistant 消息内容继续）
    void get().send('请继续刚才的输出，不要重复已生成的内容。')
  },

  resolveUserChoice: (answer) => {
    // 对标 Trae 交互卡片：用户点击选项或补充后，清除 pending 状态并发送答案
    set({ pendingUserChoice: null })
    void get().send(answer)
  },

  setPendingUserChoice: (choice) => set({ pendingUserChoice: choice }),

  updatePlanStep: (id, status) =>
    set((s) => {
      const updatedPlan = s.currentPlan.map((p) =>
        p.id === id ? { ...p, status, done: status === 'done' } : p,
      )
      // 同步更新消息中的 plan
      const updatedMessages = s.messages.map((m) =>
        m.plan
          ? { ...m, plan: m.plan.map((p) => (p.id === id ? { ...p, status, done: status === 'done' } : p)) }
          : m,
      )
      return { currentPlan: updatedPlan, messages: updatedMessages }
    }),

  setPlanTodos: (todos) => set((s) => {
    // 对标 Trae TodoWrite：AI 传全量步骤，系统直接替换（不合并、不解析）
    // 单一写入者：todo_write 是 currentPlan 的唯一来源，避免多写入者冲突
    const newPlan = todos.map((t) => {
      const status = t.status ?? 'pending'
      return {
        id: t.id,
        text: t.text,
        done: status === 'done',
        status: status as PlanItem['status'],
      }
    })
    // 同步到最新 assistant 消息的 plan 字段（供历史记录回看）
    const updatedMessages = s.messages.length > 0
      ? s.messages.map((m, i) =>
          i === s.messages.length - 1 && m.role === 'assistant'
            ? { ...m, plan: newPlan }
            : m,
        )
      : s.messages
    return { currentPlan: newPlan, messages: updatedMessages }
  }),

  // ============ 对话历史管理 ============

  loadConversations: async () => {
    const token = useAuthStore.getState().token
    if (!token) return
    // 去重：并发调用时跳过（模式切换/删除等场景易同时触发），避免请求风暴
    if (contextGuard.loadConvInFlight) return
    contextGuard.loadConvInFlight = true
    try {
      // 对标 Trae Work：按当前模式过滤对话列表（Work/Code 历史隔离）
      const mode = useAppStore.getState().mode
      // 使用 apiFetch：内置 429 指数退避重试，避免限流导致列表加载失败
      const data = await apiFetch<Conversation[]>(
        `/api/client/chat/conversations?mode=${mode}`,
        {},
        15000,
      )
      // 双重过滤：前端严格按 mode 过滤（防止后端未重启或旧数据串扰）
      let serverList: Conversation[] = (data ?? []).filter(
        (c: Conversation) => c.mode === mode,
      )
      // 合并：保留本地临时创建但后端尚未返回的条目（避免 loadConversations 覆盖 swapSession 恢复的列表）
      const existingIds = new Set(serverList.map((c) => c.id))
      const localOnly = get().conversations.filter((c) => !existingIds.has(c.id) && c.mode === mode)
      set({ conversations: [...localOnly, ...serverList] })
    } catch (e) {
      console.error('[loadConversations] 异常:', e)
    } finally {
      contextGuard.loadConvInFlight = false
    }
  },

  loadConversation: async (id) => {
    const token = useAuthStore.getState().token
    if (!token) return
    try {
      // P0-3 尾部优先加载（2026-11-01）：首屏只拉最近 TAIL_PAGE 条（tail 模式），
      // 更早历史不预拉——300+ 消息长会话旧方案（循环翻页拉全量）首屏秒级白屏。
      // 更早历史按需补拉：loadOlderMessages(before_id) 供向上滚动触发。
      // 后端 tail/before_id 游标分页见 chat.py get_conversation（P0-3）。
      const TAIL_PAGE = 50
      const data = await apiFetch<{ messages?: ServerMessage[]; has_more?: boolean; context?: { files: Record<string, { content: string; readAt: string; modified: boolean }> } | null }>(
        `/api/client/chat/conversations/${id}?tail=${TAIL_PAGE}`,
        {},
        30000,
      )
      if (!data) return

      // 将后端消息转为前端格式
      // 恢复完整 metadata：thinking 思考过程、fcToolCalls 工具调用、creditsConsumed 积分消耗
      // 对标通用 AI Agent 实践：加载历史时恢复完整的 AI 回复上下文
      // 使用 ServerMessage 类型（types/index.ts 中定义，对齐后端 MessageOut schema）
      const messages: ChatMessage[] = (data.messages ?? []).map((m: ServerMessage) => {
        const meta = m.metadata ?? {}
        return {
          id: `server-${m.id}`,
          role: m.role as 'user' | 'assistant' | 'tool',
          content: m.content,
          createdAt: new Date(m.created_at).getTime(),
          status: 'done' as const,
          // P1-4 消息树：父消息 id + 兄弟数/序号 + 自身 DB id（‹k/n› 切换器数据源）
          serverId: m.id,
          ...(m.parent_id != null ? { serverParentId: m.parent_id } : {}),
          ...(m.sibling_count != null && m.sibling_count > 1 ? { siblingCount: m.sibling_count } : {}),
          ...(m.sibling_index != null ? { siblingIndex: m.sibling_index } : {}),
          // 恢复 thinking 思考过程（GLM-5.x 的 reasoning_content）
          ...(meta.thinking ? { thinking: meta.thinking } : {}),
          // 恢复 fcToolCalls 工具调用（原生 function calling，回传 LLM 用）
          ...(meta.fcToolCalls ? { fcToolCalls: meta.fcToolCalls } : {}),
          // w3-3 多模态：恢复用户消息携带的图片（粘贴/截图输入的缩略图）
          ...(meta.images && meta.images.length > 0 ? { images: meta.images } : {}),
          // P0-3：恢复工具执行结果（role=tool）——internal=true 隐藏 UI 但保留在
          // buildLLMMessages 输出里（AI 继续推理需要工具结果）；fcToolCallId 从
          // metadata.tool_call_id 恢复（关联 assistant 的 fcToolCalls）
          ...(m.role === 'tool' ? {
            internal: true,
            isToolResult: true,
            ...(meta.tool_call_id ? { fcToolCallId: meta.tool_call_id } : {}),
          } : {}),
          // P0-3：中止残篇标记（后端 metadata.aborted）——渲染为"已中止"样式
          ...(meta.aborted ? { status: 'interrupted' as const } : {}),
        }
      })

      set({
        messages,
        currentConversationId: id,
        currentPlan: [],
        totalTokens: 0,
        // direction B：加载历史对话时重置 phase 到 idle
        phase: 'idle',
        // P0-3：游标分页元数据（has_more=true 时上方渲染"加载更早消息"入口）
        olderMessagesCursor: data.has_more
          ? { convId: id, beforeId: messages.length > 0 ? Number(messages[0].id.replace('server-', '')) : null, hasMore: true }
          : null,
        // 对标 Trae：恢复后端持久化的 context（已读文件内容）。
        // P3-2（20261102 二阶 PRD）：全部标 stale——持久化的 content 是会话当时的
        // 磁盘快照，恢复后磁盘可能已变（上次会话后用户/AI 改过、git 操作过）。
        // stale 语义 = buildContext 只注入清单不注入全文，AI 需要时 read_file 拿真现状，
        // 消除"恢复的历史快照 vs 磁盘现状"幻觉（实测 AI 靠行数字符数侦探推理文件状态）。
        conversationContext: (() => {
          const files: AIState['conversationContext']['files'] = {}
          for (const [p, f] of Object.entries(data.context?.files ?? {})) {
            files[p] = { ...f, stale: true }
          }
          return { files }
        })(),
      })
    } catch (e) {
      // P2-20 修复：加载失败时通知用户，而非完全静默
      console.error('[loadConversation] 加载对话失败:', e)
      // P0-3 本地兜底：网络失败时读本地快照离线恢复（.zyctx/session-{id}.json）
      const snapshot = await readSessionSnapshot(id)
      if (snapshot && snapshot.length > 0) {
        set({
          messages: snapshot,
          currentConversationId: id,
          currentPlan: [],
          totalTokens: 0,
          phase: 'idle',
          olderMessagesCursor: null,
          conversationContext: { files: {} },
        })
        const offlineMsg: ChatMessage = {
          id: `offline_${Date.now()}`,
          role: 'assistant',
          content: '⚠️ 服务端连接失败，已从本地快照离线恢复本次会话（部分工具结果可能已截断）。网络恢复后重新打开会话可获取完整历史。',
          createdAt: Date.now(),
          status: 'done',
        }
        set((s) => ({ messages: [...s.messages, offlineMsg] }))
        return
      }
      const errorMsg = {
        id: `err_${Date.now()}`,
        role: 'assistant' as const,
        content: '对话加载失败，请检查网络连接后重试。',
        createdAt: Date.now(),
        status: 'error' as const,
      }
      set((s) => ({ messages: [errorMsg] }))
    }
  },

  // P0-3 尾部优先加载：向上滚动补拉更早历史（before_id 游标）。
  // 拉到的消息前插到 messages（时间线更早）；游标推进到本页最早一条；
  // has_more=false 时置 null（"加载更早"入口消失）。
  loadOlderMessages: async () => {
    const cursor = get().olderMessagesCursor
    const token = useAuthStore.getState().token
    if (!cursor || cursor.beforeId == null || !token) return
    // 并发防抖：拉取中重复触发（滚动事件连发）直接跳过
    if (contextGuard.loadOlderInFlight) return
    contextGuard.loadOlderInFlight = true
    try {
      const PAGE = 50
      const data = await apiFetch<{ messages?: ServerMessage[]; has_more?: boolean }>(
        `/api/client/chat/conversations/${cursor.convId}?tail=${PAGE}&before_id=${cursor.beforeId}`,
        {},
        30000,
      )
      if (!data?.messages?.length) {
        set({ olderMessagesCursor: null })
        return
      }
      const older: ChatMessage[] = data.messages.map((m: ServerMessage) => {
        const meta = m.metadata ?? {}
        return {
          id: `server-${m.id}`,
          role: m.role as 'user' | 'assistant' | 'tool',
          content: m.content,
          createdAt: new Date(m.created_at).getTime(),
          status: 'done' as const,
          // P1-4 消息树：父消息 id + 兄弟数/序号 + 自身 DB id（补拉页同源恢复）
          serverId: m.id,
          ...(m.parent_id != null ? { serverParentId: m.parent_id } : {}),
          ...(m.sibling_count != null && m.sibling_count > 1 ? { siblingCount: m.sibling_count } : {}),
          ...(m.sibling_index != null ? { siblingIndex: m.sibling_index } : {}),
          ...(meta.thinking ? { thinking: meta.thinking } : {}),
          ...(meta.fcToolCalls ? { fcToolCalls: meta.fcToolCalls } : {}),
          ...(m.role === 'tool' ? {
            internal: true,
            isToolResult: true,
            ...(meta.tool_call_id ? { fcToolCallId: meta.tool_call_id } : {}),
          } : {}),
          ...(meta.aborted ? { status: 'interrupted' as const } : {}),
        }
      })
      // 判重兜底：切换会话竞态（拉取期间用户切走）时丢弃本页
      if (get().currentConversationId !== cursor.convId) return
      const existingIds = new Set(get().messages.map((m) => m.id))
      const fresh = older.filter((m) => !existingIds.has(m.id))
      const newBeforeId = fresh.length > 0 ? Number(fresh[0].id.replace('server-', '')) : null
      set((s) => ({
        messages: [...fresh, ...s.messages],
        olderMessagesCursor: data.has_more && newBeforeId != null
          ? { convId: cursor.convId, beforeId: newBeforeId, hasMore: true }
          : null,
      }))
    } catch (e) {
      console.error('[loadOlderMessages] 补拉历史失败:', e)
    } finally {
      contextGuard.loadOlderInFlight = false
    }
  },

  // 纯读预览（2026-10 UI 项 1）：拉取会话消息供弹窗右栏定位列表展示（只取用户
  // 消息——定位"我问过什么"），不切换会话不写 store（loadConversation 是全量切换）
  fetchConversationPreview: async (id) => {
    const token = useAuthStore.getState().token
    if (!token) return []
    try {
      const data = await apiFetch<{ messages?: ServerMessage[] }>(
        `/api/client/chat/conversations/${id}?limit=12`,
        {},
        30000,
      )
      if (!data?.messages) return []
      return data.messages
        .filter((m) => m.role === 'user' && m.content?.trim())
        .map((m) => ({ id: `server-${m.id}`, role: m.role as 'user', content: m.content }))
    } catch {
      return [] // 预览失败静默（弹窗会显示"加载失败"占位）
    }
  },

  newConversation: () => {
    // 对标 Trae 索引层：新对话清空检索索引（自愈过滤已保证跨项目安全，此处做内存卫生）
    resetIndex()
    contextGuard.cachedRefSymbols = null
    set({
      messages: [],
      currentConversationId: null,
      currentPlan: [],
      pendingUserChoice: null,
      totalTokens: 0,
      // direction B：新对话时重置 phase 到 idle
      phase: 'idle',
      // P0-3：新对话清空补拉游标（无更早历史）
      olderMessagesCursor: null,
      // 对标 Trae：新对话清空已读文件 context
      conversationContext: { files: {} },
    })
  },

  deleteConversation: async (id) => {
    // 乐观删除：先从 UI 移除，再发 DELETE 请求
    // 防止 429 期间用户重复点击（UI 已移除 → 按钮消失），且不必等 loadConversations 刷新
    set((s) => ({ conversations: s.conversations.filter((c) => c.id !== id) }))
    // 如果删除的是当前对话，清空消息
    if (get().currentConversationId === id) {
      get().newConversation()
    }
    try {
      // 使用 apiFetch：内置 429 指数退避重试，避免限流导致删除静默失败
      await apiFetch(`/api/client/chat/conversations/${id}`, { method: 'DELETE' })
    } catch (e) {
      // 404 = 后端已不存在（乐观删除的正常情况）；其他错误仅记录，UI 已移除
      console.warn('[deleteConversation] 删除请求失败（UI 已乐观移除）:', e)
    }
  },

  renameConversation: async (id, title) => {
    const trimmed = title.trim()
    if (!trimmed) return
    // 乐观更新本地 conversations
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? { ...c, title: trimmed } : c)),
    }))
    try {
      await apiFetch(`/api/client/chat/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: trimmed }),
      })
    } catch (e) {
      console.warn('[renameConversation] 重命名请求失败:', e)
    }
  },
  }),
  {
    name: 'zycode-ai-store',
    // P1.2 修复：sessionStorage → localStorage。sessionStorage 刷新可恢复但 Electron 重启即清空，
    // 连 currentConversationId 都丢（"重启后消息区空白"根因之一）。localStorage 跨重启保留。
    // 仅存会话 id/计划/审批模式/任务槽（纯数据，体积小），messages 仍不持久化（从后端补全）。
    storage: createJSONStorage(() => localStorage),
    // partialize：仅持久化对话相关状态，运行时状态（isStreaming/abortController/runningCommands 等）不持久化
    partialize: (s) => ({
      currentConversationId: s.currentConversationId,
      currentPlan: s.currentPlan,
      // 命令审批模式跨刷新保持（用户选择后刷新页面仍生效，避免反复切换打断连续工具调用）
      approvalMode: s.approvalMode,
      // 多任务并行：任务槽持久化（纯数据）；activeTaskId 不持久化——刷新后回主会话，任务可再切换恢复
      tasks: s.tasks,
    }),
    onRehydrateStorage: () => (state) => {
      // 刷新后清理僵尸 streaming 消息：isStreaming 不持久化（刷新后 false），
      // 但 tasks 中的消息可能仍是 streaming 状态，导致永久 loading 动画。
      // 将所有 streaming 状态改为 interrupted，让 UI 正确渲染为中断状态。
      if (!state) return
      const fixMessages = (msgs: any[]) => msgs.map((m: any) =>
        m.status === 'streaming' ? { ...m, status: 'interrupted' as const } : m
      )
      if (state.tasks) {
        state.tasks = state.tasks.map((t: any) =>
          t.messages ? { ...t, messages: fixMessages(t.messages) } : t
        )
      }
    },
  },
))

/**
 * 退出状态反向联动（对标 Trae 双向事件流）：
 * runningCommands 原是一次写入的静态快照——保活命令（如 npm install）自然退出后，
 * AI 面板/任务摘要永远显示"运行中"。主进程 pty:exit 到达时按 pid 匹配条目，
 * 写入 exitCode/endedAt，UI 据此渲染"已退出"状态。
 * 非保活命令不在 runningCommands 中，map 无命中即无操作；用户终端会话 pid 不重叠。
 */
if (typeof window !== 'undefined' && 'desktopAPI' in window) {
  window.desktopAPI?.onPtyExit?.((data: { pid: number; exitCode: number }) => {
    useAIStore.setState((s) => {
      const hit = s.runningCommands.some((c) => c.processId === data.pid && c.status !== 'exited')
      if (!hit) return s
      return {
        runningCommands: s.runningCommands.map((c) =>
          c.processId === data.pid && c.status !== 'exited'
            ? { ...c, status: 'exited' as const, exitCode: data.exitCode, endedAt: Date.now() }
            : c,
        ),
      }
    })
  })
}

/**
 * 历史遗留注释（2026-09 清理）：本段描述的三模式会话切换机制已随模式概念一起删除。
 * 现在没有"模式"，只有 Agent 与多任务（tasks 槽位）；流式期间切换任务不终止对话的
 * 能力由 resolveTarget 的 'task'/'top' 两路解析承担（见 send 内实现）。
 */

/** ============ P0-3 本地兜底：会话快照防抖落盘（离线恢复种子） ============
 *  动机：loadConversation 依赖网络。服务端不可达时历史完全丢失（对话数据
 *  只存服务端 DB，无任何本地副本）——用户重启客户端后白屏无历史。
 *  方案：任务收尾（send finally 后）3 秒防抖把当前会话消息快照写入项目
 *  .zyctx/session-{convId}.json；loadConversation 网络失败时读快照恢复 +
 *  toast 提示"离线恢复"。快照只含展示所需字段（content/role/status/时间），
 *  不含 transient/internal 消息（它们只服务当轮推理，无恢复价值）。 */
const SESSION_SNAPSHOT_DEBOUNCE_MS = 3000
let sessionSnapshotTimer: ReturnType<typeof setTimeout> | null = null

function scheduleSessionSnapshot(): void {
  if (sessionSnapshotTimer) clearTimeout(sessionSnapshotTimer)
  sessionSnapshotTimer = setTimeout(() => {
    sessionSnapshotTimer = null
    void writeSessionSnapshot()
  }, SESSION_SNAPSHOT_DEBOUNCE_MS)
}

async function writeSessionSnapshot(): Promise<void> {
  try {
    const s = useAIStore.getState()
    const convId = s.currentConversationId
    const proj = useAppStore.getState().project
    if (convId == null || !proj) return
    const snapshot = s.messages
      .filter((m) => !m.transient && m.status !== 'error')
      .map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
        status: m.status,
        ...(m.thinking ? { thinking: m.thinking } : {}),
        ...(m.fcToolCalls ? { fcToolCalls: m.fcToolCalls } : {}),
        ...(m.fcToolCallId ? { fcToolCallId: m.fcToolCallId } : {}),
        ...(m.isToolResult ? { isToolResult: true, internal: true } : {}),
        ...(m.internal && !m.isToolResult ? { internal: true } : {}),
        ...(m.images?.length ? { images: m.images } : {}),
      }))
    const payload = JSON.stringify({
      convId,
      snapshotAt: new Date().toISOString(),
      messageCount: snapshot.length,
      messages: snapshot,
    })
    await proj.writeFile(`.zyctx/session-${convId}.json`, payload)
  } catch {
    // 写盘失败（只读目录/无项目/权限）：静默——离线恢复是兜底增强，不报错不重试
  }
}

/** P0-3 本地兜底：读取会话快照（loadConversation 网络失败时调用）。
 *  返回 null = 无快照/读取失败（调用方走正常报错路径） */
async function readSessionSnapshot(convId: number): Promise<ChatMessage[] | null> {
  try {
    const proj = useAppStore.getState().project
    if (!proj) return null
    const raw = await proj.readFile(`.zyctx/session-${convId}.json`)
    const parsed = JSON.parse(raw) as { messages?: ChatMessage[] }
    if (!parsed?.messages?.length) return null
    // 快照字段即 ChatMessage 子集，直接透传（未知字段自动带上，向前兼容）
    return parsed.messages.map((m) => ({ ...m, status: m.status === 'streaming' ? 'interrupted' : (m.status ?? 'done') }))
  } catch {
    return null
  }
}

/** ============ P0 auto-compact：LLM 结构化摘要（对标 Claude Code auto-compact / Trae Lakeview） ============
 *  现状：buildLLMMessages 三级压缩丢弃中间消息时只留"已省略 N 条"机械占位符，语义内容全部失忆——
 *  这是事实注入被忽略（soft-bottom ceiling）的根因之一：早期探索发现被丢弃后 AI 重复劳动。
 *  方案：主循环 dry-run 探测将丢弃的消息 → 异步调 LLM 生成结构化摘要 → 缓存 → buildLLMMessages
 *  同步读缓存替换机械占位符。失败静默降级（占位符兜底），不阻塞主流程。 */

/** P0/P1 共用：独立轻量 LLM 调用（不走 callLLM——那会 setMsgs 写主对话 UI）
 *  复用后端流式接口，save=false 不落库、不带 tools；按后端自定义 SSE 格式（data: {content}）解析
 *  修复（回测 2/2 失败排查）：
 *  1. mode 传空串——跳过后端 _inject_mode_system_prompt（code 模式会把整套工具系统提示词
 *     前置注入，污染摘要指令，导致输出 <tool_call> 而非摘要文本；后端 `if payload.mode:` 对空串为 False）
 *  2. modelId 防御——selectedModelId 可能为 'custom'/'auto'/null，非数字直接降级不发起请求
 *  3. 失败详情日志——HTTP 错误码 + 响应体前 300 字符（原来 catch 吞掉错误无法定位根因）
 *  4. 502/503/504 网关故障重试 1 次——回测中摘要失败紧跟主流程"厂商临时故障重试"，属环境性故障
 *  P1-2（2026-11-01）：返回 { text, usage }——摘要调用计入任务预算
 *  （此前漏计，长会话多次压缩的真实成本游离在预算外） */
export async function callLLMLightweight(prompt: string, systemPrompt: string, maxTokens = 800): Promise<{ text: string; usage: { prompt_tokens: number; completion_tokens: number } | null }> {
  const token = useAuthStore.getState().token
  const modelId = useSettingsStore.getState().selectedModelId
  const settingsState = useSettingsStore.getState()
  // 自定义模型：配置完整时同样走直连摘要（免计费）；'auto'/null 仍跳过
  const customModel =
    modelId === 'custom'
      ? settingsState.customModels.find((m) => m.id === settingsState.activeChatCustomId) ?? null
      : null
  if (customModel && (!customModel.model || !customModel.baseUrl)) {
    debugLog('[P0/P1 摘要] 自定义模型配置不完整，跳过摘要降级占位符')
    return { text: '', usage: null }
  }
  if (typeof modelId !== 'number' && !customModel) {
    debugLog(`[P0/P1 摘要] 模型 ID 无效（${String(modelId)}），跳过摘要降级占位符`)
    return { text: '', usage: null }
  }

  const attempt = async (): Promise<{ text: string; usage: { prompt_tokens: number; completion_tokens: number } | null }> => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUTS.SUMMARY_STREAM)
    try {
      const res = await fetch(`${API_BASE_URL}/api/client/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          model_id: typeof modelId === 'number' ? modelId : 0,
          ...(customModel
            ? {
                custom_model: {
                  model: customModel.model,
                  base_url: customModel.baseUrl,
                  api_key: customModel.apiKey,
                  max_tokens: Math.min(customModel.maxTokens || 16384, 2048),
                },
              }
            : {}),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: prompt },
          ],
          conversation_id: null,
          save: false,
          enable_thinking: false,
          // 空串 = 跳过后端模式提示词注入（避免 code 模式工具指令污染摘要指令）
          mode: '',
          max_tokens: maxTokens,
        }),
        signal: ctrl.signal,
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        throw new Error(`summary LLM 请求失败 ${res.status}: ${errText.slice(0, 300)}`)
      }
      if (!res.body) throw new Error('summary LLM 响应体为空')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let out = ''
      // P1-2：done 事件的 usage（后端 stream_chat 统一回传）
      let usage: { prompt_tokens: number; completion_tokens: number } | null = null
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const cleanLine = line.replace(/\r$/, '')
          if (!cleanLine.startsWith('data:')) continue
          const data = cleanLine.slice(5).trim()
          if (!data || data === '[DONE]') continue
          try {
            const json = JSON.parse(data)
            // 流内错误：带出具体内容（原来被内层 catch 吞掉）
            if (json.error) throw new Error(`summary LLM 流错误: ${String(json.error).slice(0, 200)}`)
            if (json.content) out += json.content
            // P1-2：捕获 done 事件的真实 usage（预算计入）
            if (json.done && json.usage) {
              usage = { prompt_tokens: json.usage.prompt_tokens ?? 0, completion_tokens: json.usage.completion_tokens ?? 0 }
            }
          } catch (e) {
            // JSON 解析失败的心跳/分片忽略；流错误向上抛
            if ((e as Error).message.startsWith('summary LLM 流错误')) throw e
          }
        }
      }
      return { text: out.trim(), usage }
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    const result = await attempt()
    if (!result.text) debugLog('[P0/P1 摘要] LLM 返回空内容，降级占位符')
    return result
  } catch (e) {
    const errMsg = (e as Error).message
    // 网关故障重试 1 次（对标主流程 LLM_RETRY；环境性故障延迟后再试）
    if (/502|503|504|Bad Gateway|Gateway Time-out|SERVICE_BUSY|服务繁忙/.test(errMsg)) {
      debugLog(`[P0/P1 摘要] 厂商临时故障，2.5 秒后重试: ${errMsg.slice(0, 150)}`)
      await new Promise((r) => setTimeout(r, 2500))
      try {
        return await attempt()
      } catch (e2) {
        debugLog(`[P0/P1 摘要] 重试仍失败（降级）: ${(e2 as Error).message.slice(0, 200)}`)
        return { text: '', usage: null }
      }
    }
    debugLog(`[P0/P1 摘要] 调用失败（降级）: ${errMsg.slice(0, 200)}`)
    return { text: '', usage: null }
  }
}

/** 压缩后重注入包（对标 Claude Code compact 后白名单重注入，见调用处注释）
 * 数据源全部为系统精确记录（useAppStore.fileChanges / currentPlan），零 LLM 参与、零脑补。
 * P2-1：留驻 useAIStore（读 useAppStore/useAIStore 状态——依赖注入经 compressionEnv.buildReinjection
 * 传入 compression.buildLLMMessages，本函数是注入的实现体）。
 * 返回以 \n 开头的重注入段；无可用信息时返回空串（不产生噪音段落） */
function buildCompactReinjection(recentFilesLimit: number): string {
  const sections: string[] = []
  try {
    // 1) 最近改动文件（按时间倒序取前 N；delete 类型也保留——AI 需知道删过什么防"复活"误判）
    const changes = Object.values(useAppStore.getState().fileChanges)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, recentFilesLimit)
    if (changes.length > 0) {
      sections.push(
        '最近改动文件（系统记录，无需重新探索确认）:\n' +
        changes.map((c, i) => `  ${i + 1}. ${c.path}（${c.type === 'create' ? '新建' : c.type === 'edit' ? '修改' : '删除'}）`).join('\n'),
      )
    }
    // 2) 待办状态（currentPlan 由 todo_write 实时维护）
    const plan = useAIStore.getState().currentPlan
    if (plan && plan.length > 0) {
      const done = plan.filter((p) => p.status === 'done').length
      const running = plan.filter((p) => p.status === 'running').map((p) => p.text)
      const pending = plan.filter((p) => p.status === 'pending').map((p) => p.text)
      const planLines = [`  共 ${plan.length} 项，已完成 ${done} 项`]
      if (running.length) planLines.push(`  进行中: ${running.join('；')}`)
      if (pending.length) planLines.push(`  待办: ${pending.slice(0, 5).join('；')}${pending.length > 5 ? ' 等' : ''}`)
      sections.push('待办状态:\n' + planLines.join('\n'))
    }
    // 3) 已读文件与区间索引（20261102 B2，对齐 Claude Code 结论性记忆 + Cursor 历史文件化）：
    // compact 后"失忆"可精确续取——AI 知道每个文件看过哪几段（segments 数据源），
    // 需要细节时 offset 续读而非全量重读。每文件一行，区间超 4 段截断，≤20 文件防膨胀
    const files = useAIStore.getState().conversationContext.files
    const readIndexLines: string[] = []
    for (const [fpath, entry] of Object.entries(files)) {
      if (readIndexLines.length >= 20) break
      const segs = entry.segments
      if (segs && segs.length > 0) {
        const shown = segs.slice(0, 4).map((s) => `L${s.start + 1}-L${s.end}`).join('/')
        const segStr = segs.length > 4 ? `${shown}/等${segs.length}段` : shown
        readIndexLines.push(`  ${fpath}: 已看 ${segStr}`)
      } else if (!entry.partial) {
        readIndexLines.push(`  ${fpath}: 已全读（${entry.cachedLines ?? '?'} 行）`)
      }
    }
    if (readIndexLines.length > 0) {
      sections.push('已读文件与区间索引（需细节用 read_file offset 续读，禁止全量重读）:\n' + readIndexLines.join('\n'))
    }
  } catch {
    // 重注入是增强项：数据源异常时静默退化为纯摘要（不阻塞压缩主流程）
    return ''
  }
  if (sections.length === 0) return ''
  return '\n\n── 压缩后自动重注入（以下为系统实时记录，可信，无需重新读取确认）──\n' + sections.join('\n')
}

