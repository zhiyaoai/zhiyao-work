/**
 * 智能体与记忆组（后台「智能体与记忆」分组，2 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * call_agent / memory
 *
 * P1-5 Agent：转发后端 /api/client/agents/{agent_id}/call（后端返回子 Agent 的
 * system_prompt + 用户 prompt，前端用此发起独立 LLM 请求）；
 * P1-8 Memory：转发 /api/client/memory/ai_call（AI 主动读写用户记忆/规则）。
 */

import { useAIStore } from '@/store/useAIStore'
import { useAppStore, getAllFilePaths } from '@/store/useAppStore'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { argStr, failResult, makeMetaLine, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'

export const AGENTS_TOOLS = [
  'call_agent',
  'memory',
] as const

/** 调研员（researcher）调用端文件内联上限（字符）：
 * call_agent 是后端纯文本轮（无工具循环），调研员无法自己 read_file——
 * 由调用端把委派 prompt 中提到的项目文件内容内联进 context，调研员据此做结构化摘要。
 * 单文件 24K 字符 + 总量 48K 字符封顶：兼顾"一次调用替代 N 轮逐文件读取"的收益
 * 与后端 context 截断上限（agents.py 对 context 截 4000 字符，见下方 prompt 拼接策略）。 */
const RESEARCHER_INLINE_FILE_MAX = 24_000
const RESEARCHER_INLINE_TOTAL_MAX = 48_000

/** 从委派 prompt 中提取项目文件路径（匹配 prompt 里出现的已知项目文件名/相对路径）
 * 返回去重后的绝对/项目相对路径列表 */
function extractFilePathsFromPrompt(prompt: string): string[] {
  const tree = useAppStore.getState().tree
  const allPaths = tree ? getAllFilePaths(tree) : []
  if (!allPaths.length) return []
  // 按长度降序匹配（长路径优先，避免 "a.ts" 抢先命中 "a.test.ts" 的前缀）
  const sorted = [...allPaths].sort((a, b) => b.length - a.length)
  const found: string[] = []
  let rest = prompt
  for (const p of sorted) {
    if (rest.includes(p)) {
      found.push(p)
      // 抹掉已命中片段防止同一路径重复计数
      rest = rest.split(p).join(' ')
    }
  }
  return found
}

/** 调研员专用：把 prompt 中提到的文件内容内联为 context 文本。
 * 文件读取走 window.electronAPI（与 read_file 同通道）；失败/超限静默跳过并注明。 */
async function buildResearcherContext(prompt: string): Promise<{ context: string; inlined: string[]; skipped: string[] }> {
  const paths = extractFilePathsFromPrompt(prompt)
  const inlined: string[] = []
  const skipped: string[] = []
  let total = 0
  const parts: string[] = []
  for (const rel of paths) {
    if (total >= RESEARCHER_INLINE_TOTAL_MAX) { skipped.push(rel); continue }
    try {
      let content = ''
      const api = (window as unknown as { electronAPI?: { readFile?: (p: string) => Promise<string> } }).electronAPI
      if (api?.readFile) {
        content = await api.readFile(rel)
      } else {
        // Web 模式无 electronAPI：尝试 fetch 静态服务（与 read_file handler 同款降级）
        const res = await fetch(`/api/dev/file?path=${encodeURIComponent(rel)}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        content = await res.text()
      }
      if (content.length > RESEARCHER_INLINE_FILE_MAX) {
        content = content.slice(0, RESEARCHER_INLINE_FILE_MAX) + '\n…（超长截断，调研员摘要时请标注不完整）'
      }
      parts.push(`── 文件: ${rel} ──\n${content}`)
      inlined.push(rel)
      total += content.length
    } catch {
      skipped.push(rel)
    }
  }
  const header = inlined.length
    ? `以下为委派 prompt 中提到的项目文件内容（调用端自动内联，含路径与全文，供你做结构化摘要；格式：── 文件: 路径 ── 分隔）：\n\n`
    : ''
  const skipNote = skipped.length
    ? `\n\n（未能内联的文件: ${skipped.join('、')}——读取失败或超出内联预算，如需其内容请在摘要中注明）`
    : ''
  return { context: parts.length ? header + parts.join('\n\n') + skipNote : '', inlined, skipped }
}

/** 智能体与记忆组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function agentsHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'call_agent': {
        const agentName = argStr(args, 'agent_name') ?? ''
        const subPrompt = argStr(args, 'prompt') ?? ''
        const contextStr = argStr(args, 'context')
        if (!agentName || !subPrompt) {
          return failResult({
            tool, target: agentName, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'call_agent 需要 agent_name 和 prompt 参数', summary,
          })
        }
        try {
          const token = useAuthStore.getState().token
          // 先查 Agent ID
          const _timeoutCtrl = new AbortController()
          const _timeoutTimer = setTimeout(() => _timeoutCtrl.abort(), TIMEOUTS.TOOL_CALL)
          const listRes = await fetch(`${API_BASE_URL}/api/client/agents`, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: _timeoutCtrl.signal,
          })
          clearTimeout(_timeoutTimer)
          if (!listRes.ok) throw new Error(`查询 Agent 列表失败: ${listRes.status}`)
          const listJson = await listRes.json()
          const agent = (listJson?.data?.items ?? []).find(
            (a: { name: string; id: number; system_prompt?: string }) => a.name === agentName,
          ) as { name: string; id: number; system_prompt?: string } | undefined
          if (!agent) {
            return failResult({
              tool, target: agentName, category: 'not_found', err_code: 'E_UNKNOWN_TOOL',
              message: `Agent "${agentName}" 不存在；可在设置 → 我的 Agents 创建`, summary,
            })
          }
          // 调研员自动内联（改造点 2 补齐）：call_agent 是纯文本轮，调研员无法自读文件——
          // 调用端把委派 prompt 中提到的项目文件内容自动内联进 context；AI 显式传了 context 则拼接（内联在前，显式 context 在后）
          let contextPayload: string | null = contextStr || null
          if (agentName === '调研员') {
            const { context: inlinedCtx } = await buildResearcherContext(subPrompt)
            if (inlinedCtx) {
              contextPayload = inlinedCtx + (contextStr ? `\n\n调用方补充上下文:\n${contextStr}` : '')
            }
          }
          // 调用 /agents/{id}/call，后端返回 system_prompt + user_prompt（简化版）
          const _timeoutCtrl2 = new AbortController()
          const _timeoutTimer2 = setTimeout(() => _timeoutCtrl2.abort(), TIMEOUTS.TOOL_CALL)
          const callRes = await fetch(`${API_BASE_URL}/api/client/agents/${agent.id}/call`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              agent_id: agent.id,
              prompt: subPrompt,
              context: contextPayload,
            }),
            signal: _timeoutCtrl2.signal,
          })
          clearTimeout(_timeoutTimer2)
          if (!callRes.ok) throw new Error(`调用 Agent 失败: ${callRes.status}`)
          const callJson = await callRes.json()
          const data = callJson?.data ?? {}
          // P2 阶段一（gap-roadmap 2026-10-28）：子代理受控工具循环替代后端纯文本轮——
          // 后端 /call 返回推理结果，前端用 agent 人设（列表接口 system_prompt）+
          // runSubAgentLoop 跑白名单只读工具循环（8 步/5min/200K 熔断），主代理收结构化报告。
          // 后端纯文本轮保留为降级路径（循环启动失败时回退）。
          let resultText: string
          try {
            const { runSubAgentLoop } = await import('@/lib/subAgentLoop')
            const systemPrompt = typeof agent.system_prompt === 'string' && agent.system_prompt.trim()
              ? agent.system_prompt
              : `你是子代理「${agentName}」，负责独立完成委派的信息收集与分析任务。`
            // 调研员文件内联仍保留（循环首轮上下文）；显式 context 拼接
            const inlineCtx = contextPayload ?? ''
            const report = await runSubAgentLoop(
              systemPrompt,
              subPrompt,
              inlineCtx,
              signal,
            )
            const trailLines = report.steps.map(
              (s) => `${s.success ? '✓' : '✗'} ${s.tool}${s.target ? `(${s.target})` : ''}`,
            )
            resultText =
              `子 Agent「${agentName}」受控循环报告（${report.steps.length} 步工具调用${report.stoppedBy ? `，因${report.stoppedBy === 'steps' ? '步数' : report.stoppedBy === 'time' ? '时间' : 'token'}上限提前终止` : '，正常完成'}）：\n\n` +
              report.conclusion +
              (trailLines.length ? `\n\n<工具轨迹>\n${trailLines.join('\n')}\n</工具轨迹>` : '') +
              (report.filesTouched.length ? `\n<引用文件>\n${report.filesTouched.join('\n')}\n</引用文件>` : '') +
              `\n<消耗>约 ${report.tokensUsed} tokens</消耗>`
          } catch (loopErr) {
            // 降级：循环异常（网络/模型不可用）时回退后端纯文本轮结果
            const fallbackText = typeof data.result_text === 'string' && data.result_text.trim()
              ? data.result_text
              : ''
            resultText = fallbackText
              ? `子 Agent「${agentName}」（模型 ${data.model ?? '默认'}·纯文本轮降级）推理结果：\n${fallbackText}`
              : `子 Agent「${agentName}」调用失败: ${(loopErr as Error).message}`
          }
          return {
            tool,
            success: true,
            message: resultText,
            summary: resultText.slice(0, 120),
            data: makeMetaLine({
              tool: 'call_agent',
              success: true,
              target: agentName,
              category: 'ran',
              shown_chars: resultText.length,
              shown_lines: resultText.split('\n').length,
              total: 1,
              has_more: false,
              next_offset: null,
              err_code: null,
              ext: { result: resultText, agent_id: data.agent_id, agent_name: data.agent_name, model: data.model },
            }) + '\n' + resultText,
            content: resultText,
          }
        } catch (e) {
          return failResult({
            tool, target: agentName, category: 'error', err_code: 'E_UNKNOWN',
            message: `call_agent 失败: ${(e as Error).message}`, summary,
          })
        }
      }

      case 'memory': {
        const action = argStr(args, 'action') ?? 'read'
        try {
          const token = useAuthStore.getState().token
          const _timeoutCtrl = new AbortController()
          const _timeoutTimer = setTimeout(() => _timeoutCtrl.abort(), TIMEOUTS.TOOL_CALL)
          const res = await fetch(`${API_BASE_URL}/api/client/memory/ai_call`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              action,
              scope: args.scope ?? 'user',
              project_path: useAppStore.getState().project?.rootPath ?? null,
              category: args.category,
              content: args.content,
              memory_id: args.memory_id,
            }),
            signal: _timeoutCtrl.signal,
          })
          clearTimeout(_timeoutTimer)
          if (!res.ok) throw new Error(`memory ${action} 失败: ${res.status}`)
          const json = await res.json()
          const data = json?.data ?? {}
          const innerData = data?.data ?? {}
          const count = innerData?.count ?? 0
          const text = action === 'write'
            ? `已写入记忆: ${argStr(args, 'content')?.slice(0, 100) ?? ''}`
            : action === 'delete'
            ? `已删除记忆 ID=${argStr(args, 'memory_id') ?? ''}`
            : `已读取 ${count} 条记忆`
          return {
            tool,
            success: true,
            message: text,
            summary: text.slice(0, 120),
            data: makeMetaLine({
              tool: 'memory',
              success: true,
              target: 'memory',
              category: 'read',
              shown_chars: text.length,
              shown_lines: 1,
              total: count,
              has_more: false,
              next_offset: null,
              err_code: null,
              ext: innerData,
            }) + '\n' + text,
            content: text,
          }
        } catch (e) {
          return failResult({
            tool, target: 'memory', category: 'error', err_code: 'E_UNKNOWN',
            message: `memory ${action} 失败: ${(e as Error).message}`, summary,
          })
        }
      }
default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
