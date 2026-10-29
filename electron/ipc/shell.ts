/**
 * 杂项域 IPC(P1-9 自 main.ts 机械拆分,零逻辑变更),共 8 个通道:
 * - git:clone(域名白名单 + shallow clone)
 * - dialog:openDirectory / clipboard:readImage / clipboard:writeText
 * - safeStorage:encrypt / safeStorage:decrypt
 * - webview:toggleDevtools / webview:uploadFile(CDP 注入上传)
 */
import { ipcMain, dialog, clipboard, safeStorage, webContents, type BrowserWindow } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { spawn } from 'node:child_process'

// 主窗口引用获取器（registerShellIpc 注入；dialog:openDirectory 的父窗口）
let getMainWindow: () => BrowserWindow | null = () => null

// ============ Git 克隆（code_repo 模板"做同款"） ============

/** git 仓库域白名单（防御纵深：即使后端被注入恶意模板，客户端也只克隆知名托管站） */
const GIT_HOST_WHITELIST = new Set([
  'github.com', 'www.github.com',
  'gitee.com', 'www.gitee.com',
  'gitlab.com', 'www.gitlab.com',
  'codeup.aliyun.com',
  'bitbucket.org', 'www.bitbucket.org',
])

/** 校验 git URL：必须 https 协议 + 白名单域（拒绝 file:// / ssh:// / 内网地址） */
function isWhitelistedGitUrl(gitUrl: string): boolean {
  try {
    const u = new URL(gitUrl)
    if (u.protocol !== 'https:') return false
    return GIT_HOST_WHITELIST.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

// ============ IPC 注册 ============

/** 注册杂项域 IPC（dialog 1 + git 1 + clipboard 2 + safeStorage 2 + webview 2，共 8 个通道） */
export function registerShellIpc(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin

  /** 打开目录选择对话框 */
  ipcMain.handle('dialog:openDirectory', async () => {
    const result = await dialog.showOpenDialog(getMainWindow()!, {
      properties: ['openDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  /**
   * webview 开发者控制台开关（第四十八轮）
   * 背景：<webview devtools> 布尔属性自 Electron 5 起已从文档移除（右面板曾出现的
   * 控制台即其残留，升级后静默失效）；现由渲染进程按 webContentsId 显式请求主进程
   * 开关 devtools。dock 右侧（mode: 'right'）与用户记忆的"右侧控制台"一致。
   * 返回 true=本次打开 / false=本次关闭（或目标不存在）
   */
  ipcMain.handle('webview:toggleDevtools', (_event, webContentsId: number) => {
    const wc = webContents.fromId(webContentsId)
    if (!wc || wc.isDestroyed()) return false
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools()
      return false
    }
    wc.openDevTools({ mode: 'right' })
    return true
  })

  /**
   * webview 文件上传（第六十一轮）
   * 通过 Chrome DevTools Protocol (CDP) 的 DOM.setFileInputFiles 为指定
   * <input type=file> 设置本地文件——这是浏览器唯一接受的"真实文件上传"方式
   * （JS 无法设置 input.files 为本地路径，合成事件也到不了文件选择器）。
   * 流程：debugger.attach → Runtime.evaluate 定位元素 → DOM.describeNode 拿
   * nodeId → DOM.setFileInputFiles 设置文件 → 触发 change 事件由页面自行消费。
   * 参数：webContentsId, files(绝对路径数组), selector(可选，缺省取第一个 file input)
   * 返回 { ok, detail }
   */
  ipcMain.handle(
    'webview:uploadFile',
    async (_event, webContentsId: number, files: string[], selector?: string) => {
      const wc = webContents.fromId(webContentsId)
      if (!wc || wc.isDestroyed()) return { ok: false, detail: '目标 webview 不存在或已销毁' }
      // 路径安全：全部必须是绝对路径且文件存在
      for (const f of files) {
        if (!path.isAbsolute(f)) return { ok: false, detail: `文件路径必须为绝对路径: ${f}` }
        if (!fs.existsSync(f)) return { ok: false, detail: `文件不存在: ${f}` }
      }
      const sel = selector && typeof selector === 'string' ? selector : 'input[type="file"]'
      let attachedHere = false
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach('1.3')
          attachedHere = true
        }
        // 1. Runtime.evaluate 定位目标 input（返回 objectId 供 describeNode 使用）
        const evalRes = await wc.debugger.sendCommand('Runtime.evaluate', {
          expression: `document.querySelector(${JSON.stringify(sel)})`,
          returnByValue: false,
        })
        const objectId = evalRes?.result?.objectId
        if (!objectId) return { ok: false, detail: `未找到文件输入元素（选择器: ${sel}）` }
        // 2. DOM.describeNode 从 objectId 拿到 CDP nodeId
        const descRes = await wc.debugger.sendCommand('DOM.describeNode', { objectId })
        const nodeId = descRes?.node?.nodeId
        if (nodeId == null) return { ok: false, detail: '无法解析文件输入元素节点' }
        // 3. 设置文件（触发页面 change 事件）
        await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files })
        return { ok: true, detail: `已为文件输入元素设置 ${files.length} 个文件` }
      } catch (e) {
        return { ok: false, detail: `上传失败: ${(e as Error).message}` }
      } finally {
        // 仅 detach 本次附加的 debugger，不影响已有的 devtools 会话
        if (attachedHere && wc.debugger.isAttached()) {
          try { wc.debugger.detach() } catch { /* ignore */ }
        }
      }
    },
  )

  /** 读取剪贴板图片（P0-1 修复粘贴图片）
   *  Electron 渲染进程粘贴原生截图（Win+Shift+S / QQ / 微信截图）时
   *  clipboardData.files 为空（不像 Chrome 会包装成 File），导致前端拿不到图片。
   *  主进程 clipboard.readImage() 是最可靠的兜底：原生位图/图片文件均可读。
   *  返回 dataUrl（PNG）或 null（剪贴板无图片）。 */
  ipcMain.handle('clipboard:readImage', (): string | null => {
    const img = clipboard.readImage()
    if (img.isEmpty()) return null
    return img.toDataURL()
  })

  /** 写入纯文本到系统剪贴板（第六十轮：AI 粘贴输入路径——browser_type 富文本走
   *  剪贴板 + webview.paste() 真实粘贴事件流，与人类手动粘贴同一路径） */
  ipcMain.handle('clipboard:writeText', (_event, text: string) => {
    clipboard.writeText(String(text ?? ''))
  })

  /**
   * 克隆白名单 git 仓库到目标目录（code_repo 模板"做同款"）
   * - 白名单域校验 + shallow clone（--depth 1，速度与体积最优）
   * - targetDir 必须是绝对路径；若已存在必须为空（git clone 自身约束）
   * - 失败时自动清理半成品目录；超时 10 分钟（大仓库慢网络兜底）
   * - 返回 { ok, error?, stderr? }：stderr 仅失败时带出（截尾 2KB，用于提示）
   */
  ipcMain.handle('git:clone', async (
    _event,
    gitUrl: string,
    targetDir: string,
    options?: { branch?: string; depth?: number }
  ): Promise<{ ok: boolean; error?: string; stderr?: string }> => {
    if (!gitUrl || typeof gitUrl !== 'string') {
      return { ok: false, error: '缺少仓库地址' }
    }
    if (!isWhitelistedGitUrl(gitUrl)) {
      return { ok: false, error: `仓库地址不在白名单（仅支持 github/gitee/gitlab 等 https 仓库）: ${gitUrl}` }
    }
    if (!targetDir || !path.isAbsolute(targetDir)) {
      return { ok: false, error: '目标目录必须是绝对路径' }
    }
    // 目标目录若已存在必须为空（git clone 约束；不存在则 clone 自动创建）
    try {
      await fsp.access(targetDir)
      const entries = await fsp.readdir(targetDir)
      if (entries.length > 0) {
        return { ok: false, error: `目标目录非空，请选择空目录: ${targetDir}` }
      }
    } catch { /* 目录不存在，git clone 会自动创建 */ }

    const args = ['clone', '--progress']
    if (options?.branch) {
      args.push('--branch', options.branch)
    }
    const depth = options?.depth ?? 1
    if (depth > 0) {
      args.push('--depth', String(depth))
    }
    // '--' 分隔符：防止 gitUrl/targetDir 以 '-' 开头被 git 解析为选项
    args.push('--', gitUrl, targetDir)

    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn('git', args, {
          cwd: path.dirname(targetDir) || targetDir,
          env: process.env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (e) {
        resolve({ ok: false, error: `无法启动 git 进程: ${(e as Error).message}` })
        return
      }
      let stderr = ''
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString()
        if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024)
      })
      // 超时兜底：10 分钟（shallow clone 正常场景 <1 分钟，大仓库慢网络留余量）
      const CLONE_TIMEOUT = 10 * 60 * 1000
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
        fsp.rm(targetDir, { recursive: true, force: true }).catch(() => { /* ignore */ })
        resolve({ ok: false, error: '克隆超时（10 分钟）', stderr: stderr.slice(-2000) })
      }, CLONE_TIMEOUT)
      child.on('error', (e) => {
        clearTimeout(timer)
        // ENOENT：系统未安装 git 或不在 PATH
        resolve({ ok: false, error: `无法启动 git（可能未安装或不在 PATH）: ${e.message}` })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) {
          resolve({ ok: true })
        } else {
          // 失败时清理半成品目录（git 失败常留下部分文件）
          fsp.rm(targetDir, { recursive: true, force: true }).catch(() => { /* ignore */ })
          resolve({ ok: false, error: `git clone 失败（exit ${code ?? 'null'}）`, stderr: stderr.slice(-2000) })
        }
      })
    })
  })

  // ============ SafeStorage：加密敏感数据（token 等） ============
  // safeStorage 使用系统级密钥链（macOS Keychain / Windows DPAPI / Linux libsecret），
  // 渲染进程的 localStorage 中的 token 改为加密存储，避免 XSS 直接读取明文。
  // 不可用环境（部分 Linux 无 libsecret）返回 null，调用方降级到明文存储。
  ipcMain.handle('safeStorage:encrypt', async (_event, plaintext: string): Promise<string | null> => {
    if (!plaintext) return null
    if (!safeStorage.isEncryptionAvailable()) return null
    const buf = safeStorage.encryptString(plaintext)
    return buf.toString('base64')
  })

  ipcMain.handle('safeStorage:decrypt', async (_event, ciphertext: string): Promise<string | null> => {
    if (!ciphertext) return null
    if (!safeStorage.isEncryptionAvailable()) return null
    try {
      const buf = Buffer.from(ciphertext, 'base64')
      return safeStorage.decryptString(buf)
    } catch {
      return null
    }
  })
}
