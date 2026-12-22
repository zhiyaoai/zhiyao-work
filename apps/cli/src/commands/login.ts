/**
 * zywork login — 邮箱验证码登录
 *
 * 1. 输入邮箱
 * 2. 发送验证码（开发模式直接返回 dev_code）
 * 3. 输入验证码
 * 4. 登录获取 token，保存到 ~/.zycoderc
 */
import chalk from 'chalk'
import inquirer from 'inquirer'
import ora from 'ora'
import { post, get } from '../api/client.js'
import { saveConfig, loadConfig, DEFAULT_SERVER } from '../utils/config.js'

interface EmailSendResponse {
  dev_code?: string
  message: string
}

interface LoginResponse {
  access_token: string
  token_type: string
  user: {
    id: number
    username: string
    email: string
    credits: number
  }
}

export async function loginCommand(): Promise<void> {
  console.log(chalk.cyan('\n  ZyWork 登录\n'))

  // 检查当前服务器配置
  const config = loadConfig()
  console.log(chalk.dim(`  服务器: ${config.server}\n`))

  // 1. 检查认证方式
  const spinner = ora('检查认证方式...').start()
  try {
    const methods = await get<{ email: { enabled: boolean }; github: { enabled: boolean }; phone: { enabled: boolean } }>('/auth/methods')
    spinner.succeed(`认证方式: ${[
      methods.email?.enabled && '邮箱',
      methods.github?.enabled && 'GitHub',
      methods.phone?.enabled && '手机',
    ].filter(Boolean).join(' / ') || '无'}`)

    if (!methods.email?.enabled) {
      console.error(chalk.red('\n  当前仅支持邮箱登录，但邮箱认证未启用。\n'))
      process.exit(1)
    }
  } catch (err) {
    spinner.fail(`连接服务器失败: ${(err as Error).message}`)
    console.error(chalk.yellow(`\n  请检查服务器地址是否正确，使用 zywork config set server <url> 修改\n`))
    process.exit(1)
  }

  // 2. 输入邮箱
  const { email } = await inquirer.prompt([{
    type: 'input',
    name: 'email',
    message: '邮箱地址:',
    validate: (input: string) => /\S+@\S+\.\S+/.test(input) || '请输入有效邮箱',
  }])

  // 3. 发送验证码
  const sendSpinner = ora('发送验证码...').start()
  let devCode: string | undefined
  try {
    const resp = await post<EmailSendResponse>('/auth/email/send', { email })
    if (resp.dev_code) {
      sendSpinner.succeed(`验证码已发送（开发模式）`)
      devCode = resp.dev_code
      console.log(chalk.green(`  开发模式验证码: ${devCode}\n`))
    } else {
      sendSpinner.succeed('验证码已发送到邮箱')
    }
  } catch (err) {
    sendSpinner.fail(`发送失败: ${(err as Error).message}`)
    process.exit(1)
  }

  // 4. 输入验证码
  const { code } = await inquirer.prompt([{
    type: 'input',
    name: 'code',
    message: '验证码:',
    default: devCode,
    validate: (input: string) => input.length >= 4 || '请输入验证码',
  }])

  // 5. 登录
  const loginSpinner = ora('登录中...').start()
  try {
    const data = await post<LoginResponse>('/auth/email/login', { email, code })
    loginSpinner.succeed('登录成功!')

    // 保存配置
    saveConfig({
      token: data.access_token,
      user: {
        id: data.user.id,
        username: data.user.username,
        email: data.user.email,
        credits: data.user.credits,
      },
    })

    console.log(chalk.green(`\n  欢迎, ${data.user.username}!`))
    console.log(chalk.dim(`  邮箱: ${data.user.email}`))
    console.log(chalk.dim(`  积分: ${data.user.credits}`))
    console.log(chalk.dim(`\n  配置已保存到 ~/.zycoderc\n`))
  } catch (err) {
    loginSpinner.fail(`登录失败: ${(err as Error).message}`)
    process.exit(1)
  }
}
