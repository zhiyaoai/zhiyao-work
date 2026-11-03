/**
 * LLM 直连 IPC（2026-11-02 P1 架构改造：自定义模型从「后端转发」改为主进程直连）
 *
 * 背景：BYOK 竞品标准形态（Cline/Roo 同款）——用户自己的 Key 存客户端本地，
 * 请求从主进程直发用户配置的 base_url，不经过云端后端。
 * 主进程用 Node fetch（无 CORS 管控），绕开渲染层 Chromium 的 CORS 限制。
 * 后端职责收敛为：鉴权 + 计费（平台模型）+ 历史记录收集（direct-report 上报）。
 *
 * SSE 解析与后端 _OpenAIStreamAdapter.parse_chunk 严格同构（chat.py L1495-1555），
 * 产出同构事件流 {content|thinking|tool_progress|tool_calls|done|error}——
 * 渲染层 handleStreamChunk 无需区分事件来自后端 SSE 还是本地直连。
 *
 * 通道：
 *   llm:streamChat  (payload) → 启动直连，事件经 llm:event 广播回渲染层
 *   llm:abortChat   ()         → 中止当前直连（用户点停止）
 *   llm:testChat    (cfg)      → 一次性连通性测试（设置页「测试连接」按钮）
 */

import { ipcMain } from 'electron'

/** 渲染层传入的直连请求 payload（与后端 ChatStreamRequest 字段对齐，仅 OpenAI 协议） */
export interface LlmDirectPayload {
  baseUrl: string
  apiKey: string
  model: string
  /** OpenAI messages 数组（前端已序列化好，含 tool_calls/tool_call_id） */
  messages: Array<Record<string, unknown>>
  temperature: number
  maxTokens: number
  /** OpenAI 工具定义（前端 getToolsSchema 原样） */
  tools: Array<Record<string, unknown>> | null
  /** 强制单工具（tool_choice）；须在 tools 内，渲染层已校验 */
  toolChoice: { type: 'function'; function: { name: string } } | null
  /** 思考模式（GLM 系 thinking.type=enabled；其他模型忽略） */
  enableThinking: boolean
  /** 会话亲和键（prompt cache 保活；后端 conversation_id 语义） */
  convKey: string | null
}

interface LlmEvent {
  type: 'content' | 'thinking' | 'tool_progress' | 'tool_calls' | 'done' | 'error' | 'warning'
  content?: string
  thinking?: string
  tool_progress?: { index?: number; name?: string; args_len?: number }
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  usage?: { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number }
  finish_reason?: string
  message?: string
}

/** 当前活跃的直连会话（单飞：一端同时只跑一个主对话直连流） */
let activeAbort: AbortController | null = null
/** proxyFetch 的中止控制器注册表（abortId → controller），轮询循环可中途取消 */
const proxyAborts = new Map<string, AbortController>()

/** 发送事件到渲染层（广播给所有窗口；单窗口产品足够） */
function sendEvent(win: Electron.BrowserWindow | null, ev: LlmEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send('llm:event', ev)
}

/** SSE 事件流转译器（与后端 _OpenAIStreamAdapter 同构的流式累积状态） */
class OpenAISseParser {
  fullContent = ''
  fullThinking = ''
  toolCallsBuffer = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>()
  private tcProgressLen = new Map<number, number>()
  usageInput = 0
  usageOutput = 0
  usageCached = 0
  finishReason: string | null = null

