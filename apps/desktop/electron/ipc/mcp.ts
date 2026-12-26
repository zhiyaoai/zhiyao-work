/**
 * 本地 MCP 客户端 IPC（2026-10-30 架构改造：连接与调用移到本地）
 *
 * 背景：原架构「渲染层 → 云端后端 → MCP 服务器」——后端成单点（不部署新代码
 * 全体用户 MCP 都不可用）、本地 stdio 型服务器永远连不上、调用多绕一跳。
 * 现改为竞品主流形态（Claude Desktop / Cursor / Trae 同款）：客户端直连。
 * 后端只保留市场目录 + 配置增删改查（纯数据服务）。
 *
 * 支持三种传输（自动协商）：
 * - sse            经典 SSE（MCP 2024-11-05）：GET 事件流拿 endpoint，POST JSON-RPC
 * - streamable     Streamable HTTP（MCP 2025-03-26）：单一 URL 直接 POST，
 *                  响应 Content-Type 可能是 application/json / text/plain / text/event-stream
 * - stdio          本地命令：spawn 子进程，stdin/stdout 行式 JSON-RPC
 *
 * 通道：
 *   mcp:connect   (server)        → 连接 + initialize + tools/list，返回工具列表
 *   mcp:callTool  (server, tool, args) → 调用工具
 *   mcp:close     (serverId)      → 关闭连接（配置更新/删除时）
 */

import { ipcMain } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { URL } from 'node:url'

/** 渲染层传入的服务器配置（与后端 McpServer 表字段对齐，env 已解密） */
export interface McpServerConfig {
  id: number
  name: string
  transport: 'sse' | 'stdio'
  url: string | null
  command: string | null
  args: string | null // JSON 数组字符串
  env: Record<string, string> | null
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: number | string
  result?: unknown
  error?: { code: number; message: string }
}

interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

interface PendingCall {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

/** 单个服务器连接（三种传输统一封装） */
class LocalMcpConnection {
  private proc: ChildProcess | null = null
  private endpoint: string | null = null // sse/streamable 的 POST 地址
  private sessionId: string | null = null
  private streamable = false
  private nextId = 1
  private pending = new Map<number, PendingCall>()
  private sseAbort: AbortController | null = null
  private closed = false
  lastUsedAt = Date.now()

  constructor(private readonly cfg: McpServerConfig) {}

