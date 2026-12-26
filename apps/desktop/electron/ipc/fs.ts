/**
 * 文件系统域 IPC(P1-9 自 main.ts 机械拆分,零逻辑变更):
 * - fs:* 通道 15 个(读树/读写文件/建删目录/重命名/exists/系统应用打开/监听)
 * - 目录树构建(buildTree + MAX_DEPTH/MAX_CHILDREN 限流)
 * - chokidar 文件监听(startWatch/stopWatch)
 */
import { ipcMain, shell, type BrowserWindow } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'

// chokidar 通过 createRequire 加载，避免 ESM/CJS 互操作问题
const require = createRequire(import.meta.url)
const chokidar = require('chokidar') as typeof import('chokidar')

// 主窗口引用获取器（registerFsIpc 注入；fs:change 变更通知的推送目标）
let getMainWindow: () => BrowserWindow | null = () => null

// ============ 目录树构建 ============

/** 忽略的目录（仅过滤构建产物和缓存，保留 node_modules 和 .git） */
const IGNORE_DIRS = new Set([
  'dist', 'build', '.next', '.nuxt',
  'target', '.cache', '__pycache__', '.venv', 'venv',
  // 2026-11-04 产物清理回收站（方案 §6.2）：ProjectTree「清理未引用产物」把孤儿
  // 文件移入 design/.trash/——目录树不展示（回收站应低调；需要找回走资源管理器），
  // watcher 同步静音（防清理批移动触发树刷新噪音）
  '.trash',
])
/** 最大递归深度。
 *  P2 修复（2026-10）：20→6。旧深度对 monorepo/深层 src 结构是串行 readdir
 *  风暴的主要来源（每层 await 递归）；6 层覆盖常规工程结构（src/components/
 *  sub/feature/ 模块级），更深的目录在树 UI 中按需展开意义有限。
 *  行为兜底：超过深度返回空 children 的目录节点（非错误），树仍可显示该目录。 */
const MAX_DEPTH = 6
/** node_modules 内最大递归深度（避免读取过多文件）。
 *  P2 修复：3→1——仅列出顶层包名（@scope 聚合包再进一层），包内部结构
 *  无浏览价值；深度 1 下来自 npm/pnpm 安装的上千包也只 readdir 两次。 */
const NODE_MODULES_MAX_DEPTH = 1
/** 每个目录最大子项数量 */
const MAX_CHILDREN = 1000

/** 递归构建文件树 */
interface TreeNode {
  name: string
  path: string
  kind: 'file' | 'dir'
  children?: TreeNode[]
  size?: number
}

async function buildTree(dirPath: string, basePath: string, depth: number = 0): Promise<TreeNode> {
  const name = path.basename(dirPath) || dirPath
  const nodePath = basePath || '.'
  const node: TreeNode = { name, path: nodePath, kind: 'dir', children: [] }

  // 深度限制
  if (depth >= MAX_DEPTH) return node

  // node_modules 内部限制深度（避免读取深层嵌套依赖）
  const nmIdx = basePath.indexOf('node_modules/')
  if (nmIdx !== -1) {
    const innerDepth = basePath.slice(nmIdx + 'node_modules/'.length).split('/').length
    if (innerDepth >= NODE_MODULES_MAX_DEPTH) return node
  }

  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true })
  } catch {
    return node
  }

  // 先按 MAX_CHILDREN 限制收集待处理条目（目录与文件分组），统一在后续批量处理
  let count = 0
  const dirEntries: { name: string; childPath: string; fullPath: string }[] = []
  const fileEntries: { name: string; childPath: string; fullPath: string }[] = []
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry.name)) continue
    if (count >= MAX_CHILDREN) {
      node.children!.push({ name: `... 还有 ${entries.length - count} 项未显示`, path: '', kind: 'file' })
      break
    }
    count++
    const childPath = basePath ? `${basePath}/${entry.name}` : entry.name
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      dirEntries.push({ name: entry.name, childPath, fullPath })
    } else {
      fileEntries.push({ name: entry.name, childPath, fullPath })
    }
  }

  // 文件 stat 批量化：每批 50 个并发 stat，避免逐个 await 的串行 syscall 开销
  // （文件树 UI 仅展示 size，单批过大可能瞬时占用过多内存，故分批）
  const STAT_BATCH_SIZE = 50
  for (let i = 0; i < fileEntries.length; i += STAT_BATCH_SIZE) {
    const batch = fileEntries.slice(i, i + STAT_BATCH_SIZE)
    const sizes = await Promise.all(
      batch.map(async (f) => {
        try {
          return (await fsp.stat(f.fullPath)).size
        } catch {
          return undefined
        }
      }),
    )
    for (let j = 0; j < batch.length; j++) {
      node.children!.push({
        name: batch[j].name,
        path: batch[j].childPath,
        kind: 'file',
        size: sizes[j],
      })
    }
  }

  // 目录递归构建（P2 修复：串行→并发。旧 for-await 逐目录递归，大项目首层
  // 目录多时总耗时=各子树之和；并发后总耗时≈最慢子树。递归内部分批不变，
  // 同层目录天然数量有限（通常 <50），一次性并发不会打爆 fs 线程池）
  const children = await Promise.all(
    dirEntries.map((d) => buildTree(d.fullPath, d.childPath, depth + 1)),
  )
  node.children!.push(...children)

  // 排序：目录在前，然后按名称
  node.children!.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  return node
}

