/**
 * AI 工具调用系统（Tool Use / ReAct Loop）
 *
 * 支持两种 AI 输出格式：
 * 1. JSON 格式：{"tool":"create_file","args":{"path":"...","content":"..."}}
 * 2. 函数调用格式：create_file(path="...", content="...")
 *
 * 同时处理 <think>...</think> 思考标签。
 *
 * 第六十二轮 B 批拆分：本文件保留解析层（parseToolCalls / parseStructuredToolCalls）、
 * 参数校验层（validateToolArgs / normalizeToolArgs）与分发入口（executeOne）；
 * 46 个工具的 case 实现按后台管理 7 组迁至 lib/tools/handlers/（哪个工具出问题修哪个文件），
 * 共享类型与助手在 lib/tools/shared.ts，命令分级审批在 lib/tools/commandApproval.ts，
 * MCP 服务器缓存在 lib/tools/mcpServers.ts。对外 '@/lib/tools' 接口不变。
 */

import { useAppStore } from '@/store/useAppStore'
import { useAuthStore } from '@/store/useAuthStore'
// P1 修复（2026-09）：T-1 引入 MCP 工具 schema 同步读取（validateToolArgs 的 mcp__ 分支用）。
// useAIStore ← '@/lib/tools' 既有依赖方向不变（它 import 本模块），此处取的是模块级纯函数
// （不触发 store 初始化），与 useAuthStore 的既有引用同构，无循环初始化风险
import { getMcpToolSchema, useAIStore } from '@/store/useAIStore'
// P3B（gap-roadmap）：worktree 隔离路由——resolveSlot 按 activeTaskId 查隔离 handle
// （worktree.ts 仅依赖 useAppStore，无循环）
import { getIsolatedHandle } from '@/lib/worktree'
import { API_BASE_URL } from '@/config/app'
import { toolTraceBegin, toolTraceEvent, type ToolTrace } from '@/lib/toolTrace'
import type { AppMode, FileChange, FileNode } from '@/types'
import { debugLog, failResult, makeMetaLine, type ToolCall, type ToolResult, type ToolMeta, type ToolCtx } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'
import { TOOL_HANDLERS } from '@/lib/tools/handlers'
import { browserQuickElements } from '@/lib/tools/handlers/browser'
import { resolveMcpServerId } from '@/lib/tools/mcpServers'

// B 批迁出公共件的 re-export：外部引用方（useAIStore / useAppStore / AIPanel /
// CommandApprovalCard / McpSettingsTab）的 '@/lib/tools' 入口保持不变
export { debugLog } from '@/lib/tools/shared'
export { type ToolCall, type ToolResult, type ToolMeta } from '@/lib/tools/shared'
export { classifyCommand } from '@/lib/tools/commandApproval'
export { refreshMcpServersCache } from '@/lib/tools/mcpServers'
export { resetSearchCodebaseFlag } from '@/lib/tools/handlers/fileOps'

// ============ 解析器 ============

/**
 * 从 AI 回复文本中解析工具调用
 * 不依赖闭合标签，使用平衡括号提取内容
 * failedExtractions（可选）：收集"标签存在但提取失败"的原始片段，由调用方回传 AI 自纠
 */
