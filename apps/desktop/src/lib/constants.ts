/**
 * 全局常量（P1-5，2026-10 收敛）
 *
 * 背景：超时/重试魔法数字散落在 8 个文件 15 处——office 5 处、agents 3 处、
 * tools/mcpServers/canvas/terminal/fileOps/browserRegistry/useAuthStore 各 1 处。
 * 同类请求超时各自为政（同是工具调用有 30s/120s 两版），调一处忘一处。
 * 统一收敛后按语义分组，调整即全量生效。
 */

export const TIMEOUTS = {
  /** apiFetch 默认超时（普通 CRUD 请求，useAuthStore） */
  API_DEFAULT: 10_000,
  /** 后端工具调用常规超时（文档解析/表格查询/MCP 列表等） */
  TOOL_CALL: 30_000,
  /** 后端工具调用慢通道（MCP 爬虫类 call_tool / LLM 分镜解析 / 文档转换
   *  COM 冷启动）——2026-09 起从 30s 放宽，避免本可成功的长调用被误判失败 */
  TOOL_CALL_SLOW: 120_000,
  /** PTY 命令执行（terminal 工具，runCommandPty） */
  PTY_COMMAND: 15_000,
  /** PTY 探测类快命令（fileOps 环境探测等） */
  PTY_PROBE: 10_000,
  /** 浏览器慢页面等待上限（browserRegistry 竞速兜底，非 abort） */
  BROWSER_SLOW_PAGE: 6_000,
  /** LLM 流式对话首响应超时（useAIStore send；推理模型首 token 可能较慢） */
  CHAT_STREAM: 90_000,
  /** 后台摘要生成超时（useAIStore compressMessage 降级占位） */
  SUMMARY_STREAM: 60_000,
} as const

/** 429 限流指数退避重试上限（useAuthStore apiFetch） */
export const API_MAX_RETRIES = 3
