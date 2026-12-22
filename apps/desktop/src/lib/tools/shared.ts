/**
 * 工具层共享基础件（第六十二轮 B 批拆分）
 *
 * 原 lib/tools.ts（5622 行）按后台管理的 7 个工具分组拆分到 handlers/，
 * 本文件承载跨分组共享的类型与助手：
 *  - 类型：ToolCall / ToolMeta / ToolResult（L0 统一结构化元数据协议）
 *  - 结果构造：failResult / makeMetaLine
 *  - 通用助手：debugLog / actionHint（教学提示衰减）/ stripAnsiCodes
 *  - ToolCtx：分组 handler 的执行上下文契约（executeOneInner 前言局部变量的显式化）
 *
 * 零运行时依赖（useAppStore 仅 type-only 引用），可被任何分组安全 import。
 */

import type { AppMode, FileChange, FileNode } from '@/types'
import type { ToolTrace } from '@/lib/toolTrace'
import type { useAppStore } from '@/store/useAppStore'

/**
 * 调试日志：仅在开发环境（import.meta.env.DEV）输出，生产构建会被 tree-shaking 剔除
 * - 收敛 tools 内散落的 console.log，避免生产环境泄露工具调用细节
 * - 签名对齐 console.log，支持多参数
 */
export function debugLog(...args: unknown[]): void {
  if (import.meta.env.DEV) console.log(...args)
}

/** 教学提示衰减（第五十一轮）：动作类工具的"提示:"行，前 N 次成功调用后停止附带。
 * 依据：同一会话内 AI 已成功执行过该动作 = 已掌握，继续每轮重复提示只烧 token
 * （15 轮迭代 × 3 个动作 × 每条约 40 token 的隐性成本，纯重复无信息增量）；
 * 失败不计入次数（说明还没学会，继续教学）。模块级状态随页面刷新重置——
 * 新会话重新教学，保守正确。常驻保留的是"已附动作后变化摘要"句——
 * 它防的是 1500+ token 的多余 snapshot，每次 10 token 的成本恒定划算 */
const _actionHintBudget = new Map<string, number>()
const ACTION_HINT_MAX = 3
export function actionHint(key: string, text: string, success: boolean): string {
  const used = _actionHintBudget.get(key) ?? 0
  if (used >= ACTION_HINT_MAX) return ''
  if (success) _actionHintBudget.set(key, used + 1)
  return `\n提示: ${text}`
}

/** 工具调用请求 */
export interface ToolCall {
  tool: string
  /** P2 修复（2026-09，C-1）：运行时实际承载 string/number/boolean/object/array
   * （slides/nodes/sections 等结构化参数），旧声明 Record<string, string> 与事实不符，
   * 全链路靠 as unknown as 断言维持——现如实声明，消费方按需收窄 */
  args: Record<string, unknown>
}

/**
 * L0 统一结构化元数据协议：所有工具结果都通过 <meta> 头输出同样结构的 JSON 事实字段。
 *
 * 设计原则（Trae 核心）：
 *  - 纯事实，零指令：字段只描述"发生了什么"，不包含"请你下一步怎么做"的祈使句
 *  - 类型一致：布尔用 true/false，数字不用字符串，未知值填 null，模型可稳定解析
 *  - 分层输出：<meta> 头给 LLM/UI 程序化解析；<L N> 行号/代码块给人类阅读和模型对齐
 */
