import type { FileNode } from '@/types'

/**
 * 文件系统访问库
 * 优先使用 Electron 原生 fs（桌面环境），
 * 降级到 File System Access API（Chrome/Edge），
 * 再降级到 webkitdirectory 文件夹上传（只读）。
 */

/** Electron 桌面文件系统 API 类型 */
interface DesktopFSAPI {
  openDirectory: () => Promise<string | null>
  readTree: (rootPath: string) => Promise<{ tree: FileNode; isGit: boolean }>
  readFile: (rootPath: string, relPath: string) => Promise<string>
  readFileBase64: (rootPath: string, relPath: string) => Promise<{ base64: string; mime: string; size: number }>
  writeFile: (rootPath: string, relPath: string, content: string) => Promise<void>
  writeFileBase64: (rootPath: string, relPath: string, base64: string) => Promise<void>
  createFile: (rootPath: string, relPath: string, content?: string) => Promise<void>
  deleteFile: (rootPath: string, relPath: string) => Promise<void>
  createDir: (rootPath: string, relPath: string) => Promise<void>
  deleteDir: (rootPath: string, relPath: string) => Promise<void>
  rename: (rootPath: string, oldPath: string, newPath: string) => Promise<void>
  exists: (rootPath: string, relPath: string) => Promise<boolean>
  /** 用系统关联应用打开文件（pptx→PowerPoint 等；无关联程序时资源管理器定位） */
  openInSystemApp: (rootPath: string, relPath: string) => Promise<{ ok: boolean; mode: 'opened' | 'revealed' | 'failed'; message: string }>
  /** 确保 Work 模式默认工作目录存在（~/.zhiyaow-workspace/），返回绝对路径 */
  ensureWorkDir: () => Promise<string>
}

/** 获取 Electron 桌面 FS API（如果可用） */
function getDesktopFS(): DesktopFSAPI | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as { desktopAPI?: DesktopFSAPI }).desktopAPI ?? null
}

export interface ProjectHandle {
  name: string
  mode: 'electron' | 'fs-access' | 'upload'
  /** 项目根路径（Electron 模式下为绝对路径，其他模式为空） */
  rootPath?: string
  /** 读取相对路径文件内容 */
  readFile: (path: string) => Promise<string>
  /** 读取图片文件为 base64（用于 AI 视觉分析） */
  readFileBase64: (path: string) => Promise<{ base64: string; mime: string; size: number }>
  /** 写入相对路径文件 */
  writeFile: (path: string, content: string) => Promise<void>
  /** 写入二进制文件（base64 编码，用于办公文档编辑保存） */
  writeFileBase64: (path: string, base64: string) => Promise<void>
  /** 创建文件 */
  createFile: (path: string, content?: string) => Promise<void>
  deleteFile: (path: string) => Promise<void>
  /** 创建目录 */
  createDir: (path: string) => Promise<void>
  /** 删除目录 */
  deleteDir: (path: string) => Promise<void>
  /** 重命名/移动 */
  rename: (oldPath: string, newPath: string) => Promise<void>
  /** 刷新文件树（Electron 模式下从磁盘重新读取） */
  refresh: () => Promise<FileNode>
  /** 文件树根节点 */
  tree: FileNode
  /** 是否为 git 仓库 */
  isGit: boolean
}

/** 安全获取项目根路径字符串。
 * 仅当 rootPath 为非空 string 时返回，否则返回空串。
 * 防御 fs-access/upload 模式下 rootPath 误赋对象导致的 "[object Object]" 序列化。 */
export function safeRootPath(project: ProjectHandle | undefined | null): string {
  return project && typeof project.rootPath === 'string' && project.rootPath
    ? project.rootPath
    : ''
}

// 忽略的目录
const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt',
  'target', '.cache', '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.DS_Store',
])

function shouldIgnore(name: string): boolean {
  return IGNORE_DIRS.has(name)
}

function sortTree(node: FileNode): void {
  if (!node.children) return
  node.children.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  node.children.forEach(sortTree)
}

/** 是否在 Electron 桌面环境中 */
export function isElectron(): boolean {
  return getDesktopFS() !== null
}

/** 是否支持原生 File System Access API */
export function supportsFSAccess(): boolean {
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
}

// ============ Electron 原生模式 ============