  /** 解析一个 SSE data 块，返回要发给渲染层的事件数组 */
  parse(data: string): LlmEvent[] {
    const events: LlmEvent[] = []
    let chunk: Record<string, unknown>
    try {
      chunk = JSON.parse(data)
    } catch {
      return events // 非 JSON（心跳/分片），跳过不中断
    }
    const choices = (chunk.choices ?? []) as Array<Record<string, unknown>>

    // usage（最后一个 chunk 返回；缓存命中字段三别名统一提取——与后端 _extract_cached_tokens 同口径）
    const usage = chunk.usage as Record<string, unknown> | undefined
    if (usage) {
      this.usageInput = Number(usage.prompt_tokens ?? 0)
      this.usageOutput = Number(usage.completion_tokens ?? 0)
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined
      this.usageCached = Number(
        details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cache_hit_tokens ?? 0,
      )
    }

    if (choices.length === 0) return events
    const choice = choices[0]
    const delta = (choice.delta ?? {}) as Record<string, unknown>

    const fr = choice.finish_reason
    if (typeof fr === 'string' && fr) this.finishReason = fr

    // 1. 正文
    const contentDelta = delta.content
    if (typeof contentDelta === 'string' && contentDelta) {
      this.fullContent += contentDelta
      events.push({ type: 'content', content: contentDelta })
    }

    // 1b. 思考流（GLM reasoning_content）
    const reasoningDelta = delta.reasoning_content
    if (typeof reasoningDelta === 'string' && reasoningDelta) {
      this.fullThinking += reasoningDelta
      events.push({ type: 'thinking', thinking: reasoningDelta })
    }

    // 2. 工具调用分块（按 index 累积 arguments；每 512 字符推一次进度）
    const tcs = (delta.tool_calls ?? []) as Array<Record<string, unknown>>
    for (const tc of tcs) {
      const idx = Number(tc.index ?? 0)
      if (!this.toolCallsBuffer.has(idx)) {
        this.toolCallsBuffer.set(idx, {
          id: String(tc.id ?? ''),
          type: 'function',
          function: { name: '', arguments: '' },
        })
      }
      const buf = this.toolCallsBuffer.get(idx)!
      if (tc.id) buf.id = String(tc.id)
      const fn = (tc.function ?? {}) as Record<string, unknown>
      if (fn.name) buf.function.name = String(fn.name)
      if (typeof fn.arguments === 'string' && fn.arguments) {
        buf.function.arguments += fn.arguments
        const argsLen = buf.function.arguments.length
        if (argsLen - (this.tcProgressLen.get(idx) ?? 0) >= 512) {
          this.tcProgressLen.set(idx, argsLen)
          events.push({ type: 'tool_progress', tool_progress: { index: idx, name: buf.function.name, args_len: argsLen } })
        }
      }
    }
    return events
  }

  /** 流收尾：工具调用整批交付 + done（含 usage/finish_reason） */
  finish(): LlmEvent[] {
    const events: LlmEvent[] = []
    if (this.toolCallsBuffer.size > 0) {
      events.push({
        type: 'tool_calls',
        tool_calls: [...this.toolCallsBuffer.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
      })
    }
    events.push({
      type: 'done',
      usage: { prompt_tokens: this.usageInput, completion_tokens: this.usageOutput, cached_tokens: this.usageCached },
      finish_reason: this.finishReason ?? undefined,
    })
    return events
  }
}

/** 构建直连请求体（与后端 _OpenAIStreamAdapter 请求体构造对齐） */
function buildRequestBody(p: LlmDirectPayload): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: p.model,
    messages: p.messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: p.temperature,
    max_tokens: p.maxTokens,
  }
  if (p.convKey) {
    // 会话亲和（prompt cache 保活）：与后端 prompt_cache_key=conv-{id} 同语义
    body.conversation_id = p.convKey
    body.prompt_cache_key = `conv-${p.convKey}`
  }
  if (p.tools && p.tools.length > 0) {
    body.tools = p.tools
    body.tool_choice = p.toolChoice ?? 'auto'
  }
  if (p.enableThinking) body.thinking = { type: 'enabled' }
  return body
}

