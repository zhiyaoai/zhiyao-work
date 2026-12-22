/**
 * zywork connect --editor <name> — 编辑器集成
 *
 * 检测编辑器是否安装，引导安装 ZyWork 插件。
 */
import chalk from 'chalk'
import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function connectCommand(editor: string): void {
  console.log(chalk.cyan('\n  ZyWork 编辑器集成\n'))

  switch (editor.toLowerCase()) {
    case 'vscode':
    case 'code':
      connectVSCode()
      break
    case 'jetbrains':
    case 'idea':
    case 'webstorm':
    case 'pycharm':
      connectJetBrains(editor)
      break
    case 'vim':
    case 'neovim':
      connectVim(editor)
      break
    default:
      console.error(chalk.red(`  未知编辑器: ${editor}`))
      console.error(chalk.dim(`  支持: vscode, jetbrains, vim\n`))
      process.exit(1)
  }
}

function isVSCodeInstalled(): boolean {
  try {
    execSync('code --version', { stdio: 'ignore', shell: process.platform === 'win32' ? 'powershell.exe' : undefined })
    return true
  } catch {
    return false
  }
}

function connectVSCode(): void {
  if (!isVSCodeInstalled()) {
    console.log(chalk.yellow('  未检测到 VS Code，请先安装 VS Code'))
    console.log(chalk.dim('  下载: https://code.visualstudio.com\n'))
    return
  }

  console.log(chalk.green('  ✓ 检测到 VS Code'))

  // 检查 ZyWork 插件是否已安装
  let installed = false
  try {
    const output = execSync('code --list-extensions', { encoding: 'utf-8', shell: process.platform === 'win32' ? 'powershell.exe' : undefined })
    installed = output.includes('zywork') || output.includes('zycode')
  } catch {
    // ignore
  }

  if (installed) {
    console.log(chalk.green('  ✓ ZyWork 插件已安装'))
    console.log(chalk.dim('\n  打开 VS Code，使用 Ctrl+Shift+P → "ZyWork: Start" 即可开始\n'))
  } else {
    console.log(chalk.yellow('\n  ZyWork VS Code 插件尚未安装'))
    console.log(chalk.dim('  插件开发中，敬请期待...\n'))
    // 未来：code --install-extension zywork.zywork-vscode
  }
}

function connectJetBrains(editor: string): void {
  console.log(chalk.green(`  JetBrains 集成 (${editor})`))
  console.log(chalk.dim('\n  插件开发中，敬请期待...\n'))
}

function connectVim(editor: string): void {
  console.log(chalk.green(`  Vim 集成 (${editor})`))
  console.log(chalk.dim('\n  插件开发中，敬请期待...\n'))
}
