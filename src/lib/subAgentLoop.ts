/**
 * 子代理受控工具循环（gap-roadmap P2 阶段一 · 2026-10-28）
 *
 * 旧 call_agent 是"带人设的单次 LLM 调用"（文件由调用端内联，子代理无工具、无循环、
 * 无派生）——竞品（Claude Code 子代理有完整工具集且可递归 spawn；Trae SOLO 编排
 * AI 团队）的子代理是"进程"，我们是"函数"。本模块把子代理升级为受控 mini-循环：
 *
 * - 执行模型：每轮 LLM 请求（走 /api/client/chat/stream 前端直连，复用主链路）
 *   → 解析原生 FC 工具调用 → 白名单内执行（复用 executeOne）→ 结果回填 → 下一轮
 * - 白名单（阶段一）：只读工具集（search_codebase / search_files / read_file /
 *   list_directory / git_changes）——写类操作仍由主代理执行，避免同目录并发踩踏
 * - 三重熔断：8 步工具调用 / 5 分钟 / 200K token——任一触发即优雅终止返回部分结论
 * - 产物：结构化报告（结论 + 调用轨迹摘要 + 引用文件清单），主代理据此整合
 *
 * 阶段二（并行编排 dispatch_agents）待 worktree 隔离就绪后再放开并行写。
 */

import { executeOne } from '@/lib/tools'
import { useAuthStore } from '@/store/useAuthStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAppStore } from '@/store/useAppStore'

/** 只读工具白名单：阶段一子代理可自主调用的全部工具（写操作在主代理） */
export const SUB_AGENT_READONLY_TOOLS = new Set([
  'search_codebase',
  'search_files',
  'read_file',
  'list_directory',
  'git_changes',
])

/** 三重熔断参数 */
const MAX_TOOL_STEPS = 8
const MAX_DURATION_MS = 5 * 60 * 1000 // 5 分钟
const MAX_TOKEN_BUDGET = 200_000

export interface SubAgentStep {
  tool: string
  target: string
  success: boolean
  /** 结果摘要（截断） */
  summary: string
}

export interface SubAgentReport {
  /** 子代理最终结论文本 */
  conclusion: string
  /** 工具轨迹 */
  steps: SubAgentStep[]
  /** 引用过的文件（去重） */
  filesTouched: string[]
  /** 熔断原因（正常完成为 null） */
  stoppedBy: 'steps' | 'time' | 'tokens' | null
  /** 消耗 token（估算） */
  tokensUsed: number
}

interface StructuredToolCall {
  id?: string
  function: { name: string; arguments?: string }
}

/** 从工具结果中抽取引用的文件路径（read_file/search 结果的 path:line 模式） */
function extractFilesFromResult(text: string): string[] {
  const files: string[] = []
  const re = /(?:^|\n)([\w./\\-]+\.[\w]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const p = m[1]
    if (p.length > 3 && !files.includes(p)) files.push(p)
    if (files.length >= 30) break
  }
  return files
}

/** 从 LLM 文本回复中提取 <tool_call> 标签工具调用（FC 不可用时的回退路径） */
function parseTextToolCalls(text: string): { tool: string; args: Record<string, unknown> }[] {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(m[1])
      if (parsed && typeof parsed.name === 'string') {
        calls.push({ tool: parsed.name, args: (parsed.arguments ?? parsed.args ?? {}) as Record<string, unknown> })
      }
    } catch {
      // 忽略解析失败的标签
    }
  }
  return calls
}

/**
 * 运行子代理受控循环
 *
 * @param systemPrompt 子代理人设（后端 agent 定义的 system_prompt）
 * @param taskPrompt   委派任务描述
 * @param inlineContext 调用端内联上下文（调研员文件内联等，可为空）
 * @param signal       中止信号（主任务停止时联动）
 */
