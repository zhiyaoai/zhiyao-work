/**
 * 结构化日志域 IPC(P1-9 自 main.ts 机械拆分,零逻辑变更):
 * - log:* 通道 5 个(write/setLevel/read/list/export)
 * - JSONL 落盘系统(redactDeep 脱敏、按日切分、7 天保留清理)
 */
import { ipcMain, app, dialog } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

// ============ 结构化日志 JSONL 落盘（第六十四轮） ============

/** 日志事件 schema（对齐 Claude Code agentdev JSONL v1.0.0）。
 *  append-only，崩溃安全；按日切分便于归档；脱敏后写入防密钥泄露。
 *  渲染进程 toolTrace 双写：console（开发态即时观测）+ IPC → 本 writer（持久化） */
interface LogEvent {
  event_id: string
  correlation_id: string | null
  timestamp: string
  level: 'debug' | 'info' | 'warn' | 'error'
  type: string
  data: unknown
}

/** 脱敏正则集（对齐 Claude Code redacted patterns + OpenAI/Azure 常见前缀）。
 *  写入文件前全部替换为 ***REDACTED***，防止 API key / Bearer token 落盘 */
const REDACT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /sk-[A-Za-z0-9]{20,}/g, label: 'sk-*' },
  { re: /sk-ant-[A-Za-z0-9_-]{20,}/g, label: 'sk-ant-*' },
  { re: /ghp_[A-Za-z0-9]{36,}/g, label: 'ghp_*' },
  { re: /github_pat_[A-Za-z0-9_]{20,}/g, label: 'github_pat_*' },
  { re: /AKIA[A-Z0-9]{16}/g, label: 'AKIA*' },
  { re: /xox[bp]-[A-Za-z0-9-]+/g, label: 'xox*' },
  { re: /AIza[A-Za-z0-9_-]{35}/g, label: 'AIza*' },
  { re: /Bearer\s+[A-Za-z0-9_.\-]{20,}/gi, label: 'Bearer *' },
]

/** 深度脱敏：对象递归，字符串走正则集，base64 长串（>200 字符纯 base64）也截断 */
function redactDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    let v = value
    for (const { re } of REDACT_PATTERNS) v = v.replace(re, '***REDACTED***')
    // 长纯 base64（如文件内容、图片数据）截断到 80 字符 + 长度标注
    if (v.length > 200 && /^[A-Za-z0-9+/=]+$/.test(v.slice(0, 64))) {
      return `${v.slice(0, 80)}…(len=${v.length}, base64 截断)`
    }
    return v
  }
  if (Array.isArray(value)) {
    if (value.length > 50) return [...value.slice(0, 50).map((v) => redactDeep(v, depth + 1)), `…(${value.length} 项)`]
    return value.map((v) => redactDeep(v, depth + 1))
  }
  if (value && typeof value === 'object') {
    if (depth >= 5) return '{…}'
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      out[k] = redactDeep(v, depth + 1)
    }
    return out
  }
  return value
}

/** 日志目录：~/.zhiyaow/logs/，按日切分 trace-YYYYMMDD.jsonl。
 *  保留 7 天，超过自动删除（启动时清理一次） */
function getLogDir(): string {
  const logDir = path.join(app.getPath('home'), '.zhiyaow', 'logs')
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true })
  return logDir
}

/** 启动时清理 7 天前的日志文件（按日切分的天然归档策略） */
function purgeOldLogs(): void {
  try {
    const logDir = getLogDir()
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
    for (const f of fs.readdirSync(logDir)) {
      const m = /^trace-(\d{8})\.jsonl$/.exec(f)
      if (!m) continue
      const fileDate = new Date(
        `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T00:00:00Z`,
      ).getTime()
      if (fileDate < cutoff) {
        fs.unlinkSync(path.join(logDir, f))
      }
    }
  } catch {
    // 清理失败不影响运行
  }
}

/** 当前级别过滤（由渲染进程 setLogLevel IPC 设置；默认 verbose=全量） */
type LogLevelFilter = 'minimal' | 'standard' | 'verbose'
let currentLogLevel: LogLevelFilter = 'verbose'
const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const
// 类型修复：typeof currentLogLevel 会被收窄为赋值字面量，显式用联合类型
const LEVEL_FILTER: Record<LogLevelFilter, number> = {
  minimal: 2,  // 只 warn+error
  standard: 1, // + info
  verbose: 0,  // 全量
}

