/**
 * 交互与规划组（后台「交互与规划」分组，3 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * todo_write / ask_user / query_logs（第六十四轮新增）
 */

import { useAIStore } from '@/store/useAIStore'
import { queryRingBuffer, type LogEvent } from '@/lib/toolTrace'
import { failResult, makeMetaLine, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'

export const INTERACTION_TOOLS = [
  'todo_write',
  'ask_user',
  'query_logs',
] as const

/** 交互与规划组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function interactionHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'todo_write': {
        // 对标 Trae TodoWrite 工具：AI 通过工具调用创建/更新计划待办
        // 比 parsePlan 正则解析更可靠：结构化数据，不依赖 AI 输出格式
        // 参数容错：部分模型会误传 items/tasks/steps/plan 等别名（长上下文下偶发），自动映射
        const rawTodos = args.todos ?? args.items ?? args.tasks ?? args.steps ?? args.plan
        const todos = ((Array.isArray(args) ? args : rawTodos) ?? []) as { id?: string; text?: string; content?: string; description?: string; status?: string }[]
        if (!Array.isArray(todos) || todos.length === 0) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 todos 参数（数组）。注意：参数名必须是 todos，每项含 id/text 字段。', summary,
        })
        const normalizedTodos = todos.map((t, i) => ({
          id: String(t.id ?? i + 1),
          text: String(t.text ?? t.content ?? t.description ?? `步骤 ${i + 1}`),
          status: t.status,
        }))
        // 映射 status 字符串到 PlanItem['status']
        const statusMap: Record<string, 'pending' | 'running' | 'done' | 'skipped'> = {
          pending: 'pending', running: 'running', in_progress: 'running',
          done: 'done', completed: 'done', skipped: 'skipped', skip: 'skipped',
        }
        const mapped = normalizedTodos.map((t) => ({
          id: t.id,
          text: t.text,
          status: t.status ? (statusMap[t.status] ?? 'pending') : 'pending' as const,
        }))
        useAIStore.getState().setPlanTodos(mapped)
        const plan = useAIStore.getState().currentPlan
        const doneCount = plan.filter((p) => p.done).length
        const meta: ToolMeta = {
          tool, success: true, target: `${normalizedTodos.length} 项`, category: 'ran',
          shown_chars: 0, shown_lines: 0, total: 0,
          has_more: false, next_offset: null, err_code: null,
          ext: { todo_count: plan.length, done_count: doneCount, pending_count: plan.length - doneCount },
        }
        return {
          tool, success: true,
          message: `待办列表已更新：共 ${plan.length} 项，已完成 ${doneCount} 项，待执行 ${plan.length - doneCount} 项。`,
          summary,
          data: makeMetaLine(meta),
        }
      }

      case 'ask_user': {
        // 对标 Trae 交互卡片：AI 提问 + 提供选项，用户点击或补充后继续
        const question = ((args.question as string | undefined) ?? '').trim()
        // 防御性归一化 options：LLM 可能传字符串/对象/null/非字符串元素，统一收敛为 string[]。
        // 不归一化会导致 AIPanel 的 pending.options.map 崩溃（黑屏）。
        const rawOptions = args.options as unknown
        const options: string[] = Array.isArray(rawOptions)
          ? rawOptions.map((o) => String(o)).filter((s) => s.length > 0)
          : typeof rawOptions === 'string'
            ? [rawOptions]
            : []
        // allow_supplement 语义解析：boolean 直取；字符串（normalizeToolArgs 未覆盖
        // 的形态，如 "允许"/"yes"）宽容判断——仅明确否定词为 false，其余默认 true
        const rawSupplement = args.allow_supplement as unknown
        const allowSupplement =
          typeof rawSupplement === 'boolean'
            ? rawSupplement
            : typeof rawSupplement === 'string'
              ? !/^\s*(false|no|0|off|否|不允许)\s*$/i.test(rawSupplement)
              : true
        if (!question) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 question 参数', summary,
        })
        // 设置 pendingUserChoice，AIPanel 会渲染选项卡片，用户选择后 resolveUserChoice 发送答案
        useAIStore.getState().setPendingUserChoice({ question, options, allowSupplement })
        const meta: ToolMeta = {
          tool, success: true, target: question.slice(0, 50), category: 'ran',
          shown_chars: 0, shown_lines: 0, total: 0,
          has_more: false, next_offset: null, err_code: null,
          ext: { option_count: options.length, allow_supplement: allowSupplement },
        }
        return {
          tool, success: true,
          message: `已向用户提问：${question}${options.length > 0 ? `（提供 ${options.length} 个选项）` : ''}。等待用户选择后继续。`,
          summary,
          data: makeMetaLine(meta),
        }
      }
      case 'query_logs': {
        // 第六十四轮：AI 元认知工具——查询本会话工具调用日志（内存环形缓冲）。
        // 场景：连续失败重试前查上次调用的完整 args 原文与链路决策，打破
        // "错误消息线索不足 → 模型瞎猜重试 → 再失败" 死循环（实测 5 连败案例）。
        // 对齐 Local Logs Console 的 token-aware 设计：响应硬预算 4000 字符，超限截断。
        const toolFilter = typeof args.tool === 'string' && args.tool ? args.tool : undefined
        const levelFilter = ['debug', 'info', 'warn', 'error'].includes(String(args.level)) ? args.level as 'debug' | 'info' | 'warn' | 'error' : undefined
        const correlationId = typeof args.correlation_id === 'string' && args.correlation_id ? args.correlation_id : undefined
        const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
        // since 解析："5m" / "1h" / "30s" / ISO 时间
        let sinceISO: string | undefined
        if (typeof args.since === 'string' && args.since) {
          const rel = /^(\d+)([smh])$/.exec(args.since)
          if (rel) {
            const n = Number(rel[1])
            const ms = rel[2] === 's' ? n * 1000 : rel[2] === 'm' ? n * 60000 : n * 3600000
            sinceISO = new Date(Date.now() - ms).toISOString()
          } else {
            const t0 = new Date(args.since).getTime()
            if (!Number.isNaN(t0)) sinceISO = new Date(t0).toISOString()
          }
        }
        const events = queryRingBuffer({
          tool: toolFilter,
          level: levelFilter,
          since: sinceISO,
          correlation_id: correlationId,
          limit,
        })
        // 格式化：紧凑行，AI 可读性优先
        const fmtEvent = (e: LogEvent): string => {
          const ts = e.timestamp.slice(11, 19)  // HH:mm:ss
          const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>
          const toolName = typeof d.tool === 'string' ? d.tool : ''
          let detail = ''
          if (e.type === 'tool_begin') {
            detail = `args=${JSON.stringify(d.args ?? {}).slice(0, 200)}`
          } else if (e.type === 'tool_step') {
            detail = `${String(d.label ?? '')}${d.data !== undefined ? ` ${JSON.stringify(d.data).slice(0, 120)}` : ''}`
          } else if (e.type === 'tool_end') {
            detail = `${d.success ? '成功' : '失败'}: ${String(d.message ?? '').slice(0, 300)}`
          } else if (e.type === 'guard_trigger') {
            detail = `${String(d.message ?? '')} sigs=${JSON.stringify(d.signatures ?? []).slice(0, 300)}`
          } else {
            detail = JSON.stringify(d).slice(0, 200)
          }
          return `[${ts}] ${e.level.toUpperCase()} ${e.type}${toolName ? ` ${toolName}` : ''} — ${detail}`
        }
        const BUDGET = 4000
        const lines: string[] = []
        let used = 0
        let truncated = false
        for (const e of events) {
          const line = fmtEvent(e)
          if (used + line.length > BUDGET) { truncated = true; break }
          lines.push(line)
          used += line.length + 1
        }
        const header = `日志查询结果：${events.length} 条匹配${toolFilter ? `（工具: ${toolFilter}）` : ''}${levelFilter ? `（级别≥${levelFilter}）` : ''}，显示 ${lines.length} 条：`
        const footer = truncated
          ? `\n（已达 ${BUDGET} 字符预算，截断——请缩小 limit 或加 tool 过滤后重查）`
          : ''
        const meta: ToolMeta = {
          tool, success: true, target: toolFilter ?? 'all', category: 'ran',
          shown_chars: used, shown_lines: lines.length, total: events.length,
          has_more: truncated, next_offset: null, err_code: null,
          ext: { matched: events.length, shown: lines.length, truncated },
        }
        return {
          tool, success: true,
          message: header,
          summary,
          data: makeMetaLine(meta) + '\n' + (lines.length > 0 ? lines.join('\n') : '（无匹配日志）') + footer,
        }
      }

default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