/** 基于 Electron fs 构建 ProjectHandle（openProjectWithElectron 与默认工作目录共用） */
async function buildElectronProjectHandle(fs: DesktopFSAPI, rootPath: string): Promise<ProjectHandle> {
  const { tree, isGit } = await fs.readTree(rootPath)
  sortTree(tree)

  const name = tree.name || pathBasename(rootPath)

  return {
    name,
    mode: 'electron',
    rootPath,
    tree,
    isGit,
    readFile: (p) => fs.readFile(rootPath, p),
    readFileBase64: (p) => fs.readFileBase64(rootPath, p),
    writeFile: (p, c) => fs.writeFile(rootPath, p, c),
    writeFileBase64: (p, b64) => fs.writeFileBase64(rootPath, p, b64),
    createFile: (p, c) => fs.createFile(rootPath, p, c),
    deleteFile: (p) => fs.deleteFile(rootPath, p),
    createDir: (p) => fs.createDir(rootPath, p),
    deleteDir: (p) => fs.deleteDir(rootPath, p),
    rename: (old, newPath) => fs.rename(rootPath, old, newPath),
    refresh: async () => {
      const { tree: newTree } = await fs.readTree(rootPath)
      sortTree(newTree)
      return newTree
    },
  }
}

/** 通过 Electron 原生对话框打开项目 */
export async function openProjectWithElectron(): Promise<ProjectHandle | null> {
  const fs = getDesktopFS()
  if (!fs) return null

  const rootPath = await fs.openDirectory()
  if (!rootPath) return null

  return buildElectronProjectHandle(fs, rootPath)
}

/** 按已知绝对路径直接构建 ProjectHandle（不经对话框）。
 *  供 code_repo 模板"做同款"克隆完成后打开项目等场景使用。
 *  非 Electron 环境或路径不可读时返回 null。 */
export async function buildProjectHandleForPath(rootPath: string): Promise<ProjectHandle | null> {
  const fs = getDesktopFS()
  if (!fs || !rootPath) return null
  try {
    return await buildElectronProjectHandle(fs, rootPath)
  } catch {
    return null
  }
}

/** 打开 Work 模式默认工作目录（~/.zhiyaow-workspace/）作为项目句柄。
 *  无项目时 Explorer 文件树的兜底：与工具层 getEffectiveCwd 的 fallback 目录一致，
 *  挂载后文件树的展示/刷新/增删改查全部走现有 project 机制。 */
export async function openFallbackProject(): Promise<ProjectHandle | null> {
  const fs = getDesktopFS()
  if (!fs?.ensureWorkDir) return null
  try {
    const rootPath = await fs.ensureWorkDir()
    if (!rootPath) return null
    return await buildElectronProjectHandle(fs, rootPath)
  } catch {
    return null
  }
}

/** 获取路径的 basename（兼容 Windows 和 Unix） */
function pathBasename(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] ?? p
}

// ============ File System Access API 模式 ============

/** 通过 File System Access API 打开项目 */
export async function openProjectWithPicker(): Promise<ProjectHandle | null> {
  if (!supportsFSAccess()) return null
  let handle: FileSystemDirectoryHandle
  try {
    handle = await (window as unknown as {
      showDirectoryPicker: (opts: unknown) => Promise<FileSystemDirectoryHandle>
    }).showDirectoryPicker({ mode: 'readwrite' })
  } catch {
    return null
  }
  const tree = await buildFSTree(handle, handle.name, '')
  sortTree(tree)
  const isGit = await hasDir(handle, '.git')
  return {
    name: handle.name,
    mode: 'fs-access',
    tree,
    isGit,
    readFile: (p) => fsReadFile(handle, p),
    readFileBase64: async (p) => {
      const file = await fsReadFileHandle(handle, p)
      const buf = await file.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let binary = ''
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
      const b64 = btoa(binary)
      const ext = p.split('.').pop()?.toLowerCase() ?? ''
      const mime = ext === 'svg' ? 'image/svg+xml' :
        ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' :
        ext === 'gif' ? 'image/gif' :
        ext === 'webp' ? 'image/webp' :
        ext === 'bmp' ? 'image/bmp' :
        ext === 'png' ? 'image/png' : 'application/octet-stream'
      return { base64: b64, mime, size: buf.byteLength }
    },
    writeFile: (p, c) => fsWriteFile(handle, p, c),
    writeFileBase64: async (p, b64) => {
      const parts = p.split('/').filter(Boolean)
      let dir = handle
      for (let i = 0; i < parts.length - 1; i++) {
        dir = await dir.getDirectoryHandle(parts[i], { create: true })
      }
      const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true })
      const writable = await fh.createWritable()
      const binaryStr = atob(b64)
      const bytes = new Uint8Array(binaryStr.length)
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i)
      await writable.write(bytes)
      await writable.close()
    },
    createFile: async (p, c = '') => fsWriteFile(handle, p, c),
    deleteFile: (p) => fsDeleteFile(handle, p),
    createDir: (p) => fsCreateDir(handle, p),
    deleteDir: (p) => fsDeleteDir(handle, p),
    rename: (old, newPath) => fsRename(handle, old, newPath),
    refresh: async () => {
      const newTree = await buildFSTree(handle, handle.name, '')
      sortTree(newTree)
      return newTree
    },
  }
}

