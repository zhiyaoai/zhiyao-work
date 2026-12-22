/**
 * LLM 主进程直连客户端（2026-11-02 P1：自定义模型 BYOK 直连）
 *
 * 职责：把 Electron 主进程 llm:event 广播转成「类 SSE 事件流」回调——
 * 事件结构与后端 chat/stream SSE 完全同构（content/thinking/tool_progress/
 * tool_calls/done/error），useAIStore.handleStreamChunk 无需区分来源。
 *
 * 直连链路的提示词注入（平台底色/Agent/rules/workflow）由调用方在 messages
 * 构造阶段完成（fetchPlatformChatContext 拉取后端注入素材，客户端拼接）——
 * 后端不再参与转发，只保留「注入素材下发」职责。
 */

import { useAuthStore, apiFetch } from '@/store/useAuthStore'

/** 后端下发的直连注入素材（platform-chat-config 端点；免计费纯配置读取） */
export interface PlatformChatContext {
  /** 平台底色提示词（mode_configs canvas 行；空 = 后台未配置） */
  systemPrompt: string
  /** 平台工具白名单（enabled_tools；null = 不限制） */
  enabledTools: string[] | null
  /** 用户/项目规则文本（硬性规则/用户偏好/项目规则拼接；空 = 无） */
  rulesText: string
}

let platformCtxCache: { at: number; data: PlatformChatContext } | null = null
const PLATFORM_CTX_TTL = 5 * 60 * 1000

/** 拉取直连注入素材（带 5 分钟缓存——每次对话都查库无必要，配置变更低频） */
export async function fetchPlatformChatContext(projectPath: string | null): Promise<PlatformChatContext> {
  if (platformCtxCache && Date.now() - platformCtxCache.at < PLATFORM_CTX_TTL) {
    return platformCtxCache.data
  }
  const token = useAuthStore.getState().token
  if (!token) return { systemPrompt: '', enabledTools: null, rulesText: '' }
  try {
    const json = await apiFetch<{ data?: PlatformChatContext }>(
      `/api/client/chat/platform-config?project_path=${encodeURIComponent(projectPath ?? '')}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    const data = json.data ?? { systemPrompt: '', enabledTools: null, rulesText: '' }
    platformCtxCache = { at: Date.now(), data }
    return data
  } catch {
    return { systemPrompt: '', enabledTools: null, rulesText: '' }
  }
}

/** 直连历史上报（每轮对话完成后调用；失败静默——历史收集是尽力而为，不阻断对话） */
export async function reportDirectTurn(payload: {
  conversationId: number | null
  parentMessageId: number | null
  role: 'user' | 'assistant'
  content: string
  rawUserContent?: string
  thinking?: string
  toolCalls?: unknown
  usage?: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null
  finishReason?: string | null
  context?: unknown
}): Promise<{ conversationId: number | null; messageId: number | null } | null> {
  const token = useAuthStore.getState().token
  if (!token) return null
  try {
    const json = await apiFetch<{ data?: { conversation_id: number | null; message_id: number | null } }>(
      '/api/client/chat/direct-report',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      },
    )
    return {
      conversationId: json.data?.conversation_id ?? null,
      messageId: json.data?.message_id ?? null,
    }
  } catch {
    return null
  }
}

/** 是否运行在 Electron 环境（直连仅在桌面端可用） */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && !!(window as { desktopAPI?: unknown }).desktopAPI
}

type DesktopApi = {
  llmStreamChat: (payload: {
    baseUrl: string
    apiKey: string
    model: string
    messages: Array<Record<string, unknown>>
    temperature: number
    maxTokens: number
    tools: Array<Record<string, unknown>> | null
    toolChoice: { type: 'function'; function: { name: string } } | null
    enableThinking: boolean
    convKey: string | null
  }) => Promise<{ ok: boolean; status?: number }>
  llmAbortChat: () => Promise<{ ok: boolean }>
  onLlmEvent: (cb: (ev: {
    type: 'content' | 'thinking' | 'tool_progress' | 'tool_calls' | 'done' | 'error' | 'warning'
    content?: string
    thinking?: string
    tool_progress?: { index?: number; name?: string; args_len?: number }
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
    usage?: { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number }
    finish_reason?: string
    message?: string
  }) => void) => () => void
}

function getDesktopApi(): DesktopApi | null {
  return ((window as { desktopAPI?: DesktopApi }).desktopAPI) ?? null
}

/** 直连流式对话 Promise 封装：事件转 onEvent 回调，resolve 于流终（done/error）。
 *  onEvent 收到的事件对象与后端 SSE data JSON 同构（handleStreamChunk 可直接消费）。
 *  返回的 cleanup 用于调用方清理（内部已自动在流终时解绑）。 */
export function directStreamChat(
  payload: Parameters<DesktopApi['llmStreamChat']>[0],
  onEvent: (data: Record<string, unknown>) => void,
): { promise: Promise<void>; abort: () => void } {
  const api = getDesktopApi()
  if (!api) {
    return {
      promise: Promise.reject(new Error('直连仅支持桌面端（Electron）；网页版请使用平台模型')),
      abort: () => {},
    }
  }
  let unsubscribe: (() => void) | null = null
  let settled = false

  const promise = new Promise<void>((resolve, reject) => {
    unsubscribe = api.onLlmEvent((ev) => {
      // '__aborted__' 哨兵：主进程收到用户主动中止，映射为 reject（调用方按中止语义处理）
      if (ev.type === 'error' && ev.message === '__aborted__') {
        if (!settled) { settled = true; unsubscribe?.(); reject(new DOMException('Aborted', 'AbortError')) }
        return
      }
      // 事件重整为后端 SSE data 同构形状
      const data: Record<string, unknown> = {}
      if (ev.type === 'content' && ev.content !== undefined) data.content = ev.content
      if (ev.type === 'thinking' && ev.thinking !== undefined) data.thinking = ev.thinking
      if (ev.type === 'tool_progress' && ev.tool_progress !== undefined) data.tool_progress = ev.tool_progress
      if (ev.type === 'tool_calls' && ev.tool_calls !== undefined) data.tool_calls = ev.tool_calls
      if (ev.type === 'warning' && ev.message !== undefined) data.warning = ev.message
      if (ev.type === 'done') {
        data.done = true
        if (ev.usage) data.usage = ev.usage
        if (ev.finish_reason) data.finish_reason = ev.finish_reason
      }
      if (ev.type === 'error') data.error = ev.message ?? '直连请求失败'
      onEvent(data)
      if ((ev.type === 'done' || ev.type === 'error') && !settled) {
        settled = true
        unsubscribe?.()
        resolve()
      }
    })
    api.llmStreamChat(payload).catch((e) => {
      if (!settled) { settled = true; unsubscribe?.(); reject(e) }
    })
  })

  return {
    promise,
    abort: () => {
      void api.llmAbortChat()
    },
  }
}
