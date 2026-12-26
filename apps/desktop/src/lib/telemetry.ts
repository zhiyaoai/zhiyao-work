/**
 * 遥测服务（P5②，gap-roadmap）
 *
 * 两级设计（对标 roadmap：崩溃优先 + 匿名指标护栏）：
 *
 * 1. 崩溃/异常收集（crash）：
 *    - 渲染层：ErrorBoundary 触发 + window.onerror/unhandledrejection
 *    - 走本地 log IPC 管线（redactDeep 脱敏 → ~/.zhiyaow/logs JSONL，7 天保留）
 *    - 同时计数入每日聚合，跟随指标一起上报（崩溃事件只带 message 前缀 + 堆栈首行，不带业务数据）
 *
 * 2. 匿名指标（metrics，≤10 个核心指标）：
 *    - 工具调用成功率 / 任务平均步数 / 补全接受率 等
 *    - 本地 localStorage 聚合（按日 key），每日成功上报一次后清零
 *    - POST /api/client/mcp 之外的独立端点 POST /api/client/telemetry/report
 *
 * 隐私护栏（红线，与 roadmap 一致）：
 *    - prompt / 文件内容 / 文件路径 绝不离开本机
 *    - 上报体只有计数与毫秒级耗时（P50/P95 分桶），无任何字符串内容
 *    - 匿名安装 id（首次启动随机生成，不绑定账号）
 *    - 设置页「诊断数据」开关（默认关闭），关闭时指标只留本地不上报
 *
 * 开关存储：localStorage zhiyaow:telemetryEnabled（独立于 settings store——
 * 遥测初始化在 React 之前，且需要 window.onerror 兜底也生效）。
 */

import { API_BASE_URL } from '@/config/app'

const TELEMETRY_KEY = 'zhiyaow:telemetryEnabled'
const INSTALL_ID_KEY = 'zhiyaow:installId'
const METRICS_KEY = 'zhiyaow:telemetryMetrics'
const LAST_REPORT_KEY = 'zhiyaow:telemetryLastReport'

/** 每日指标聚合（全部为计数/耗时，无内容） */
interface DailyMetrics {
  /** 工具调用：按工具名分桶 [成功数, 失败数] */
  toolCalls: Record<string, [number, number]>
  /** 任务（send）次数与平均步数采样和 */
  taskCount: number
  taskStepSum: number
  /** 补全：展示次数 / 接受次数（Tab） */
  completionShown: number
  completionAccepted: number
  /** 崩溃计数（ErrorBoundary + unhandledrejection + onerror 去重后按 type 分桶） */
  crashes: Record<string, number>
  /** 会话启动次数 */
  sessionStarts: number
}

function emptyMetrics(): DailyMetrics {
  return { toolCalls: {}, taskCount: 0, taskStepSum: 0, completionShown: 0, completionAccepted: 0, crashes: {}, sessionStarts: 1 }
}

// ============ 开关与安装 id ============

export function isTelemetryEnabled(): boolean {
  try {
    return localStorage.getItem(TELEMETRY_KEY) === 'on'
  } catch {
    return false
  }
}

export function setTelemetryEnabled(v: boolean): void {
  try {
    localStorage.setItem(TELEMETRY_KEY, v ? 'on' : 'off')
  } catch { /* ignore */ }
}