/** 检查是否为 git 仓库 */
async function isGitRepo(dirPath: string): Promise<boolean> {
  try {
    await fsp.access(path.join(dirPath, '.git'))
    return true
  } catch {
    return false
  }
}

// ============ 路径穿越校验 ============

/**
 * 路径穿越校验：把相对路径解析为绝对路径并确认其位于项目根目录内。
 *
 * - 使用 path.resolve 而非 path.join：path.resolve 会展开 ../..，
 *   path.join 只是字符串拼接，无法识别逃逸。
 * - 校验最终路径必须以 `rootPath + path.sep` 开头，或等于 rootPath 本身。
 * - 失败时返回 null，调用方需根据 null 返回 E_PATHS_FORMAT 错误。
 *
 * 符号链接（symlink）逃逸防护：
 *   path.resolve 只做字符串层面的 ../.. 展开，无法识别符号链接。
 *   攻击场景：项目内放置一个指向项目外的符号链接（如 `project/evil -> /etc`），
 *   诱导 AI 调用 fs:deleteDir('evil')，若不解析符号链接，fsp.rm 会跟随链接
 *   递归删除 `/etc` 内容，造成灾难性越界删除/写入。
 *   因此在字符串前缀校验通过后，再用 fsp.realpath 解析真实物理路径并二次校验前缀；
 *   若真实路径逃出项目根，返回 null 并记日志。
 *
 * 这是 SYSTEM_PROMPT 中"路径超出当前项目根目录范围时工具会返回错误"的
 * 主进程级实现，不依赖前端校验（前端可被绕过）。
 */
async function resolveProjectPath(rootPath: string, relPath: string): Promise<string | null> {
  if (!rootPath || !relPath) return null
  const resolved = path.resolve(rootPath, relPath)
  const rootWithSep = rootPath.endsWith(path.sep) ? rootPath : rootPath + path.sep
  // 前缀校验：Windows 路径大小写不敏感，其他平台大小写敏感
  const isWithinRoot = (target: string): boolean => {
    if (process.platform === 'win32') {
      const t = target.toLowerCase()
      return t === rootPath.toLowerCase() || t.startsWith(rootWithSep.toLowerCase())
    }
    return target === rootPath || target.startsWith(rootWithSep)
  }
  // 1. 字符串层面前缀校验（防 ../.. 逃逸）
  if (!isWithinRoot(resolved)) return null
  // 2. 符号链接解析：解析真实物理路径后再次校验前缀（防 symlink 逃逸）
  try {
    const real = await fsp.realpath(resolved)
    if (!isWithinRoot(real)) {
      console.error(`[security] 符号链接逃逸: ${relPath} -> ${real}`)
      return null
    }
    return resolved
  } catch {
    // realpath 失败：常见于目标尚不存在（新建文件/目录）。
    // 逐级向上找到已存在的祖先，解析其 realpath 再校验前缀；
    // 祖先在项目内 + resolved 已通过字符串前缀校验，即可放行。
    let probe = resolved
    while (true) {
      const parent = path.dirname(probe)
      if (parent === probe) {
        // 到达文件系统根仍无法解析，保守拒绝并记日志
        console.error(`[security] 路径无法解析符号链接: ${relPath}`)
        return null
      }
      try {
        const realParent = await fsp.realpath(parent)
        if (!isWithinRoot(realParent)) {
          console.error(`[security] 父目录符号链接逃逸: ${relPath} -> ${realParent}`)
          return null
        }
        return resolved
      } catch {
        // parent 也不存在，继续向上
        probe = parent
      }
    }
  }
}

// ============ 文件系统监听（chokidar） ============

