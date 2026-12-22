/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/** Electron 桌面 API（通过 preload 注入） */
interface DesktopAPI {
  platform: string
  /** 应用版本号（package.json version，更新检查用） */
  appVersion: string
  versions: {
    electron: string
    chrome: string
    node: string
  }
  // 文件系统
  openDirectory: () => Promise<string | null>
  readTree: (rootPath: string) => Promise<{ tree: import('./types').FileNode; isGit: boolean }>
  readFile: (rootPath: string, relPath: string) => Promise<string>
  readFileBase64: (rootPath: string, relPath: string) => Promise<{ base64: string; mime: string; size: number }>
  writeFile: (rootPath: string, relPath: string, content: string) => Promise<void>
  /** 写入二进制文件（base64，办公文档保存） */
  writeFileBase64: (rootPath: string, relPath: string, base64: string) => Promise<void>
  createFile: (rootPath: string, relPath: string, content?: string) => Promise<void>
  deleteFile: (rootPath: string, relPath: string) => Promise<void>
  createDir: (rootPath: string, relPath: string) => Promise<void>
  deleteDir: (rootPath: string, relPath: string) => Promise<void>
  rename: (rootPath: string, oldPath: string, newPath: string) => Promise<void>
  exists: (rootPath: string, relPath: string) => Promise<boolean>
  ensureWorkDir: () => Promise<string>
  /** 读取剪贴板图片（粘贴原生截图兜底），返回 dataUrl；无图片返回 null */
  clipboardReadImage: () => Promise<string | null>
  clipboardWriteText: (text: string) => Promise<void>
  uploadFile: (webContentsId: number, files: string[], selector?: string) => Promise<{ ok: boolean; detail: string }>
  // === ffmpeg（画板本地编排：stitch 串接 + 尾帧抽取） ===
  /** ffmpeg 可执行文件绝对路径；不可用返回 null */
  ffmpegPath: () => Promise<string | null>
  /** 执行 ffmpeg（args 不含 exe）。返回 {rc, stderr}——rc=0 成功 */
  ffmpegRun: (args: string[], timeoutMs?: number) => Promise<{ rc: number; stderr: string }>
  // 文件系统监听（chokidar）
  startWatch: (rootPath: string) => Promise<boolean>
  stopWatch: () => Promise<boolean>
  onFsChange: (callback: () => void) => () => void
  // Git 克隆（code_repo 模板"做同款"）：主进程白名单域校验 + shallow clone
  /** 失败自动清理半成品目录；ok=false 时 error 带失败原因，stderr 截尾 2KB */
  cloneGitRepo: (
    gitUrl: string,
    targetDir: string,
    options?: { branch?: string; depth?: number }
  ) => Promise<{ ok: boolean; error?: string; stderr?: string }>
  // PTY: AI 命令执行（stillRunning: 保活命令超时后进程仍在运行；interactive: 停滞时提示可能需交互）
  runCommandPty: (command: string, cwd: string, options?: { cols?: number; rows?: number; timeout?: number }) => Promise<{ rawOutput: string; exitCode: number; processId: number; timedOut: boolean; stalled: boolean; stillRunning?: boolean; interactive?: boolean }>
  killCommandPty: (pid: number) => Promise<boolean>
  // PTY: 接管 AI 命令（终端回放缓冲 + 实时流 + 交互；exited: 进程已退出但会话保留 30s 供回放）
  adoptCommandPty: (pid: number) => Promise<{ ok: boolean; buffer: string; command: string; totalLen: number; exited: boolean }>
  writeAiPty: (pid: number, data: string) => Promise<boolean>
  resizeAiPty: (pid: number, cols: number, rows: number) => Promise<boolean>
  // PTY: 用户终端持久会话（sandbox=true：AI 发起，过滤敏感环境变量；默认用户终端完整继承）
  ptyCreate: (sessionId: string, cwd: string, options?: { cols?: number; rows?: number; sandbox?: boolean }) => Promise<{ pid: number; cwd: string }>
  ptyWrite: (sessionId: string, data: string) => Promise<boolean>
  ptyResize: (sessionId: string, cols: number, rows: number) => Promise<boolean>
  ptyKill: (sessionId: string) => Promise<boolean>
  // PTY 事件订阅
  onPtyData: (callback: (data: { pid: number; chunk: string; source: 'ai' | 'user'; sessionId?: string; totalLen?: number }) => void) => () => void
  onPtyExit: (callback: (data: { pid: number; exitCode: number; sessionId?: string }) => void) => () => void
  onPtyAiStarted: (callback: (data: { pid: number; command: string }) => void) => () => void
  // webview 新窗口拦截（target="_blank" 链接在当前 webview 打开）
  onWebviewNewWindow: (callback: (data: { webContentsId: number; url: string }) => void) => () => void
  // webview 开发者控制台开关（第四十八轮）：true=本次打开 / false=本次关闭或目标不存在
  webviewToggleDevtools: (webContentsId: number) => Promise<boolean>
  // 结构化日志 JSONL 落盘（第六十四轮）
  logWrite: (events: Array<{ event_id: string; correlation_id: string | null; timestamp: string; level: 'debug' | 'info' | 'warn' | 'error'; type: string; data: unknown }>) => Promise<{ ok: boolean; written?: number; detail?: string }>
  logSetLevel: (level: 'minimal' | 'standard' | 'verbose') => Promise<{ ok: boolean; level?: string }>
  logRead: (opts?: { date?: string; since?: string; tool?: string; level?: string; limit?: number }) => Promise<{ ok: boolean; events?: Array<{ event_id: string; correlation_id: string | null; timestamp: string; level: string; type: string; data: unknown }>; detail?: string }>
  logList: () => Promise<{ ok: boolean; files?: Array<{ date: string; size: number }>; detail?: string }>
  // 导出日志（第六十四轮 P2-2）
  logExport: (opts?: { date?: string }) => Promise<{ ok: boolean; detail?: string; bytes?: number }>
  // 窗口控制
  minimize: () => Promise<void>
  maximize: () => Promise<void>
  close: () => Promise<void>
  isMaximized: () => Promise<boolean>
  // === 应用状态持久化（P6：项目恢复） ===
  /** 读取持久化应用状态（lastProject / recentProjects） */
  getAppState: () => Promise<{ lastProject: string | null; recentProjects: string[] }>
  /** 记录/清除上次打开的项目路径（null = 关闭项目，recent 列表保留） */
  setLastProject: (projectPath: string | null) => Promise<{ lastProject: string | null; recentProjects: string[] }>
  // === 应用内自动更新（P5③：electron-updater 桥） ===
  updaterCheck: () => Promise<{ ok: boolean; version?: string | null; detail?: string }>
  updaterDownload: () => Promise<{ ok: boolean; detail?: string }>
  updaterInstall: (opts?: { isSilent?: boolean; isForceRunAfter?: boolean }) => Promise<{ ok: boolean; detail?: string }>
  onUpdaterEvent: (callback: (ev: {
    status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
    percent?: number
    version?: string
    message?: string
  }) => void) => () => void
  // === MCP 本地直连（2026-10-30：连接/调用从云端移到本地，SSE/Streamable/stdio） ===
  mcpConnect: (cfg: {
    id: number
    name: string
    transport: 'sse' | 'stdio'
    url: string | null
    command: string | null
    args: string | null
    env: Record<string, string> | null
  }) => Promise<{ ok: boolean; tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>; error?: string }>
  mcpCallTool: (
    cfg: {
      id: number
      name: string
      transport: 'sse' | 'stdio'
      url: string | null
      command: string | null
      args: string | null
      env: Record<string, string> | null
    },
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>
  mcpListTools: (cfg: {
    id: number
    name: string
    transport: 'sse' | 'stdio'
    url: string | null
    command: string | null
    args: string | null
    env: Record<string, string> | null
  }) => Promise<{ ok: boolean; tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>; error?: string }>
  mcpClose: (serverId: number) => Promise<{ ok: boolean }>
}

interface Window {
  desktopAPI?: DesktopAPI
}
