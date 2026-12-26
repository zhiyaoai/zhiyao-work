import { app, BrowserWindow, shell, ipcMain, session } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// IPC 按域拆分至 electron/ipc/*（P1-9 机械拆分，通道名与签名零变更）
import { registerFsIpc, disposeFileWatcher } from './ipc/fs'
import { registerPtyIpc, cleanupOrphanPtys, disposeAllPtySessions } from './ipc/pty'
import { registerLogIpc } from './ipc/log'
import { registerShellIpc } from './ipc/shell'
import { registerFfmpegIpc, registerZyfileScheme, setupZyfileHandler } from './ipc/ffmpeg'
import { registerOfficeIpc } from './ipc/office'
import { registerStateIpc } from './ipc/state'
import { registerUpdaterIpc } from './ipc/updater'
import { registerMcpIpc } from './ipc/mcp'
import { registerLlmIpc } from './ipc/llm'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 开发环境：Vite 开发服务器地址
const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

// 开发环境：将 Electron 用户数据目录放在用户主目录下（~/.zhiyaow-dev-data），
// 而非项目根目录内的 .electron-data。原因：Vite 的 chokidar 会递归扫描项目
// 根目录，对 Electron 运行时锁定的文件（Cookies / Local Storage / leveldb）
// 调用 fs.watch 会触发 EBUSY 崩溃（EBUSY 不在 chokidar ignorePermissionErrors
// 的 EACCES/EPERM 处理范围内）。移出项目根目录后 chokidar 永远不会扫描到
// 这些文件，从根本上消除 EBUSY。不用 AppData 以避免历史上遇到的权限问题。
const isDev = !!VITE_DEV_SERVER_URL || !app.isPackaged
if (isDev) {
  const localDataPath = path.join(app.getPath('home'), '.zhiyaow-dev-data')
  app.setPath('userData', localDataPath)
  app.setPath('cache', path.join(localDataPath, 'cache'))
}

// zyfile:// 协议（本地画板成片/尾帧展示）：registerSchemesAsPrivileged 必须在 app ready 前调用
registerZyfileScheme()

let mainWindow: BrowserWindow | null = null
const getMainWindow = () => mainWindow

// ============ IPC 注册（实现见 electron/ipc/） ============
// fs:* 15 个 + pty/shell:* 12 个 + log:* 5 个 + dialog/git/clipboard/safeStorage/webview 8 个 + ffmpeg 2 个
registerFsIpc(getMainWindow)
registerPtyIpc()
registerLogIpc()
registerShellIpc(getMainWindow)
registerFfmpegIpc()
registerOfficeIpc()
// P6 修复：应用状态持久化（lastProject / recentProjects）
registerStateIpc()
// P5③（gap-roadmap）：应用内自动更新（electron-updater；未配置更新源时 no-op）
registerUpdaterIpc(getMainWindow)
// MCP 本地直连（2026-10-30 架构改造：连接/调用从云端后端移到本地，支持 SSE/Streamable/stdio）
registerMcpIpc()
// LLM 主进程直连（2026-11-02 P1：自定义模型 BYOK 直连，后端收敛为鉴权+计费+历史收集）
registerLlmIpc(getMainWindow)

// ============ webview 新窗口拦截（新标签页链接在当前 webview 打开） ============

// 拦截链路：webview 元素须设 allowpopups（开窗请求进入决策流程的门票——无此属性时
// target="_blank" 被 Chromium guest 层静默丢弃，下面的 handler 根本不触发；首版曾误判
// "handler 先于 allowpopups"导致画板节点不跳转返工）→ handler 全量 deny + IPC 把目标
// URL 发回宿主页面 → React 层按 webContentsId 匹配发起 webview 后在当前页导航
// （对标 VS Code 内置浏览器行为）。窗口永远不会真正弹出，allowpopups 只是门票。
// handler 在 app 级注册，任何 guest webContents 创建即挂上，早于一切页面脚本。
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview') return
  contents.setWindowOpenHandler(({ url }) => {
    // 仅放行 http/https 转发当前页导航；其他协议（mailto:/file:/自定义协议）直接丢弃
    if (/^https?:/i.test(url)) {
      // 可观测性：没看到这行日志 = 运行中的主进程是旧构建（dev:hot 需完全重启才加载新主进程）
      console.log('[zy-webview-popup] 拦截开窗 → 当前页导航:', url)
      // 开窗动作发生时 guest 必已 attach 到 webview，宿主必有值
      contents.hostWebContents?.send('zy:webview-new-window', { webContentsId: contents.id, url })
    }
    return { action: 'deny' }
  })
})
console.log('[zy-webview-popup] 新窗口拦截器已注册（主进程为最新构建）')