async function buildFSTree(
  dir: FileSystemDirectoryHandle,
  name: string,
  path: string,
  depth = 0,
): Promise<FileNode> {
  const node: FileNode = { name, path: path || '.', kind: 'dir', children: [] }
  // 深度限制：防止 node_modules 等超深嵌套目录耗尽调用栈或产生超大树
  if (depth >= 20) return node
  const iter = (dir as unknown as { values(): AsyncIterableIterator<FileSystemHandle> }).values()
  for await (const entry of iter) {
    if (shouldIgnore(entry.name)) continue
    const childPath = path ? `${path}/${entry.name}` : entry.name
    if (entry.kind === 'directory') {
      const child = await buildFSTree(entry as FileSystemDirectoryHandle, entry.name, childPath, depth + 1)
      node.children!.push(child)
    } else {
      let size: number | undefined
      try {
        const f = await (entry as FileSystemFileHandle).getFile()
        size = f.size
      } catch { /* ignore */ }
      node.children!.push({ name: entry.name, path: childPath, kind: 'file', size })
    }
  }
  return node
}

async function hasDir(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    const iter = (dir as unknown as { values(): AsyncIterableIterator<FileSystemHandle> }).values()
    for await (const entry of iter) {
      if (entry.name === name && entry.kind === 'directory') return true
    }
  } catch { /* ignore */ }
  return false
}

async function resolvePath(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<{ dir: FileSystemDirectoryHandle; name: string } | null> {
  const parts = path.split('/').filter(Boolean)
  if (parts.length === 0) return null
  let dir = root
  for (let i = 0; i < parts.length - 1; i++) {
    try {
      dir = await dir.getDirectoryHandle(parts[i])
    } catch {
      return null
    }
  }
  return { dir, name: parts[parts.length - 1] }
}

async function fsReadFile(root: FileSystemDirectoryHandle, path: string): Promise<string> {
  const resolved = await resolvePath(root, path)
  if (!resolved) throw new Error(`文件不存在: ${path}`)
  const fh = await resolved.dir.getFileHandle(resolved.name)
  const file = await fh.getFile()
  return file.text()
}

async function fsReadFileHandle(root: FileSystemDirectoryHandle, path: string): Promise<File> {
  const resolved = await resolvePath(root, path)
  if (!resolved) throw new Error(`文件不存在: ${path}`)
  const fh = await resolved.dir.getFileHandle(resolved.name)
  return fh.getFile()
}

async function fsWriteFile(
  root: FileSystemDirectoryHandle,
  path: string,
  content: string,
): Promise<void> {
  const parts = path.split('/').filter(Boolean)
  let dir = root
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: true })
  }
  const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true })
  const writable = await fh.createWritable()
  // P1 修复（2026-11-11）：.ps1/.bat/.cmd 写 UTF-8 BOM（PowerShell 5.1 无 BOM 按
  // GBK 解码致中文脚本静默损坏），与 Electron fs:writeFile 同规则——双写路径行为一致
  await writable.write(/\.(ps1|bat|cmd)$/i.test(path) ? '\ufeff' + content : content)
  await writable.close()
}

async function fsDeleteFile(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  const resolved = await resolvePath(root, path)
  // ENOENT 幂等：不存在视为删除成功（AI 重试/批量并发重复删同一文件，与 Electron 端 fs:deleteFile 同语义）
  if (!resolved) return
  await resolved.dir.removeEntry(resolved.name).catch((e: unknown) => {
    if ((e as { name?: string }).name !== 'NotFoundError') throw e
  })
}

