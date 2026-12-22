/**
 * zywork config — 配置管理
 *
 * zywork config set server <url>   设置服务器地址
 * zywork config get                查看当前配置
 * zywork config logout             退出登录
 */
import chalk from 'chalk'
import { loadConfig, saveConfig, DEFAULT_SERVER } from '../utils/config.js'

export function configGetCommand(): void {
  const config = loadConfig()
  console.log(chalk.cyan('\n  ZyWork 配置\n'))
  console.log(`  ${chalk.dim('服务器:')}    ${config.server}`)
  console.log(`  ${chalk.dim('Token:')}     ${config.token ? chalk.green('已设置') : chalk.red('未设置')}`)
  console.log(`  ${chalk.dim('模型 ID:')}   ${config.modelId || '未设置（使用默认）'}`)
  if (config.user) {
    console.log(`  ${chalk.dim('用户:')}      ${config.user.username} (${config.user.email})`)
    console.log(`  ${chalk.dim('积分:')}      ${config.user.credits}`)
  }
  console.log()
}

export function configSetCommand(key: string, value: string): void {
  const validKeys = ['server', 'modelId']
  if (!validKeys.includes(key)) {
    console.error(chalk.red(`\n  未知配置项: ${key}`))
    console.error(chalk.dim(`  可用项: ${validKeys.join(', ')}\n`))
    process.exit(1)
  }

  if (key === 'server') {
    // 标准化 URL：移除尾部斜杠
    const server = value.replace(/\/$/, '')
    saveConfig({ server })
    console.log(chalk.green(`\n  服务器已设置为: ${server}\n`))
  } else if (key === 'modelId') {
    const modelId = parseInt(value, 10)
    if (isNaN(modelId)) {
      console.error(chalk.red('\n  模型 ID 必须是数字\n'))
      process.exit(1)
    }
    saveConfig({ modelId })
    console.log(chalk.green(`\n  模型 ID 已设置为: ${modelId}\n`))
  }
}

export function configLogoutCommand(): void {
  saveConfig({ token: null, user: null, modelId: null })
  console.log(chalk.green('\n  已退出登录，配置已清除\n'))
}