/** 当前文件系统监听器 */
let fileWatcher: import('chokidar').FSWatcher | null = null
/** 防抖定时器：合并短时间内的多次变更事件为一次刷新通知 */
let fsChangeTimer: NodeJS.Timeout | null = null
/** 防抖间隔（ms）：npm install / git clone 会触发大量事件，需合并 */
const FS_CHANGE_DEBOUNCE = 300

/** 通知渲染进程文件系统已变更（防抖） */
function notifyFsChange(): void {
  if (fsChangeTimer) clearTimeout(fsChangeTimer)
  fsChangeTimer = setTimeout(() => {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('fs:change', {})
    }
    fsChangeTimer = null
  }, FS_CHANGE_DEBOUNCE)
}

/** watcher 忽略的目录名（与 buildTree 的 IGNORE_DIRS + .git/node_modules 对齐） */
const WATCH_IGNORE_SET = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt',
  '.cache', '__pycache__', '.venv', 'venv', 'target', '.electron-data',
])

/** watcher 的函数式忽略判定：仅目录段级别匹配（不误伤 dist.js 等同名前缀文件） */
function watchIgnored(p: string): boolean {
  const segs = p.split(/[\\/]+/)
  const dirs = segs.slice(0, -1)
  const name = segs[segs.length - 1]
  if (dirs.some((d) => WATCH_IGNORE_SET.has(d))) return true
  return WATCH_IGNORE_SET.has(name)
}

// ============ IPC 注册 ============

