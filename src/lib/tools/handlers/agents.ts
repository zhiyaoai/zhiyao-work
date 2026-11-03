/**
 * 智能体与记忆组（后台「智能体与记忆」分组，2 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * call_agent / memory
 *
 * P1-5 Agent：转发后端 /api/client/agents/{agent_id}/call（后端返回子 Agent 的
 * system_prompt + 用户 prompt，前端用此发起独立 LLM 请求）；
 * P1-8 Memory：转发 /api/client/memory/ai_call（AI 主动读写用户记忆/规则）。
 */

import { useAIStore } from '@/store/useAIStore'
import { useAppStore } from '@/store/useAppStore'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { argStr, failResult, makeMetaLine, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'

export const AGENTS_TOOLS = [
  'call_agent',
  'memory',
] as const

/** B0-2（20261102 PRD §4）：调研员主代读内联已删除——runSubAgentLoop 是受控工具循环
 * （SUB_AGENT_READONLY_TOOLS 含 read_file），子代理自读所需文件：需要多少读多少，
 * 比调用端内联截断版（旧 RESEARCHER_INLINE_FILE_MAX 24K 截尾）拿到的是完整内容。
 * buildResearcherContext / extractFilePathsFromPrompt 随内联路径一并删除。 */

/** B0-2 子代理报告回传上限（字符）：主窗口只收摘要报告（对标 Claude Code
 *  subagent 独立上下文——主窗口收摘要），此前 resultText 含完整工具轨迹 +
 * 文件清单全量进主上下文，无上限。conclusion 优先保留。 */
const SUB_AGENT_REPORT_MAX = 4000

/** 智能体与记忆组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function agentsHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'call_agent': {
        // 第六十八轮修订 8（2026-11-02）：类型化委派（对齐 Claude Code Task）——
        // 委派目标是「用途+工具集」而非人设 agent。task_type 三选，工具集与
        // 熔断参数内置；不再查 Agent 列表（人设 agent 回归 @agent 对话语义）。
        const taskType = argStr(args, 'task_type') ?? ''
        const subPrompt = argStr(args, 'prompt') ?? ''
        const contextStr = argStr(args, 'context')
        if (!taskType || !subPrompt) {
          return failResult({
            tool, target: taskType, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'call_agent 需要 task_type 和 prompt 参数', summary,
          })
        }
        if (!['research', 'refactor', 'general'].includes(taskType)) {
          return failResult({
            tool, target: taskType, category: 'invalid_arg', err_code: 'E_UNKNOWN_TOOL',
            message: `task_type 须为 research / refactor / general，收到 "${taskType}"`, summary,
          })
        }
        try {
          const { runSubAgentLoop, SUB_AGENT_EDIT_TOOLS, SUB_AGENT_READONLY_TOOLS } = await import('@/lib/subAgentLoop')
          // 类型 → 标签/系统提示/工具集/熔断。general 不传 opts = 继承主 AI
          // 全量工具（runSubAgentLoop 白名单缺省语义）。BYOK（自定义模型）时
          // runSubAgentLoop 内部走 chatWithTools 直连（修订 7），平台模型走
          // 后端 chat/stream——两路对 handler 透明。
          const typeLabel = taskType === 'research' ? '调研员' : taskType === 'refactor' ? '改造员' : '通用子代理'
          const systemPrompt =
            taskType === 'research'
              ? '你是只读调研子代理。任务：在独立上下文中完成信息收集与分析——读文件、搜代码、提炼结论。你不能修改任何文件。结论请结构化：要点 + 关键文件:行号出处。'
              : taskType === 'refactor'
                ? '你是改造子代理。任务：在独立上下文中完成批量文件修改——读取→修改→get_errors 验证，回报每个文件的变更摘要（改了什么/为什么）。保持项目既有风格；最小改动原则；不引入新依赖除非任务明确要求。'
                : '你是通用子代理，拥有与主代理同等的工具集。任务：独立完成委派的复杂子任务（过程不需要向用户汇报），输出结构化结论：结果要点 + 关键文件:行号出处 + 每个已修改文件的变更摘要（如有）。'
          const opts =
            taskType === 'research'
              ? { enabledTools: SUB_AGENT_READONLY_TOOLS, maxSteps: 8, maxDurationMs: 5 * 60 * 1000 }
              : taskType === 'refactor'
                ? { enabledTools: SUB_AGENT_EDIT_TOOLS, maxSteps: 16, maxDurationMs: 10 * 60 * 1000 }
                : undefined
          let resultText: string
          try {
            // context 仅透传 AI 显式传入的补充上下文（子代理在独立窗口自读文件）
            const inlineCtx = contextStr || ''
            const report = await runSubAgentLoop(
              systemPrompt,
              subPrompt,
              inlineCtx,
              signal,
              opts,
            )
            const trailLines = report.steps.map(
              (s) => `${s.success ? '✓' : '✗'} ${s.tool}${s.target ? `(${s.target})` : ''}`,
            )
            // 工具轨迹压为一行计数清单（完整轨迹对主代理无增量信息——结论已含出处）
            const trailLine = trailLines.length
              ? `（工具轨迹 ${report.steps.length} 步：${trailLines.slice(0, 8).join('、')}${trailLines.length > 8 ? ` 等 ${trailLines.length} 步` : ''}）`
              : ''
            const fileList = report.filesTouched.slice(0, 10)
            const fullReport =
              `${typeLabel}报告（${report.steps.length} 步工具调用${report.stoppedBy ? `，因${report.stoppedBy === 'steps' ? '步数' : report.stoppedBy === 'time' ? '时间' : 'token'}上限提前终止` : '，正常完成'}）：\n\n` +
              report.conclusion +
              (trailLine ? `\n\n${trailLine}` : '') +
              (fileList.length ? `\n<引用文件>\n${fileList.join('\n')}${report.filesTouched.length > 10 ? `\n…共 ${report.filesTouched.length} 个` : ''}\n</引用文件>` : '') +
              `\n<消耗>约 ${report.tokensUsed} tokens</消耗>`
            resultText = fullReport.length > SUB_AGENT_REPORT_MAX
              ? fullReport.slice(0, SUB_AGENT_REPORT_MAX) + '\n…（报告超 4000 字符已截断；需更多细节重新委派并缩小问题范围）'
              : fullReport
          } catch (loopErr) {
            resultText = `${typeLabel}调用失败: ${(loopErr as Error).message}`
          }
          return {
            tool,
            success: true,
            message: resultText,
            summary: resultText.slice(0, 120),
            data: makeMetaLine({
              tool: 'call_agent',
              success: true,
              target: taskType,
              category: 'ran',
              shown_chars: resultText.length,
              shown_lines: resultText.split('\n').length,
              total: 1,
              has_more: false,
              next_offset: null,
              err_code: null,
              ext: { result: resultText, task_type: taskType },
            }) + '\n' + resultText,
            content: resultText,
          }
        } catch (e) {
          return failResult({
            tool, target: taskType, category: 'error', err_code: 'E_UNKNOWN',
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
