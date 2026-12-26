/**
 * 应用内自动更新（P5③，gap-roadmap）
 *
 * electron-updater（generic provider 指向自有更新服务器）：
 * - 更新源：环境变量 ZHIYAOW_UPDATE_URL 或打包配置 build.publish（未配置时静默禁用，
 *   与现有「提示型更新弹窗」共存——弹窗跳下载页的旧路径保持可用）
 * - 事件转发：checking-for-update / update-available / update-not-available /
 *   download-progress / update-downloaded / error → 'zy:updater' 推送到渲染层
 * - 渲染层可主动触发：checkForUpdates / downloadUpdate / quitAndInstall（preload 暴露）
 * - 差量更新：electron-builder NSIS target 天然生成 .blockmap，
 *   electron-updater 自动按 block 差量下载（只拉变更块，非整包）
 *
 * 安全：发布通道只读 latest.yml + 安装包；Windows NSIS 需代码签名才静默安装，
 * 未签名时 quitAndInstall 会弹 UAC（用户确认），不做绕过。
 */

import { app, ipcMain, BrowserWindow } from 'electron'
// electron-updater 是纯 CJS 包：ESM 产物里必须走默认导入再解构，
// 否则运行时报 "Named export 'autoUpdater' not found"（esbuild external 直通）
import electronUpdater, { type UpdateInfo } from 'electron-updater'

const { autoUpdater } = electronUpdater

const UPDATE_URL = process.env.ZHIYAOW_UPDATE_URL || ''

export interface UpdaterStateEvent {
  status:
    | 'idle'
    | 'checking'
    | 'available'
    | 'not-available'
    | 'downloading'
    | 'downloaded'
    | 'error'
  /** status=downloading 时的进度（0-100） */
  percent?: number
  /** status=available/downloaded 时的版本号 */
  version?: string
  /** status=error 时的错误信息 */
  message?: string
}

let initialized = false

/** 广播 updater 状态到所有窗口（渲染层 useUpdaterStore 订阅） */
function broadcast(win: BrowserWindow | null, ev: UpdaterStateEvent): void {
  const windows = win ? [win] : BrowserWindow.getAllWindows()
  for (const w of windows) {
    try {
      w.webContents.send('zy:updater', ev)
    } catch { /* 窗口可能已销毁 */ }
  }
}

/** 注册自动更新（main.ts app ready 后调用一次）。未配置更新源时为 no-op */
export function registerUpdaterIpc(getMainWindow: () => BrowserWindow | null): void {
  // ---- 渲染层主动控制通道 ----
  ipcMain.handle('updater:check', async () => {
    if (!UPDATE_URL) return { ok: false, detail: '未配置更新源（ZHIYAOW_UPDATE_URL）' }
    try {
      const result = await autoUpdater.checkForUpdates()
      return { ok: true, version: result?.updateInfo?.version ?? null }
    } catch (e) {
      return { ok: false, detail: (e as Error).message }
    }
  })

  ipcMain.handle('updater:download', async () => {
    if (!UPDATE_URL) return { ok: false, detail: '未配置更新源' }
    try {
      await autoUpdater.downloadUpdate()
      return { ok: true }
    } catch (e) {
      return { ok: false, detail: (e as Error).message }
    }
  })

  ipcMain.handle('updater:install', async (_e, opts?: { isSilent?: boolean; isForceRunAfter?: boolean }) => {
    if (!UPDATE_URL) return { ok: false, detail: '未配置更新源' }
    try {
      autoUpdater.quitAndInstall(opts?.isSilent ?? false, opts?.isForceRunAfter ?? true)
      return { ok: true }
    } catch (e) {
      return { ok: false, detail: (e as Error).message }
    }
  })

  // ---- 事件桥（只在配置了更新源时启动轮询） ----
  if (!UPDATE_URL || initialized) return
  initialized = true

  autoUpdater.autoDownload = false // 渲染层确认后再下（不打扰用户带宽）
  autoUpdater.autoInstallOnAppQuit = true // 下载完成后退出时自动装
  autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_URL })

  autoUpdater.on('checking-for-update', () => {
    broadcast(getMainWindow(), { status: 'checking' })
  })
  autoUpdater.on('update-available', (info: UpdateInfo) => {
    broadcast(getMainWindow(), { status: 'available', version: info.version })
  })
  autoUpdater.on('update-not-available', () => {
    broadcast(getMainWindow(), { status: 'not-available', version: app.getVersion() })
  })
  autoUpdater.on('download-progress', (progress) => {
    broadcast(getMainWindow(), {
      status: 'downloading',
      percent: Math.round(progress.percent),
      version: autoUpdater.currentVersion.version,
    })
  })
  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    broadcast(getMainWindow(), { status: 'downloaded', version: info.version })
  })
  autoUpdater.on('error', (err) => {
    broadcast(getMainWindow(), { status: 'error', message: String(err).slice(0, 200) })
  })

  // 启动后 10s 静默首查 + 每 6h 复查（发现新版本只广播状态，不自动下载）
  setTimeout(() => {
    void autoUpdater.checkForUpdates().catch(() => { /* 静默 */ })
  }, 10_000)
  setInterval(() => {
    void autoUpdater.checkForUpdates().catch(() => { /* 静默 */ })
  }, 6 * 60 * 60 * 1000)
}