export interface ToolMeta {
  /** 工具名（冗余但便于单独读 meta 时知道来源） */
  tool: string
  /** 是否成功（事实判断，不含"错误类型建议"） */
  success: boolean
  /** 作用目标：create_file/edit_file/delete_file/read_file=文件路径；run_command=命令；list_directory=目录路径 */
  target: string
  /** 结果分类码（事实型，不枚举所有可能，避免漂移） */
  category: 'created' | 'edited' | 'deleted' | 'read' | 'listed' | 'ran' | 'rejected' | 'pending' | 'missing_arg' | 'not_found' | 'not_supported' | 'duplicate' | 'error' | 'invalid_path' | 'invalid_arg' | 'viewed' | 'modified' | 'failed' | 'conflict' | 'browser' | 'diff'
  /** 相关字符规模（文件读写/列表返回：字符数；命令：stdout+stderr 总字符），未知 0 */
  shown_chars: number
  /** 相关总行数（文件：返回内容行数；目录：条目数；命令：stdout+stderr 合计行数），未知 0 */
  shown_lines: number
  /** 总数（文件：总行数；目录：总条目数；命令：总输出行数；批处理：总处理数），未知 0 */
  total: number
  /** 是否有"未返回的后续"（文件 has_more、长输出截断、批处理部分成功）。模型据此自行决策，不应写成指令 */
  has_more: boolean
  /** 下一段继续时的 offset 建议（纯事实数字），模型可自由修改步长或直接跳过；没有时为 null */
  next_offset: number | null
  /** 结构化错误码（与 success=false 配合）：模型可用作条件判断；null 表示无错误 */
  err_code: 'E_MISSING_ARG'
    | 'E_SCHEMA'
    | 'E_FILE_NOT_FOUND'
    | 'E_FILE_EXISTS'
    | 'E_OLD_TEXT_NOT_FOUND'
    | 'E_OLD_TEXT_NOT_UNIQUE'
    | 'E_BINARY_FILE'
    | 'E_APP_STATE_FILE'
    | 'E_PATHS_FORMAT'
    | 'E_BATCH_LIMIT'
    | 'E_NO_PROJECT'
    | 'E_DANGEROUS_COMMAND'
    | 'E_COMMAND_REJECTED'
    | 'E_COMMAND_NOT_SUPPORTED'
    | 'E_STALLED'
    | 'E_UNKNOWN_TOOL'
    | 'E_UNKNOWN'
    // P6②（gap-roadmap）：run_tests——无测试框架 / 用例失败（失败非执行错误，结构化带出）
    | 'E_NO_TEST_FRAMEWORK'
    | 'E_TESTS_FAILED'
    | 'E_CANVAS_NOT_READY'
    | 'E_ADD_NODE'
    | 'E_NODE_NOT_FOUND'
    | 'E_CONNECT'
    | 'E_TEMPLATE'
    | 'E_LAYOUT'
    | 'E_CANVAS_CREATING'
    | 'E_CANCELLED'
    | 'E_NO_MODEL'
    // P2-7（2026-09）：canvas_execute 失败原因细化——AI 按 err_code 走对恢复路径
    // busy=等待 / upstream_pending=先执行上游 / not_executable=选对节点 / exec_error=读 message 排查
    | 'E_BUSY'
    | 'E_UPSTREAM_PENDING'
    | 'E_NOT_EXECUTABLE'
    | 'E_EXEC_ERROR'
    | 'E_LLM_PARSE'
    | 'E_NO_BROWSER'
    | 'E_NO_ELECTRON'
    | 'E_PTY_FAIL'
    | 'E_NO_SESSION'
    | 'E_ACTION_FAILED'
    | 'E_WAIT_TIMEOUT'
    // P1 修复（2026-09）：MCP 远程结果超 8000 字符被截断（success=true 但尾部丢弃，模型据此缩小查询范围）
    | 'E_MCP_TRUNCATED'
    // P0 修复（2026-11-11）：MCP server 响应 content 为空且无结构化字段——不再静默
    // 包装成"成功但空"，模型可据此检查 server 日志/上游 token/网络后重试
    | 'E_MCP_EMPTY_RESULT'
    // 双写防线（2026-09）：canvas_update_node append_prompt 落在已有 300+ 字 prompt 上
    // 被拦截（AI 需确认追加意图或改用 rewrite_prompt 覆盖）
    | 'E_APPEND_ON_WRITTEN'
    // P0-A（2026-09）：rewrite_prompt 空值 / 超 3000 字上限
    | 'E_REWRITE_EMPTY'
    | 'E_REWRITE_TOO_LONG'
    // P1-6（2026-10）：append_prompt 超 3000 字上限（原仅批量管线拦截，双管线合一后统一）
    | 'E_APPEND_TOO_LONG'
    // P1-C（2026-09）：canvas_batch_update 批次超限（>8）/ 全部失败
    | 'E_BATCH_TOO_LARGE'
    | 'E_BATCH_ALL_FAILED'
    // A1/A3/H（2026-11-04）：connect 失败原因细分 / 边不存在 / apply_template 清画板防线
    | 'E_CONNECT_NOT_WF'
    | 'E_CONNECT_SHOT_TARGET'
    | 'E_CONNECT_SHOT_SOURCE'
    | 'E_EDGE_NOT_FOUND'
    | 'E_APPLY_WILL_CLEAR'
    // A4 补强（2026-11-04）：AI 删除含产物节点需用户确认
    | 'E_DELETE_CONFIRM'
    | null
  /** 扩展字段（各工具按需附加） */
  ext?: Record<string, unknown>
}

