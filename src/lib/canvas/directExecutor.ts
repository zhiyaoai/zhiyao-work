/**
 * BYOK chat 直连库（2026-11-03 架构收缩：自定义模型仅保留对话类）。
 *
 * 演进史：本文件原为画板 BYOK 直连执行器（text/image/video/audio 生成全直连）。
 * 2026-11-03 产品决策：砍掉工作流生成类自定义模型（UI 认知过载 + 画板生成
 * 走平台计费闭环），生成节点恒用后台 ModelConfig（服务端 node-execute：
 * 鉴权+计费+KeyPool）。自定义模型仅剩对话场景（主对话/子代理/代码补全），
 * 保留三件套：
 * - chatWithTools：非流式 chat/completions（子代理 ReAct 轮 / 补全）
 * - pFetch：主进程代理 fetch（Node 无 CORS；渲染层回退）
 * - apiUrl：endpoint 归一化（/v1 补全 + 反引号清洗）
 *
 * 直连产物下载（downloadDirectAsset）随生成直连一并退役；llm:downloadAsset
 * IPC 保留（平台模型产物鉴权下载仍用）。
 */

export interface CustomModelCfg {
  model: string
  base_url: string
  api_key: string
}

/**
 * 通用非流式 chat/completions（带可选 tools）——BYOK 直连的通用推理入口。
 * 用途：子代理 mini ReAct 循环（每轮带工具回传 tool_calls）、代码补全等
 * 轻量单次调用。与后端 chat 端点同构的事件语义浓缩为一次返回。
 */
export async function chatWithTools(
  cfg: CustomModelCfg,
  messages: Array<Record<string, unknown>>,
  opts?: {
    tools?: Array<Record<string, unknown>> | null
    maxTokens?: number
    temperature?: number
    signal?: AbortSignal
  },
): Promise<{
  ok: boolean
  content?: string
  toolCalls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  error?: string
}> {
  try {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      max_tokens: opts?.maxTokens ?? 4096,
      temperature: opts?.temperature ?? 0.7,
      stream: false,
    }
    if (opts?.tools && opts.tools.length > 0) body.tools = opts.tools
    const r = await pFetch(apiUrl(cfg.base_url, '/chat/completions'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.api_key}`,
      },
      body: JSON.stringify(body),
      signal: opts?.signal,
    })
    if (!r.ok) {
      const detail = typeof r.json === 'object' && r.json !== null ? JSON.stringify(r.json) : (r.text ?? r.error ?? '')
      return { ok: false, error: `HTTP ${r.status} (/chat/completions): ${detail.slice(0, 200)}` }
    }
    const j = r.json as { choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }> } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } } | null
    const msg = j?.choices?.[0]?.message ?? {}
    const rawCalls: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }> = msg.tool_calls ?? []
    const toolCalls = rawCalls.map((tc, i) => ({
      id: tc.id ?? `direct_call_${i}`,
      type: 'function' as const,
      function: { name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '{}' },
    }))
    return {
      ok: true,
      content: msg.content ?? '',
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: j?.usage ?? undefined,
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return { ok: false, error: '已中止' }
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** endpoint 归一化：base 带 /v1 尾缀直接拼，否则补 /v1（与后端 create_url 构造同构）。
 *  配置清洗（修订 11 补丁）：剥首尾反引号——用户从文档复制 base_url 常带
 *  markdown 代码格式残留（`https://...`），trim() 不剥，带进 fetch 会 Invalid URL */
export function apiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/^`+/, '').replace(/`+$/, '').trim().replace(/\/+$/, '')
  return /\/v\d+$/.test(base) ? `${base}${path}` : `${base}/v1${path}`
}

/**
 * 直连 HTTP 统一入口（修订 9）：Electron 下走主进程 llm:proxyFetch（Node fetch
 * 无 CORS——渲染层 fetch 被网关无 CORS 头拦成 "Failed to fetch"）；非 Electron
 * 环境（单测/纯 web）回退渲染层 fetch。返回统一 Response 形状。
 */
export async function pFetch(
  url: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: string
    /** multipart 上传（/files 标准形态）——主进程 FormData；回退分支不支持 */
    multipart?: { filename: string; contentType: string; base64: string; fields?: Record<string, string> }
    signal?: AbortSignal
  },
): Promise<{ ok: boolean; status: number; json?: unknown; base64?: string; contentType?: string; text?: string; error?: string }> {
  // 注意：preload 暴露的全局名是 desktopAPI（exposeInMainWorld('desktopAPI')）
  // ——不是 electronAPI。初版写错名导致永远走 CORS 回退分支（2026-11-02 修订 9 补丁）
  const ea = (window as unknown as { desktopAPI?: { llmProxyFetch?: (cfg: unknown) => Promise<{ ok: boolean; status: number; json?: unknown; base64?: string; contentType?: string; text?: string; error?: string }> } }).desktopAPI
  if (ea?.llmProxyFetch) {
    return ea.llmProxyFetch({ url, ...init })
  }
  // 回退：渲染层 fetch（web/测试环境）
  try {
    const resp = await fetch(url, init)
    const ct = resp.headers.get('content-type') ?? ''
    if (ct.includes('application/json')) {
      let json: unknown = null
      try { json = await resp.json() } catch { json = null }
      return { ok: resp.ok, status: resp.status, json }
    }
    const buf = await resp.arrayBuffer()
    const bytes = new Uint8Array(buf)
    let bin = ''
    const CHUNK = 0x8000
    for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
    return { ok: resp.ok, status: resp.status, base64: btoa(bin) }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return { ok: false, status: 0, error: '已中止' }
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }
  }
}