  /** 建连 + initialize + tools/list；失败抛错（带服务器名） */
  async connect(): Promise<McpToolDef[]> {
    if (this.cfg.transport === 'stdio') {
      await this.startStdio()
    } else {
      await this.negotiateHttp()
    }
    // initialize（stdio 与 http 通用）
    const initResult = (await this.call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'Zhiyao-Work-MCP', version: '1.0.0' },
    })) as { protocolVersion?: string } | null
    void initResult
    // notifications/initialized（无 id，无响应）
    await this.notify('notifications/initialized', {})
    const listResult = (await this.call('tools/list', {})) as { tools?: McpToolDef[] } | null
    return listResult?.tools ?? []
  }

  callTool(toolName: string, arguments_: Record<string, unknown>): Promise<unknown> {
    return this.call('tools/call', { name: toolName, arguments: arguments_ }, 120_000).then((result) => {
      // P0 修复（2026-11-11）：MCP 协议中工具执行失败由 result.isError=true 表达
      // （非 JSON-RPC error 层）——此前全链路无一处读取，server 端失败（如 GitHub
      // token 失效/上游网络不通）被当作成功结果上抛，渲染层再兜底成"成功但空"。
      // 现在抛错透传 server 的错误文本，让调用方拿到明确失败
      if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
        const content = (result as { content?: unknown }).content
        const errText = Array.isArray(content)
          ? content
              .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string'
                ? (c as { text: string }).text : ''))
              .filter(Boolean).join('\n').slice(0, 500)
          : ''
        throw new Error(`MCP 工具执行失败（isError）: ${errText || 'server 未返回错误详情'}`)
      }
      return result
    })
  }

  /** 池健康检查/刷新工具列表（复用连接，不重建） */
  async listTools(): Promise<McpToolDef[]> {
    const listResult = (await this.call('tools/list', {})) as { tools?: McpToolDef[] } | null
    return listResult?.tools ?? []
  }

  async close(): Promise<void> {
    this.closed = true
    this.sseAbort?.abort()
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error('连接已关闭'))
    }
    this.pending.clear()
    if (this.proc) {
      try { this.proc.kill() } catch { /* ignore */ }
      this.proc = null
    }
  }

  // ---------- stdio 传输 ----------

  private startStdio(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.cfg.command) {
        reject(new Error('stdio 模式缺少 command'))
        return
      }
      let args: string[] = []
      try {
        const parsed = JSON.parse(this.cfg.args ?? '[]')
        if (Array.isArray(parsed)) args = parsed.map(String)
      } catch {
        reject(new Error('args 不是合法 JSON 数组'))
        return
      }
      // Windows：npx 等需 shell 解析（.cmd 后缀不在 PATH 直查范围内）
      const useShell = process.platform === 'win32' && !/\.(exe|bat|cmd)$/i.test(this.cfg.command)
      try {
        this.proc = spawn(this.cfg.command, args, {
          env: { ...process.env, ...(this.cfg.env ?? {}) },
          shell: useShell,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (e) {
        reject(new Error(`启动失败: ${(e as Error).message}`))
        return
      }
      const proc = this.proc
      let stderrTail = ''
      proc.stderr?.setEncoding('utf-8')
      proc.stderr?.on('data', (c: string) => {
        stderrTail = (stderrTail + c).slice(-2000)
      })
      proc.on('error', (e) => reject(new Error(`启动失败: ${e.message}`)))
      proc.on('exit', (code) => {
        if (!this.endpointResolved) {
          reject(new Error(`进程退出 (code ${code})${stderrTail ? `：${stderrTail.slice(-300)}` : ''}`))
        } else {
          for (const [, p] of this.pending) {
            clearTimeout(p.timer)
            p.reject(new Error(`MCP 进程退出 (code ${code})`))
          }
          this.pending.clear()
        }
      })
      // stdout 行式 JSON-RPC
      const rl = createInterface({ input: proc.stdout! })
      rl.on('line', (line) => this.handleJsonLine(line))
      // 收到任意消息即视为握手就绪（stdio 无显式握手）
      this.waitForFirstMessage().then(resolve, reject)
    })
  }

  private endpointResolved = false
  private firstMessageWaiters: Array<() => void> = []

  private waitForFirstMessage(): Promise<void> {
    if (this.endpointResolved) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('等待 MCP 进程响应超时（15s）——请检查 command/args 是否正确、依赖是否已安装'))
      }, 15_000)
      this.firstMessageWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private handleJsonLine(line: string): void {
    const s = line.trim()
    if (!s) return
    let msg: JsonRpcResponse
    try {
      msg = JSON.parse(s)
    } catch {
      return // 非 JSON 输出（日志等）忽略
    }
    if (!this.endpointResolved) {
      this.endpointResolved = true
      for (const w of this.firstMessageWaiters) w()
      this.firstMessageWaiters = []
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(Number(msg.id))
      if (p) {
        this.pending.delete(Number(msg.id))
        clearTimeout(p.timer)
        if (msg.error) p.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`))
        else p.resolve(msg.result)
      }
    }
  }

  // ---------- HTTP 传输（sse / streamable 协商） ----------

  /**
   * 远程 HTTP 型服务器的鉴权头（2026-10-30 修 401）。
   * GitHub/GitLab/Sentry 等市场服务器要求 Authorization: Bearer <token>，
   * 而配置里的 token 存在 env 字段（stdio 语境的环境变量）。约定：
   * env 中键名以 TOKEN / SECRET / KEY / APIKEY 结尾的值自动转 Bearer 头
   * （取第一个命中；URL/EMAIL 等非凭据变量不匹配）。
   */
  private authHeaders(): Record<string, string> {
    const env = this.cfg.env ?? {}
    for (const [k, v] of Object.entries(env)) {
      if (v && /(TOKEN|SECRET|_KEY|APIKEY)$/i.test(k)) {
        return { Authorization: `Bearer ${v}` }
      }
    }
    return {}
  }

  private async negotiateHttp(): Promise<void> {
    if (!this.cfg.url) throw new Error('缺少 URL')
    // 探测：GET 看 Content-Type——text/event-stream → SSE 服务器；否则 Streamable HTTP
    const probe = await this.httpRequest('GET', this.cfg.url, {
      accept: 'text/event-stream, application/json',
      ...this.authHeaders(),
    })
    const ctype = (probe.headers['content-type'] ?? '').toString().toLowerCase()
    if (ctype.includes('text/event-stream')) {
      // 经典 SSE：事件流里等 endpoint 事件拿 POST 地址
      this.endpoint = await this.sseHandshake()
    } else {
      // Streamable HTTP：URL 即端点
      this.streamable = true
      this.endpoint = this.cfg.url
    }
  }

  /** SSE 握手：开事件流等 endpoint 事件（流保持打开直至连接关闭） */
  private sseHandshake(): Promise<string> {
    return new Promise((resolve, reject) => {
      const ac = new AbortController()
      this.sseAbort = ac
      const u = new URL(this.cfg.url!)
      const fn = u.protocol === 'https:' ? httpsRequest : httpRequest
      const req = fn(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search,
          method: 'GET',
          headers: { Accept: 'text/event-stream', ...this.authHeaders() },
          signal: ac.signal,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 300) {
            reject(new Error(`SSE 握手 HTTP ${res.statusCode}`))
            res.resume()
            return
          }
          res.setEncoding('utf-8')
          // 轻量 SSE 解析：按空行分事件，取 data: 行
          let buf = ''
          let resolvedEndpoint: string | null = null
          res.on('data', (chunk: string) => {
            buf += chunk
            let idx: number
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, idx)
              buf = buf.slice(idx + 2)
              const dataLines = block
                .split('\n')
                .filter((l) => l.startsWith('data:'))
                .map((l) => l.slice(5).trim())
              const eventName = block.split('\n').find((l) => l.startsWith('event:'))?.slice(6).trim()
              const data = dataLines.join('\n')
              if (eventName === 'endpoint' && data) {
                resolvedEndpoint = data
                this.endpointResolved = true
                resolve(this.absolutize(data))
                return
              }
              // 部分服务器直接推 message：视为握手完成，URL 兜底
              if (eventName === 'message' || data.startsWith('{')) {
                this.endpointResolved = true
                resolve(this.cfg.url!)
                return
              }
            }
          })
          res.on('error', (e) => {
            if (!resolvedEndpoint) reject(new Error(`SSE 流异常: ${e.message}`))
          })
          res.on('end', () => {
            if (!resolvedEndpoint && !this.closed) reject(new Error('SSE 流提前结束（未收到 endpoint）'))
          })
        },
      )
      req.on('error', (e) => reject(new Error(`SSE 握手失败: ${e.message}`)))
      req.setTimeout(15_000, () => {
        req.destroy(new Error('SSE 握手超时（15s）'))
      })
      req.end()
    })
  }

  private absolutize(endpoint: string): string {
    if (endpoint.startsWith('http')) return endpoint
    const base = new URL(this.cfg.url!)
    return new URL(endpoint, base).toString()
  }

  /** node http/https 请求封装（主进程无 fetch 的 CORS 顾虑，但 Electron 新版有全局 fetch——
   *  这里用 node 原生以兼容旧版 Electron；返回缓冲完的响应） */
  private httpRequest(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: string,
    timeoutMs = 20_000,
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
    return new Promise((resolve, reject) => {
      const u = new URL(url)
      const fn = u.protocol === 'https:' ? httpsRequest : httpRequest
      const req = fn(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search,
          method,
          headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body).toString() } : {}) },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf-8'),
            })
          })
        },
      )
      req.on('error', (e) => reject(new Error(`HTTP ${method} ${url} 失败: ${e.message}`)))
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`HTTP ${method} 超时（${timeoutMs / 1000}s）`))
      })
      if (body) req.write(body)
      req.end()
    })
  }

  // ---------- JSON-RPC 统一发送 ----------

  private async call(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (this.cfg.transport === 'stdio') {
      return this.callStdio(method, params, timeoutMs)
    }
    return this.callHttp(method, params, timeoutMs)
  }

  private callStdio(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin?.writable) {
        reject(new Error('MCP 进程未运行'))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP 调用超时（${timeoutMs / 1000}s）: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.proc.stdin.write(payload + '\n')
    })
  }

  private async callHttp(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.authHeaders(),
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const resp = await this.httpRequest('POST', this.endpoint!, headers, body, timeoutMs)
    // Streamable HTTP：响应头可能带 Mcp-Session-Id
    const sid = resp.headers['mcp-session-id']
    if (typeof sid === 'string') this.sessionId = sid
    if (resp.status >= 400) {
      throw new Error(`HTTP ${resp.status}: ${resp.text.slice(0, 200)}`)
    }
    const msg = this.parseRpcBody(resp.text, (resp.headers['content-type'] ?? '').toString())
    if (msg.error) throw new Error(`MCP error ${msg.error.code}: ${msg.error.message}`)
    return msg.result
  }

  /** 响应体兼容三形态：JSON / text-plain JSON / SSE 事件流（取最后 data 行） */
  private parseRpcBody(text: string, contentType: string): JsonRpcResponse {
    if (contentType.includes('text/event-stream')) {
      const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('data:'))
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i].slice(5).trim())
          if (parsed && typeof parsed === 'object' && 'jsonrpc' in parsed) return parsed as JsonRpcResponse
        } catch { /* try next */ }
      }
      throw new Error('SSE 响应中没有可解析的 JSON-RPC 消息')
    }
    return JSON.parse(text) as JsonRpcResponse
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.cfg.transport === 'stdio') {
      this.proc?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
      return
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.authHeaders(),
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    try {
      await this.httpRequest('POST', this.endpoint!, headers, JSON.stringify({ jsonrpc: '2.0', method, params }), 10_000)
    } catch {
      // notification 不要求响应，失败静默
    }
  }
}

// ============================================================
// 连接池（serverId → 连接；TTL 30 分钟空闲驱逐）
// ============================================================

const pool = new Map<number, LocalMcpConnection>()
const POOL_TTL_MS = 30 * 60 * 1000

function sweepStale(): void {
  const now = Date.now()
  for (const [id, conn] of pool) {
    if (now - conn.lastUsedAt > POOL_TTL_MS) {
      pool.delete(id)
      void conn.close()
    }
  }
}

export function registerMcpIpc(): void {
  /** 连接 + initialize + tools/list */
  ipcMain.handle('mcp:connect', async (_event, cfg: McpServerConfig): Promise<{ ok: boolean; tools?: McpToolDef[]; error?: string }> => {
    sweepStale()
    // 配置变化重建：先关旧连接
    const old = pool.get(cfg.id)
    if (old) {
      pool.delete(cfg.id)
      await old.close()
    }
    const conn = new LocalMcpConnection(cfg)
    try {
      const tools = await conn.connect()
      conn.lastUsedAt = Date.now()
      pool.set(cfg.id, conn)
      return { ok: true, tools }
    } catch (e) {
      await conn.close().catch(() => undefined)
      return { ok: false, error: (e as Error).message }
    }
  })

  /** 列出工具（get-or-connect：池中已有连接则直接 tools/list，无则建连） */
  ipcMain.handle('mcp:listTools', async (_event, cfg: McpServerConfig): Promise<{ ok: boolean; tools?: McpToolDef[]; error?: string }> => {
    sweepStale()
    const existing = pool.get(cfg.id)
    if (existing) {
      try {
        // 健康检查即业务本身：tools/list 成功即连接可用
        const tools = await existing.listTools()
        existing.lastUsedAt = Date.now()
        return { ok: true, tools }
      } catch {
        // 僵死连接：丢弃重建
        pool.delete(cfg.id)
        await existing.close().catch(() => undefined)
      }
    }
    const conn = new LocalMcpConnection(cfg)
    try {
      const tools = await conn.connect()
      conn.lastUsedAt = Date.now()
      pool.set(cfg.id, conn)
      return { ok: true, tools }
    } catch (e) {
      await conn.close().catch(() => undefined)
      return { ok: false, error: (e as Error).message }
    }
  })

  /** 调用工具 */
  ipcMain.handle(
    'mcp:callTool',
    async (_event, cfg: McpServerConfig, toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
      sweepStale()
      let conn = pool.get(cfg.id)
      if (!conn) {
        conn = new LocalMcpConnection(cfg)
        try {
          await conn.connect()
          pool.set(cfg.id, conn)
        } catch (e) {
          await conn.close().catch(() => undefined)
          return { ok: false, error: `连接失败: ${(e as Error).message}` }
        }
      }
      try {
        const result = await conn.callTool(toolName, args)
        conn.lastUsedAt = Date.now()
        return { ok: true, result }
      } catch (e) {
        // 失败重试一次（连接可能已僵死）：重建连接后重调
        const stale = pool.get(cfg.id)
        pool.delete(cfg.id)
        await stale?.close().catch(() => undefined)
        const retry = new LocalMcpConnection(cfg)
        try {
          await retry.connect()
          const result = await retry.callTool(toolName, args)
          retry.lastUsedAt = Date.now()
          pool.set(cfg.id, retry)
          return { ok: true, result }
        } catch (e2) {
          await retry.close().catch(() => undefined)
          return { ok: false, error: (e2 as Error).message }
        }
      }
    },
  )

  /** 关闭连接（配置更新/删除时由渲染层调用） */
  ipcMain.handle('mcp:close', async (_event, serverId: number): Promise<{ ok: boolean }> => {
    const conn = pool.get(serverId)
    pool.delete(serverId)
    await conn?.close().catch(() => undefined)
    return { ok: true }
  })
}