/** 工具执行结果 */
export interface ToolResult {
  tool: string
  success: boolean
  /**
   * message 规则（陈述语气，事实导向）：
   *  - 只陈述"发生了什么"，不用"请你" / "应该" / "建议" / "必须"等祈使句
   *  - 不在 message 里重复 <meta> 里的结构化数字（如 shown_lines/total 等）
   *  - 操作建议放到 TOOL_DEFINITIONS 的 L3 偏好中，只说一次
   */
  message: string
  /** 摘要（如 "create_file index.html"） */
  summary: string
  /**
   * 完整返回体：
   *  第 1 行总是 <meta>{...}</meta>（JSON 字符串，对应 ToolMeta）
   *  之后是工具的可视化内容（文件原文带 <L N> 行号、stdout 代码块等）
   *  失败时也需含 <meta> 以保证 LLM 可用一致格式读取事实
   */
  data?: string
  /** 进程 ID（run_command 超时时返回） */
  processId?: number
  /** 是否超时（需结合 stillRunning 判断：true 且 stillRunning=进程仍在跑；true 且无 stillRunning=已被 kill） */
  timedOut?: boolean
  /** 是否停滞超时（命令卡在交互式提示被强制终止，AI 应换非交互参数重试） */
  stalled?: boolean
  /** 命令仍在运行未被 kill（保活命令：安装/构建/dev server；终端可接管查看/交互） */
  stillRunning?: boolean
  /** 原始命令（run_command 专用） */
  command?: string
  /** P3-1: Diff 内容（edit_file 专用，供 UI 预览） */
  diff?: string
  /** P1-2: 命令审批状态 */
  approvalStatus?: 'auto' | 'approved' | 'rejected' | 'pending'
  /**
   * 自动放行标记（run_command 专用）：
   * 当审批模式为 auto/full 且命令原本为 modify/dangerous 级、被降级为 safe 自动放行时置 true，
   * 供 UI 在命令展示处显示"自动放行"绿色徽章。原生 safe 命令此字段为 undefined。
   */
  trustBypass?: boolean
  /** 退出代码（run_command 专用） */
  exitCode?: number
  /** 结构化元数据（部分工具如 web_search/parse_document/generate_chart/mcp__ 返回，供 UI 渲染） */
  meta?: ToolMeta
  /** 失败错误码（failResult 透传；主循环据此识别「校验类失败」做连续失败熔断） */
  errCode?: string
  /** 可读内容（与 data 互斥，部分工具直接返回文本内容而非 <meta> 头格式） */
  content?: string
}

/** 把 ToolMeta 转成固定格式的 <meta> 头行（末尾不带换行） */
export function makeMetaLine(meta: ToolMeta): string {
  return '<meta>' + JSON.stringify(meta) + '</meta>'
}

/** P2 修复（2026-09，C-1）：args 放宽为 unknown 后的字符串取值辅助。
 * 非字符串/undefined 返回 undefined，不抛错——schema 校验层（validateToolArgs）
 * 已拦截缺参，此 helper 仅为类型收窄，运行时取值语义与放宽前一致 */
export function argStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' ? v : undefined
}

/** 同上，数组参数取值辅助 */
export function argArr(args: Record<string, unknown>, key: string): unknown[] | undefined {
  const v = args[key]
  return Array.isArray(v) ? v : undefined
}