// ============ 窗口创建 ============

// P6 修复：窗口状态持久化（userData/window-state.json）。对标 VS Code 的
// window state 恢复——重启后窗口位置/大小/最大化状态与上次一致，不再
// 每次都回到 1400×900 默认值。损坏 JSON 静默丢弃回退默认，不阻塞启动。
function windowStateFilePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json')
}

interface WindowState {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
}

function loadWindowState(): WindowState | null {
  try {
    // 同步读：createWindow 在 app ready 回调中执行，此处一次性小文件读取
    // 的阻塞可忽略（<1ms 量级），无需 async 化拖慢首窗创建
    const raw = require('node:fs').readFileSync(windowStateFilePath(), 'utf-8') as string
    const s = JSON.parse(raw) as Partial<WindowState>
    if (
      typeof s.x !== 'number' || typeof s.y !== 'number' ||
      typeof s.width !== 'number' || typeof s.height !== 'number'
    ) return null
    // 尺寸合法性钳制：小于最小尺寸（或异常负值/0）的脏数据直接丢弃
    if (s.width < 900 || s.height < 600) return null
    return { x: s.x, y: s.y, width: s.width, height: s.height, maximized: !!s.maximized }
  } catch {
    return null
  }
}

let windowStateSaveTimer: NodeJS.Timeout | null = null
function saveWindowState(win: BrowserWindow): void {
  // 防抖保存：resize/move 期间每 500ms 最多写一次盘；before-quit 时立即 flush
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
  windowStateSaveTimer = setTimeout(() => {
    windowStateSaveTimer = null
    try {
      const bounds = win.getNormalBounds() // 最大化时返回还原尺寸，避免存成满屏
      const state: WindowState = { ...bounds, maximized: win.isMaximized() }
      const fs = require('node:fs') as typeof import('node:fs')
      const file = windowStateFilePath()
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(state))
      fs.renameSync(`${file}.tmp`, file)
    } catch {
      // 保存失败不影响窗口使用（下次启动回退默认尺寸）
    }
  }, 500)
}

function createWindow() {
  const savedState = loadWindowState()
  mainWindow = new BrowserWindow({
    width: savedState?.width ?? 1400,
    height: savedState?.height ?? 900,
    x: savedState?.x,
    y: savedState?.y,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Zhiyao Work',
    titleBarStyle: 'hidden',
    icon: path.join(__dirname, '..', 'build', 'logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // 保持默认 webSecurity: true，跨域请求通过下方 onBeforeSendHeaders /
      // onHeadersReceived 重写 Origin/Referer 与注入 CORS 头解决，不靠关闭同源策略
      contextIsolation: true,
      nodeIntegration: false,
      // 禁用 Node 集成于 Worker，避免 Service Worker 越权
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: false, // preload 需要用 ipcRenderer，sandbox 须为 false
      // 启用 <webview> 标签：用于浏览器预览面板（嵌入 dev server / HTML 产物）
      webviewTag: true,
    },
  })

  // P6：恢复最大化状态（必须在 show 之前，避免先显示小窗再跳满屏的闪烁）
  if (savedState?.maximized) mainWindow.maximize()

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    // 开发环境自动打开 DevTools
    if (isDev) {
      mainWindow?.webContents.openDevTools({ mode: 'right' })
    }
  })

  // P6：窗口移动/缩放/最大化状态变化时防抖持久化
  mainWindow.on('resize', () => saveWindowState(mainWindow!))
  mainWindow.on('move', () => saveWindowState(mainWindow!))
  mainWindow.on('maximize', () => saveWindowState(mainWindow!))
  mainWindow.on('unmaximize', () => saveWindowState(mainWindow!))

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  // 拖文件导航兜底（2026-09）：把文件从资源管理器拖进窗口、但 drop 落在未被
  // preventDefault 的区域（文件树外的画布/面板等）时，Chromium 默认行为是
  // 整窗导航到 file:///<文件路径> → 应用白屏。主进程拒绝一切非 dev-server
  // 的导航，渲染层各自的 drop handler 已自行处理上传/移动
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (VITE_DEV_SERVER_URL && url.startsWith(VITE_DEV_SERVER_URL)) return
    e.preventDefault()
    console.log('[zy-drag-guard] 已拦截窗口导航:', url)
  })

  if (VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }
}

