#!/usr/bin/env node
/**
 * Zhiyao Work CLI — 主入口
 *
 * 命令结构:
 *   zhiyaow login              登录
 *   zhiyaow generate <描述>    一次性生成
 *   zhiyaow chat               交互式对话
 *   zhiyaow models             查看模型
 *   zhiyaow config set <k> <v> 设置配置
 *   zhiyaow config get         查看配置
 *   zhiyaow config logout      退出登录
 *   zhiyaow connect --editor <name>  编辑器集成
 */
import { Command } from 'commander'
import chalk from 'chalk'
import { loginCommand } from './commands/login.js'
import { generateCommand } from './commands/generate.js'
import { chatCommand } from './commands/chat.js'
import { modelsCommand } from './commands/models.js'
import { configGetCommand, configSetCommand, configLogoutCommand } from './commands/config.js'
import { connectCommand } from './commands/connect.js'
import { loadConfig } from './utils/config.js'

const program = new Command()

program
  .name('zhiyaow')
  .description('Zhiyao Work CLI — AI 编程命令行工具')
  .version('1.0.0')
  .hook('preAction', (cmd) => {
    // 非登录/配置命令需要检查登录状态
    // cmd 可能是子命令（如 config get），需要检查祖先链
    let current: Command | null = cmd
    const cmdChain: string[] = []
    while (current) {
      cmdChain.push(current.name())
      current = current.parent
    }
    const noAuthCommands = ['login', 'config', 'help', '--version', '-V', 'zhiyaow']
    const needsAuth = !cmdChain.some((name) => noAuthCommands.includes(name))
    if (needsAuth) {
      const config = loadConfig()
      if (!config.token) {
        console.error(chalk.red('\n  请先登录: zhiyaow login\n'))
        process.exit(1)
      }
    }
  })

// zhiyaow login
program
  .command('login')
  .description('登录 Zhiyao Work（邮箱验证码）')
  .action(async () => {
    await loginCommand()
  })

// zhiyaow generate '描述'
program
  .command('generate <description>')
  .description('根据自然语言描述生成代码')
  .action(async (description: string) => {
    await generateCommand(description)
  })

// zhiyaow chat
program
  .command('chat')
  .description('交互式 AI 对话')
  .action(async () => {
    await chatCommand()
  })

// zhiyaow models
program
  .command('models')
  .description('查看可用模型列表')
  .action(async () => {
    await modelsCommand()
  })

// zhiyaow config
const configCmd = program
  .command('config')
  .description('配置管理')

configCmd
  .command('get')
  .description('查看当前配置')
  .action(() => {
    configGetCommand()
  })

configCmd
  .command('set <key> <value>')
  .description('设置配置项 (server, modelId)')
  .action((key: string, value: string) => {
    configSetCommand(key, value)
  })

configCmd
  .command('logout')
  .description('退出登录')
  .action(() => {
    configLogoutCommand()
  })

// zhiyaow connect --editor vscode
program
  .command('connect')
  .description('编辑器集成')
  .option('--editor <name>', '编辑器名称: vscode, jetbrains, vim')
  .action((options: { editor?: string }) => {
    if (!options.editor) {
      console.error(chalk.red('\n  请指定编辑器: zhiyaow connect --editor vscode\n'))
      process.exit(1)
    }
    connectCommand(options.editor)
  })

program.parse()
