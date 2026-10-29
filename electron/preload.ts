import { contextBridge, ipcRenderer } from 'electron'

// 应用版本号：build-electron.mjs 经 esbuild define 注入（package.json version）
declare const __APP_VERSION__: string

// 本地定义的 FileNode 类型，避免引用 Vite 渲染进程的 @/ 别名
interface FileNode {
  name: string
  path: string
  kind: 'file' | 'dir'
  children?: FileNode[]
  size?: number
}

/** 文件系统操作接口（通过 IPC 调用主进程的 Node.js fs） */
interface DesktopFSAPI {
  /** 环境信息 */
  platform: string
  /** 应用版本号（package.json version，更新检查用） */
  appVersion: string
  versions: {
    electron: string
    chrome: string
    node: string
  }
  /** 打开目录选择对话框，返回选中目录的绝对路径 */
  openDirectory: () => Promise<string | null>
  /** 读取目录树 */
  readTree: (rootPath: string) => Promise<{ tree: FileNode; isGit: boolean }>
  /** 读取文件 */
  readFile: (rootPath: string, relPath: string) => Promise<string>
  /** 读取文件为 base64（用于图片预览/AI 视觉分析） */
  readFileBase64: (rootPath: string, relPath: string) => Promise<{ base64: string; mime: string; size: number }>
  /** 写入文件 */
  writeFile: (rootPath: string, relPath: string, content: string) => Promise<void>
  /** 写入二进制文件（base64 编码，用于 Excel/Word 等办公文档编辑保存） */
  writeFileBase64: (rootPath: string, relPath: string, base64: string) => Promise<void>
  /** 创建文件 */
  createFile: (rootPath: string, relPath: string, content?: string) => Promise<void>
  /** 删除文件 */
  deleteFile: (rootPath: string, relPath: string) => Promise<void>
  /** 创建目录 */
  createDir: (rootPath: string, relPath: string) => Promise<void>
  /** 删除目录 */
  deleteDir: (rootPath: string, relPath: string) => Promise<void>
  /** 重命名/移动 */
  rename: (rootPath: string, oldPath: string, newPath: string) => Promise<void>
  /** 检查是否存在 */
  exists: (rootPath: string, relPath: string) => Promise<boolean>
  /** 用系统关联应用打开文件（pptx→PowerPoint/WPS、xlsx→Excel 等；无关联程序时资源管理器定位） */
  openInSystemApp: (rootPath: string, relPath: string) => Promise<{ ok: boolean; mode: 'opened' | 'revealed' | 'failed'; message: string }>
  /** 确保 Work 模式默认工作目录存在（~/.zycode-workspace/），返回绝对路径 */
  ensureWorkDir: () => Promise<string>
  /** 读取剪贴板图片（粘贴原生截图时 clipboardData.files 为空，走主进程读取），返回 dataUrl；无图片返回 null */
  clipboardReadImage: () => Promise<string | null>
  /** 写纯文本到系统剪贴板（AI 粘贴输入路径——写剪贴板后 webview.paste()） */
  clipboardWriteText: (text: string) => Promise<void>
  /** 文件上传（CDP DOM.setFileInputFiles，为 input[type=file] 设置本地文件） */
  uploadFile: (webContentsId: number, files: string[], selector?: string) => Promise<{ ok: boolean; detail: string }>

  // === ffmpeg（画板本地编排：stitch 串接 + 尾帧抽取） ===
  /** ffmpeg 可执行文件绝对路径；不可用返回 null */
  ffmpegPath: () => Promise<string | null>
  /** 执行 ffmpeg（args 不含 exe）。返回 {rc, stderr}——rc=0 成功 */
  ffmpegRun: (args: string[], timeoutMs?: number) => Promise<{ rc: number; stderr: string }>

  // === Office COM（convert_document doc/ppt 旧格式本地转换） ===
  /** 调本机 Microsoft Office COM 转换 doc→docx / ppt→pptx。返回 {ok, base64?, error?} */
  officeConvert: (payload: { fileBase64: string; fileName: string; srcExt: string }) => Promise<{ ok: boolean; base64?: string; error?: string }>