app.whenReady().then(() => {
  // zyfile:// 协议处理器（app ready 后才能挂载）
  setupZyfileHandler()
  // 清洗 webview 会话 UA：去除 Electron/应用名字样（保留真实 Chromium 版本号与引擎
  // 一致）。知乎/小红书等平台对登录验证码接口做客户端指纹校验，UA 带 Electron 字样
  // 直接判非官方客户端 → "10001 请求参数异常，请升级客户端后重试"。setUserAgent 是
  // "创建时快照"（对已创建 webview 无效），必须在任何 webview 创建前执行——此处即
  // app ready 最早点，早于窗口加载与节点挂载。persist:zy-web 为画板节点+浏览器面板共用。
  const rawUA = session.fromPartition('persist:zy-web').getUserAgent()
  const cleanUA = rawUA.replace(/\s*Electron\/[\d.]+/g, '').replace(/\s*zhiyaow\/[\d.]+/g, '')
  session.fromPartition('persist:zy-web').setUserAgent(cleanUA)
  console.log('[zy-webview-ua] webview 会话 UA 已清洗:', cleanUA)
  // 启动时清理上次残留的 PTY 孤儿进程（窗口崩溃/强杀时不触发 before-quit）
  cleanupOrphanPtys()
  // 拦截所有 HTTPS/HTTP 请求，将 Origin 和 Referer 设置为目标域名
  // 这样 API 提供商的 CSRF 校验会认为请求来自同源，不会返回 403
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://*/*', 'http://*/*'] },
    (details, callback) => {
      try {
        const url = new URL(details.url)
        // 将 Origin 和 Referer 设置为目标 API 的域名，模拟同源请求
        details.requestHeaders['Origin'] = url.origin
        details.requestHeaders['Referer'] = url.origin + '/'
      } catch {
        // URL 解析失败时忽略
      }
      callback({ requestHeaders: details.requestHeaders })
    },
  )

  // 在响应头中添加通配 CORS，确保前端 fetch 不被阻止
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders ?? {}
    headers['access-control-allow-origin'] = ['*']
    headers['access-control-allow-headers'] = ['*']
    headers['access-control-allow-methods'] = ['GET, POST, PUT, DELETE, OPTIONS']
    // CSP：限制 script/style/img/connect 来源，缓解 XSS 与数据外泄
    // - connect-src 允许 https:/wss:（流式 SSE）+ http: 与本地 dev server
    //   （本地工具常连内网 http 中转池/自建网关，如 http://192.168.x.x:8001）
    // - img-src / media-src 放行 http:：上游网关返回的生成图片/视频 URL 常为
    //   http://内网IP（非 https），此前被 CSP 静默拦截导致「浏览器能开、画板不渲染」
    // - style-src 'unsafe-inline'：Tailwind 注入运行时样式
    // - script-src：dev 模式保留 'unsafe-inline'（Vite HMR 需要内联脚本注入）；
    //   prod 模式移除 'unsafe-inline'，仅允许 'self'，收紧 XSS 攻击面。
    const scriptSrc = isDev ? "'self' 'unsafe-inline'" : "'self'"
    headers['Content-Security-Policy'] = [
      "default-src 'self'; " +
      `script-src ${scriptSrc}; ` +
      // style-src 放行 Google Fonts CSS：AI 生成的 html 预览（UiView sandbox iframe）
      // 普遍引用 fonts.googleapis.com；此前被拦导致预览页字体回退系统默认
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "img-src 'self' data: blob: http: https: zyfile:; " +
      "media-src 'self' data: blob: http: https: zyfile:; " +
      "connect-src 'self' http: https: ws: wss:; " +
      "font-src 'self' data: https://fonts.gstatic.com; " +
      "worker-src 'self' blob:; " +
      "frame-ancestors 'none'; " +
      "base-uri 'self'; " +
      "form-action 'self' https:"
    ]
    callback({ responseHeaders: headers })
  })

  // dev:hot 模式且 dev server 为 HTTPS（VITE_DEV_HTTPS=true 时）：信任本地 Vite dev server
  // 的自签证书，否则 Chromium 会因 https://localhost:5173 的自签证书拦截页面加载。
  // ⚠️ 仅放行 localhost/127.0.0.1，其他来源仍按默认校验。
  // 2026-09-10 加 https 守卫：HTTP dev server 完全不需要证书豁免；
  // 且实测 setCertificateVerifyProc 安装在 defaultSession 后，共享该 session 的
  // <webview>（无 partition）加载外网 https 会全部 TLS 握手失败（ERR_FAILED）——
  // AI 浏览器节点因此不可用。webview 已加 partition="persist:zy-web" 隔离，
  // 此守卫作为第二道防线（HTTP 模式连豁免都不装）。
  if (VITE_DEV_SERVER_URL && VITE_DEV_SERVER_URL.startsWith('https://')) {
    // 1. setCertificateVerifyProc：在证书验证阶段直接信任本地自签证书。
    //    比 certificate-error 事件更底层（验证阶段介入而非失败后忽略），
    //    可消除 ssl_client_socket_impl 底层 handshake failed 日志，
    //    并确保 Vite HMR 的 wss:// WebSocket 连接正常建立（否则会反复握手失败重连）。
    session.defaultSession.setCertificateVerifyProc((request, callback) => {
      const { hostname } = request
      if (hostname === 'localhost' || hostname === '127.0.0.1') {
        callback(0) // 0 = 信任，跳过默认校验
      } else {
        callback(-2) // -2 = 使用 Chromium 默认校验（公网 HTTPS 证书不受影响）
      }
    })
    // 2. certificate-error 事件作为兜底：setCertificateVerifyProc 已覆盖大多数场景，
    //    但个别子资源/Worker 连接可能仍走事件路径，此处再次放行 localhost。
    app.on('certificate-error', (event, _webContents, url, _error, _certificate, callback) => {
      if (url.startsWith('https://localhost') || url.startsWith('https://127.0.0.1')) {
        event.preventDefault()
        callback(true)
      } else {
        callback(false)
      }
    })
  }

  createWindow()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

