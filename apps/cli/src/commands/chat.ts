/**
 * zhiyaow chat — 交互式对话
 *
 * REPL 模式：用户输入 → AI 回复（含工具调用）→ 等待下一次输入。
 * 支持多轮对话，上下文保持。
 */
import chalk from 'chalk'
import inquirer from 'inquirer'
import { chatStream, get } from '../api/client.js'
import { loadConfig, saveConfig } from '../utils/config.js'
import { TOOLS, executeTool } from '../tools/index.js'
import { CLI_SYSTEM_PROMPT } from '../lib/prompt.js'
import type { ChatMessage } from '../api/client.js'

/** 最大 ReAct 迭代次数（保底值，实际由 token 预算 + AI 自主判断控制退出） */
const MAX_ITERATIONS = 500
/** 单次任务总 token 预算（对标 Trae：1M 约支撑 60-80 次迭代） */
const MAX_TOTAL_TOKEN_BUDGET = 1000000

export async function chatCommand(): Promise<void> {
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
  console.log(chalk.cyan(`
  ╔══════════════════════════════════════╗
  ║         Zhiyao Work Chat (交互模式)        ║
  ╚══════════════════════════════════════╝
`))
  console.log(chalk.dim(`  项目: ${projectRoot}`))
  console.log(chalk.dim(`  输入 exit 退出，/clear 清空上下文\n`))

  // 对话上下文
  let messages: ChatMessage[] = [
    { role: 'system', content: CLI_SYSTEM_PROMPT(projectRoot) },
  ]

  // REPL 循环
  while (true) {
    const { input } = await inquirer.prompt([{
      type: 'input',
      name: 'input',
      message: chalk.cyan('❯'),
      prefix: '',
    }])

    if (!input.trim()) continue
    if (input.trim() === 'exit' || input.trim() === 'quit') {
      console.log(chalk.dim('\n  再见!\n'))
      break
    }
    if (input.trim() === '/clear') {
      messages = [{ role: 'system', content: CLI_SYSTEM_PROMPT(projectRoot) }]
      console.log(chalk.green('\n  上下文已清空\n'))
      continue
    }

    messages.push({ role: 'user', content: input })

    // ReAct 循环（对标 Trae：无硬迭代上限，靠 token 预算 + AI 自主判断 + 死循环检测退出）
    let totalTokensConsumed = 0
    let lastSuccessSignature: string | null = null
    let sameSignatureCount = 0
    const MAX_SAME_CALLS = 3

    for (let i = 0; i < MAX_ITERATIONS; i++) {
      let fullContent = ''
      let toolCalls: Array<{ id: string; function: { name: string; arguments: string } }> = []

      process.stdout.write(chalk.dim(`\n  [${i + 1}] `))

      await chatStream(
        {
          model_id: modelId,
          messages,
          temperature: 0.7,
          save: false,
          tools: TOOLS,
          skip_user_save: i > 0,
        },
        (event) => {
          if (event.content) {
            fullContent += event.content
            process.stdout.write(event.content)
          }
          if (event.tool_calls) {
            toolCalls = event.tool_calls
          }
          if (event.error) {
            console.error(chalk.red(`\n  错误: ${event.error}`))
          }
        },
      )

      // token 预算追踪
      const iterTokens = messages.reduce((sum, m) => sum + Math.ceil((m.content || '').length / 3), 0)
        + Math.ceil(fullContent.length / 3)
      totalTokensConsumed += iterTokens

      // token 预算检查
      if (totalTokensConsumed >= MAX_TOTAL_TOKEN_BUDGET) {
        console.log(chalk.yellow(`\n  Token 预算耗尽，本轮对话结束\n`))
        if (fullContent) {
          messages.push({ role: 'assistant', content: fullContent })
        }
        break
      }
      if (totalTokensConsumed >= MAX_TOTAL_TOKEN_BUDGET * 0.8) {
        messages.push({
          role: 'user',
          content: `[事实] Token 预算已使用 ${Math.round(totalTokensConsumed / MAX_TOTAL_TOKEN_BUDGET * 100)}%，请尽快完成或总结当前进展。`,
        })
      }

      // 无工具调用 → AI 自主判断完成，保存回复并结束本轮
      if (toolCalls.length === 0) {
        if (fullContent) {
          messages.push({ role: 'assistant', content: fullContent })
        }
        console.log() // 换行
        break
      }

      // 执行工具调用
      let shouldBreak = false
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
            console.log(chalk.yellow(`\n  检测到死循环，本轮对话结束\n`))
            if (fullContent) {
              messages.push({ role: 'assistant', content: fullContent })
            }
            shouldBreak = true
            break
          }
        } else {
          sameSignatureCount = 0
        }

        console.log(chalk.dim(`\n  → ${toolName}`))
        const result = executeTool(toolName, args, projectRoot)
        const firstLine = result.output.split('\n')[0]
        console.log(chalk.dim(`    ${result.success ? '✓' : '✗'} ${firstLine}`))

        if (result.success) {
          lastSuccessSignature = sig
        }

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
      if (shouldBreak) break
    }
  }
}