/** 失败结果也需要带 <meta> 头的事实信息 —— 集中构造避免重复。
 *  message 保持陈述语气，不含建议；错误分类写在 meta.err_code。 */
export function failResult(params: {
  tool: string
  target: string
  category: ToolMeta['category']
  err_code: ToolMeta['err_code']
  message: string
  summary?: string
  extra?: Partial<ToolMeta>
  ext?: Record<string, unknown>
}): ToolResult {
  const meta: ToolMeta = {
    tool: params.tool,
    success: false,
    target: params.target,
    category: params.category,
    shown_chars: 0,
    shown_lines: 0,
    total: 0,
    has_more: false,
    next_offset: null,
    err_code: params.err_code,
    ...(params.extra ?? {}),
    ext: params.ext,
  }
  return {
    tool: params.tool,
    success: false,
    message: params.message,
    summary: params.summary ?? params.tool,
    data: makeMetaLine(meta),
    // 错误码透传到顶层：主循环不解析 <meta> 即可识别校验类失败（E_MISSING_ARG/E_SCHEMA），
    // 用于「连续全批次校验失败」熔断计数
    errCode: params.err_code ?? undefined,
  }
}

/** 清理命令输出中的 ANSI 转义码和控制字符，避免干扰 AI 解析
 *  PTY 模式下不再产生 CLIXML，但保留 ANSI 剥离（颜色/光标/OSC 等）
 */
export function stripAnsiCodes(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text
    // CSI 序列（颜色、光标等）。参数字符类含 ?（P3 修复 2026-11-11）：
    // DECSET/DECRST 私有模式序列（\x1b[?25h 光标恢复、\x1b[?1049h 备屏切换）
    // 的中间字节是 ?，此前缺漏致转义序列泄漏进模型结果
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')         // OSC 序列（终端标题等）
    .replace(/\x1b[()][AB012]/g, '')             // 字符集切换
    .replace(/\r\n/g, '\n')                      // Windows CRLF → LF
    .replace(/\r/g, '\n')                        // 单独 \r → \n
    .replace(/[\x00-\x08\x0e-\x1f]/g, '')       // 其他控制字符（保留 \t \n）
}

/**
 * 分组 handler 执行上下文：原 executeOneInner 前言局部变量的显式化。
 * case 体从 tools.ts 原样迁移，通过解构拿到同名标识符——语义与迁移前完全一致。
 */
export interface ToolCtx {
  /** 当前工具名（switch 分发键） */
  tool: string
  /** 工具参数（已过 edit_document enum 修复与 schema 校验）。
   *  P2 修复（2026-09，C-1）：与 ToolCall.args 同步放宽为 unknown——
   *  slides/nodes/sections 等结构化参数在运行时以对象/数组形态到达 handler */
  args: Record<string, unknown>
  /** executeOneInner 开头捕获的 useAppStore 快照（原 const app） */
  app: ReturnType<typeof useAppStore.getState>
  /** ARG_ALIASES.path 解析后的路径参数（原 const path） */
  path: string
  /** 结果摘要（原 const summary） */
  summary: string
  /** 工具观测链（步骤/耗时/成败） */
  t: ToolTrace
  /** 发起模式（文件缓存与项目句柄路由键） */
  streamMode: AppMode | undefined
  /** 用户停止信号（文件操作类工具在关键步骤前检查并提前返回） */
  signal: AbortSignal | undefined
  /** 文件变更记录（路由到发起模式，原前言闭包） */
  recordChange: (change: FileChange) => void
  /** 解析发起模式的文件缓存与项目句柄（原前言闭包） */
  resolveSlot: () => {
    fileContents: Record<string, string>
    project: ReturnType<typeof useAppStore.getState>['project']
    isGitRepo: boolean
  }
  /** 解析发起模式的项目树（无项目时降级默认工作目录，原前言闭包） */
  resolveTree: () => Promise<FileNode | null>
}

/** 分组 handler 签名：接收上下文返回结果 */
export type ToolHandler = (ctx: ToolCtx) => Promise<ToolResult>