export function registerLlmIpc(getMainWindow: () => Electron.BrowserWindow | null): void {
  // 配置清洗（修订 11 补丁）：base_url 剥首尾反引号——文档复制残留，带进 fetch 报 Invalid URL
  const cleanBase = (raw: string): string =>
    (raw || '').trim().replace(/^`+/, '').replace(/`+$/, '').trim().replace(/\/+$/, '')

  // 直连流式对话：fetch 上游 SSE → 解析 → llm:event 广播渲染层
  ipcMain.handle('llm:streamChat', async (_e, p: LlmDirectPayload) => {
    const win = getMainWindow()
    if (activeAbort) activeAbort.abort() // 防御：同窗同时只跑一个直连流

    const abort = new AbortController()
    activeAbort = abort
    const parser = new OpenAISseParser()

    // base_url 规整：剥尾部斜杠，缺 /v1 时补（与后端 OpenAICompatProvider 同宽容度）
    const base = cleanBase(p.baseUrl)
    const url = /\/v\d+$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`

    let statusCode = 0
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${p.apiKey}`,
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(buildRequestBody(p)),
        signal: abort.signal,
      })
      statusCode = resp.status
      if (!resp.ok || !resp.body) {
        const errText = await resp.text().catch(() => '')
        sendEvent(win, {
          type: 'error',
          message: `直连失败 ${resp.status}: ${errText.slice(0, 200)}`,
        })
        return { ok: false, status: resp.status }
      }

      // SSE 行式读取（Node stream → 手动按 \n\n 切块；不依赖事件粒度）
      const reader = (resp.body as ReadableStream<Uint8Array>).getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let streamDone = false
      while (!streamDone && !abort.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        // SSE 事件以空行分隔；每段可能多行 data:
        const segments = buffer.split('\n\n')
        buffer = segments.pop() ?? ''
        for (const seg of segments) {
          for (const rawLine of seg.split('\n')) {
            const line = rawLine.replace(/\r$/, '')
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (!data) continue
            if (data === '[DONE]') { streamDone = true; break }
            for (const ev of parser.parse(data)) sendEvent(win, ev)
          }
          if (streamDone) break
        }
      }
      for (const ev of parser.finish()) sendEvent(win, ev)
      return { ok: true, status: statusCode }
    } catch (e) {
      const err = e as Error
      if (abort.signal.aborted) {
        // 用户主动停止：尽力交付已累积内容（与后端 P1.4 中止保存语义一致——渲染层负责上报）
        sendEvent(win, { type: 'error', message: '__aborted__' })
        return { ok: false, status: 0, aborted: true }
      }
      sendEvent(win, { type: 'error', message: `直连请求失败: ${err.message}` })
      return { ok: false, status: statusCode }
    } finally {
      if (activeAbort === abort) activeAbort = null
    }
  })

  // 用户点停止：中止当前直连流
  ipcMain.handle('llm:abortChat', async () => {
    if (activeAbort) {
      activeAbort.abort()
      activeAbort = null
    }
    return { ok: true }
  })

  // 连通性测试（设置页「测试连接」）：按模型类型分流探测端点。
  // - chat 模型：POST /chat/completions 1-token 非流式探测（验证鉴权+模型名+推理可用）
  // - 图像/视频/音频模型：GET /models（标准 OpenAI 协议模型列表端点——只验鉴权与
  //   路由通，不消耗生成额度；生成型端点语义不同（/images /videos），且部分网关
  //   的 /chat/completions 内部是 agent 任务路由，发过去会撞网关私有报错 500）
  ipcMain.handle('llm:testChat', async (_e, cfg: {
    baseUrl: string; apiKey: string; model: string; kind?: string
  }) => {
    const base = cleanBase(cfg.baseUrl)
    const isChat = !cfg.kind || cfg.kind === 'chat' || cfg.kind === 'reasoning'
    const endpoint = /\/v\d+$/.test(base) ? base : `${base}/v1`
    const url = isChat ? `${endpoint}/chat/completions` : `${endpoint}/models`
    const t0 = Date.now()
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 15_000)
      const init: RequestInit = {
        method: isChat ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        signal: ctrl.signal,
      }
      if (isChat) {
        init.headers = { ...init.headers, 'Content-Type': 'application/json' }
        init.body = JSON.stringify({
          model: cfg.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        })
      }
      const resp = await fetch(url, init)
      clearTimeout(timer)
      const latency = Date.now() - t0
      if (resp.ok) {
        const j = await resp.json().catch(() => ({}))
        if (isChat) {
          const realModel = (j as Record<string, unknown>).model
          return {
            ok: true,
            latency_ms: latency,
            detail: `连通正常（${latency}ms${typeof realModel === 'string' && realModel ? `，模型 ${realModel}` : ''}）`,
          }
        }
        // 生成型模型：GET /models 通即认为可用，附模型名是否存在（含）的提示
        const data = (j as { data?: Array<{ id?: string }> }).data
        const ids = Array.isArray(data) ? data.map((m) => m.id).filter(Boolean) as string[] : []
        const hit = ids.includes(cfg.model)
        const modelNote = ids.length
          ? (hit ? `，模型 ${cfg.model} 在列表中` : `；注意：列表未见 ${cfg.model}（共 ${ids.length} 个，网关侧命名可能不同）`)
          : ''
        return {
          ok: true,
          latency_ms: latency,
          detail: `连通正常（${latency}ms${modelNote}）`,
        }
      }
      const errText = (await resp.text().catch(() => '')).slice(0, 120)
      return { ok: false, latency_ms: latency, detail: `HTTP ${resp.status}: ${errText}` }
    } catch (e) {
      return { ok: false, latency_ms: Date.now() - t0, detail: `连接失败: ${(e as Error).message}` }
    }
  })

  // 鉴权产物下载（2026-11-02 node-execute 链路）：主进程 Node fetch（无 CORS），
  // 标准优先、按证据升级——先裸下载（标准 OpenAI CDN 产物免鉴权），401/403 且
  // 有备用凭据时补鉴权重试一次（与服务端 _download_asset 同款语义）。
  // 用途：BYOK 模型的 /videos/{id}/content 等需 Bearer 的产物端点，渲染层
  // fetch 无法带自定义头（CORS 预检），必须由主进程代取。
  ipcMain.handle('llm:downloadAsset', async (
    _e,
    cfg: { url: string; authHeaders?: Record<string, string> },
  ): Promise<{ ok: boolean; base64?: string; status?: number; error?: string }> => {
    try {
      let resp = await fetch(cfg.url)
      if (resp.status === 401 || resp.status === 403) {
        if (cfg.authHeaders && Object.keys(cfg.authHeaders).length > 0) {
          resp = await fetch(cfg.url, { headers: cfg.authHeaders })
        }
      }
      if (!resp.ok) {
        return { ok: false, status: resp.status, error: `HTTP ${resp.status}` }
      }
      const buf = Buffer.from(await resp.arrayBuffer())
      return { ok: true, base64: buf.toString('base64') }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  // 通用直连 HTTP 通道（2026-11-02 修订 9）：directExecutor 全部请求统一走主进程——
  // 渲染层 fetch 受 CORS 管控（Electron 渲染进程是 Chromium），大量 OpenAI 兼容
  // 网关不返回 CORS 头 → "Failed to fetch"。Node fetch 无 CORS，一处通道修完
  // 提交/轮询/文本/图像/音频所有直连场景。JSON 响应解析后回传；二进制转 base64
  // （audio/speech 等）；text 兜底（SSE 之外的 text/plain 错误体）。支持 AbortSignal。
  ipcMain.handle('llm:proxyFetch', async (
    _e,
    cfg: {
      url: string
      method?: string
      headers?: Record<string, string>
      body?: string
      /** multipart 上传（修订 12：/files 标准上传形态）：Node FormData + file 携 base64 */
      multipart?: { filename: string; contentType: string; base64: string; fields?: Record<string, string> }
      abortId?: string
    },
  ): Promise<{
    ok: boolean
    status: number
    json?: unknown
    base64?: string
    contentType?: string
    text?: string
    error?: string
  }> => {
    try {
      const ctrl = new AbortController()
      if (cfg.abortId) {
        proxyAborts.set(cfg.abortId, ctrl)
      }
      // multipart：标准 OpenAI /files 上传（file + purpose）。headers 不带
      // Content-Type——fetch+FormData 自动生成 multipart boundary
      let body: string | FormData | undefined = cfg.body
      const reqHeaders: Record<string, string> = { ...(cfg.headers ?? {}) }
      if (cfg.multipart) {
        const fd = new FormData()
        for (const [k, v] of Object.entries(cfg.multipart.fields ?? {})) fd.append(k, v)
        fd.append('file', new Blob([Buffer.from(cfg.multipart.base64, 'base64')], { type: cfg.multipart.contentType }), cfg.multipart.filename)
        body = fd
        delete reqHeaders['Content-Type']
      }
      const resp = await fetch(cfg.url, {
        method: cfg.method ?? 'GET',
        headers: reqHeaders,
        body,
        signal: ctrl.signal,
      })
      const ct = resp.headers.get('content-type') ?? ''
      if (ct.includes('application/json')) {
        let json: unknown = null
        try { json = await resp.json() } catch { json = null }
        return { ok: resp.ok, status: resp.status, json }
      }
      if (ct.startsWith('audio/') || ct.startsWith('image/') || ct.startsWith('video/') || ct.startsWith('application/octet-stream')) {
        const buf = Buffer.from(await resp.arrayBuffer())
        return { ok: resp.ok, status: resp.status, base64: buf.toString('base64'), contentType: ct }
      }
      const text = await resp.text()
      return { ok: resp.ok, status: resp.status, text }
    } catch (e) {
      const err = e as Error
      if (err.name === 'AbortError') return { ok: false, status: 0, error: '已中止' }
      return { ok: false, status: 0, error: err.message }
    } finally {
      if (cfg.abortId) proxyAborts.delete(cfg.abortId)
    }
  })

  // 直连请求中止（配 proxyFetch 的 abortId）
  ipcMain.handle('llm:abortProxy', async (_e, abortId: string) => {
    proxyAborts.get(abortId)?.abort()
    return true
  })
}
