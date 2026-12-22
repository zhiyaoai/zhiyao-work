/**
 * MCP 桥接层四缺陷修复回归测试（2026-11-11 诊断报告）。
 *
 * 锁定契约：
 * 1. stripAnsiCodes：\x1b[?25h（DECSET 光标恢复）等私有模式序列必须被剥离
 *    ——P3 修复前 CSI 参数字符类缺 ?，转义序列泄漏进模型结果
 * 2. translateLinuxToWindows：$_ / $args / $input 等 PowerShell 自动变量
 *    不被改写为 $env:_——P1 修复前首字符类 [A-Z_] 含下划线，管道脚本块全毁
 * 3. translateLinuxToWindows：$HOME → $env:USERPROFILE 映射语义保持
 */

import { describe, expect, it } from 'vitest'
import { stripAnsiCodes } from '@/lib/tools/shared'
import { translateLinuxToWindows } from '@/lib/tools/commandApproval'

describe('P3：stripAnsiCodes 剥离私有模式转义序列', () => {
  it('剥离 \\x1b[?25h（光标恢复）', () => {
    // eslint-disable-next-line no-control-regex
    const out = stripAnsiCodes('LOGFILE = C:\\logs\\app.log\x1b[?25h')
    expect(out).toBe('LOGFILE = C:\\logs\\app.log')
  })

  it('剥离 \\x1b[?1049h（备屏切换）与普通 SGR 颜色码', () => {
    // eslint-disable-next-line no-control-regex
    const out = stripAnsiCodes('\x1b[?1049h\x1b[32mOK\x1b[0m\x1b[?1049l')
    expect(out).toBe('OK')
  })

  it('保留正文与换行（\r 覆盖行转 \n 的既有行为不变）', () => {
    // eslint-disable-next-line no-control-regex
    const out = stripAnsiCodes('line1\r\x1b[?25hline2')
    expect(out).toBe('line1\nline2')
  })
})

describe('P1：translateLinuxToWindows 不误伤 PowerShell 自动变量', () => {
  it('$_ 保持原样（Where-Object 管道脚本块）', () => {
    const out = translateLinuxToWindows('Get-Process | Where-Object { $_.Name -match "node" }')
    expect(out).not.toContain('$env:_')
    expect(out).toContain('$_')
  })

  it('$args / $input / $null（小写开头自动变量）保持原样', () => {
    const out = translateLinuxToWindows('Write-Output $args $input $null')
    expect(out).toBe('Write-Output $args $input $null')
  })

  it('$HOME → $env:USERPROFILE 映射语义保留', () => {
    const out = translateLinuxToWindows('echo $HOME')
    expect(out).toContain('$env:USERPROFILE')
  })

  it('$MY_VAR（大写开头的用户变量）仍补全为 $env:MY_VAR', () => {
    const out = translateLinuxToWindows('echo $MY_VAR')
    expect(out).toContain('$env:MY_VAR')
  })
})
