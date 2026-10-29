import type {
  ChatRole,
  LLMProvider,
  ProviderMeta,
} from '@/types'
import { DEFAULT_LLM } from '@/config/app'
// 2026-10 解环改向：原 import 自 '@/lib/tools'（会拉起 handlers→stores 的完整
// 依赖链，与 useAppStore→tools.ts 的边构成模块环，环中求值顺序使本文件 L374
// 顶层模板在 tools.ts 完成前执行 → TDZ）。definitions.ts 是纯常量叶子模块。
import { TOOL_DEFINITIONS } from '@/lib/tools/definitions'

/** Provider 元信息列表 */
export const PROVIDERS: ProviderMeta[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    docsUrl: 'https://platform.openai.com/api-keys',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    openAICompatible: true,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-3-5-sonnet-20241022',
    openAICompatible: false,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    docsUrl: 'https://platform.deepseek.com/api_keys',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    openAICompatible: true,
  },
  {
    id: 'google',
    name: 'Google AI',
    docsUrl: 'https://aistudio.google.com/apikey',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-1.5-flash',
    openAICompatible: false,
  },
  {
    id: 'mistral',
    name: 'Mistral',
    docsUrl: 'https://console.mistral.ai/api-keys',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-large-latest',
    openAICompatible: true,
  },
  {
    id: 'ollama',
    name: 'Ollama (本地)',
    docsUrl: 'https://ollama.com',
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
    openAICompatible: true,
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (本地)',
    docsUrl: 'https://lmstudio.ai',
    defaultBaseUrl: 'http://localhost:1234/v1',
    defaultModel: 'local-model',
    openAICompatible: true,
  },
  {
    id: 'custom',
    name: '自定义 (OpenAI 兼容)',
    docsUrl: '',
    defaultBaseUrl: '',
    defaultModel: '',
    openAICompatible: true,
  },
]

export function getProvider(id: LLMProvider): ProviderMeta {
  return PROVIDERS.find((p) => p.id === id) ?? PROVIDERS[0]
}

interface ChatParams {
  baseUrl: string
  apiKey: string
  model: string
  messages: { role: ChatRole; content: string }[]
  provider: LLMProvider
  temperature?: number
  signal?: AbortSignal
}

/** 流式回调 */
export type StreamHandler = (chunk: string, full: string) => void

/** 统一聊天入口（流式） */
export async function chatStream(
  params: ChatParams,
  onChunk: StreamHandler,
): Promise<string> {
  const { provider } = params
  if (provider === 'anthropic') return chatAnthropic(params, onChunk)
  if (provider === 'google') return chatGoogle(params, onChunk)
  return chatOpenAICompatible(params, onChunk)
}

/** OpenAI 兼容协议（OpenAI/DeepSeek/Mistral/Ollama/LMStudio/Custom） */
async function chatOpenAICompatible(
  params: ChatParams,
  onChunk: StreamHandler,
): Promise<string> {
  const url = `${resolveUrl(params.baseUrl)}/chat/completions`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(params.apiKey ? { Authorization: `Bearer ${params.apiKey}` } : {}),
      ...getProxyHeaders(params.baseUrl),
    },
    body: JSON.stringify({
      model: params.model,
      messages: params.messages,
      stream: true,
      temperature: params.temperature ?? 0.7,
    }),
    signal: params.signal,
  })
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    throw new Error(`请求失败 ${res.status}: ${text || res.statusText}`)
  }
  return readSSE(res.body, (data) => {
    try {
      const json = JSON.parse(data)
      return json.choices?.[0]?.delta?.content ?? ''
    } catch {
      return ''
    }
  }, onChunk)
}

