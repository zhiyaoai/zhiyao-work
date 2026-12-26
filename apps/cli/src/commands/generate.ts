/**
 * zhiyaow generate '描述' — 一次性生成代码
 *
 * 发送用户描述到后端，AI 通过工具调用直接创建/修改文件。
 * 流式输出 AI 回复，实时执行工具调用。
 */
import chalk from 'chalk'
import ora from 'ora'
import { chatStream, get } from '../api/client.js'
import { loadConfig, saveConfig } from '../utils/config.js'
import { TOOLS, executeTool } from '../tools/index.js'
import { CLI_SYSTEM_PROMPT } from '../lib/prompt.js'
import type { ChatMessage } from '../api/client.js'

/** 最大 ReAct 迭代次数（保底值，实际由 token 预算 + AI 自主判断控制退出） */
const MAX_ITERATIONS = 500
/** 单次任务总 token 预算（对标 Trae：1M 约支撑 60-80 次迭代） */
const MAX_TOTAL_TOKEN_BUDGET = 1000000

export async function generateCommand(description: string): Promise<void> {
  const config = loadConfig()

  if (!config.token) {
    console.error(chalk.red('\n  请先登录: zhiyaow login\n'))
    process.exit(1)
  }

  // 获取默认模型
  let modelId = config.modelId
  if (!modelId) {
    const models = await get<{ default_model: { id: number; name: string } }>('/models/default')
    modelId = models.default_model.id
    saveConfig({ modelId })
  }

  const projectRoot = process.cwd()
  console.log(chalk.cyan(`\n  Zhiyao Work Generate\n`))
  console.log(chalk.dim(`  项目: ${projectRoot}`))
  console.log(chalk.dim(`  描述: ${description}\n`))

  // 构建消息
  const messages: ChatMessage[] = [
    { role: 'system', content: CLI_SYSTEM_PROMPT(projectRoot) },
    { role: 'user', content: description },
  ]

  // ReAct 循环（对标 Trae：无硬迭代上限，靠 token 预算 + AI 自主判断 + 死循环检测退出）
  let totalTokensConsumed = 0
  let lastSuccessSignature: string | null = null
  let sameSignatureCount = 0
  const MAX_SAME_CALLS = 3

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    let fullContent = ''
    let toolCalls: Array<{ id: string; function: { name: string; arguments: string } }> = []

    const spinner = ora(`迭代 ${i + 1}...`).start()

    await chatStream(
      {
        model_id: modelId,
        messages,
        temperature: 0.7,
        save: false,
        tools: TOOLS,
        enable_thinking: false,
      },
      (event) => {
        if (event.content) {
          fullContent += event.content
          spinner.stop()
          process.stdout.write(event.content)
        }
        if (event.tool_calls) {
          toolCalls = event.tool_calls
        }
        if (event.done) {
          spinner.succeed(`迭代 ${i + 1} 完成`)
        }
        if (event.error) {
          spinner.fail(`错误: ${event.error}`)
        }
      },
    )

    // token 预算追踪
    const iterTokens = messages.reduce((sum, m) => sum + Math.ceil((m.content || '').length / 3), 0)
      + Math.ceil(fullContent.length / 3)
    totalTokensConsumed += iterTokens

    // token 预算检查
    if (totalTokensConsumed >= MAX_TOTAL_TOKEN_BUDGET) {
      console.log(chalk.yellow(`\n  Token 预算耗尽 (${totalTokensConsumed}/${MAX_TOTAL_TOKEN_BUDGET})，生成已停止\n`))
      return
    }
    if (totalTokensConsumed >= MAX_TOTAL_TOKEN_BUDGET * 0.8) {
      messages.push({
        role: 'user',
        content: `[事实] Token 预算已使用 ${Math.round(totalTokensConsumed / MAX_TOTAL_TOKEN_BUDGET * 100)}%，请尽快完成或总结当前进展。`,
      })
    }

    // 无工具调用 → AI 自主判断完成，结束
    if (toolCalls.length === 0) {
      console.log(chalk.green('\n\n  生成完成!\n'))
      return
    }

    // 执行工具调用
    for (const tc of toolCalls) {
      const toolName = tc.function.name
      let args: Record<string, string>
      try {
        args = JSON.parse(tc.function.arguments)
      } catch {
        args = {}
      }

      // 死循环检测：连续 3 次完全相同的工具调用 → 结束
      const sig = `${toolName}:${JSON.stringify(args)}`
      if (sig === lastSuccessSignature) {
        sameSignatureCount++
        if (sameSignatureCount >= MAX_SAME_CALLS) {
          console.log(chalk.yellow(`\n  检测到死循环（连续 ${MAX_SAME_CALLS} 次相同调用），生成已停止\n`))
          return
        }
      } else {
        sameSignatureCount = 0
      }

      console.log(chalk.dim(`\n  → 执行工具: ${toolName}`))
      const result = executeTool(toolName, args, projectRoot)
      console.log(chalk.dim(`    ${result.success ? '✓' : '✗'} ${result.output.split('\n')[0]}`))

      if (result.success) {
        lastSuccessSignature = sig
      }

      // 将工具调用结果加入消息历史
      messages.push({
        role: 'assistant',
        content: fullContent || null,
        tool_calls: toolCalls,
      })
      messages.push({
        role: 'tool',
        content: result.output,
        tool_call_id: tc.id,
        name: toolName,
      })
    }
  }

  console.log(chalk.yellow('\n  达到保底迭代上限，生成已停止\n'))
}
