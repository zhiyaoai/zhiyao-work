/**
 * API 客户端 — 连接 Zhiyao Work 远程后端
 *
 * 所有 HTTP 请求统一在此封装，自动携带 JWT token。
 * 流式聊天通过 fetch + ReadableStream 解析 SSE。
 */
import { getApiBase, loadConfig } from '../utils/config.js'

/** 通用 API 响应结构 */
interface ApiResponse<T = unknown> {
  code: number
  message: string
  data: T
}

/** 认证方式配置 */
export interface AuthMethods {
  email: { enabled: boolean }
  github: { enabled: boolean }
  phone: { enabled: boolean }
}

/** 模型配置 */
export interface ModelConfig {
  id: number
  name: string
  model_name: string
  provider: string
  protocol: string
  supports_fc: boolean
  is_default: boolean
  is_system_default: boolean
  max_tokens: number
  temperature: number
  credit_multiplier: number
}

/** 聊天消息 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: unknown
  tool_call_id?: string
  name?: string
}

/** 工具定义（OpenAI 格式） */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/**
 * 发送 HTTP 请求
 * 自动注入 Authorization header
 */
async function request<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const config = loadConfig()
  const url = `${getApiBase()}${path}`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  }
  if (config.token) {
    headers['Authorization'] = `Bearer ${config.token}`
  }

  const res = await fetch(url, { ...options, headers })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`HTTP ${res.status}: ${body}`)
  }

  const json = (await res.json()) as ApiResponse<T>
  if (json.code !== 200) {
    throw new Error(json.message || 'API error')
  }
  return json.data
}

/** GET 请求 */
export async function get<T>(path: string): Promise<T> {
  return request<T>(path, { method: 'GET' })
}

/** POST 请求 */
export async function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined,
  })
}

/**
 * 流式聊天 — 返回 ReadableStream
 *
 * 调用 POST /chat/stream，返回 SSE 流。
 * 调用方通过 onChunk 回调处理每个 SSE event。
 */
export async function chatStream(
  payload: {
    model_id: number
    messages: ChatMessage[]
    conversation_id?: number | null
    temperature?: number
    save?: boolean
    skip_user_save?: boolean
    tools?: ToolDefinition[] | null
    enable_thinking?: boolean
  },
  onChunk: (event: StreamEvent) => void,
): Promise<void> {
  const config = loadConfig()
  const url = `${getApiBase()}/chat/stream`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (config.token) {
    headers['Authorization'] = `Bearer ${config.token}`
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })

  if (!res.ok || !res.body) {
    throw new Error(`Chat stream failed: ${res.status}`)
  }

  // 解析 SSE 流
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })

    // SSE 以 \n\n 分隔事件
    const events = buffer.split('\n\n')
    buffer = events.pop() || ''

    for (const event of events) {
      const lines = event.trim().split('\n')
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6).trim()
          if (data === '[DONE]') {
            onChunk({ type: 'done' })
            return
          }
          try {
            const parsed = JSON.parse(data)
            onChunk(parsed)
          } catch {
            // 非 JSON 数据（如 keep-alive 心跳），跳过
          }
        }
      }
      // SSE 注释行（如 ": keep-alive"）自动忽略
    }
  }
}

/** 流式事件类型 */
export interface StreamEvent {
  type?: string
  content?: string
  thinking?: string
  tool_calls?: Array<{
    id: string
    type: string
    function: { name: string; arguments: string }
  }>
  credits?: number
  credits_consumed?: number
  done?: boolean
  error?: string
  conversation_id?: number
}