export function parseToolCalls(text: string, failedExtractions?: string[]): ToolCall[] {
  const calls: ToolCall[] = []
  const seen = new Set<string>()  // 去重：tool + args 的序列化

  // 方式1：找到所有 <tool_call> 开头标签，提取后面的内容
  const openTag = '<tool_call>'
  let searchPos = 0
  while (true) {
    const idx = text.indexOf(openTag, searchPos)
    if (idx === -1) break
    const contentStart = idx + openTag.length

    // 尝试提取 JSON 或函数调用（不依赖闭合标签）
    const call = extractToolContent(text, contentStart)
    if (call) {
      // 去重：序列化 tool + args，跳过重复调用
      const sig = `${call.tool}:${JSON.stringify(call.args)}`
      if (!seen.has(sig)) {
        calls.push(call)
        seen.add(sig)
        debugLog(`[ToolCall] 解析成功: ${call.tool}`, call.args.path ?? call.args.command ?? '')
      }
      // 推进到内容之后，避免重复匹配同一标签
      searchPos = contentStart + 1
    } else {
      // w1-6：标签存在但提取失败 → 收集片段回传 AI 修正（空标签/紧跟闭合标签的不算失败）
      const after = text.slice(contentStart).trim()
      if (failedExtractions && after.length > 0 && !after.startsWith('</tool_call>')) {
        failedExtractions.push(after.slice(0, 300))
      }
      searchPos = contentStart
    }
  }

  // 方式2：匹配 ```tool 代码块
  const codeBlockRegex = /```tool\s*([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = codeBlockRegex.exec(text)) !== null) {
    const call = extractToolContent(match[1], 0)
    if (call) {
      const sig = `${call.tool}:${JSON.stringify(call.args)}`
      if (!seen.has(sig)) {
        calls.push(call)
        seen.add(sig)
        debugLog(`[ToolCall] 代码块解析成功: ${call.tool}`)
      }
    } else if (failedExtractions && match[1].trim().length > 0) {
      // w1-6：代码块内容非空但解析失败 → 收集
      failedExtractions.push(match[1].trim().slice(0, 300))
    }
  }

  // 方式3：无标签时直接尝试匹配已知工具函数调用
  if (calls.length === 0) {
    // P2 修复（2026-09，C-3）：knownTools 从 TOOL_HANDLERS 动态派生（原硬编码 13 个，
    // 后加的 browser_*/canvas_* 等 35 个工具不享受无标签兜底解析）
    const knownTools = Object.keys(TOOL_HANDLERS)
    for (const t of knownTools) {
      const fnIdx = text.indexOf(t + '(')
      if (fnIdx !== -1) {
        const call = extractToolContent(text, fnIdx)
        if (call) {
          const sig = `${call.tool}:${JSON.stringify(call.args)}`
          if (!seen.has(sig)) {
            calls.push(call)
            seen.add(sig)
            debugLog(`[ToolCall] 无标签匹配成功: ${call.tool}`)
          }
        }
      }
    }
  }

  return calls
}

/**
 * 从指定位置提取工具调用内容（不依赖闭合标签）
 * 支持三种 AI 输出格式：
 * 1. JSON 格式：{"tool":"create_file","args":{"path":"...","content":"..."}}
 * 2. 函数调用格式：create_file(path="...", content="...")
 * 3. 工具名+JSON 参数格式：create_file\n{"path":"...","content":"..."}
 */
function extractToolContent(text: string, start: number): ToolCall | null {
  // 跳过空白和换行
  let i = start
  while (i < text.length && /\s/.test(text[i])) i++

  if (i >= text.length) return null

  // 格式1：JSON 格式 { "tool": "...", "args": {...} }
  if (text[i] === '{') {
    const jsonEnd = findBalanced(text, i, '{', '}')
    if (jsonEnd !== -1) {
      // 正常情况：JSON 完整
      const jsonStr = text.slice(i, jsonEnd + 1)
      try {
        const json = JSON.parse(jsonStr)
        if (json && typeof json.tool === 'string' && typeof json.args === 'object') {
          const args: Record<string, string> = {}
          for (const [k, v] of Object.entries(json.args)) {
            if (typeof v === 'string') {
              args[k] = v
            } else if (Array.isArray(v) || (typeof v === 'object' && v !== null)) {
              // 数组和对象用 JSON.stringify 保持结构，避免 String() 把数组变成逗号分隔字符串
              args[k] = JSON.stringify(v)
            } else {
              args[k] = String(v)
            }
          }
          return { tool: json.tool, args }
        }
      } catch (e) {
        console.error('[ToolCall] JSON 解析失败:', e, '前200字符:', jsonStr.slice(0, 200))
      }
    } else {
      // 截断容错：JSON 不完整（缺少闭合括号），尝试自动补全
      const partial = text.slice(i).trim()
      for (let n = 1; n <= 5; n++) {
        try {
          const json = JSON.parse(partial + '}'.repeat(n))
          if (json && typeof json.tool === 'string' && typeof json.args === 'object') {
            console.warn(`[ToolCall] JSON 被截断，自动补全 ${n} 个 '}' 后解析成功: ${json.tool}`)
            const args: Record<string, string> = {}
            for (const [k, v] of Object.entries(json.args)) {
              args[k] = typeof v === 'string' ? v : String(v)
            }
            return { tool: json.tool, args }
          }
        } catch {
          // 继续尝试更多闭合括号
        }
      }
      console.warn('[ToolCall] JSON 被截断且无法自动补全，内容:', partial.slice(0, 200))
    }
  }

  // 格式2：函数调用 tool_name(...)
  const fnMatch = text.slice(i).match(/^(\w+)\s*\(/)
  if (fnMatch) {
    const tool = fnMatch[1]
    const parenStart = i + fnMatch[0].length - 1  // 指向 '('
    const parenEnd = findBalanced(text, parenStart, '(', ')')
    if (parenEnd !== -1) {
      const argsStr = text.slice(parenStart + 1, parenEnd)
      const args = parseArgs(argsStr)
      if (Object.keys(args).length > 0) {
        return { tool, args }
      }
    }
  }

  // 格式3：工具名 + 可选 args: 前缀 + JSON 参数（统一匹配）
  // 覆盖 AI 输出的所有变体：
  //   read_file\n{"path":"index.html"}            — 换行 + JSON
  //   read_file{"path":"index.html"}              — 紧贴 JSON
  //   read_file\nargs:{"path":"index.html"}       — 换行 + args: + JSON
  //   read_file args: {"path":"index.html"}       — 空格 + args: + JSON
  //   read_file\nargs: {"path":"index.html"}      — 换行 + args: (带空格) + JSON
  const nameJsonMatch = text.slice(i).match(/^(\w+)\s*(?:args\s*:\s*)?\{/)
  if (nameJsonMatch) {
    const tool = nameJsonMatch[1]
    const jsonStart = i + nameJsonMatch[0].length - 1  // 指向 '{'
    return tryParseJsonArgs(text, jsonStart, tool, '格式3')
  }

  // 格式4：纯工具名无参数（容错：AI 误把工具名直接放在标签内）
  // 覆盖无参数工具调用的所有畸形变体：
  //   <tool_call>list_directory</arg_value></tool_call>   — 误加闭合标签
  //   <tool_call>list_directory</tool_call>               — 只有工具名 + 闭合标签
  //   <tool_call>list_directory                           — 工具名后直接到末尾
  //   <tool_call>list_directory\n                         — 工具名后换行
  // 工具名后跟 </arg_value>、</tool_call>、换行或 EOF 时，视为无参数调用
  const nameOnlyMatch = text.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:<\/arg_value>)?\s*(?:<\/tool_call>|[\r\n]|$)/)
  if (nameOnlyMatch) {
    const tool = nameOnlyMatch[1]
    debugLog(`[ToolCall] 无参数调用容错: ${tool}`)
    return { tool, args: {} }
  }

  return null
}

/** 找到平衡的闭合括号位置（处理字符串内的括号） */
function findBalanced(text: string, start: number, open: string, close: string): number {
  let depth = 0
  let i = start
  let inString = false
  let stringChar = ''

  while (i < text.length) {
    const ch = text[i]

    if (inString) {
      if (ch === '\\' && i + 1 < text.length) {
        i += 2  // 跳过转义字符
        continue
      }
      if (ch === stringChar) {
        inString = false
      }
      i++
      continue
    }

    if (ch === '"' || ch === "'") {
      inString = true
      stringChar = ch
      i++
      continue
    }

    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
    i++
  }

  return -1  // 未找到平衡闭合
}

/**
 * 从 jsonStart 位置开始解析 JSON 参数对象，含截断容错。
 * 支持扁平结构 {"path":"x"} 和嵌套结构 {"args":{"path":"x"}}。
 */
function tryParseJsonArgs(text: string, jsonStart: number, tool: string, logLabel: string): ToolCall | null {
  const jsonEnd = findBalanced(text, jsonStart, '{', '}')
  if (jsonEnd !== -1) {
    const jsonStr = text.slice(jsonStart, jsonEnd + 1)
    try {
      const jsonArgs = JSON.parse(jsonStr)
      if (jsonArgs && typeof jsonArgs === 'object') {
        const rawArgs = jsonArgs.args && typeof jsonArgs.args === 'object' ? jsonArgs.args : jsonArgs
        const args: Record<string, string> = {}
        for (const [k, v] of Object.entries(rawArgs)) {
          if (typeof v === 'string') {
            args[k] = v
          } else if (Array.isArray(v) || (typeof v === 'object' && v !== null)) {
            args[k] = JSON.stringify(v)
          } else {
            args[k] = String(v)
          }
        }
        if (Object.keys(args).length > 0) {
          debugLog(`[ToolCall] ${logLabel} 解析成功: ${tool}`, args)
          return { tool, args }
        }
      }
    } catch (e) {
      console.error(`[ToolCall] ${logLabel} JSON 解析失败:`, e, '内容:', jsonStr.slice(0, 200))
    }
  } else {
    // 截断容错：JSON 不完整，尝试自动补全
    const partial = text.slice(jsonStart).trim()
    for (let n = 1; n <= 5; n++) {
      try {
        const jsonArgs = JSON.parse(partial + '}'.repeat(n))
        if (jsonArgs && typeof jsonArgs === 'object') {
          const rawArgs = jsonArgs.args && typeof jsonArgs.args === 'object' ? jsonArgs.args : jsonArgs
          const args: Record<string, string> = {}
          for (const [k, v] of Object.entries(rawArgs)) {
            if (typeof v === 'string') {
              args[k] = v
            } else if (Array.isArray(v) || (typeof v === 'object' && v !== null)) {
              args[k] = JSON.stringify(v)
            } else {
              args[k] = String(v)
            }
          }
          if (Object.keys(args).length > 0) {
            console.warn(`[ToolCall] ${logLabel} JSON 被截断，自动补全 ${n} 个 '}' 后解析成功: ${tool}`)
            return { tool, args }
          }
        }
      } catch {
        // 继续尝试
      }
    }
  }
  return null
}

/** 逐字符解析函数参数，正确处理转义引号 */
function parseArgs(argsStr: string): Record<string, string> {
  const args: Record<string, string> = {}
  let i = 0

  while (i < argsStr.length) {
    // 跳过空白和逗号
    while (i < argsStr.length && /[\s,]/.test(argsStr[i])) i++
    if (i >= argsStr.length) break

    // 提取参数名
    let keyStart = i
    while (i < argsStr.length && /[\w.]/.test(argsStr[i])) i++
    const key = argsStr.slice(keyStart, i)
    if (!key) break

    // 跳过空格和等号
    while (i < argsStr.length && /[\s=]/.test(argsStr[i])) i++

    // 提取参数值
    let value = ''
    if (argsStr[i] === '"') {
      // 双引号字符串，处理转义
      i++ // 跳过开引号
      while (i < argsStr.length) {
        if (argsStr[i] === '\\' && i + 1 < argsStr.length) {
          const next = argsStr[i + 1]
          if (next === '"') { value += '"'; i += 2; continue }
          if (next === 'n') { value += '\n'; i += 2; continue }
          if (next === 't') { value += '\t'; i += 2; continue }
          if (next === '\\') { value += '\\'; i += 2; continue }
          if (next === '/') { value += '/'; i += 2; continue }
          // 其他转义保留原样
          value += argsStr[i] + next
          i += 2
        } else if (argsStr[i] === '"') {
          i++ // 跳过闭引号
          break
        } else {
          value += argsStr[i]
          i++
        }
      }
    } else if (argsStr[i] === "'") {
      // 单引号字符串
      i++
      while (i < argsStr.length && argsStr[i] !== "'") {
        value += argsStr[i]
        i++
      }
      i++
    } else {
      // 无引号，读到逗号或结尾
      while (i < argsStr.length && argsStr[i] !== ',') {
        value += argsStr[i]
        i++
      }
      value = value.trim()
    }

    if (key) args[key] = value
  }

  return args
}

// ============ 文本清理 ============

/**
 * 从回复文本中移除工具调用标签和思考标签，只保留可见文本
 * 不依赖精确的闭合标签，兼容 AI 输出的各种变体
 */
export function stripToolCalls(text: string): string {
  return text
    // 移除 <tool_call> 到任意闭合标签（</tool_call>, </arg_value>, </think>）或行尾
    .replace(/<tool_call>[\s\S]*?(?:<\/(?:tool_call|arg_value|think)>|$)/g, '')
    // 移除代码块工具调用
    .replace(/```tool\s*[\s\S]*?```/g, '')
    // 移除 <think>...</think>
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    // 移除残留的标签
    .replace(/<\/?(?:tool_call|arg_value|think)>/g, '')
    .trim()
}

/**
 * 提取思考过程（<think>...</think> 标签内容）
 * @returns 思考文本（无标签则为 null）
 */
export function parseThinking(text: string): string | null {
  const match = text.match(/<think>([\s\S]*?)<\/think>/)
  if (match) {
    return match[1].trim()
  }
  return null
}

// ============ 工具执行 ============


/** 执行单个工具调用
 *
 * @param call 工具调用请求
 * @param streamMode 发起模式的文件内容缓存与项目句柄
 * @param signal AbortSignal：用户点击"停止"时 abort，文件操作类工具在关键步骤前检查并提前返回
 */
/** w2-4：工具参数 Schema 运行时校验
 *
 * 复用 getToolsSchema() 的 OpenAI 参数定义（required + 类型），在工具分发前拦截：
 * - 必填参数缺失（兼容各参数的既有别名容错，见 ARG_ALIASES，与 executeOne 保持一致）
 * - 顶层参数类型不匹配（string/number/boolean/array/object）
 * 校验失败直接返回拒绝结果（E_SCHEMA）并回传明确原因，比「执行后才报错」省一轮往返。
 * 未登记到 schema 的工具不校验（由 switch default 兜底报未知工具）。
 */
/** 参数别名容错表：与 executeOne 内各 case 的别名映射保持一致
 *  （部分模型/平台会误传别名，长上下文下偶发），校验器须同样放行 */
const ARG_ALIASES: Record<string, string[]> = {
  // path 别名按模型实际行为扩充：file_name（edit_document 高频）、doc_path/document_path（docx 语义化）、
  // target（泛指目标）——校验与 executeOne 解析保持同一份别名，避免校验放行执行却取不到。
  // file_path/path_to_file：Claude 系模型惯用变体（表中原有 file_name 却漏了 file_path）
  path: ['path', 'file', 'filepath', 'file_path', 'path_to_file', 'filename', 'file_name', 'doc_path', 'document_path', 'document', 'target'],
  // operation（edit_document）：op/action/operation_type/edit_operation——部分模型在长上下文下
  // 用短名传操作类型，实测 toolTrace 捕获过 op 变体被拒（"缺少必填参数 operation"连续两次）
  operation: ['operation', 'op', 'action', 'operation_type', 'edit_operation', 'edit_type'],
  old_text: ['old_text', 'old_string', 'oldString', 'oldText'],
  new_text: ['new_text', 'new_string', 'newString', 'newText'],
  todos: ['todos', 'items', 'tasks', 'steps', 'plan'],
}

/** schema 属性节点：type + 嵌套结构（items=数组项 schema、properties=对象子字段 schema） */
interface SchemaProp {
  type?: string
  items?: SchemaProp
  properties?: Record<string, SchemaProp>
}

/** P2 修复（2026-10，复盘-1）：从工具 schema 拼最小调用示例，附在 E_MISSING_ARG 拒绝消息里。
 *  此前只报"缺哪个参数"，模型还得靠猜拼参数结构；附上按 required 生成的
 *  `{"tool":"x","args":{"a":"…","b":…}}` 模板后一次失败即可对齐格式。
 *  仅拼 required 字段（最小可用），类型按 schema 推断示例值。 */
function buildMinimalCallExample(tool: string, mode?: AppMode): string {
  const schema = getToolArgSchema(tool, mode)
  const required = schema?.required ?? []
  if (required.length === 0) return `{"tool":"${tool}","args":{}}`
  const exampleArgs: Record<string, unknown> = {}
  for (const key of required) {
    const type = schema?.properties?.[key]?.type ?? 'string'
    switch (type) {
      case 'number': exampleArgs[key] = 0; break
      case 'boolean': exampleArgs[key] = false; break
      case 'array': exampleArgs[key] = []; break
      case 'object': exampleArgs[key] = {}; break
      default: exampleArgs[key] = key === 'path' ? 'src/example.ts' : '…'
    }
  }
  return `{"tool":"${tool}","args":${JSON.stringify(exampleArgs)}}`
}

/** 模式级 schema 缓存：getToolsSchema 每次调用重建整个数组（数十个工具定义），
 * 工具批量执行时逐调用校验会重复构造，缓存按 mode 各存一份 */
const toolSchemaCache = new Map<string, Map<string, { required?: string[]; properties?: Record<string, SchemaProp> }>>()

function getToolArgSchema(tool: string, mode?: AppMode): { required?: string[]; properties?: Record<string, SchemaProp> } | undefined {
  const key = mode ?? '_all'
  let byName = toolSchemaCache.get(key)
  if (!byName) {
    byName = new Map()
    for (const def of getToolsSchema(mode)) {
      byName.set(def.function.name, def.function.parameters as { required?: string[]; properties?: Record<string, SchemaProp> })
    }
    toolSchemaCache.set(key, byName)
  }
  return byName.get(tool)
}

function checkArgType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string': return typeof value === 'string'
    // number 宽容：字符串数字（"3"）与执行层 Number() 转换口径一致（模型参数漂移的常见形态）
    case 'number': return typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value)
    default: return true
  }
}

/** Schema 校验失败的结构化结果：err_code 区分缺必填/类型不匹配，reason 为拒绝原因 */
interface SchemaViolation {
  err_code: 'E_MISSING_ARG' | 'E_SCHEMA'
  reason: string
}

/**
 * LLM 参数形态容错（在画板桥接与 Schema 校验之前调用）：
 * 部分模型会把 array/object 参数序列化成 JSON 字符串（典型：create_ppt 的 slides
 * 传成 "[{...}]"）。按 schema 声明递归解包——只转换「声明为 array/object 且值是
 * [ / { 开头的字符串」字段，解析失败保持原样交给校验层报精确错误。
 * 递归覆盖嵌套（slides 数组项内的 bullets、columns.left、table.rows 等）。
 * 原地修正 args，返回是否有修正（调用方可记 trace）。
 */
export function normalizeToolArgs(tool: string, args: Record<string, unknown>, mode?: AppMode): boolean {
  const schema = getToolArgSchema(tool, mode)
  if (!schema?.properties) return false
  return unpackBySchema(args, schema.properties)
}

/** JSON 宽松修复状态机（fallback 专用，标准 parse 失败后才启用）：
 *  覆盖 GLM 中文模型四类高频损坏——均实测出现：
 *  a) 结构性标点全角化："key"："value"、{…，…}（中文语料标点习惯污染 JSON 生成，
 *     模型曾在 ReAct 自述「JSON解析持续失败，问题出在中文引号」后放弃 FC 走 run_command 旁路）
 *  b) 字符串值内字面控制字符：模型序列化大数组时 \n 写成 \\n 失败 → 外层 parse 后
 *     变真换行 → 内层 parse 炸（双重转义陷阱）
 *  c) 结构位置的裸换行（多行 JSON 被截断粘接）
 *  d) 字符串值内未转义半角引号（四层转义陷阱：含引号的中文文本如人物对话
 *     "他说"你好""，序列化层级需六层转义，模型必搞错 → 外层恰好合法、内层
 *     Expected ':' after property name）——lookahead 启发式：字符串内遇 " 时
 *     向前看跳过空白，下一字符 ∈ {, } ] :} 才是真结束，否则视为内容引号转 \"。
 *     合法性：合法 JSON 字符串结束后（跳过空白）必然是结构字符，合法输入零误伤
 *  规则：结构位置（字符串外）全角 ：，“ ” ‘ ’ → 半角，控制字符→空白；
 *  字符串内仅转义字面控制字符（\n\r\t）与内容引号，中文标点是合法内容原样保留。 */
function repairJsonRaw(s: string): string {
  let out = ''
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (!inStr) {
      if (ch === '"') {
        inStr = true
        out += ch
      } else if (ch === '\u201c' || ch === '\u201d' || ch === '\u2018' || ch === '\u2019') {
        // 结构位置的全角引号：视为字符串边界开始（单引号罕见但一并处理）
        inStr = true
        out += '"'
      } else if (ch === '\uff1a') {
        out += ':'
      } else if (ch === '\uff0c') {
        out += ','
      } else if (ch === '\n' || ch === '\r' || ch === '\t') {
        out += ' '
      } else if (ch === ',' ) {
        // 尾逗号清理：结构位置 , 后跳过空白若到 } ] 则丢弃（LLM 生成大数组时高频；
        // 标准合法 JSON 无尾逗号，误伤为零）
        let j = i + 1
        while (j < s.length && (s[j] === ' ' || s[j] === '\n' || s[j] === '\r' || s[j] === '\t')) j++
        if (s[j] === '}' || s[j] === ']') continue
        out += ch
      } else {
        out += ch
      }
      continue
    }
    // 字符串内：转义对原样保留
    if (ch === '\\') {
      out += ch + (s[i + 1] ?? '')
      i++
      continue
    }
    if (ch === '"') {
      // lookahead：跳过空白后必须是结构字符（含全角变体 ：，）才是真结束，
      // 否则是未转义的内容引号——全角结构字符必须纳入：否则 "key"： 场景的结束
      // 引号后跟全角冒号会被误判为内容引号（实测 D2 用例抓出）
      let j = i + 1
      while (j < s.length && (s[j] === ' ' || s[j] === '\n' || s[j] === '\r' || s[j] === '\t')) j++
      const next = s[j]
      if (next === ',' || next === '}' || next === ']' || next === ':'
        || next === '\uff0c' || next === '\uff1a' || next === undefined) {
        inStr = false
        out += ch
      } else {
        out += '\\"'
      }
      continue
    }
    if (ch === '\n') {
      out += '\\n'
      continue
    }
    if (ch === '\r') {
      out += '\\r'
      continue
    }
    if (ch === '\t') {
      out += '\\t'
      continue
    }
    out += ch
  }
  return out
}

/** 字符串 → 目标结构的解包尝试：标准 parse → 宽松修复重试（全角标点/字面控制字符）
 *  → 截断修复（大 JSON 传输中段被截：补齐缺失闭合括号；不平衡反斜杠/引号先剔除）。
 *  返回 null 表示全部失败（彻底非法，保持原样交给校验层报精确错误）。 */
function parseStringified(s: string): unknown | null {
  try {
    return JSON.parse(s)
  } catch {
    let repaired: string
    try {
      repaired = JSON.parse(repairJsonRaw(s))
      return repaired
    } catch {
      repaired = repairJsonRaw(s)
    }
    // 截断修复：数长度 > 开长度时补齐缺失 ]}（schema 限定 array/object，
    // 顶层形态已由调用方 startsWith 保证）——截断点若在字符串中间，补的引号
    // 会吞掉后续内容，但截断处本就无后续（传输层截断），取到的截断前内容仍有效
    let opens = 0
    let closes = 0
    let quoteOpen = false
    for (let i = 0; i < repaired.length; i++) {
      const ch = repaired[i]
      if (ch === '\\') { i++; continue }
      if (ch === '"') quoteOpen = !quoteOpen
      if (quoteOpen) continue
      if (ch === '[' || ch === '{') opens++
      else if (ch === ']' || ch === '}') closes++
    }
    if (quoteOpen) repaired += '"'
    if (opens > closes) {
      // 按开括号顺序配平闭合（[} 或 {] 形态 JSON.parse 均拒绝，需按嵌套序正确闭合）
      const closer = [...repaired].reduce((acc, ch) => {
        if (ch === '[') acc.push(']')
        else if (ch === '{') acc.push('}')
        else if (ch === ']' || ch === '}') acc.pop()
        return acc
      }, [] as string[])
      repaired += (closer.length ? closer.join('') : ']'.repeat(opens - closes))
      try {
        return JSON.parse(repaired)
      } catch {
        // 最末属性值若被截断（"key": "val ←），补闭合后仍非法——截掉最后的
        // 不完整 "key": 值对再试（保守截到最后的逗号）
        const lastComma = repaired.lastIndexOf(',')
        if (lastComma > 0) {
          const trimmed = repaired.slice(0, lastComma)
          const tailFix = [...trimmed].reduce((acc, ch) => {
            if (ch === '[') acc.push(']')
            else if (ch === '{') acc.push('}')
            else if (ch === ']' || ch === '}') acc.pop()
            return acc
          }, [] as string[]).join('')
          try {
            return JSON.parse(trimmed + tailFix)
          } catch {
            return null
          }
        }
        return null
      }
    }
    return null
  }
}

/** 按 schema properties 递归解包 value 的字符串化字段 */
function unpackBySchema(value: object, props: Record<string, SchemaProp>): boolean {
  let fixed = false
  const obj = value as Record<string, unknown>
  for (const [key, child] of Object.entries(props)) {
    const v = obj[key]
    if (typeof v === 'string') {
      const s = v.trim()
      const parsed = s.startsWith('[') || s.startsWith('{') ? parseStringified(s) : null
      if (parsed !== null) {
        if (child.type === 'array' && Array.isArray(parsed)) {
          obj[key] = parsed
          fixed = true
        } else if (child.type === 'object' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj[key] = parsed
          fixed = true
        }
        continue
      }
      // boolean 字符串归一化（ask_user allow_supplement 实测案例：模型传 "true"/"false"
      // 被 schema 校验拒收且执行层 !== false 判断语义反转）——schema 声明 boolean 的
      // 字段统一收敛，识别不可判定的原样保留交校验层报错
      if (child.type === 'boolean' && (s === 'true' || s === 'false')) {
        obj[key] = s === 'true'
        fixed = true
      }
      continue
    }
    // 已是结构化值：递归子层（slides 数组各项 / columns 对象）
    if (v === null || v === undefined || typeof v !== 'object') continue
    if (child.type === 'array' && Array.isArray(v) && child.items?.properties) {
      for (const item of v) {
        if (item && typeof item === 'object' && unpackBySchema(item, child.items.properties)) fixed = true
      }
    } else if (child.properties) {
      if (unpackBySchema(v, child.properties)) fixed = true
    }
  }
  return fixed
}

/** Schema 校验：返回 null 表示通过；返回 SchemaViolation 供 executeOne 构造 failResult 回传 AI 自纠 */
function validateToolArgs(tool: string, args: Record<string, unknown>, mode?: AppMode): SchemaViolation | null {
  // 防御：部分模型会把整个 args 传成数组（todo_write 已有此容错），跳过校验交给 executeOne 处理
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  // P1 修复（2026-09）：T-1 MCP 工具本地参数校验——mcp__ 前缀工具此前直接跳过校验
  // （"schema 未登记"），缺参/类型错误要等远端 MCP 服务器报错，信息不精确且多一轮往返。
  // MCP schema 实际可用（useAIStore.loadMcpToolSchemas 已拉取，getMcpToolSchema 同步读缓存）；
  // 缓存命中才校验（异步加载完成前不阻塞，跳过由远端自校验兜底），schema 形态与本地工具
  // 一致（function.parameters = JSON Schema：required + properties）。
  // MCP 参数名由各服务器自定义，不适用本地 ARG_ALIASES 别名容错——直接按 schema 精确匹配。
  if (tool.startsWith('mcp__')) {
    const mcpSchema = getMcpToolSchema(tool)
    if (!mcpSchema) return null
    for (const key of mcpSchema.required ?? []) {
      const v = args[key]
      if (v === undefined || v === null || v === '') {
        const argKeys = Object.keys(args).filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== '')
        const keysHint = argKeys.length > 0 ? `（实际传参: ${argKeys.join(', ')}）` : '（未传任何参数）'
        return { err_code: 'E_MISSING_ARG', reason: `参数校验失败：缺少必填参数 "${key}"${keysHint}。请补全参数后重新调用 ${tool}。` }
      }
    }
    const mcpProps = mcpSchema.properties as Record<string, SchemaProp> | undefined
    for (const [key, spec] of Object.entries(mcpProps ?? {})) {
      const v = args[key]
      if (v === undefined || v === null) continue
      const expected = spec?.type
      if (expected && !checkArgType(v, expected)) {
        const actual = Array.isArray(v) ? 'array' : typeof v
        return { err_code: 'E_SCHEMA', reason: `参数校验失败："${key}" 需要 ${expected} 类型，实际收到 ${actual} 类型。请修正参数类型后重新调用 ${tool}。` }
      }
    }
    return null
  }
  const schema = getToolArgSchema(tool, mode)
  if (!schema) return null

  for (const key of schema.required ?? []) {
    // 别名容错：与 executeOne 一致，任一别名存在且非空即视为已提供
    const candidates = ARG_ALIASES[key] ?? [key]
    const present = candidates.some((k) => {
      const v = args[k]
      return v !== undefined && v !== null && v !== ''
    })
    if (!present) {
      // 别名提示只列前 3 个高频变体（全集 9 个太啰嗦，模型看示例即可对齐）
      const aliasHint = candidates.length > 1 ? `（别名 ${candidates.slice(1, 4).join('/')} 等也接受）` : ''
      // 实际传参回传：模型看到自己用的参数名集合才能对齐 schema（变体名无限多，
      // 打地鼠扩别名追不完——曾 5 连失败：模型用未收录变体名，且消息不含它传了什么）
      const argKeys = Object.keys(args).filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== '')
      const keysHint = argKeys.length > 0 ? `（实际传参: ${argKeys.join(', ')}）` : '（未传任何参数）'
      // 最小调用示例（P2，复盘-1）：按 required 拼模板，模型一次失败即对齐参数结构
      const exampleHint = `\n最小调用示例: ${buildMinimalCallExample(tool, mode)}`
      return { err_code: 'E_MISSING_ARG', reason: `参数校验失败：缺少必填参数 "${key}"${aliasHint}${keysHint}。请补全参数后重新调用 ${tool}。${exampleHint}` }
    }
  }

  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    const v = args[key]
    if (v === undefined || v === null) continue
    const expected = spec?.type
    if (expected && !checkArgType(v, expected)) {
      const actual = Array.isArray(v) ? 'array' : typeof v
      // 字符串化 array/object 且宽松修复也救不回来：附 parse 具体错误帮模型定位
      // （走到这里说明 normalizeToolArgs 的标准+宽松两次 parse 都失败——字符串彻底非法，
      //   如未转义引号/被截断。裸报"需要 array"模型无从下手，曾有连续多轮同错死循环）
      if (typeof v === 'string' && (expected === 'array' || expected === 'object')) {
        let parseErr = ''
        let pos = -1
        try {
          JSON.parse(v.trim())
        } catch (e) {
          parseErr = e instanceof Error ? e.message : String(e)
          // 提取错误位置附近的原文片段（±60 字符）——模型看到损坏点原文比
          // 抽象 position 数字更容易自纠（截断防护：超长字符串只贴局部）
          const m = parseErr.match(/position (\d+)/)
          if (m) {
            const p = Number(m[1])
            const start = Math.max(0, p - 60)
            const frag = v.trim().slice(start, p + 60)
            pos = p
            parseErr += `。损坏点附近原文: …${frag}…`
          }
        }
        return {
          err_code: 'E_SCHEMA',
          reason: `参数校验失败："${key}" 需要 ${expected} 类型，实际收到 string 且无法解析（JSON 错误: ${parseErr}${pos >= 0 ? `（位置 ${pos}，片段已附）` : ''}）。常见原因：字符串内的换行/引号未正确转义，或 JSON 被截断。请直接传 ${expected === 'array' ? 'JSON 数组（[...]）' : 'JSON 对象（{...}）'}结构，不要序列化成字符串。`,
        }
      }
      return { err_code: 'E_SCHEMA', reason: `参数校验失败："${key}" 需要 ${expected} 类型，实际收到 ${actual} 类型。请修正参数类型后重新调用 ${tool}。` }
    }
  }
  return null
}

/**
 * 工具执行统一入口（观测 + 兜底包装）：
 * - 每次调用开 console 分组（args 全貌 + 链路节点 + 成败），报错时控制台直接可定位
 * - 顶层 catch 兜底：case 分支外的异步异常（如 createBinaryFile 在部分 case 的 try 块之外）
 *   此前会冒泡到 executeToolBatch 的 Promise.all 使整个会话流式中断——在此转为普通失败结果回传 AI
 */
export async function executeOne(call: ToolCall, streamMode?: AppMode, signal?: AbortSignal): Promise<ToolResult> {
  const t = toolTraceBegin(call.tool, call.args, streamMode)
  try {
    const result = await executeOneInner(call, streamMode, signal, t)
    t.done(result.success, result.message)
    return result
  } catch (e) {
    const message = `工具执行内部异常: ${e instanceof Error ? e.message : String(e)}`
    t.done(false, message)
    return {
      tool: call.tool,
      success: false,
      message,
      summary: `${call.tool} (internal-error)`,
      data: makeMetaLine({ tool: call.tool, success: false, target: '', category: 'error', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }),
    }
  }
}

async function executeOneInner(call: ToolCall, streamMode: AppMode | undefined, signal: AbortSignal | undefined, t: ToolTrace): Promise<ToolResult> {
  // 执行前检查中止信号
  if (signal?.aborted) {
    t.done(false, '工具执行已被用户中止')
    return {
      tool: call.tool,
      success: false,
      message: '工具执行已被用户中止',
      summary: `${call.tool} (aborted)`,
      data: makeMetaLine({ tool: call.tool, success: false, target: '', category: 'rejected', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }),
    }
  }
  const app = useAppStore.getState()
  const { tool, args } = call
  // edit_document 枚举值启发式（须在 validateToolArgs 之前，改写 args 使校验/执行同步受益）：
  // operation 的 13 个枚举值高度特异（replace_text/set_title…不会与文档内容字段撞车），
  // 模型用未收录变体名（edit_op/type/mode——第 7+ 种，打地鼠追不完，实际 5 连失败过）
  // 传枚举值时按"值命中"采纳。仅恰一个未知参数命中时采纳，防歧义。
  if (tool === 'edit_document') {
    const enumSet = new Set(['edit_cell', 'fill_rows', 'append_paragraph', 'replace_text', 'append_blocks', 'insert_blocks', 'delete_paragraph', 'set_style', 'set_title', 'append_slide', 'delete_slide', 'set_notes', 'replace_paragraph'])
    const aliasProvided = ['operation', 'op', 'action', 'operation_type', 'edit_operation', 'edit_type']
      .some((k) => typeof args[k] === 'string' && (args[k] as string).length > 0)
    if (!aliasProvided) {
      const knownKeys = new Set(['path', 'file', 'filepath', 'file_path', 'path_to_file', 'filename', 'file_name', 'doc_path', 'document_path', 'document', 'target', 'sheet', 'cell', 'value', 'rows', 'text', 'style', 'find', 'replace', 'blocks', 'after', 'slide_index', 'para_index', 'bullets', 'notes'])
      const hits = Object.entries(args).filter(([k, v]) => !knownKeys.has(k) && typeof v === 'string' && enumSet.has(v))
      if (hits.length === 1) {
        args.operation = hits[0][1]
      } else {
        // 参数指纹推断（第六十三轮）：模型长上下文下常漏传 operation（"路由参数冗余"
        // 认知——blocks/find+replace 等语义参数已表达意图），实测 5 连败同一形态。
        // 每个操作的参数组合是唯一指纹，从指纹反推：rows→fill_rows、blocks+after→
        // insert_blocks、find+replace→replace_text…按特异度从高到低判定。
        // text+slide_index（set_title/set_notes 同签名）真歧义，不推断——由校验
        // 错误附枚举清单兜底自纠。
        // 第六十五轮：para_index 索引锚点组合指纹（para_index+text→replace_paragraph、
        // para_index+blocks→insert_blocks、para_index+style→set_style、单 para_index→delete_paragraph）
        const has = (k: string) => args[k] !== undefined && args[k] !== null && args[k] !== ''
        let inferred: string | null = null
        if (has('rows')) inferred = 'fill_rows'
        else if (has('after')) inferred = 'insert_blocks'
        else if (has('para_index') && has('blocks')) inferred = 'insert_blocks'
        else if (has('para_index') && has('text')) inferred = 'replace_paragraph'
        else if (has('para_index') && has('style')) inferred = 'set_style'
        else if (has('bullets') || has('notes')) inferred = 'append_slide'
        else if (has('replace')) inferred = 'replace_text'
        else if (has('cell')) inferred = 'edit_cell'
        else if (has('slide_index') && !has('text')) inferred = 'delete_slide'
        else if (has('blocks')) inferred = 'append_blocks'
        else if (has('para_index')) inferred = 'delete_paragraph'
        else if (has('find') && has('style')) inferred = 'set_style'
        else if (has('find')) inferred = 'delete_paragraph'
        else if (has('text') && !has('slide_index')) inferred = 'append_paragraph'
        if (inferred) args.operation = inferred
      }
    }
  }
  // 参数别名容错：不同模型/平台对文件路径参数命名不一，统一映射到 path，避免 AI 用 file 时被判「缺少 path 参数」。
  // 与 validateToolArgs 的 ARG_ALIASES.path 保持同一份别名，校验放行的执行层必须能取到。
  const path = (ARG_ALIASES.path.map((k) => args[k]).find((v) => typeof v === 'string' && v) ?? '') as string
  const summary = `${tool}${path ? ` ${path}` : ''}`

  // 文件变更路由到发起模式：模式切换后 AI 仍在后台执行时，变更记录写入发起模式（streamMode），
  // 而非当前前台模式，避免 work 模式 AI 的改动污染 code 模式的「代码变更」面板。
  const recordChange = (change: FileChange) => {
    const st = useAppStore.getState()
    if (streamMode) st.recordFileChangeForMode(change, streamMode)
    else st.recordFileChange(change)
  }

  // 解析发起模式（streamMode）的文件内容缓存与项目句柄：
  // create_file 存在性校验、edit_file 内容读写等直接访问 state 的位置，
  // 需路由到发起模式而非当前前台模式，避免后台 AI 改动落到前台模式的项目/缓存。
  // 批次 D 收敛：mode 恒 'canvas'，streamMode 只可能等于 st.mode（前台的唯一模式）——
  // 分离缓存的多 slot 已删，此函数保留为直取顶层状态的薄封装。
  // P3B（gap-roadmap）：当前任务登记了 worktree 隔离 handle 时，project 替换为
  // 隔离 handle——隔离任务的文件读写全部落在 .zycode/worktrees/<taskId> 内，
  // 主工作区零改动（合流走 WorktreeMergeCard）。
  const resolveSlot = () => {
    const st = useAppStore.getState()
    let project = st.project
    // 隔离路由：worktree.ts 无反向依赖（仅依赖 useAppStore），静态 import 无循环
    const isolated = getIsolatedHandle(useAIStore.getState().activeTaskId)
    if (isolated) project = isolated
    return { fileContents: st.fileContents, project, isGitRepo: st.isGitRepo }
  }

  // 解析项目树：无项目时降级到默认工作目录扫描（fallback cwd + readTree 兜底），
  // 与 list_directory 一致——避免 search_files / search_codebase 直接报“未打开项目”。
  const resolveTree = async (): Promise<FileNode | null> => {
    const slot = resolveSlot()
    let tree: FileNode | null = slot.project ? useAppStore.getState().modeProjects.canvas.tree : app.tree
    if (!tree) {
      const cwd = await useAppStore.getState().getFallbackCwd()
      if (cwd) {
        const desktopAPI = (window as unknown as {
          desktopAPI?: { readTree: (root: string) => Promise<{ tree: FileNode | null; isGit: boolean }> }
        }).desktopAPI
        if (desktopAPI) {
          try {
            const res = await desktopAPI.readTree(cwd)
            tree = res.tree
          } catch {
            // 扫描失败，tree 保持 null，由调用方走 E_NO_PROJECT
          }
        }
      }
    }
    return tree
  }

  // w2-4：参数 Schema 运行时校验——缺必填/类型不匹配在执行前直接拒绝，
  // 比「执行后才报错」省一轮工具往返；失败原因进 message，由 AI 自纠重试。
  const violation = validateToolArgs(tool, args, streamMode ?? app.mode)
  if (violation) {
    // 错误即教学（第四十一轮）：browser_click/type 缺 index 在此层拦截——附当前
    // 页面元素速览让模型一次失败即拿到可用编号（此前此层文案零信息增量，是
    // 空参数死循环的第一现场）
    let violationReason = violation.reason
    if (
      (tool === 'browser_click' || tool === 'browser_type') &&
      violation.err_code === 'E_MISSING_ARG'
    ) {
      const quick = await browserQuickElements(String(args.target ?? ''))
      if (quick) violationReason = `${violation.reason}\n${quick}`
    }
    // 观测：打印 AI 实际传的参数名集合——「缺 path」时可直接看出模型用了什么变体名
    t.step(`Schema 校验拒绝（实际参数名: ${Object.keys(args).join(', ') || '无'}）`, violationReason)
    return failResult({
      tool,
      target: path,
      category: violation.err_code === 'E_MISSING_ARG' ? 'missing_arg' : 'error',
      err_code: violation.err_code,
      message: violationReason,
      summary,
    })
  }

// ===== 第六十二轮 B 批：工具分组分发 =====
  // 46 个已知工具按后台 7 组拆分到 lib/tools/handlers/（case 体原样迁移）；
  // ctx 携带本函数前言的局部变量（path/summary/recordChange/resolveSlot/resolveTree 等），
  // 分组内解构还原同名标识符——迁移前后语义一致。未命中已知工具名走下方 default 逻辑。
  const ctx: ToolCtx = { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree }
  try {
    const handler = TOOL_HANDLERS[tool]
    if (handler) return await handler(ctx)
    {
        if (!tool.startsWith('mcp__')) {
          return failResult({
            tool, target: tool, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL',
            message: `未知工具: ${tool}`, summary,
          })
        }
        // 解析 mcp__{server_name}__{tool_name}
        const rest = tool.slice(5)
        const sepIdx = rest.indexOf('__')
        if (sepIdx <= 0) {
          return failResult({
            tool, target: tool, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL',
            message: `MCP 工具名格式错误: ${tool}`, summary,
          })
        }
        const serverName = rest.slice(0, sepIdx)
        const toolName = rest.slice(sepIdx + 2)

        try {
          // 查找 server_id（带 60 秒缓存）
          const serverId = await resolveMcpServerId(serverName)
          if (!serverId) {
            return failResult({
              tool, target: tool, category: 'not_found', err_code: 'E_UNKNOWN_TOOL',
              message: `未找到启用的 MCP 服务器: ${serverName}（请在设置 → MCP 服务器中检查）`, summary,
            })
          }

          const token = useAuthStore.getState().token
          const _timeoutCtrl = new AbortController()
          // P1 修复（2026-09）：超时 30s → 120s——爬虫/批量查询类 MCP 工具常超 30s，
          // 固定 30s 会导致大量本可成功的调用被误判为失败
          const _timeoutTimer = setTimeout(() => _timeoutCtrl.abort(), TIMEOUTS.TOOL_CALL_SLOW)
          const res = await fetch(`${API_BASE_URL}/api/client/mcp/call_tool`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              server_id: serverId,
              tool_name: toolName,
              arguments: args,
            }),
            signal: _timeoutCtrl.signal,
          })
          clearTimeout(_timeoutTimer)
          if (!res.ok) {
            const errText = await res.text().catch(() => '')
            return failResult({
              tool, target: tool, category: 'error', err_code: 'E_UNKNOWN',
              message: `MCP 工具调用失败 (${res.status}): ${errText.slice(0, 200)}`, summary,
            })
          }
          const json = await res.json()
          const result = json?.data?.result ?? {}
          // 把 MCP 结果序列化给 AI 看
          // P1 修复（2026-09）：截断时在 meta 中标记 E_MCP_TRUNCATED（success 仍为 true，
          // 结果部分可用），让模型知道内容被截断、可缩小范围重新查询；不再静默丢尾
          const MAX_MCP_RESULT_CHARS = 8000
          const rawResultText = typeof result === 'string'
            ? result
            : JSON.stringify(result, null, 2)
          const truncated = rawResultText.length > MAX_MCP_RESULT_CHARS
          const resultText = truncated
            ? rawResultText.slice(0, MAX_MCP_RESULT_CHARS)
            : rawResultText
          return {
            tool, success: true, message: `MCP 调用成功: ${serverName}.${toolName}${truncated ? '（结果超 8000 字符已截断，可缩小查询范围后重试）' : ''}`, summary,
            meta: {
              tool, success: true, target: `${serverName}.${toolName}`,
              category: 'ran' as const,
              shown_chars: resultText.length,
              shown_lines: resultText.split('\n').length,
              total: 1, has_more: truncated, next_offset: null,
              err_code: truncated ? 'E_MCP_TRUNCATED' : null,
              ext: { server_name: serverName, tool_name: toolName },
            },
            content: resultText,
          }
        } catch (e) {
          return failResult({
            tool, target: tool, category: 'error', err_code: 'E_UNKNOWN',
            message: `MCP 调用异常: ${(e as Error).message}`, summary,
          })
        }
}
  } catch (e) {
    return failResult({
      tool, target: '', category: 'error', err_code: 'E_UNKNOWN',
      message: `执行失败: ${(e as Error).message}`, summary,
      ext: { error_name: (e as Error).name, stack: (e as Error).stack?.slice(0, 500) ?? null },
    })
  }
}

// P2 修复（2026-09，C-2）：executeTools 为死代码（全仓无调用方）——串行执行且不传
// streamMode/审批路由，与 executeToolBatch 语义不一致，误用会绕过画板桥接，删除。

/** 将工具执行结果格式化为反馈消息
 *
 * L1 结构（每个 tool_result）：
 *   ✅/❌ message（陈述语气，只含事实）
 *   <result_data>
 *     <meta>{...ToolMeta...}</meta>         ← 始终第 1 行，JSON 纯事实
 *     可视化内容（文件原文带 <L N> 行号 / stdout 代码块 等）
 *   </result_data>
 *   <diff>...（edit_file 专用）</diff>
 *
 * 注意：L3 层的「操作偏好/建议」只写在 TOOL_DEFINITIONS（System Prompt）中，
 *       不在此处逐结果重复，也不使用祈使句。
 *
 * 按工具类型区分截断长度（平衡上下文消耗与信息完整性）：
 *   read_file:            60000 字符（与工具层 MAX_READ=50000 对齐 + meta/行号前缀余量）
 *   run_command:          12000 字符
 *   list_directory:        5000 字符
 *   其他:                  3000 字符
 *
 * 注：read_file 不二次截断到 12000——旧值会制造 meta(has_more=false, shown_chars=24532)
 * 与 result_data(前 12000 已显示) 的矛盾。AI 据矛盾信号正确推断"没看全"→ 续读 offset →
 * 续读又不查缓存 → 真读磁盘 → 又被截断 → 消息老化失忆 → 死循环（烧 70 万 token）。
 * 工具层 MAX_READ 已控制单次读取上限，此处不应再二次截断制造矛盾。完整内容由
 * ageSingleToolResult 在消息老化时统一压缩，分工清晰：工具层管读取上限，老化层管体积。
 */
export function formatToolResults(results: ToolResult[]): string {
  const parts = results.map((r) => formatSingleToolResult(r))
  // 结尾提示：陈述语气，不加"请 XXX"
  const foot = results.length > 1
    ? `\n(以上 ${results.length} 条工具结果均包含 <meta> 头；has_more / err_code / next_offset 等结构化字段位于 <meta> JSON 内。)`
    : `\n(本条工具结果包含 <meta> 头；has_more / err_code / next_offset 等结构化字段位于 <meta> JSON 内。)`
  return `<tool_results>\n${parts.join('\n')}\n</tool_results>${foot}`
}

/** FC 模式专用：格式化单个工具结果（无 <tool_results> 外层包裹）
 * 用于原生 function calling 的 tool role 消息，content 更简洁 */
export function formatToolResultsForFC(results: ToolResult[]): string {
  const parts = results.map((r) => formatSingleToolResult(r))
  return parts.join('\n')
}

/** 格式化单个工具结果为 <tool_result> 块（不含外层 <tool_results> 包裹） */
function formatSingleToolResult(r: ToolResult): string {
  const status = r.success ? '✅' : '❌'
  const maxLen =
    r.tool === 'read_file' ? 60000 :
    r.tool === 'parse_document' ? 60000 :
    r.tool === 'web_search' ? 8000 :
    r.tool === 'run_command' ? 12000 :
    r.tool === 'list_directory' ? 5000 :
    3000

  let data = ''
  if (r.data) {
    let body = r.data.slice(0, maxLen)
    const truncated = r.data.length > maxLen
    const suffix = truncated ? `\n... (result_data 共 ${r.data.length} 字符，前 ${maxLen} 已显示；has_more / next_offset 见 meta 头)` : ''

    // 保证第 1 行是 meta 头（如果被截断切断，保留前缀即可）
    const rawLines = body.split('\n')

    if (r.tool === 'read_file') {
      // 文件工具：meta 头之后的"文件原文"加 <L N> 前缀，便于模型对齐行号
      let startLine = 1
      if (rawLines[0] && rawLines[0].startsWith('<meta>') && rawLines[0].endsWith('</meta>')) {
        try {
          const json = rawLines[0].slice('<meta>'.length, -'</meta>'.length)
          const m: ToolMeta = JSON.parse(json)
          if (typeof m.ext?.start_line === 'number') {
            startLine = (m.ext.start_line as number) + 1
          }
        } catch {}
      }
      const contentStart = rawLines[0]?.startsWith('<meta>') ? 1 : 0
      const head = rawLines.slice(0, contentStart)
      const tail = rawLines.slice(contentStart)
      const maxIdxLen = String(startLine + tail.length).length
      const numbered = tail.map((ln, i) => {
        const idx = String(startLine + i).padStart(Math.max(maxIdxLen, 1), ' ')
        return `<L ${idx}> ${ln}`
      })
      body = [...head, ...numbered].join('\n') + suffix
    } else {
      // 其他工具（run_command/list_directory/create/edit/delete）：保持原样，按块结构显示
      body = body + suffix
    }
    data = `\n<result_data>\n${body}\n</result_data>`
  }
  const diff = r.diff
    ? `\n<diff>\n${r.diff.slice(0, 3000)}${r.diff.length > 3000 ? '\n...(diff 截断)' : ''}\n</diff>`
    : ''
  return `<tool_result tool="${r.tool}">${status} ${r.summary} — ${r.message}${data}${diff}</tool_result>`
}

// W4-1 拆分：工具定义层已迁出到 lib/tools/definitions.ts（纯数据、零依赖）
// 此处 re-export 保持 '@/lib/tools' 对外接口不变（useAIStore / llm 等引用方无需改动）
export { TOOL_DEFINITIONS, getToolsSchema, getToolCatalog, type ToolSchema, type ToolCatalogGroup } from '@/lib/tools/definitions'
import { getToolsSchema } from '@/lib/tools/definitions'

/** 后端 SSE 返回的结构化 tool_call（OpenAI 格式） */
export interface StructuredToolCall {
  id: string
  type: string
  function: { name: string; arguments: string }
}

/** 单个结构化工具调用的解析失败明细（w1-6：回传 AI 自纠用） */
export interface StructuredParseFailure {
  id: string
  name: string
  rawArguments: string
  error: string
  /** 失败类别（第四十五轮）：empty_args=空串/{}/传输丢失（模型自认已传参，文本指引打不破其
   *  重发惯性，需 tool_choice 强制单调用打破）；invalid_json=JSON 语法非法（模型可按提示自修） */
  kind?: 'empty_args' | 'invalid_json'
}

/** parseStructuredToolCalls 返回结构：成功的调用 + 失败明细（失败不再静默丢弃） */
export interface StructuredParseResult {
  parsed: Array<ToolCall & { id: string }>
  failed: StructuredParseFailure[]
}

/**
 * 将后端返回的结构化 tool_calls（OpenAI 格式）转为内部 ToolCall 格式。
 * arguments 不是合法 JSON 的调用不丢弃，进入 failed 数组由调用方回传 AI 修正重发。
 */
export function parseStructuredToolCalls(toolCalls: StructuredToolCall[]): StructuredParseResult {
  const parsed: Array<ToolCall & { id: string }> = []
  const failed: StructuredParseFailure[] = []
  // 第四十三轮：多调用批次判定——{} 参数的语义随批大小变化：单调用 {} = 模型真的没填
  // （校验层速览可自纠）；多调用批次中的 {} = 参数在并行调用传输中丢失（模型文本常已
  // 说明参数，如"点击编号35"但到达的 arguments 是 {}——任何"请补全参数"都无法自纠，
  // 模型认为参数就在那里，只能原样重发 → 死循环。实测模型连续 3 轮 click+wait 配对，
  // click 参数每轮全丢直至熔断）
  const isMultiCall = toolCalls.length > 1
  for (const tc of toolCalls) {
    const rawArgs = tc.function.arguments ?? ''
    // 第四十二轮：arguments 完全为空（''/null/undefined）≠ 模型故意发 {}——多为并行
    // 调用时参数在协议转换/传输中丢失（模型自以为已传参，任何"请补全参数"的反馈都
    // 无法自纠，因为它认为参数就在那里）。仅对"有必填参数的工具"拦截（无参合法工具
    // 如 browser_snapshot 发空串放行视作 {}）；观测日志用于确认后端/模型侧是否系统性丢参
    const isEmptyArgs = rawArgs.trim() === ''
    if (isEmptyArgs) {
      const schema = getToolArgSchema(tc.function.name)
      if ((schema?.required ?? []).length > 0) {
        console.warn('[FC] tool_call arguments 为空（疑似并行调用参数丢失）:', tc.function.name, 'id:', tc.id)
        failed.push({
          id: tc.id,
          name: tc.function.name,
          rawArguments: rawArgs || '(空)',
          error: 'arguments 为空——若你确信已传参数，可能是并行调用参数在传输中丢失。请改为每次只发送一个工具调用（不要在同一次回复中并行发多个），并携带完整参数重试',
          kind: 'empty_args',
        })
        continue
      }
    }
    const raw = isEmptyArgs ? '{}' : rawArgs
    // FC arguments 层修复链：标准 parse → 全角标点/控制字符状态机修复重试。
    // GLM 中文语料标点习惯会污染 JSON（"key"："value" 结构性全角引号/冒号），
    // 实测模型因此连续 parse 失败后放弃 FC 改走 run_command 旁路——在此拦截修复
    let args: Record<string, unknown> | null = null
    try {
      args = JSON.parse(raw) as Record<string, unknown>
    } catch {
      try {
        args = JSON.parse(repairJsonRaw(raw)) as Record<string, unknown>
        toolTraceEvent('FC arguments 宽松修复成功', { tool: tc.function.name, note: '全角标点/控制字符已规范化' })
      } catch {
        args = null
      }
    }
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      // 第四十三轮：多调用批次中 {} + 有必填参数 = 并行调用参数丢失（见函数头注释）
      if (isMultiCall && Object.keys(args).length === 0) {
        const schema = getToolArgSchema(tc.function.name)
        if ((schema?.required ?? []).length > 0) {
          console.warn('[FC] 多调用批次中 arguments 为空对象 {}（并行调用参数丢失）:', tc.function.name, 'id:', tc.id)
          failed.push({
            id: tc.id,
            name: tc.function.name,
            rawArguments: raw,
            error: `arguments 是空对象 {}——你在同一次回复中发送了多个工具调用，${tc.function.name} 的参数疑似在传输中丢失（你可能已在文本中写明了参数值）。请改为单独重新发送 ${tc.function.name}（一次只发一个工具调用），并携带完整参数`,
            kind: 'empty_args',
          })
          continue
        }
      }
      // ToolCall.args 声明为 Record<string, string> 是历史遗留的不精确类型，
      // 运行时一直承载对象/数组结构（sections/blocks 等），此处断言对齐既有约定
      parsed.push({ id: tc.id, tool: tc.function.name, args: args as unknown as Record<string, string> })
    } else {
      // 数组形态（args 本应是对象）与彻底非法都进 failed 回传 AI 自纠
      console.warn('[FC] tool_call arguments 解析失败:', tc.function.name, raw)
      // 长 prompt 字符串（六段分镜脚本 500+ 字）是重灾区：LLM 序列化超长字符串时
      // 转义完整性随长度劣化（未转义引号/换行/截断）。修复链已救不回时，指引 AI
      // 换路径而不是原样重发（原样重发=同样失败死循环）：
      // canvas_add_node 传短元数据 + canvas_update_node 分段填 prompt（每段更短，
      // 逐次成功率高且可验证）；其他工具指引单独重发降低长度
      const isLongArgs = raw.length > 600
      // 按工具定制降级路径（第三阶段补充：批量节点是长参数重灾区——单次传 9 节点
      // ×800 字 prompt ≈ 7K 字符，LLM 序列化必然转义劣化，通用"检查重发"指引无效）
      let longArgsHint: string
      if (isLongArgs && (tc.function.name === 'canvas_add_node' || tc.function.name === 'canvas_update_node' || tc.function.name === 'canvas_add_nodes')) {
        // P0 收敛（2026-09）：与 definitions.ts 写入协议、E_APPEND_ON_WRITTEN 拦截文案
        // 三方口径统一——旧文案"data.prompt 覆盖"是转义劣化重灾区（嵌套参数比顶层
        // 参数更易失败），且旧文案"append 分段"会撞 append 防线（每段被拦）。
        // 统一指引：改写 → 顶层 rewrite_prompt（替换语义+序列化优）；续写 → append
        longArgsHint = '。参数过长导致 JSON 转义劣化。降级策略：canvas_add_node 只传 title/type/duration 等短元数据；canvas_update_node 整体改写传顶层 rewrite_prompt（单段 ≤3000 字，一次写完不要塞进 data），超长再 append_prompt 逐段续写；禁止原样重发本参数'
      } else {
        longArgsHint = isLongArgs
          ? '。参数疑似过长导致 JSON 转义劣化。请改用分步策略：先以简短参数创建（如 canvas_add_node 只传 title/type/duration），再用 canvas_update_node 分段填入长文本（每次一段，成功后再下一段）；禁止原样重发全部参数'
          : '。请检查 JSON 引号转义与结构闭合后重发'
      }
      failed.push({
        id: tc.id,
        name: tc.function.name,
        rawArguments: raw,
        error: 'arguments 无法解析为 JSON 对象（标准与宽松修复均失败）' + longArgsHint,
        kind: 'invalid_json',
      })
    }
  }
  return { parsed, failed }
}