/** 追加写一行 JSON 到当日文件。append-only，崩溃安全 */
function appendLogEvent(ev: LogEvent): void {
  try {
    if (LEVEL_RANK[ev.level] < LEVEL_FILTER[currentLogLevel]) return
    const today = new Date()
    const ymd = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`
    const file = path.join(getLogDir(), `trace-${ymd}.jsonl`)
    const line = JSON.stringify({
      ...ev,
      data: redactDeep(ev.data),
    }) + '\n'
    fs.appendFileSync(file, line, { encoding: 'utf8' })
  } catch {
    // 日志失败不能影响业务
  }
}

// ============ IPC 注册 ============

/** 注册日志域 IPC（log:* 5 个通道）。启动时先清理过期日志（等价原 main.ts 模块加载期 purgeOldLogs） */
export function registerLogIpc(): void {
  purgeOldLogs()

  /** 渲染进程批量提交日志事件（减少 IPC 次数：toolTrace 攒批后一次提交） */
  ipcMain.handle('log:write', async (_event, events: LogEvent[]) => {
    if (!Array.isArray(events)) return { ok: false, detail: 'events 必须是数组' }
    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') continue
      appendLogEvent(ev)
    }
    return { ok: true, written: events.length }
  })

  /** 设置日志级别（设置面板的"日志级别"下拉调此） */
  ipcMain.handle('log:setLevel', async (_event, level: 'minimal' | 'standard' | 'verbose') => {
    currentLogLevel = level
    return { ok: true, level }
  })

  /** 读取指定日期范围的日志文件（日志视图/导出用） */
  ipcMain.handle('log:read', async (_event, opts?: { date?: string; since?: string; tool?: string; level?: string; limit?: number }) => {
    try {
      const logDir = getLogDir()
      const files = fs.readdirSync(logDir).filter((f) => /^trace-\d{8}\.jsonl$/.test(f)).sort().reverse()
      if (files.length === 0) return { ok: true, events: [] as LogEvent[] }
      // date=指定日期（YYYYMMDD）；缺省读最新文件
      const targetFile = opts?.date
        ? `trace-${opts.date}.jsonl`
        : files[0]
      const filePath = path.join(logDir, targetFile)
      if (!fs.existsSync(filePath)) return { ok: false, detail: '指定日期无日志文件' }
      const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean)
      let events: LogEvent[] = []
      for (const line of lines) {
        try {
          const ev = JSON.parse(line) as LogEvent
          if (opts?.level && LEVEL_RANK[ev.level] < LEVEL_RANK[opts.level as keyof typeof LEVEL_RANK]) continue
          if (opts?.tool && typeof ev.data === 'object' && ev.data !== null) {
            const d = ev.data as Record<string, unknown>
            if (typeof d.tool === 'string' && !d.tool.includes(opts.tool)) continue
          }
          events.push(ev)
        } catch {
          // 损坏行跳过
        }
      }
      if (opts?.since) {
        const sinceTime = new Date(opts.since).getTime()
        events = events.filter((e) => new Date(e.timestamp).getTime() >= sinceTime)
      }
      if (opts?.limit && events.length > opts.limit) {
        events = events.slice(-opts.limit)
      }
      return { ok: true, events }
    } catch (e) {
      return { ok: false, detail: (e as Error).message }
    }
  })

  /** 列出所有日志文件（日志视图左侧日期列表） */
  ipcMain.handle('log:list', async () => {
    try {
      const logDir = getLogDir()
      const files = fs.readdirSync(logDir)
        .filter((f) => /^trace-\d{8}\.jsonl$/.test(f))
        .map((f) => {
          const m = /^trace-(\d{8})\.jsonl$/.exec(f)!
          const size = fs.statSync(path.join(logDir, f)).size
          return { date: m[1], size }
        })
        .sort((a, b) => b.date.localeCompare(a.date))
      return { ok: true, files }
    } catch (e) {
      return { ok: false, detail: (e as Error).message, files: [] }
    }
  })

  /** 导出日志（P2-2）：弹保存对话框，把指定日期（缺省全部）的 JSONL 合并写到用户选择的位置。
   *  报障场景：一键导出发给开发者，替代"展开控制台逐条截图" */
  ipcMain.handle('log:export', async (_event, opts?: { date?: string }) => {
    try {
      const logDir = getLogDir()
      let files: string[]
      if (opts?.date) {
        const f = `trace-${opts.date}.jsonl`
        if (!fs.existsSync(path.join(logDir, f))) return { ok: false, detail: '指定日期无日志文件' }
        files = [f]
      } else {
        files = fs.readdirSync(logDir).filter((f) => /^trace-\d{8}\.jsonl$/.test(f)).sort()
        if (files.length === 0) return { ok: false, detail: '暂无日志文件' }
      }
      const merged = files.map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('')
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: opts?.date ? `导出 ${opts.date} 日志` : `导出全部日志（${files.length} 天）`,
        defaultPath: opts?.date ? `zhiyaow-trace-${opts.date}.jsonl` : 'zhiyaow-trace-all.jsonl',
        filters: [{ name: 'JSONL 日志', extensions: ['jsonl'] }],
      })
      if (canceled || !filePath) return { ok: false, detail: '已取消' }
      fs.writeFileSync(filePath, merged, 'utf8')
      return { ok: true, detail: filePath, bytes: merged.length }
    } catch (e) {
      return { ok: false, detail: (e as Error).message }
    }
  })
}
