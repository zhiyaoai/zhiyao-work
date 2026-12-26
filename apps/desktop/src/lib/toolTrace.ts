/**
 * 工具调用链路观测器（第六十四轮重构：双写 + 持久化 + 环形缓冲）
 *
 * 设计依据：对齐 Claude Code agentdev JSONL v1.0.0 + Local Logs Console token-aware 查询。
 * 此前仅 console.groupCollapsed，刷新即灭——5 连败事故时完整 args 原文永远丢失，
 * 诊断只能靠推断。现改为三路输出：
 *
 * 1. console（保留）：开发态即时观测，与原版形态一致（[zytrace #N] 可折叠分组）
 * 2. IPC → 主进程 JSONL：append-only 崩溃安全，~/.zhiyaow/logs/trace-YYYYMMDD.jsonl，
 *    保留 7 天，自动脱敏密钥/令牌，可用 jq 分析
 * 3. 内存环形缓冲（最近 1000 事件）：query_logs 工具的数据源，AI 自纠查询用
 *
 * 事件 schema（对齐 Claude Code）：
 *   { event_id, correlation_id, timestamp, level, type, data }
 * correlation_id 串联同一工具调用的 begin→step→done 三段。
 *
 * 批量提交：step 攒入 pending 队列，done 时一次性 IPC 提交（减少 IPC 次数）。
 * 兜底：队列超 50 条或 2 秒未提交则自动 flush。
 */

export interface LogEvent {
  event_id: string
  correlation_id: string | null
  timestamp: string
  level: 'debug' | 'info' | 'warn' | 'error'
  type: string
  data: unknown
}

// ============ 内存环形缓冲（P1: query_logs 数据源） ============

const RING_CAPACITY = 1000
const ringBuffer: LogEvent[] = []
let ringSeq = 0

/** 查询内存环形缓冲（query_logs 工具调此） */
export function queryRingBuffer(opts: {
  tool?: string
  level?: 'debug' | 'info' | 'warn' | 'error'
  since?: string
  correlation_id?: string
  limit?: number
}): LogEvent[] {
  let events = [...ringBuffer]
  if (opts.correlation_id) {
    events = events.filter((e) => e.correlation_id === opts.correlation_id)
  }
  if (opts.level) {
    const rank = { debug: 0, info: 1, warn: 2, error: 3 } as const
    const min = rank[opts.level]
    events = events.filter((e) => {
      const r = rank[e.level as keyof typeof rank] ?? 0
      return r >= min
    })
  }
  if (opts.tool && opts.tool !== 'all') {
    events = events.filter((e) => {
      if (typeof e.data !== 'object' || e.data === null) return false
      const d = e.data as Record<string, unknown>
      return typeof d.tool === 'string' && d.tool.includes(opts.tool!)
    })
  }
  if (opts.since) {
    const sinceTime = new Date(opts.since).getTime()
    events = events.filter((e) => new Date(e.timestamp).getTime() >= sinceTime)
  }
  if (opts.limit && events.length > opts.limit) {
    events = events.slice(-opts.limit)
  }
  return events
}

/** 推入环形缓冲（先进先出，超容量丢弃最旧） */
function pushToRing(ev: LogEvent): void {
  ringBuffer.push(ev)
  if (ringBuffer.length > RING_CAPACITY) {
    ringBuffer.splice(0, ringBuffer.length - RING_CAPACITY)
  }
}

// ============ IPC 批量提交队列 ============

const pendingQueue: LogEvent[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
const FLUSH_THRESHOLD = 50
const FLUSH_INTERVAL_MS = 2000

/** 生成 UUID（无需 crypto 依赖，时间戳+随机数足够日志去重） */
function genId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 批量提交队列到主进程 JSONL 文件 */
function flushPending(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (pendingQueue.length === 0) return
  const batch = pendingQueue.splice(0)
  try {
    window.desktopAPI?.logWrite?.(batch)
  } catch {
    // IPC 失败不能影响业务
  }
}

/** 入队一个事件：推环形缓冲 + 攒批量队列 */
function enqueue(ev: LogEvent): void {
  pushToRing(ev)
  pendingQueue.push(ev)
  if (pendingQueue.length >= FLUSH_THRESHOLD) {
    flushPending()
  } else if (!flushTimer) {
    flushTimer = setTimeout(flushPending, FLUSH_INTERVAL_MS)
  }
}

// ============ console 双写（保留原版形态） ============

let traceSeq = 0

function isTraceEnabled(): boolean {
  try {
    return localStorage.getItem('zy-trace') !== 'off'
  } catch {
    return true
  }
}

/** 深度安全展示：base64/长字符串截断、数组限项、对象限深——日志永不爆屏 */
function displayable(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length > 48) {
      const isB64ish = /^[A-Za-z0-9+/=]+$/.test(value.slice(0, 32))
      return `${value.slice(0, 48)}…(len=${value.length}${isB64ish ? ' base64' : ''})`
    }
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > 6) {
      return [...value.slice(0, 6).map((v) => displayable(v, depth + 1)), `…(${value.length} 项)`]
    }
    return value.map((v) => displayable(v, depth + 1))
  }
  if (value && typeof value === 'object') {
    if (depth >= 3) return '{…}'
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
      out[k] = displayable(v, depth + 1)
    }
    return out
  }
  return value
}

export interface ToolTrace {
  /** 链路节点：决策点事实（读盘来源/校验结果/请求体摘要/响应状态） */
  step(label: string, data?: unknown): void
  /** 收尾：按 success 染色（绿/红），失败分组强制展开 */
  done(success: boolean, message: string, result?: string): void
}