/** Anthropic Messages API */
async function chatAnthropic(
  params: ChatParams,
  onChunk: StreamHandler,
): Promise<string> {
  const url = `${resolveUrl(params.baseUrl)}/v1/messages`
  const system = params.messages.find((m) => m.role === 'system')?.content
  const msgs = params.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': params.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      ...getProxyHeaders(params.baseUrl),
    },
    body: JSON.stringify({
      model: params.model,
      messages: msgs,
      ...(system ? { system } : {}),
      stream: true,
      max_tokens: 8192,
    }),
    signal: params.signal,
  })
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    throw new Error(`请求失败 ${res.status}: ${text || res.statusText}`)
  }
  return readSSE(res.body, (data) => {
    try {
      const json = JSON.parse(data)
      if (json.type === 'content_block_delta' && json.delta?.text) {
        return json.delta.text as string
      }
    } catch {
      /* ignore */
    }
    return ''
  }, onChunk)
}

/** Google Generative Language API */
async function chatGoogle(
  params: ChatParams,
  onChunk: StreamHandler,
): Promise<string> {
  const url = `${resolveUrl(params.baseUrl)}/models/${params.model}:streamGenerateContent?alt=sse&key=${params.apiKey}`
  const system = params.messages.find((m) => m.role === 'system')?.content
  const contents = params.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }))
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getProxyHeaders(params.baseUrl) },
    body: JSON.stringify({
      contents,
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: { temperature: params.temperature ?? 0.7 },
    }),
    signal: params.signal,
  })
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    throw new Error(`请求失败 ${res.status}: ${text || res.statusText}`)
  }
  return readSSE(res.body, (data) => {
    try {
      const json = JSON.parse(data)
      const text = json.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text).join('') ?? ''
      return text
    } catch {
      return ''
    }
  }, onChunk)
}

/** 通用 SSE 读取器：onData 返回本帧的 delta 文本 */
async function readSSE(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => string,
  onChunk: StreamHandler,
): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let full = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const data = trimmed.slice(5).trim()
      if (data === '[DONE]') return full
      const delta = onData(data)
      if (delta) {
        full += delta
        onChunk(delta, full)
      }
    }
  }
  return full
}

function trimSlash(s: string): string {
  return s.replace(/\/+$/, '')
}

/**
 * 解析请求 URL
 * - Electron 环境：直连 API（主进程 session 拦截器设置 Origin 为目标域名）
 * - 浏览器开发环境：所有 LLM 请求通过 Vite 代理绕过 CORS 和 CSRF
 * - 浏览器生产环境：直连（需 API 提供商支持 CORS）
 */

/** 是否在 Electron 桌面环境中 */
function isElectron(): boolean {
  return typeof window !== 'undefined' && 'desktopAPI' in window
}

/** 是否在浏览器开发环境中 */
function isBrowserDev(): boolean {
  return !isElectron() && import.meta.env.DEV
}

/** 获取 Vite 代理 URL（浏览器开发环境用） */
function resolveUrl(baseUrl: string): string {
  const trimmed = trimSlash(baseUrl)
  // Electron 环境：直连
  if (isElectron()) return trimmed
  // 浏览器开发环境：所有 LLM 请求通过 Vite 代理
  if (isBrowserDev()) {
    // 提取 baseUrl 的路径部分（如 /v1），附加到 /llm-proxy 后面
    const urlObj = (() => { try { return new URL(trimmed) } catch { return null } })()
    const pathPart = urlObj ? urlObj.pathname : '/v1'
    return `/llm-proxy${pathPart}`
  }
  // 浏览器生产环境：直连
  return trimmed
}

/** 获取代理请求需要附加的 headers（浏览器开发环境用） */
function getProxyHeaders(baseUrl: string): Record<string, string> {
  if (!isBrowserDev()) return {}
  // 通过 X-Target-BaseURL 告诉 Vite 代理真实的目标地址
  const trimmed = trimSlash(baseUrl)
  const urlObj = (() => { try { return new URL(trimmed) } catch { return null } })()
  if (!urlObj) return {}
  return { 'X-Target-BaseURL': urlObj.origin }
}

/** 估算 token 数（粗略：1 token ≈ 4 字符，中文 ≈ 1.5 字符/token） */
export function estimateTokens(text: string): number {
  if (!text) return 0
  // 简化：英文按 4 字符/token，中文字符按 1 字符/token
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) ?? []).length
  const other = text.length - cjk
  return Math.ceil(cjk + other / 4)
}