async function fsCreateDir(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  const parts = path.split('/').filter(Boolean)
  let dir = root
  for (const p of parts) {
    dir = await dir.getDirectoryHandle(p, { create: true })
  }
}

async function fsDeleteDir(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  const resolved = await resolvePath(root, path)
  if (!resolved) throw new Error(`目录不存在: ${path}`)
  await resolved.dir.removeEntry(resolved.name, { recursive: true })
}

async function fsRename(root: FileSystemDirectoryHandle, oldPath: string, newPath: string): Promise<void> {
  // FSA API 不支持直接重命名，需要复制后删除
  // 读取旧文件内容
  const content = await fsReadFile(root, oldPath)
  // 写入新路径
  await fsWriteFile(root, newPath, content)
  // 删除旧文件
  await fsDeleteFile(root, oldPath)
}

// ============ 上传模式（只读降级） ============

/** 通过文件夹上传（降级方案，只读） */
export async function openProjectWithUpload(
  fileList: FileList,
): Promise<ProjectHandle> {
  const files = Array.from(fileList)
  const rootName = files[0]?.webkitRelativePath?.split('/')[0] ?? 'project'
  const tree: FileNode = { name: rootName, path: '.', kind: 'dir', children: [] }
  const fileMap = new Map<string, File>()
  let isGit = false

  for (const file of files) {
    const rel = file.webkitRelativePath
    if (!rel) continue
    const parts = rel.split('/').slice(1)
    if (parts.length === 0) continue
    if (parts.some((p) => shouldIgnore(p))) continue
    if (parts.includes('.git')) {
      isGit = true
      continue
    }
    let cur = tree
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      const curPath = parts.slice(0, i + 1).join('/')
      if (i === parts.length - 1) {
        cur.children!.push({ name: p, path: curPath, kind: 'file', size: file.size })
        fileMap.set(curPath, file)
      } else {
        let child = cur.children!.find((c) => c.name === p && c.kind === 'dir')
        if (!child) {
          child = { name: p, path: curPath, kind: 'dir', children: [] }
          cur.children!.push(child)
        }
        cur = child
      }
    }
  }
  sortTree(tree)

  const readOnlyError = async () => {
    throw new Error('上传模式为只读，请使用 Electron 桌面版或 Chrome/Edge 打开项目以启用编辑')
  }

  return {
    name: rootName,
    mode: 'upload',
    tree,
    isGit,
    readFile: async (p) => {
      const f = fileMap.get(p)
      if (!f) throw new Error(`文件不存在: ${p}`)
      return f.text()
    },
    readFileBase64: async (p) => {
      const f = fileMap.get(p)
      if (!f) throw new Error(`文件不存在: ${p}`)
      const buf = await f.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let binary = ''
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
      const b64 = btoa(binary)
      const ext = p.split('.').pop()?.toLowerCase() ?? ''
      const mime = ext === 'svg' ? 'image/svg+xml' :
        ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' :
        ext === 'gif' ? 'image/gif' :
        ext === 'webp' ? 'image/webp' :
        ext === 'bmp' ? 'image/bmp' :
        ext === 'png' ? 'image/png' : 'application/octet-stream'
      return { base64: b64, mime, size: buf.byteLength }
    },
    writeFile: readOnlyError,
    writeFileBase64: readOnlyError,
    createFile: readOnlyError,
    deleteFile: readOnlyError,
    createDir: readOnlyError,
    deleteDir: readOnlyError,
    rename: readOnlyError,
    refresh: async () => tree,
  }
}

// ============ 演示项目 ============