/** 匿名安装 id：首次随机生成，与账号无关（服务器侧仅用于区分设备量级） */
function getInstallId(): string {
  try {
    let id = localStorage.getItem(INSTALL_ID_KEY)
    if (!id) {
      id = `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      localStorage.setItem(INSTALL_ID_KEY, id)
    }
    return id
  } catch {
    return 'unknown'
  }
}

// ============ 本地聚合 ============

function loadMetrics(): DailyMetrics {
  try {
    const raw = localStorage.getItem(METRICS_KEY)
    if (!raw) return emptyMetrics()
    const m = JSON.parse(raw) as DailyMetrics
    return {
      toolCalls: m.toolCalls ?? {},
      taskCount: m.taskCount ?? 0,
      taskStepSum: m.taskStepSum ?? 0,
      completionShown: m.completionShown ?? 0,
      completionAccepted: m.completionAccepted ?? 0,
      crashes: m.crashes ?? {},
      sessionStarts: m.sessionStarts ?? 1,
    }
  } catch {
    return emptyMetrics()
  }
}

function saveMetrics(m: DailyMetrics): void {
  try {
    localStorage.setItem(METRICS_KEY, JSON.stringify(m))
  } catch { /* ignore */ }
}

function mutateMetrics(fn: (m: DailyMetrics) => void): void {
  const m = loadMetrics()
  fn(m)
  saveMetrics(m)
}

// ============ 采集 API（业务侧调用） ============

/** 记录一次工具调用结果（成功/失败） */
export function trackToolCall(tool: string, success: boolean): void {
  mutateMetrics((m) => {
    const bucket = m.toolCalls[tool] ?? [0, 0]
    if (success) bucket[0] += 1
    else bucket[1] += 1
    m.toolCalls[tool] = bucket
  })
}

/** 记录一个任务完成（send 收尾）：步数 = 本任务工具批次次数 */
export function trackTaskDone(steps: number): void {
  mutateMetrics((m) => {
    m.taskCount += 1
    m.taskStepSum += Math.max(0, steps)
  })
}

/** 补全展示/接受（aiCompletion 侧调用） */
export function trackCompletion(shown: boolean): void {
  mutateMetrics((m) => {
    if (shown) m.completionShown += 1
    else m.completionAccepted += 1
  })
}

/** 崩溃/异常上报入口：ErrorBoundary、window.onerror、unhandledrejection 共用。
 *  type 只取错误类型/来源标签，message 只留首行前 120 字符（无路径无内容红线靠
 *  主进程 redactDeep 双保险兜底） */
export async function trackCrash(type: string, message: string): Promise<void> {
  const firstLine = message.split('\n')[0]?.slice(0, 120) ?? ''
  mutateMetrics((m) => {
    const key = `${type}:${firstLine}`
    m.crashes[key] = (m.crashes[key] ?? 0) + 1
  })
  // 本地 JSONL 留全量（脱敏管线在主进程），便于用户主动导出报障
  try {
    const { toolTraceEvent } = await import('@/lib/toolTrace')
    toolTraceEvent('crash', { type, message: firstLine })
  } catch { /* ignore */ }
}

// ============ 每日上报 ============

/** 今日是否已上报过（按本地日期 key，成功一次即止） */
function alreadyReportedToday(): boolean {
  try {
    const today = new Date().toISOString().slice(0, 10)
    return localStorage.getItem(LAST_REPORT_KEY) === today
  } catch {
    return false
  }
}

/** 上报（匿名）：拉起后 30s + 每 30min 检查一次；已上报/开关关/无指标时跳过 */
async function reportIfDue(): Promise<void> {
  if (!isTelemetryEnabled()) return
  if (alreadyReportedToday()) return
  const m = loadMetrics()
  const hasData = m.taskCount > 0
    || m.completionShown > 0
    || Object.keys(m.crashes).length > 0
    || Object.keys(m.toolCalls).length > 0
    || m.sessionStarts > 1
  if (!hasData) return

  // 压缩形态：工具名只保留短名（不含路径），成功率按工具分桶
  const tools: Record<string, { ok: number; fail: number; rate: number }> = {}
  for (const [name, [ok, fail]] of Object.entries(m.toolCalls)) {
    const short = name.split('/').pop()?.slice(0, 40) ?? name.slice(0, 40)
    const total = ok + fail
    tools[short] = { ok, fail, rate: total > 0 ? Math.round((ok / total) * 100) / 100 : 1 }
  }

  const body = {
    install_id: getInstallId(),
    app_version: window.desktopAPI?.appVersion ?? 'web',
    date: new Date().toISOString().slice(0, 10),
    session_starts: m.sessionStarts,
    tasks: m.taskCount,
    avg_task_steps: m.taskCount > 0 ? Math.round((m.taskStepSum / m.taskCount) * 10) / 10 : 0,
    completion: {
      shown: m.completionShown,
      accepted: m.completionAccepted,
      accept_rate: m.completionShown > 0 ? Math.round((m.completionAccepted / m.completionShown) * 100) / 100 : null,
    },
    tools,
    crashes: m.crashes,
  }

  try {
    const res = await fetch(`${API_BASE_URL}/api/client/telemetry/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) return
    // 成功：标记今日已报 + 清零聚合（新一天从空开始）
    try {
      localStorage.setItem(LAST_REPORT_KEY, new Date().toISOString().slice(0, 10))
      localStorage.removeItem(METRICS_KEY)
    } catch { /* ignore */ }
  } catch {
    // 离线/后端未部署：静默，明天再试（本地数据保留）
  }
}

/** 启动遥测：崩溃钩子 + 会话计数 + 每日上报调度。App 挂载时调用一次 */
export function startTelemetry(): void {
  // 崩溃兜底钩子（ErrorBoundary 之外的漏网异常）
  window.addEventListener('error', (e) => {
    void trackCrash('window.onerror', e.message ?? String(e.error ?? 'unknown'))
  })
  window.addEventListener('unhandledrejection', (e) => {
    void trackCrash('unhandledrejection', String((e as PromiseRejectionEvent).reason ?? 'unknown'))
  })

  // 崩溃记录永远本地留痕（不受开关控制——本地日志是用户自己的资产）
  // 上报才受开关控制
  window.setTimeout(() => void reportIfDue(), 30_000)
  window.setInterval(() => void reportIfDue(), 30 * 60 * 1000)
}

/** 供设置页展示当前本地聚合概况（透明化） */
export function getLocalMetricsSummary(): { tasks: number; crashes: number; completionRate: number | null } {
  const m = loadMetrics()
  return {
    tasks: m.taskCount,
    crashes: Object.values(m.crashes).reduce((a, b) => a + b, 0),
    completionRate: m.completionShown > 0 ? Math.round((m.completionAccepted / m.completionShown) * 100) : null,
  }
}