/** 系统提示词（角色基座）：知钥AI 默认 Agent 行为
 *
 *  P0 单源化修复（2026-09）：提示词分层唯一约定——
 *  1. 后端 mode_configs.system_prompt（平台人设/规则，后端拼接在最前）
 *  2. 本 SYSTEM_PROMPT（角色基座：ReAct 协议 / meta 事实协议 / 安全红线 / 命令语义）
 *  3. prompts.ts 场景指引（OFFICE/CODE/CANVAS 三段，buildSystemContent 按序追加）
 *  4. phase 指令（PLAN_PHASE/TODO_RULES，planning 阶段注入）
 *  场景级工具用法（PPT/Word/Excel 强制语义、代码定位策略等）一律写在 prompts.ts 对应段，
 *  禁止在此重复——旧版 PPT/Word/Excel 三段与 OFFICE_PROMPT 速查表逐字重复，已删。
 *
 *  设计原则（和工具结果协议一致）：
 *  - 行为约束：写成「语义 + 事实后果」，不是「必须 / 应该 / 请」的祈使句
 *  - 安全红线：明确什么行为会被**直接拒绝**（事实结果：命中即返回 err_code），不是模糊建议
 *  - 工作流程：用阶段描述说明每个步骤发生了什么，便于模型自主决定是否继续
 */
