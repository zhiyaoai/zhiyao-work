/**
 * run_command 命令分类策略 —— 渲染进程（tools.ts）与主进程（main.ts）的单一事实来源。
 *
 * 背景：两侧曾各自维护一份正则副本，pnpm dev / next dev 等命令单边漏加后语义分裂——
 * tools.ts 判定 15s 快速超时返回，main.ts 却判定 KEEP_ALIVE=false，总超时触发 kill，
 * dev server 被误杀（表现：AI 说已启动，服务却连不上）。此类漂移编译期不可见，只能靠
 * 运行时踩坑发现。本文件把「词表 + 策略（超时/停滞窗口/保活）」收敛到一处，两侧只调用
 * classifyRunCommand，结构上不可能再漂移。
 *
 * 锚定语义统一为「包含匹配 + 大小写不敏感」（\b 词边界 + i）：
 * PowerShell 翻译后命令可能嵌在 `if ($?) { ... }` 中间，开头锚定（^）在复合命令场景会漏判。
 *
 * 纯常量模块：不得引入 electron / node / DOM 专属 API（渲染进程与主进程共用）。
 */

/** 命令类别 */
export type RunCommandKind = 'install' | 'long-run' | 'compile' | 'normal'

/** 分类结果：一次判定，两侧共用（超时属渲染进程职责，停滞/保活属主进程职责） */
export interface RunCommandPolicy {
  kind: RunCommandKind
  /** run_command 总超时（tools.ts：超时后返回已有输出给 AI） */
  timeoutMs: number
  /** 输出停滞窗口（main.ts：无新输出超过该时长判定停滞） */
  stallMs: number
  /** 保活：停滞触发时不 kill（静默期正常），进程保留可被终端接管/手动停止。
   *  对齐 Trae：Trae 不因"无输出"杀命令（沙箱+总超时兜底），所有类别均 keepAlive=true。
   *  之前的 normal=false 在 Windows conpty 下误杀大量短命令（python -c/node -e 等）：
   *  conpty onExit 延迟导致 5s 停滞触发，process.kill(pid,0) 误报存活 → 秒退命令被当交互卡死 kill。 */
  keepAlive: boolean
}

// ---- 词表（新增框架命令只改这里）----

/** 安装/依赖解析类：解析依赖树时长时间静默是常态
 *  含 pip 只读查询（show/list/check）：Python 环境冷启动 + 包元数据扫描常超 30s，
 *  归入 normal 档（30s 停滞）可能触发停滞返回，此处并入 install 档走 60s 停滞 + 300s 总超时。
 */
const INSTALL_CMDS = [
  'npm\\s+(install|i|ci|add|update)',
  'pnpm\\s+(install|i|add|update)',
  'yarn\\s+(install|add)',
  'pip\\s+(install|download|show|list|check|uninstall|freeze)',
  'pip3\\s+(install|show|list|check|uninstall|freeze)',
  'cargo\\s+(build|install|fetch)',
  'go\\s+mod\\s+(download|tidy|vendor)',
  'mvn\\s+(install|compile|package)',
  'gradle\\s+(build|assemble)',
  'dotnet\\s+(restore|build|publish)',
  'composer\\s+(install|update|require)',
]

/** 长期运行类（dev server / watch / serve）：永不退出，短超时快速返回启动日志 */
const LONG_RUN_CMDS = [
  'npm\\s+run\\s+(dev|preview)',
  'npm\\s+start',
  'pnpm\\s+(dev|start)',
  'yarn\\s+(dev|start)',
  'next\\s+(dev|start)',
  'nuxt\\s+(dev|start)',
  'vite(\\s|$)',
  'vite-preview',
  'ng\\s+serve',
  'electron\\s+\\.',
  'tauri\\s+dev',
  'webpack\\b.*--watch',
  'nodemon\\b',
  'ts-node\\b.*watch',
  'serve\\b',
  'http-server\\b',
  'tailwind\\s+-w\\b',
  'jest\\b.*--watch',
  'python\\s+.*manage\\.py\\s+runserver',
  'python\\s+-m\\s+http\\.server',
  'uvicorn\\b',
  'fastapi\\s+run\\b',
  'gunicorn\\b',
  'rails\\s+s\\b',
  'docker\\s+compose\\s+up\\b',
  'docker\\s+run\\b',
]

/**
 * 编译/构建类：冷启动期长时间无输出但 CPU 满载——不是交互卡死，
 * 归入 compile 档走 60s 停滞 + 300s 总超时，给冷启动足够的静默容忍窗口。
 */
const COMPILE_CMDS = [
  'tsc\\b',
  'vite\\s+build',
  'next\\s+build',
  'nuxt\\s+build',
  'ng\\s+build',
  'webpack\\b',
  'esbuild\\b',
  'rollup\\b',
  'parcel\\s+build',
  'go\\s+build',
  'make\\b',
  'cmake\\s+--build',
  'swift\\s+build',
  'electron-builder\\b',
]

// ---- 派生正则（勿手工编辑，由上方词表生成）----

const contains = (words: string[]): RegExp => new RegExp(`\\b(?:${words.join('|')})`, 'i')

export const INSTALL_PATTERNS = contains(INSTALL_CMDS)
export const LONG_RUN_PATTERNS = contains(LONG_RUN_CMDS)
export const COMPILE_PATTERNS = contains(COMPILE_CMDS)

/**
 * 命令分类（单一判定入口）：
 * - long-run 优先于 install：`npm install && npm run dev` 等 15s 快速返回（安装段由保活兜底）
 * - install/compile 同档策略（300s 超时 + 60s 停滞 + 保活）：静默期长是常态
 * - normal：30s 停滞 + 保活（不再 5s 硬杀）+ 60s 总超时
 *   对齐 Trae：不因"无输出"判定交互卡死而 kill——conpty onExit 延迟会误杀秒退命令。
 *   总超时从 120s 降到 60s：normal 命令本应快速完成，60s 足够；真正卡死也能及时回收。
 */
export function classifyRunCommand(command: string): RunCommandPolicy {
  if (LONG_RUN_PATTERNS.test(command)) {
    return { kind: 'long-run', timeoutMs: 15000, stallMs: 30000, keepAlive: true }
  }
  if (INSTALL_PATTERNS.test(command)) {
    return { kind: 'install', timeoutMs: 300000, stallMs: 60000, keepAlive: true }
  }
  if (COMPILE_PATTERNS.test(command)) {
    return { kind: 'compile', timeoutMs: 300000, stallMs: 60000, keepAlive: true }
  }
  return { kind: 'normal', timeoutMs: 60000, stallMs: 30000, keepAlive: true }
}
