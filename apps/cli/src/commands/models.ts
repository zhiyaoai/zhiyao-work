/**
 * zhiyaow models — 查看可用模型列表
 */
import chalk from 'chalk'
import { get } from '../api/client.js'
import { loadConfig } from '../utils/config.js'
import type { ModelConfig } from '../api/client.js'

export async function modelsCommand(): Promise<void> {
  const config = loadConfig()

  if (!config.token) {
    console.error(chalk.red('\n  请先登录: zhiyaow login\n'))
    process.exit(1)
  }

  const data = await get<{ models: ModelConfig[]; default_model: ModelConfig } & { default_model: ModelConfig | undefined }>('/models/default')
  const models = data.models || []

  console.log(chalk.cyan('\n  可用模型\n'))
  console.log(`  ${'ID'.padEnd(6)} ${'名称'.padEnd(20)} ${'模型'.padEnd(25)} ${'协议'.padEnd(10)} ${'FC'.padEnd(5)} ${'倍率'.padEnd(8)} ${'默认'}`)
  console.log(`  ${'─'.repeat(90)}`)

  for (const m of models) {
    const isDefault = m.is_default || m.id === config.modelId
    const fc = m.supports_fc ? chalk.green('✓') : chalk.red('✗')
    const def = isDefault ? chalk.green('★') : ''
    console.log(`  ${String(m.id).padEnd(6)} ${(m.name || '').padEnd(20)} ${(m.model_name || '').padEnd(25)} ${(m.protocol || '').padEnd(10)} ${fc.padEnd(5)} ${String(m.credit_multiplier).padEnd(8)} ${def}`)
  }

  console.log(chalk.dim(`\n  ★ = 当前默认模型`))
  console.log(chalk.dim(`  使用 zhiyaow config set modelId <ID> 切换模型\n`))
}