export async function runSubAgentLoop(
  systemPrompt: string,
  taskPrompt: string,
  inlineContext: string,
  signal?: AbortSignal,
): Promise<SubAgentReport> {
  const startedAt = Date.now()
  const steps: SubAgentStep[] = []
  const filesTouched = new Set<string>()
  let tokensUsed = 0
  let stoppedBy: SubAgentReport['stoppedBy'] = null
  let conclusion = ''

  // 消息构建：system（人设 + 工具协议说明）+ user（任务 + 内联上下文）
  const messages: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_call_id?: string; tool_calls?: unknown[]; name?: string }> = [
    {
      role: 'system',
      content:
        systemPrompt +
        `\n\n你在一个受控工具循环中运行。每轮你可以调用一个只读工具获取信息，工具结果会在下一轮返回给你。可用工具：${[...SUB_AGENT_READONLY_TOOLS].join('、')}。完成任务后（或信息足够时），直接输出最终结论（不要调用工具）——结论请结构化：要点 + 关键文件:行号出处。你最多有 ${MAX_TOOL_STEPS} 次工具调用机会。`,
    },
    {
      role: 'user',
      content: (inlineContext ? `${inlineContext}\n\n---\n\n` : '') + taskPrompt,
    },
  ]

  const token = useAuthStore.getState().token
  if (!token) {
    return { conclusion: '子代理运行失败：未登录。', steps, filesTouched: [], stoppedBy: null, tokensUsed: 0 }
  }

  // 模型：主对话当前模型（auto 解析同 aiCompletion 口径）
  const settings = useSettingsStore.getState()
  const rawModelId = settings.selectedModelId
  let modelId: number | null = null
  if (typeof rawModelId === 'number') {
    modelId = rawModelId
  } else if (rawModelId === 'auto') {
    const autoModel =
      settings.serverModels.find((m) => m.id === settings.defaultModelId) ??
      settings.serverModels.sort((a, b) => (a.credit_multiplier ?? 1) - (b.credit_multiplier ?? 1))[0]
    modelId = autoModel?.id ?? null
  }
  if (modelId === null) {
    return { conclusion: '子代理运行失败：无可用模型（自定义模型暂不支持子代理委派）。', steps, filesTouched: [], stoppedBy: null, tokensUsed: 0 }
  }

  // 工具 schema：从全局定义中过滤白名单
  const allSchemas = (await import('@/lib/tools/definitions')).getToolsSchema('canvas')
  const subSchemas = allSchemas.filter(
    (s) => SUB_AGENT_READONLY_TOOLS.has((s as { function: { name: string } }).function.name),
  )

  const API_BASE_URL = (await import('@/config/app')).API_BASE_URL

  for (let round = 0; round < MAX_TOOL_STEPS + 2; round++) {
    if (signal?.aborted) break
    // 熔断检查
    if (steps.length >= MAX_TOOL_STEPS) { stoppedBy = 'steps'; break }
    if (Date.now() - startedAt > MAX_DURATION_MS) { stoppedBy = 'time'; break }
    if (tokensUsed > MAX_TOKEN_BUDGET) { stoppedBy = 'tokens'; break }

    try {
      const res = await fetch(`${API_BASE_URL}/api/client/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model_id: modelId,
          messages,
          save: false,
          tools: subSchemas,
          enable_thinking: false,
          mode: 'canvas',
          max_tokens: 4096,
        }),
        signal,
      })
      if (!res.ok || !res.body) {
        conclusion = conclusion || `子代理 LLM 请求失败: HTTP ${res.status}`
        break
      }

      // 读 SSE 流
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let content = ''
      let toolCalls: StructuredToolCall[] | null = null
      let usage: { prompt_tokens?: number; completion_tokens?: number } | null = null
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            const clean = line.replace(/\r$/, '')
            if (!clean.startsWith('data:')) continue
            const data = clean.slice(5).trim()
            if (!data) continue
            try {
              const json = JSON.parse(data)
              if (json.content) content += json.content
              if (json.tool_calls) toolCalls = json.tool_calls
              if (json.usage?.prompt_tokens) usage = json.usage
              if (json.error) throw new Error(json.error)
            } catch (pe) {
              if (pe instanceof Error && pe.message && !/JSON/i.test(pe.message)) throw pe
            }
          }
        }
      } finally {
        try { reader.cancel() } catch { /* ignore */ }
      }

      tokensUsed += usage ? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0) : Math.ceil((messages.reduce((n, m) => n + m.content.length, 0) + content.length) / 4)

      // 工具调用解析：FC 优先，文本标签回退
      let callsToRun: { tool: string; args: Record<string, unknown> }[] = []
      if (toolCalls && toolCalls.length > 0) {
        for (const tc of toolCalls) {
          try {
            callsToRun.push({ tool: tc.function.name, args: JSON.parse(tc.function.arguments || '{}') })
          } catch {
            // 参数坏 JSON：跳过该调用
          }
        }
        // assistant 消息带 tool_calls（OpenAI 协议）
        messages.push({
          role: 'assistant',
          content,
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id ?? `sub_${round}_${tc.function.name}`,
            type: 'function',
            function: tc.function,
          })),
        })
      } else {
        callsToRun = parseTextToolCalls(content)
        messages.push({ role: 'assistant', content })
      }

      // 白名单过滤：非白名单工具直接拒绝（不执行，回传拒绝原因）
      const rejected = callsToRun.filter((c) => !SUB_AGENT_READONLY_TOOLS.has(c.tool))
      const allowed = callsToRun.filter((c) => SUB_AGENT_READONLY_TOOLS.has(c.tool))

      if (allowed.length === 0 && rejected.length === 0) {
        // 无工具调用 = 子代理输出最终结论
        conclusion = content.trim() || conclusion
        break
      }

      // 执行白名单内工具
      for (const call of allowed) {
        if (signal?.aborted) break
        const result = await executeOne(
          { tool: call.tool, args: call.args },
          'canvas',
          signal,
        )
        steps.push({
          tool: call.tool,
          target: String(call.args.query ?? call.args.path ?? call.args.dir ?? ''),
          success: result.success,
          summary: result.message.slice(0, 4000),
        })
        for (const f of extractFilesFromResult(result.message)) filesTouched.add(f)
        // 工具结果回填（OpenAI tool 协议）
        messages.push({
          role: 'tool',
          tool_call_id: `sub_${round}_${call.tool}`,
          name: call.tool,
          content: result.message.slice(0, 8000),
        })
      }
      // 拒绝的工具以结果形式回传（模型可见，可改用白名单工具）
      for (const rej of rejected) {
        messages.push({
          role: 'tool',
          tool_call_id: `sub_${round}_rej_${rej.tool}`,
          name: rej.tool,
          content: `[拒绝] 工具 ${rej.tool} 不在子代理白名单内（阶段一仅允许只读工具）。请改用白名单内工具，或直接输出结论。`,
        })
      }
    } catch (e) {
      const err = e as Error
      if (err.name === 'AbortError' || signal?.aborted) break
      conclusion = conclusion || `子代理运行中断: ${err.message}`
      break
    }
  }

  // 熔断后无结论：用已有轨迹构造部分结论
  if (!conclusion) {
    conclusion = stoppedBy
      ? `子代理因${stoppedBy === 'steps' ? '步数上限' : stoppedBy === 'time' ? '时间上限' : 'token 上限'}提前终止。已完成 ${steps.length} 步工具调用，引用文件 ${filesTouched.size} 个。轨迹见 steps。`
      : steps.length
        ? '子代理未输出结论。'
        : '子代理无输出。'
  }

  return {
    conclusion,
    steps,
    filesTouched: [...filesTouched].filter((f) => {
      // 过滤：只保留当前项目里真实存在的路径形态（含扩展名且非 URL 片段）
      const tree = useAppStore.getState().tree
      if (!tree) return true
      return f.includes('/')
    }),
    stoppedBy,
    tokensUsed,
  }
}
