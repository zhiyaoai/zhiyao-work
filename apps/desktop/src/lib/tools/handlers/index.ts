/**
 * 工具分组注册表（第六十二轮 B 批）
 *
 * 后台管理（Zy-code-admin 模式配置页）的 7 个工具分组 ↔ 本目录 7 个文件一一对应：
 *   文件操作(9) fileOps / 联网与办公(9) office / 浏览器(11) browser / 终端(5) terminal /
 *   交互与规划(3) interaction / 智能体与记忆(2) agents / 画布工作流(11) canvas
 *   ——共 50 个原生工具（2026-10 核对；与后台「客户端可用工具目录」上报数一致）
 * executeOneInner 经 TOOL_HANDLERS[tool] 查表分发；dev 模式下重复注册告警（防分组边界漂移）。
 */

import type { ToolHandler } from '../shared'
import { fileOpsHandler, FILE_OPS_TOOLS } from './fileOps'
import { officeHandler, OFFICE_TOOLS } from './office'
import { browserHandler, BROWSER_TOOLS } from './browser'
import { terminalHandler, TERMINAL_TOOLS } from './terminal'
import { interactionHandler, INTERACTION_TOOLS } from './interaction'
import { agentsHandler, AGENTS_TOOLS } from './agents'
import { canvasHandler, CANVAS_TOOLS } from './canvas'

const GROUPS: Array<{ names: readonly string[]; handler: ToolHandler }> = [
  { names: FILE_OPS_TOOLS, handler: fileOpsHandler },
  { names: OFFICE_TOOLS, handler: officeHandler },
  { names: BROWSER_TOOLS, handler: browserHandler },
  { names: TERMINAL_TOOLS, handler: terminalHandler },
  { names: INTERACTION_TOOLS, handler: interactionHandler },
  { names: AGENTS_TOOLS, handler: agentsHandler },
  { names: CANVAS_TOOLS, handler: canvasHandler },
]

export const TOOL_HANDLERS: Record<string, ToolHandler> = {}
for (const g of GROUPS) {
  for (const name of g.names) {
    if (import.meta.env.DEV && TOOL_HANDLERS[name]) {
      console.warn(`[tools] 工具名跨组重复注册: ${name}`)
    }
    TOOL_HANDLERS[name] = g.handler
  }
}