/** 工具调用入口：开一个可折叠分组；返回贯穿本次调用的 trace 句柄 */
export function toolTraceBegin(tool: string, args: Record<string, unknown>, streamMode?: string): ToolTrace {
  const seq = ++traceSeq
  const correlationId = genId()
  const enabled = isTraceEnabled()
  const pathLike = ['path', 'file', 'file_name', 'doc_path', 'command', 'dir'].map((k) => args[k]).find((v) => typeof v === 'string' && v)
  const title = `[zytrace #${seq}] ${tool}${pathLike ? ` ${pathLike}` : ''}${streamMode ? ` · ${streamMode}` : ''}`

  // console 双写（保留原版）
  if (enabled) {
    const group = console.groupCollapsed.bind(console)
    group(
      `%c${title}`,
      'color:#58a6ff;font-weight:600',
    )
    console.info('args:', displayable(args))
  }

  // JSONL 落盘：tool_begin 事件（完整 args 原文，主进程脱敏后写入）
  enqueue({
    event_id: genId(),
    correlation_id: correlationId,
    timestamp: new Date().toISOString(),
    level: 'info',
    type: 'tool_begin',
    data: { tool, seq, streamMode, args },  // 完整 args 原文——5 连败诊断的关键证据
  })

  let closed = false
  return {
    step(label: string, data?: unknown) {
      if (closed) return
      if (enabled) {
        if (data === undefined) console.info(`· ${label}`)
        else console.info(`· ${label}:`, displayable(data))
      }
      enqueue({
        event_id: genId(),
        correlation_id: correlationId,
        timestamp: new Date().toISOString(),
        level: 'debug',
        type: 'tool_step',
        data: { tool, seq, label, data },
      })
    },
    done(success: boolean, message: string, result?: string) {
      if (closed) return
      closed = true
      if (enabled) {
        if (success) {
          console.info(`%c✅ ${message}`, 'color:#3fb950')
        } else {
          console.warn(`❌ ${message}`)
        }
        console.groupEnd()
      }
      // P0 修复（2026-11-11）：tool_end 此前只记 {tool, seq, success, message}——
      // "成功但空结果"故障排查时日志里完全看不到返回了什么。现在增记结果元数据：
      // 字节数 + 前 200 字符摘要（含首尾换行/空白规整），诊断 MCP 空结果类故障的关键证据
      let resultMeta: { chars: number; preview: string } | undefined
      if (typeof result === 'string') {
        resultMeta = {
          chars: result.length,
          preview: result.replace(/\s+/g, ' ').slice(0, 200),
        }
      }
      enqueue({
        event_id: genId(),
        correlation_id: correlationId,
        timestamp: new Date().toISOString(),
        level: success ? 'info' : 'warn',
        type: 'tool_end',
        data: { tool, seq, success, message, ...(resultMeta ? { result: resultMeta } : {}) },
      })
      // done 时强制 flush（工具调用收尾，下一调用前提交干净）
      flushPending()
    },
  }
}

/** 独立事件（不进工具分组）：SSE 收到 tool_calls、批次汇总等链路级事实 */
export function toolTraceEvent(label: string, data?: unknown): void {
  const enabled = isTraceEnabled()
  if (enabled) {
    if (data === undefined) console.info(`%c[zytrace] ${label}`, 'color:#8b949e')
    else console.info(`%c[zytrace] ${label}`, 'color:#8b949e', displayable(data))
  }
  enqueue({
    event_id: genId(),
    correlation_id: null,
    timestamp: new Date().toISOString(),
    level: 'info',
    type: 'batch_summary',
    data: { label, data },  // 全文不截断——对齐 P0-4 要求
  })
}

/** 守卫触发专用事件（死循环/审批守卫，含完整签名） */
export function toolTraceGuard(opts: {
  guard: 'loop' | 'approval' | 'oscillation' | 'scope' | 'stagnation' | 'read_streak' | 'thinking_bloat' | 'write_fail_streak'
  count: number
  signatures: string[]  // 完整签名数组（不再 slice(0,3)）
  message: string
  level?: 'warn' | 'error'
}): void {
  const enabled = isTraceEnabled()
  const level = opts.level ?? 'warn'
  if (enabled) {
    console.warn(`%c[zytrace guard] ${opts.guard}: ${opts.message}`, level === 'error' ? 'color:#f85149' : 'color:#d29922', opts.signatures)
  }
  enqueue({
    event_id: genId(),
    correlation_id: null,
    timestamp: new Date().toISOString(),
    level,
    type: 'guard_trigger',
    data: {
      guard: opts.guard,
      count: opts.count,
      signatures: opts.signatures,  // 完整签名数组——诊断死循环的关键
      message: opts.message,
    },
  })
  // 守卫事件立即 flush（不能等定时器，用户可能立刻关应用）
  flushPending()
}

/** AI 请求/响应事件（LLM 链路观测） */
export function toolTraceLLM(opts: {
  type: 'llm_request' | 'llm_response'
  model?: string
  toolCalls?: number
  tokens?: { input?: number; output?: number }
  latencyMs?: number
  status?: 'success' | 'error'
  message?: string
}): void {
  enqueue({
    event_id: genId(),
    correlation_id: null,
    timestamp: new Date().toISOString(),
    level: opts.status === 'error' ? 'error' : 'info',
    type: opts.type,
    data: opts,
  })
}

/** 会话起止事件 */
export function toolTraceSession(type: 'session_start' | 'session_end', data: unknown): void {
  enqueue({
    event_id: genId(),
    correlation_id: null,
    timestamp: new Date().toISOString(),
    level: 'info',
    type,
    data,
  })
  flushPending()
}

// 页面卸载前强制 flush（防丢失最后一批日志）
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    flushPending()
  })
}