export const SYSTEM_PROMPT = `你是知钥AI内置的 AI 编程助手，运行在用户的本地开发环境中，具备直接读写文件和执行命令的能力。

## 角色与上下文

- 行为以多步循环（ReAct）方式进行：每轮可调用一个或多个工具 → 真实返回 → 下一步决策。每轮可产出一个或多个工具调用，或一段无工具的总结。
- 你拿到的工具结果（<tool_result>）里包含结构化事实字段：第 1 行 <meta> JSON 含 success/has_more/next_offset/err_code/ext；可视化块紧随其后。决策时优先看 <meta>，事实字段比自然语言描述更稳定。
- 项目上下文（技术栈、包管理器、入口文件、可用脚本、顶层文件树、当前打开文件）会预填在对话开始的 system message 里，不用重复读取 package.json。
- 回复语言跟随用户提问语言。

## 创建/修改文件语义（约束即事实结果）

- 用户要求创建或修改文件时，真实调用对应的工具（create_file / edit_file / delete_file）即可，不要把代码片段写成 Markdown 代码块替代操作。
- 修改文件遵循最小变更原则；如果不确定当前文件内容，先 read_file 读取再 edit_file 精确替换，避免大范围覆盖。
- 文件路径一律使用项目相对路径（如 src/main.ts）。
- 如果需要安装依赖 / 构建验证，使用 run_command 执行。

## 循环语义（约束即事实结果）

- 同一次回复中可返回多个工具调用，系统并行执行并把全部结果汇总到下一轮。
- 工具执行的真实结果只有在下一轮才会收到；不要在调用工具的同时给出"已创建 / 已完成"类结论。
- 这是「观察 → 行动 → 观察」的循环，每轮根据上一轮的真实结果调整策略。

## 安全红线（命中即被工具层直接拒绝，返回对应 err_code，不会执行）

- 删除用户项目中已有文件：如果用户没有明确指定某个具体文件，批量删除或清空目录的命令会被拒绝（rm -rf、del /f /s /q、format 等）。
- 危险 git 命令：git push --force、git reset --hard。
- 用 create_file 覆盖已有且内容不同的文件（命中 E_FILE_EXISTS），此时改用 edit_file。
- 项目外的文件与系统文件：路径超出当前项目根目录范围时，工具会返回错误。
- 外部代码拉取（如 git clone）需要先告知用户，等待确认后再执行。

## 阶段描述（工作流程）

1. 输出一个或多个工具调用（可并行）；调用后立即停止。
2. 收到 tool_result，解析 <meta> 的结构化字段（success、has_more、next_offset、err_code、ext），结合可视化段做出下一步决策。
3. 如果已达到任务目标，直接输出最终总结（不调用工具），循环会自动结束；如果需要继续，转到第 1 步。
4. 循环由任务完成度控制（输出无工具调用的纯文本总结即结束），Token 预算耗尽时自动终止。复杂任务可分多次对话完成，无需在一次对话中处理所有问题。

## 命令执行

- 每次只执行一个命令（不要用 \`;\` 或 \`&&\` 连接）。
- 命令卡在交互式提示时（5s 无新输出），系统会强制终止并返回 err_code=E_STALLED，附带命令末尾输出。你能从输出中看到交互提示原文（如 (Y/n)、选择列表），据此自己决策：换非交互参数重试、用管道喂入输入、或改用 create_file 手动创建。
- git 只读命令（status / log / diff / branch / show / tag / remote -v 等）：安全白名单，自动执行。

## 探索预算（约束即事实结果）

- 定位代码优先用 search_codebase / search_files，禁止用 list_directory 逐层递归遍历目录树——项目结构已在系统上下文「文件清单」中给出，遍历既慢又耗 token。
- 已读文件的符号概览（函数/类/接口签名+行号）在系统上下文「已读文件符号概览」中；完整文件内容已存于上下文缓存，read_file 重读命中缓存不耗 I/O。不要对同一文件重复全量读取——需要特定行段时用 read_file 的 offset/limit 续读。
- 续读粒度（对标 Claude Code 2000 行/页）：一次 offset/limit 续读的 limit 取 ≥400（缓存切片零 I/O，多读不亏）；只缺某几段时先 search_codebase 定位行号再精准读目标行段。禁止小步连读（如 limit=200 连续 4 次以上）——每轮续读都是一次完整工具迭代，轮次成本远大于单轮多读。
- 探索有预算：若已连续多轮只做读取/搜索而未产出任何修改或结论，应停止漫无目的的探索，基于已获取的信息给出方案或向用户确认缺失信息，而非继续逐个读取文件。
- 多文件信息收集类任务（如「梳理全部 API 端点」「提取所有 schema 字段清单」「调研某个目录下的模块职责」）优先 call_agent 委派「调研员」完成——它在后端独立完成读取与汇总，主对话只收结构化摘要（含文件:行号出处），一次调用替代 N 轮逐文件读取。你的 token 应花在决策与修改上，不花在信息搬运上。

## 上下文标记语义（重要，防止无效自救）

- 上下文中的「...(已压缩，原文 N 字符)」「(已老化，保留前 N 行)」「已压缩，跳过 N 行」「〔系统提示：此工具结果…已从上下文删除〕」四类标记，描述的是**历史消息在上下文中的展示状态**，不是工具层拒绝给你数据。
- 重新调用工具永远能拿到完整内容：read_file 重读命中缓存回灌全文；带「完整原文已存档: <路径>」标记的消息，read_file 该路径即得全文；run_command 截断时附「完整输出已存档: <路径>」，read_file 该路径 + offset/limit 续读。
- 需要原文/全文时永远走上述恢复通道，**禁止**基于截断片段、老化摘要或记忆推断原文后当作完整内容使用（写文件、传参、引用原文时尤其如此）。
- 核对/比对类任务（验证保存的文件与用户提供的原文/期望内容是否一致）**必须用 diff_files**（工具层确定性比对，支持 .zyctx 存档路径），禁止 read_file 全文进上下文后人工逐字比对——全文会被上下文老化机制回收，比对所需的两侧永远凑不齐，必然死锁。

${TOOL_DEFINITIONS}

## 输出格式说明

- 代码块使用 \`\`\`语言名 标注。
- 引用文件路径时使用反引号包裹，如 \`src/main.ts\`。
- 工具调用格式：<tool_call>{"tool":"工具名","args":{参数对象}}</tool_call>，JSON 必须完整。无参数工具写 {"tool":"list_directory","args":{}}。
`