  // === 结构化日志（toolTrace JSONL 落盘） ===
  /** 批量提交日志事件（appendLog 内部已脱敏） */
  logWrite: (events: Array<{ event_id: string; correlation_id: string | null; timestamp: string; level: 'debug' | 'info' | 'warn' | 'error'; type: string; data: unknown }>) => Promise<void>
  /** 设置日志级别过滤 */
  logSetLevel: (level: 'minimal' | 'standard' | 'verbose') => Promise<void>
  /** 查询日志（按日期/时间/工具/级别过滤） */
  logRead: (opts?: { date?: string; since?: string; tool?: string; level?: string; limit?: number }) => Promise<unknown>
  /** 列出可用日志日期 */
  logList: () => Promise<unknown>
  /** 导出日志为 JSONL（报障一键导出） */
  logExport: (opts?: { date?: string }) => Promise<unknown>

  // === Git 克隆（code_repo 模板"做同款"） ===
  /** 克隆白名单 git 仓库到目标目录（shallow clone）。
   * targetDir 必须是绝对路径且为空/不存在；失败自动清理半成品并返回 error+stderr。 */
  cloneGitRepo: (
    gitUrl: string,
    targetDir: string,
    options?: { branch?: string; depth?: number }
  ) => Promise<{ ok: boolean; error?: string; stderr?: string }>

  // === 文件系统监听（chokidar） ===
  /** 启动文件系统监听（项目打开时调用） */
  startWatch: (rootPath: string) => Promise<boolean>
  /** 停止文件系统监听（项目关闭/退出时调用） */
  stopWatch: () => Promise<boolean>
  /** 订阅文件系统变更事件（返回取消订阅函数） */
  onFsChange: (callback: () => void) => () => void

  // === PTY: AI 命令执行 ===
  /** AI 命令执行：临时 PTY 会话，执行完返回带 ANSI 的原始输出。
   * stillRunning=true 表示保活命令（安装/构建/dev server）超时后进程仍在运行，未被 kill。 */
  runCommandPty: (command: string, cwd: string, options?: { cols?: number; rows?: number; timeout?: number }) => Promise<{ rawOutput: string; exitCode: number; processId: number; timedOut: boolean; stalled: boolean; stillRunning?: boolean; interactive?: boolean }>
  /** 终止 AI 命令 PTY（含保活命令） */
  killCommandPty: (pid: number) => Promise<boolean>
  /** 接管仍在运行的 AI 命令 PTY：返回已积累输出缓冲，终端从头回放 + 实时流 + 可交互 */
  adoptCommandPty: (pid: number) => Promise<{ ok: boolean; buffer: string; command: string; totalLen: number; exited: boolean }>
  /** 向接管中的 AI 命令 PTY 写入（终端交互） */
  writeAiPty: (pid: number, data: string) => Promise<boolean>
  /** 调整接管中的 AI 命令 PTY 尺寸 */
  resizeAiPty: (pid: number, cols: number, rows: number) => Promise<boolean>

  // === PTY: 用户终端持久会话 ===
  /** 创建持久 PTY 会话（sandbox=true：AI 发起，过滤敏感环境变量；默认用户终端完整继承） */
  ptyCreate: (sessionId: string, cwd: string, options?: { cols?: number; rows?: number; sandbox?: boolean }) => Promise<{ pid: number; cwd: string }>
  /** 写入数据（键盘输入） */
  ptyWrite: (sessionId: string, data: string) => Promise<boolean>
  /** 调整大小 */
  ptyResize: (sessionId: string, cols: number, rows: number) => Promise<boolean>
  /** 销毁会话 */
  ptyKill: (sessionId: string) => Promise<boolean>
  /** 销毁会话并清理（关闭≠杀进程语义之外的真清理） */
  ptyDispose: (sessionId: string) => Promise<boolean>
  /** 重开回放：返回 scrollback 与存活状态（画板终端节点「关闭≠杀进程」） */
  ptyReplay: (sessionId: string) => Promise<{ scrollback: string; alive: boolean; exitCode: number | null; cwd: string; pid: number } | null>
  /** 会话注册表镜像（侧栏会话区数据源） */
  ptyList: () => Promise<Array<{ sessionId: string; pid: number; alive: boolean; exitCode: number | null; cwd: string }>>