/** 应用退出前终止所有 PTY 会话 */
app.on('before-quit', () => {
  // P6：flush 防抖中的窗口状态（退出前立即写盘，不等 500ms 防抖到期）
  if (windowStateSaveTimer && mainWindow) {
    clearTimeout(windowStateSaveTimer)
    windowStateSaveTimer = null
    try {
      const bounds = mainWindow.getNormalBounds()
      const state: WindowState = { ...bounds, maximized: mainWindow.isMaximized() }
      const fs = require('node:fs') as typeof import('node:fs')
      const file = windowStateFilePath()
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(state))
      fs.renameSync(`${file}.tmp`, file)
    } catch { /* 退出路径不阻塞 */ }
  }
  // 清理 AI 临时 PTY 会话 + 用户终端持久 PTY 会话 + 清空 pid 文件（见 ipc/pty.ts）
  disposeAllPtySessions()
  // 清理文件系统监听器（见 ipc/fs.ts）
  disposeFileWatcher()
})

// ============ 窗口控制 ============
ipcMain.handle('window:minimize', () => mainWindow?.minimize())

ipcMain.handle('window:maximize', () => {
  if (!mainWindow) return
  if (mainWindow.isMaximized()) mainWindow.unmaximize()
  else mainWindow.maximize()
})
ipcMain.handle('window:close', () => mainWindow?.close())
ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized() ?? false)