/** 生成演示项目（当用户未选择项目时使用） */
export function createDemoProject(): ProjectHandle {
  const files: Record<string, string> = {
    'README.md': `# 知钥AI演示项目\n\n这是一个内置的演示项目，用于体验知钥AI的核心功能。\n\n## 功能\n\n- AI 对话编程\n- 代码编辑器\n- 终端模拟\n- Git 版本控制\n`,
    'src/main.ts': `// 应用入口\nimport { createApp } from './app'\n\nconst app = createApp({\n  name: 'ZhiYaoAI',\n  version: '0.1.0',\n})\n\napp.start()\n`,
    'src/app.ts': `// 应用核心\nexport interface AppConfig {\n  name: string\n  version: string\n}\n\nexport function createApp(config: AppConfig) {\n  return {\n    config,\n    start() {\n      console.log(\`启动 \${config.name} v\${config.version}\`)\n    },\n  }\n}\n`,
    'src/utils/math.ts': `// 数学工具\nexport function add(a: number, b: number): number {\n  return a + b\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b\n}\n`,
    'package.json': `{\n  "name": "zhiyao-work-demo",\n  "version": "0.1.0",\n  "type": "module"\n}\n`,
  }
  const tree: FileNode = { name: 'zhiyao-work-demo', path: '.', kind: 'dir', children: [] }
  const dirs = new Map<string, FileNode>()
  dirs.set('.', tree)
  type DirNode = FileNode & { children: FileNode[] }
  for (const path of Object.keys(files).sort()) {
    const parts = path.split('/')
    let cur = tree as DirNode
    let curPath = ''
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      curPath = curPath ? `${curPath}/${p}` : p
      if (i === parts.length - 1) {
        cur.children.push({ name: p, path: curPath, kind: 'file', size: files[path].length })
      } else {
        let child = cur.children.find((c) => c.name === p && c.kind === 'dir')
        if (!child) {
          child = { name: p, path: curPath, kind: 'dir', children: [] }
          cur.children.push(child)
          dirs.set(curPath, child)
        }
        cur = child as DirNode
      }
    }
  }
  sortTree(tree)
  return {
    name: 'zhiyao-work-demo',
    mode: 'upload',
    tree,
    isGit: true,
    readFile: async (p) => files[p] ?? '',
    readFileBase64: async (p) => {
      const text = files[p] ?? ''
      // 内存模式无法返回真实 base64，把文本按 utf-8 编码
      const base64 = typeof btoa === 'function'
        ? btoa(unescape(encodeURIComponent(text)))
        : Buffer.from(text, 'utf-8').toString('base64')
      return { base64, mime: 'text/plain', size: text.length }
    },
    writeFile: async (p, c) => { files[p] = c },
    writeFileBase64: async (p, b64) => { files[p] = b64 },
    createFile: async (p, c = '') => { files[p] = c },
    deleteFile: async (p) => { delete files[p] },
    createDir: async () => { /* 内存模式无需创建目录 */ },
    deleteDir: async () => { /* 内存模式无需删除目录 */ },
    rename: async (old, newPath) => {
      files[newPath] = files[old] ?? ''
      delete files[old]
    },
    refresh: async () => tree,
  }
}

// ============ 统一入口 ============

/** 打开项目（自动选择最佳可用模式） */
export async function openProject(): Promise<ProjectHandle | null> {
  // 优先使用 Electron 原生 FS
  if (isElectron()) {
    const handle = await openProjectWithElectron()
    if (handle) return handle
  }
  // 降级到 FSA API
  if (supportsFSAccess()) {
    const handle = await openProjectWithPicker()
    if (handle) return handle
  }
  // 无法自动打开，需要用户手动上传
  return null
}

// ============ 工具函数 ============

/** 根据扩展名获取语言（用于 CodeMirror 和图标） */
export function getLanguage(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript',
    json: 'json', py: 'python', rs: 'rust', go: 'go', java: 'java',
    c: 'c', cpp: 'cpp', h: 'c', hpp: 'cpp', css: 'css', scss: 'css',
    html: 'html', xml: 'html', md: 'markdown', markdown: 'markdown',
    yml: 'yaml', yaml: 'yaml', sh: 'shell', bash: 'shell', zsh: 'shell',
    toml: 'toml', sql: 'sql', txt: 'text',
  }
  return map[ext] ?? 'text'
}

/** 文件图标标识（用于资源管理器） */
export function getFileIcon(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (['ts', 'tsx'].includes(ext)) return 'ts'
  if (['js', 'jsx', 'mjs'].includes(ext)) return 'js'
  if (ext === 'json') return 'json'
  if (ext === 'py') return 'py'
  if (ext === 'rs') return 'rs'
  if (['md', 'markdown'].includes(ext)) return 'md'
  if (['html', 'xml'].includes(ext)) return 'html'
  if (['css', 'scss'].includes(ext)) return 'css'
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext)) return 'img'
  // 第三阶段-11：.zyflow 工作流文件——青色工作流图标（区别于普通文件）
  if (ext === 'zyflow') return 'flow'
  if (name === 'package.json') return 'pkg'
  if (name.startsWith('.')) return 'dot'
  return 'file'
}