  // === PTY 事件订阅 ===
  /** PTY 输出数据（AI 命令 + 用户终端共用） */
  onPtyData: (callback: (data: { pid: number; chunk: string; source: 'ai' | 'user'; sessionId?: string; totalLen?: number }) => void) => () => void
  /** PTY 退出事件（用户终端） */
  onPtyExit: (callback: (data: { pid: number; exitCode: number; sessionId?: string }) => void) => () => void
  /** AI 命令 PTY 启动事件（run_command 执行即推送：前端据此自动开画板终端节点） */
  onPtyAiStarted: (callback: (data: { pid: number; command: string }) => void) => () => void

  // === webview 新窗口拦截（target="_blank" 链接在当前 webview 打开） ===
  /** 主进程 deny 掉 webview 开窗请求后推送：webContentsId 用于匹配发起的 webview 元素 */
  onWebviewNewWindow: (callback: (data: { webContentsId: number; url: string }) => void) => () => void
  /** webview 开发者控制台开关（第四十八轮）：true=本次打开 / false=本次关闭或目标不存在 */
  webviewToggleDevtools: (webContentsId: number) => Promise<boolean>

  // === 窗口控制 ===
  minimize: () => Promise<void>
  maximize: () => Promise<void>
  close: () => Promise<void>
  isMaximized: () => Promise<boolean>

  // === SafeStorage：加密敏感数据（token 等） ===
  /** 加密字符串，返回 base64；safeStorage 不可用时返回 null */
  safeStorageEncrypt: (plaintext: string) => Promise<string | null>
  /** 解密 base64 字符串；safeStorage 不可用或解密失败返回 null */
  safeStorageDecrypt: (ciphertext: string) => Promise<string | null>

  // === 应用状态持久化（P6：项目恢复） ===
  /** 读取持久化应用状态（lastProject / recentProjects） */
  getAppState: () => Promise<{ lastProject: string | null; recentProjects: string[] }>
  /** 记录/清除上次打开的项目路径（null = 关闭项目，recent 列表保留） */
  setLastProject: (projectPath: string | null) => Promise<{ lastProject: string | null; recentProjects: string[] }>

  // === Git Worktree 隔离（P3B：并行任务文件安全） ===
  /** 创建/复用隔离 worktree（返回 worktree 绝对路径与分支名） */
  worktreeCreate: (projectRoot: string, taskId: string) => Promise<{ ok: boolean; worktreePath: string | null; branch: string | null; error: string | null }>
  /** 查询 worktree 相对主分支的变更清单（合流预览） */
  worktreeDiff: (projectRoot: string, taskId: string) => Promise<{ ok: boolean; stat: string; files: string[]; error: string | null }>
  /** 合流：worktree 变更合入主工作区（冲突时 abort 并返回 conflict 标记） */
  worktreeMerge: (projectRoot: string, taskId: string) => Promise<{ ok: boolean; commit: string | null; error: string | null; conflict: boolean }>
  /** 清理 worktree + 分支 */
  worktreeRemove: (projectRoot: string, taskId: string) => Promise<{ ok: boolean; error: string | null }>