/** 注册文件系统域 IPC（fs:* 15 个通道） */
export function registerFsIpc(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin

  /** 读取目录树 */
  ipcMain.handle('fs:readTree', async (_event, rootPath: string) => {
    const tree = await buildTree(rootPath, '')
    const isGit = await isGitRepo(rootPath)
    return { tree, isGit }
  })

  /** 读取文件内容 */
  ipcMain.handle('fs:readFile', async (_event, rootPath: string, relPath: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) return { ok: false, error: 'E_PATHS_FORMAT: 路径超出项目根目录' }
    try {
      const content = await fsp.readFile(fullPath, 'utf-8')
      return { ok: true, content }
    } catch {
      // 常见情况（Python/Java/C++ 等非 Node 项目）：package.json 不存在是正常的
      // 返回错误对象而非抛出异常，避免 Electron 打印堆栈
      return { ok: false, error: `文件不存在: ${relPath}` }
    }
  })

  /** 读取图片文件为 base64（供 AI 视觉分析） */
  ipcMain.handle('fs:readFileBase64', async (_event, rootPath: string, relPath: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) return { ok: false, error: 'E_PATHS_FORMAT: 路径超出项目根目录' }
    try {
      const buffer = await fsp.readFile(fullPath)
      const base64 = buffer.toString('base64')
      const ext = path.extname(fullPath).toLowerCase().slice(1)
      const mime = ext === 'svg' ? 'image/svg+xml' :
        ext === 'jpg' ? 'image/jpeg' :
        ext === 'jpeg' ? 'image/jpeg' :
        ext === 'gif' ? 'image/gif' :
        ext === 'webp' ? 'image/webp' :
        ext === 'bmp' ? 'image/bmp' :
        ext === 'ico' ? 'image/x-icon' :
        ext === 'png' ? 'image/png' :
        'application/octet-stream'
      return { ok: true, base64, mime, size: buffer.length }
    } catch {
      return { ok: false, error: `文件不存在: ${relPath}` }
    }
  })

  /** P1 修复（2026-11-11）：.ps1/.bat/.cmd 写 UTF-8 BOM——PowerShell 5.1 对无 BOM
   * 文件按 ANSI（中文系统 GBK）解码，中文注释/字符串乱码甚至吞行尾换行致变量静默
   * 变 null；cmd.exe 同理只认 BOM 标记的 UTF-8。其余扩展名维持无 BOM（跨平台工具
   * 惯例：JSON/YAML/源码带 BOM 反而破坏 shebang 与哈希） */
  function needsWindowsBom(relPath: string): boolean {
    return /\.(ps1|bat|cmd)$/i.test(relPath)
  }

  /** 写入文件（自动创建父目录） */
  ipcMain.handle('fs:writeFile', async (_event, rootPath: string, relPath: string, content: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    await fsp.mkdir(path.dirname(fullPath), { recursive: true })
    await fsp.writeFile(fullPath, needsWindowsBom(relPath) ? '\ufeff' + content : content, 'utf-8')
  })

  /** 写入二进制文件（base64 编码，用于 Excel/Word 等办公文档编辑保存） */
  ipcMain.handle('fs:writeFileBase64', async (_event, rootPath: string, relPath: string, base64: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    await fsp.mkdir(path.dirname(fullPath), { recursive: true })
    await fsp.writeFile(fullPath, Buffer.from(base64, 'base64'))
  })

  /** 创建文件（.ps1/.bat/.cmd 写 BOM，同 fs:writeFile） */
  ipcMain.handle('fs:createFile', async (_event, rootPath: string, relPath: string, content = '') => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    await fsp.mkdir(path.dirname(fullPath), { recursive: true })
    await fsp.writeFile(fullPath, needsWindowsBom(relPath) ? '\ufeff' + content : content, 'utf-8')
  })

  /** 删除文件 */
  ipcMain.handle('fs:deleteFile', async (_event, rootPath: string, relPath: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    // 符号链接防护：拒绝删除符号链接本身。
    // symlink 攻击场景：项目内符号链接指向项目外文件，unlink 虽只删链接，
    // 但 resolveProjectPath 的 realpath 校验+lstat 双重防御确保不误操作越界目标。
    // ENOENT 幂等：文件不存在视为删除成功（AI 重试/批量并发场景下重复删除同一文件
    // 不应报错——lstat 对不存在路径必抛，曾致 IPC "Error invoking remote method" 且
    // 模型无从理解，转而走更危险的旁路）
    let stat: Awaited<ReturnType<typeof fsp.lstat>>
    try {
      stat = await fsp.lstat(fullPath)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    if (stat.isSymbolicLink()) {
      throw new Error('E_SYMLINK: 拒绝删除符号链接（防 symlink 逃逸攻击）')
    }
    await fsp.unlink(fullPath).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
    })
  })

  /** 创建目录 */
  ipcMain.handle('fs:createDir', async (_event, rootPath: string, relPath: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    await fsp.mkdir(fullPath, { recursive: true })
  })

  /** 确保默认工作目录存在并返回其绝对路径
   *  P3-15（2026-10）：按天粒度复用——同一天多次启动共用同一目录（原每次启动
   *  新建秒级时间戳子目录，一天开关多次就堆积一串仅差秒级的空壳/半空目录）；
   *  并后台清理 7 天前的旧目录，残留文件生命周期从"永久堆积"变为"≤7 天"。
   *  Work/Code 模式共享同一默认工作目录（渲染进程模块级缓存 _fallbackCwd 保证一致性）。
   *  主进程计算 os.homedir()（渲染进程无法直接获取），递归创建后返回路径 */
  ipcMain.handle('fs:ensureWorkDir', async (): Promise<string> => {
    const os = await import('node:os')
    const baseDir = path.join(os.homedir(), '.zhiyaow-workspace')
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const today = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    const workDir = path.join(baseDir, today)
    await fsp.mkdir(workDir, { recursive: true })
    // 后台清理 7 天前的旧目录（不阻塞返回；失败静默，下次启动再试）
    void (async () => {
      try {
        const cutoff = new Date(now.getTime() - 7 * 24 * 3600 * 1000)
        const cutoffStr = `${cutoff.getFullYear()}${pad(cutoff.getMonth() + 1)}${pad(cutoff.getDate())}`
        const entries = await fsp.readdir(baseDir, { withFileTypes: true })
        for (const e of entries) {
          // 兼容两种命名：新格式 yyyyMMdd / 旧格式 yyyyMMdd-HHmmss（日期取前 8 位）
          const m = /^(\d{8})(?:-\d{6})?$/.exec(e.name)
          if (!m || !e.isDirectory() || m[1] >= cutoffStr) continue
          await fsp.rm(path.join(baseDir, e.name), { recursive: true, force: true })
        }
      } catch { /* 清理失败不影响本次会话 */ }
    })()
    return workDir
  })

  /** 删除目录（递归） */
  ipcMain.handle('fs:deleteDir', async (_event, rootPath: string, relPath: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    // 符号链接防护：拒绝删除符号链接本身。
    // symlink 攻击场景：项目内符号链接指向项目外目录，fsp.rm({recursive:true})
    // 可能跟随链接递归删除目标目录内容，造成越界删除；故用 lstat 拦截符号链接。
    // 路径不存在时 lstat 抛 ENOENT，交由 fsp.rm({force:true}) 保持原"静默成功"语义。
    try {
      if ((await fsp.lstat(fullPath)).isSymbolicLink()) {
        throw new Error('E_SYMLINK: 拒绝删除符号链接（防 symlink 逃逸攻击）')
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes('E_SYMLINK')) throw e
      // ENOENT 等其他错误：路径可能不存在，交由 fsp.rm({force:true}) 处理
    }
    await fsp.rm(fullPath, { recursive: true, force: true })
  })

  /** 重命名/移动 */
  ipcMain.handle('fs:rename', async (_event, rootPath: string, oldPath: string, newPath: string) => {
    const fullOld = await resolveProjectPath(rootPath, oldPath)
    const fullNew = await resolveProjectPath(rootPath, newPath)
    if (!fullOld || !fullNew) throw new Error('E_PATHS_FORMAT: 路径超出项目根目录')
    await fsp.mkdir(path.dirname(fullNew), { recursive: true })
    await fsp.rename(fullOld, fullNew)
  })

  /** 检查文件/目录是否存在 */
  ipcMain.handle('fs:exists', async (_event, rootPath: string, relPath: string) => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) return false
    try {
      await fsp.access(fullPath)
      return true
    } catch {
      return false
    }
  })

  /** 用系统关联应用打开文件（pptx→PowerPoint/WPS、xlsx→Excel 等）。
   *  无关联程序时退化为资源管理器定位（选中高亮） */
  ipcMain.handle('fs:openInSystemApp', async (_event, rootPath: string, relPath: string): Promise<{ ok: boolean; mode: 'opened' | 'revealed' | 'failed'; message: string }> => {
    const fullPath = await resolveProjectPath(rootPath, relPath)
    if (!fullPath) return { ok: false, mode: 'failed', message: '路径超出项目根目录' }
    try {
      const err = await shell.openPath(fullPath)
      if (!err) return { ok: true, mode: 'opened', message: '已用系统应用打开' }
      // showItemInFolder 返回 void（fire-and-forget），无失败信号——调用即视为已定位
      shell.showItemInFolder(fullPath)
      return { ok: true, mode: 'revealed', message: '未找到关联应用，已在资源管理器中定位' }
    } catch (e) {
      return { ok: false, mode: 'failed', message: (e as Error).message }
    }
  })

  /** 启动文件系统监听 */
  ipcMain.handle('fs:startWatch', async (_event, rootPath: string): Promise<boolean> => {
    // 停止旧监听
    if (fileWatcher) {
      try { await fileWatcher.close() } catch { /* ignore */ }
      fileWatcher = null
    }
    if (fsChangeTimer) {
      clearTimeout(fsChangeTimer)
      fsChangeTimer = null
    }

    if (!rootPath) return false

    try {
      fileWatcher = chokidar.watch(rootPath, {
        // 忽略目录内部变化（与 buildTree 的 IGNORE_DIRS 保持一致，避免噪音和性能问题）
        // 注：忽略 node_modules/.git 内部，但项目根目录下的文件增删仍可监听
        // P2 修复：改函数式 ignored（watchIgnored）——旧数组式仅做子串匹配，
        // 误伤根目录下名为 dist.js/build.ts 的文件；函数式只在路径段级别匹配
        ignored: watchIgnored,
        ignoreInitial: true,
        persistent: true,
        // P2 修复：20→5。文件树 UI（buildTree）本身只呈现 5 层左右的常规结构，
        // 深层嵌套（node_modules 内部已 ignore，剩余是罕见深层目录）变化对 UI
        // 无意义，却让 inotify/watch 句柄随深度指数增长（大项目卡顿成分）
        depth: 5,
        // 不跟随符号链接：避免循环符号链接导致监听爆炸（如 npm link 创建的相互引用）
        // 项目内对符号链接文件的修改由其真实路径监听覆盖
        followSymlinks: false,
        // 等待写入完成，避免文件写入过程中触发多次事件
        awaitWriteFinish: {
          stabilityThreshold: 200,
          pollInterval: 100,
        },
      })

      fileWatcher
        .on('add', notifyFsChange)
        .on('unlink', notifyFsChange)
        .on('addDir', notifyFsChange)
        .on('unlinkDir', notifyFsChange)
        .on('change', notifyFsChange)

      return true
    } catch (e) {
      console.error('启动文件监听失败:', e)
      return false
    }
  })

  /** 停止文件系统监听 */
  ipcMain.handle('fs:stopWatch', async (): Promise<boolean> => {
    if (fsChangeTimer) {
      clearTimeout(fsChangeTimer)
      fsChangeTimer = null
    }
    if (fileWatcher) {
      try { await fileWatcher.close() } catch { /* ignore */ }
      fileWatcher = null
    }
    return true
  })
}

/** 应用退出前清理文件系统监听器（main.ts before-quit 调用；与 fs:stopWatch 同步语义，不等待 close） */
export function disposeFileWatcher(): void {
  if (fsChangeTimer) {
    clearTimeout(fsChangeTimer)
    fsChangeTimer = null
  }
  if (fileWatcher) {
    try { fileWatcher.close() } catch { /* ignore */ }
    fileWatcher = null
  }
}