  // === 应用内自动更新（P5③：electron-updater 桥） ===
  /** 主动检查更新（未配置更新源返回 ok:false） */
  updaterCheck: () => Promise<{ ok: boolean; version?: string | null; detail?: string }>
  /** 下载更新（进度走 onUpdaterEvent 广播） */
  updaterDownload: () => Promise<{ ok: boolean; detail?: string }>
  /** 下载完成后重启并安装 */
  updaterInstall: (opts?: { isSilent?: boolean; isForceRunAfter?: boolean }) => Promise<{ ok: boolean; detail?: string }>
  /** 订阅更新状态事件（checking/available/downloading/downloaded/error） */
  onUpdaterEvent: (callback: (ev: {
    status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
    percent?: number
    version?: string
    message?: string
  }) => void) => () => void
}

// 通过 contextBridge 暴露统一的安全 API 给渲染进程
contextBridge.exposeInMainWorld('desktopAPI', {
  // 环境信息
  platform: process.platform,
  // 应用版本号（package.json version 注入，更新检查用）
  appVersion: __APP_VERSION__,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  // 文件系统操作
  openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  readTree: (rootPath: string) => ipcRenderer.invoke('fs:readTree', rootPath),
  readFile: async (rootPath: string, relPath: string) => {
    const res = await ipcRenderer.invoke('fs:readFile', rootPath, relPath)
    if (!res.ok) throw new Error(res.error)
    return res.content
  },
  readFileBase64: async (rootPath: string, relPath: string) => {
    const res = await ipcRenderer.invoke('fs:readFileBase64', rootPath, relPath)
    if (!res.ok) throw new Error(res.error)
    return { base64: res.base64, mime: res.mime, size: res.size }
  },
  writeFile: (rootPath: string, relPath: string, content: string) =>
    ipcRenderer.invoke('fs:writeFile', rootPath, relPath, content),
  writeFileBase64: (rootPath: string, relPath: string, base64: string) =>
    ipcRenderer.invoke('fs:writeFileBase64', rootPath, relPath, base64),
  createFile: (rootPath: string, relPath: string, content?: string) =>
    ipcRenderer.invoke('fs:createFile', rootPath, relPath, content ?? ''),
  deleteFile: (rootPath: string, relPath: string) =>
    ipcRenderer.invoke('fs:deleteFile', rootPath, relPath),
  createDir: (rootPath: string, relPath: string) =>
    ipcRenderer.invoke('fs:createDir', rootPath, relPath),
  deleteDir: (rootPath: string, relPath: string) =>
    ipcRenderer.invoke('fs:deleteDir', rootPath, relPath),
  rename: (rootPath: string, oldPath: string, newPath: string) =>
    ipcRenderer.invoke('fs:rename', rootPath, oldPath, newPath),
  exists: (rootPath: string, relPath: string) =>
    ipcRenderer.invoke('fs:exists', rootPath, relPath),
  openInSystemApp: (rootPath: string, relPath: string): Promise<{ ok: boolean; mode: 'opened' | 'revealed' | 'failed'; message: string }> =>
    ipcRenderer.invoke('fs:openInSystemApp', rootPath, relPath),
  ensureWorkDir: (): Promise<string> =>
    ipcRenderer.invoke('fs:ensureWorkDir'),

  // Git 克隆（code_repo 模板"做同款"）：主进程做白名单域校验 + shallow clone
  cloneGitRepo: (
    gitUrl: string,
    targetDir: string,
    options?: { branch?: string; depth?: number }
  ): Promise<{ ok: boolean; error?: string; stderr?: string }> =>
    ipcRenderer.invoke('git:clone', gitUrl, targetDir, options),

  // 剪贴板图片（P0-1：粘贴原生截图时 clipboardData.files 为空，走主进程读取）
  /** 读取剪贴板图片，返回 dataUrl（PNG）；剪贴板无图片返回 null */
  clipboardReadImage: (): Promise<string | null> =>
    ipcRenderer.invoke('clipboard:readImage'),
  /** 写纯文本到系统剪贴板（第六十轮：AI 粘贴输入路径——写剪贴板后 webview.paste()） */
  clipboardWriteText: (text: string): Promise<void> =>
    ipcRenderer.invoke('clipboard:writeText', text),
  /** 文件上传（第六十一轮：CDP DOM.setFileInputFiles，为 input[type=file] 设置本地文件） */
  uploadFile: (webContentsId: number, files: string[], selector?: string): Promise<{ ok: boolean; detail: string }> =>
    ipcRenderer.invoke('webview:uploadFile', webContentsId, files, selector),

  // === ffmpeg（画板本地编排：stitch 串接 + 尾帧抽取） ===
  /** ffmpeg 可执行文件绝对路径；不可用返回 null */
  ffmpegPath: (): Promise<string | null> =>
    ipcRenderer.invoke('ffmpeg:path'),
  /** 执行 ffmpeg（args 不含 exe；spawn 数组形式无 shell 注入面）。返回 {rc, stderr} */
  ffmpegRun: (args: string[], timeoutMs?: number): Promise<{ rc: number; stderr: string }> =>
    ipcRenderer.invoke('ffmpeg:run', args, timeoutMs),

  // === Office COM（convert_document doc/ppt 旧格式本地转换） ===
  officeConvert: (payload: { fileBase64: string; fileName: string; srcExt: string }): Promise<{ ok: boolean; base64?: string; error?: string }> =>
    ipcRenderer.invoke('office:convert', payload),

  // 文件系统监听
  startWatch: (rootPath: string) =>
    ipcRenderer.invoke('fs:startWatch', rootPath),
  stopWatch: () =>
    ipcRenderer.invoke('fs:stopWatch'),
  onFsChange: (callback) => {
    const handler = () => callback()
    ipcRenderer.on('fs:change', handler)
    return () => { ipcRenderer.removeListener('fs:change', handler) }
  },

  // PTY: AI 命令执行
  runCommandPty: (command: string, cwd: string, options?: { cols?: number; rows?: number; timeout?: number }) =>
    ipcRenderer.invoke('shell:runCommandPty', command, cwd, options),
  killCommandPty: (pid: number) =>
    ipcRenderer.invoke('pty:killAi', pid),
  adoptCommandPty: (pid: number) =>
    ipcRenderer.invoke('shell:adoptCommandPty', pid),
  writeAiPty: (pid: number, data: string) =>
    ipcRenderer.invoke('shell:writeAiPty', pid, data),
  resizeAiPty: (pid: number, cols: number, rows: number) =>
    ipcRenderer.invoke('shell:resizeAiPty', pid, cols, rows),

  // PTY: 用户终端持久会话
  ptyCreate: (sessionId: string, cwd: string, options?: { cols?: number; rows?: number; sandbox?: boolean }) =>
    ipcRenderer.invoke('pty:create', sessionId, cwd, options),
  ptyWrite: (sessionId: string, data: string) =>
    ipcRenderer.invoke('pty:write', sessionId, data),
  ptyResize: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.invoke('pty:resize', sessionId, cols, rows),
  ptyKill: (sessionId: string) =>
    ipcRenderer.invoke('pty:kill', sessionId),
  ptyDispose: (sessionId: string) =>
    ipcRenderer.invoke('pty:dispose', sessionId),
  ptyReplay: (sessionId: string) =>
    ipcRenderer.invoke('pty:replay', sessionId),
  ptyList: () =>
    ipcRenderer.invoke('pty:list'),

  // PTY 事件订阅
  onPtyData: (callback) => {
    const handler = (_e: unknown, data: { pid: number; chunk: string; source: 'ai' | 'user'; sessionId?: string; totalLen?: number }) => callback(data)
    ipcRenderer.on('pty:data', handler)
    return () => { ipcRenderer.removeListener('pty:data', handler) }
  },
  onPtyAiStarted: (callback) => {
    const handler = (_e: unknown, data: { pid: number; command: string }) => callback(data)
    ipcRenderer.on('pty:aiStarted', handler)
    return () => { ipcRenderer.removeListener('pty:aiStarted', handler) }
  },
  onPtyExit: (callback) => {
    const handler = (_e: unknown, data: { pid: number; exitCode: number; sessionId?: string }) => callback(data)
    ipcRenderer.on('pty:exit', handler)
    return () => { ipcRenderer.removeListener('pty:exit', handler) }
  },

  // webview 新窗口拦截：target="_blank" 链接由主进程 deny 后回传，渲染层在当前 webview 导航
  onWebviewNewWindow: (callback) => {
    const handler = (_e: unknown, data: { webContentsId: number; url: string }) => callback(data)
    ipcRenderer.on('zy:webview-new-window', handler)
    return () => { ipcRenderer.removeListener('zy:webview-new-window', handler) }
  },

  // webview 开发者控制台开关（第四十八轮）：主进程按 webContentsId 定位目标 dock 右侧
  webviewToggleDevtools: (webContentsId: number) => ipcRenderer.invoke('webview:toggleDevtools', webContentsId),

  // 结构化日志 JSONL 落盘（第六十四轮）：toolTrace 双写 console + IPC→主进程 append-only 文件
  // 批量提交减少 IPC 次数；appendLog 内部已脱敏，渲染进程无需预处理
  logWrite: (events: Array<{ event_id: string; correlation_id: string | null; timestamp: string; level: 'debug' | 'info' | 'warn' | 'error'; type: string; data: unknown }>) =>
    ipcRenderer.invoke('log:write', events),
  logSetLevel: (level: 'minimal' | 'standard' | 'verbose') => ipcRenderer.invoke('log:setLevel', level),
  logRead: (opts?: { date?: string; since?: string; tool?: string; level?: string; limit?: number }) =>
    ipcRenderer.invoke('log:read', opts),
  logList: () => ipcRenderer.invoke('log:list'),
  // 导出日志（P2-2）：弹保存对话框合并写 JSONL；报障时一键导出
  logExport: (opts?: { date?: string }) => ipcRenderer.invoke('log:export', opts),

  // 窗口控制
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  // SafeStorage
  safeStorageEncrypt: (plaintext: string) => ipcRenderer.invoke('safeStorage:encrypt', plaintext),
  safeStorageDecrypt: (ciphertext: string) => ipcRenderer.invoke('safeStorage:decrypt', ciphertext),

  // 应用状态持久化（P6：项目恢复）
  getAppState: (): Promise<{ lastProject: string | null; recentProjects: string[] }> =>
    ipcRenderer.invoke('app:getState'),
  setLastProject: (projectPath: string | null): Promise<{ lastProject: string | null; recentProjects: string[] }> =>
    ipcRenderer.invoke('app:setLastProject', projectPath),

  // Git Worktree 隔离（P3B：并行任务文件安全）
  worktreeCreate: (projectRoot: string, taskId: string) =>
    ipcRenderer.invoke('git:worktreeCreate', projectRoot, taskId),
  worktreeDiff: (projectRoot: string, taskId: string) =>
    ipcRenderer.invoke('git:worktreeDiff', projectRoot, taskId),
  worktreeMerge: (projectRoot: string, taskId: string) =>
    ipcRenderer.invoke('git:worktreeMerge', projectRoot, taskId),
  worktreeRemove: (projectRoot: string, taskId: string) =>
    ipcRenderer.invoke('git:worktreeRemove', projectRoot, taskId),

  // 应用内自动更新（P5③：electron-updater 桥）
  updaterCheck: () => ipcRenderer.invoke('updater:check'),
  updaterDownload: () => ipcRenderer.invoke('updater:download'),
  updaterInstall: (opts?: { isSilent?: boolean; isForceRunAfter?: boolean }) =>
    ipcRenderer.invoke('updater:install', opts),
  onUpdaterEvent: (callback) => {
    const handler = (_e: unknown, ev: unknown) => callback(ev as Parameters<typeof callback>[0])
    ipcRenderer.on('zy:updater', handler)
    return () => { ipcRenderer.removeListener('zy:updater', handler) }
  },
} satisfies DesktopFSAPI)
