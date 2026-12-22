/**
 * ffmpeg 域 IPC（2026-10 架构修复：画板执行下沉客户端）。
 *
 * 画板本地编排器（localExecutor）需要 ffmpeg 做：
 * - 成片串接（stitch：concat / xfade 叠化 + 黑帧质检）
 * - 尾帧抽取兜底（-sseof -0.1 抽最后一帧 PNG，尾帧链第三层保障）
 *
 * 另含 zyfile:// 自定义协议：本地 stitch 成片 / 尾帧图在渲染进程 <video>/<img>
 * 展示用（webSecurity: true 下 file:// 被拦）。安全收敛：仅允许读
 * <rootPath>/design/assets/ 下的媒体扩展名。
 *
 * ffmpeg 二进制解析顺序：
 * 1. extraResources 打包的 ffmpeg-static（生产环境）
 * 2. 开发依赖 ffmpeg-static（node_modules，dev 环境）
 * 3. 系统 PATH 的 ffmpeg（开发者本机自装）
 *
 * 注意：不 import ffmpeg-static 包——它 resolve 路径时 asar 内路径不可用，
 * 与后端 stitch.py 同策略：自行探测文件位置。
 */
import { ipcMain, protocol } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** ffmpeg 可执行文件路径缓存 */
let ffmpegPathCache: string | null = null
let ffmpegResolved = false

/** 探测 ffmpeg 可执行文件路径（打包 extraResources → node_modules → PATH） */
function resolveFfmpegPath(): string | null {
  if (ffmpegResolved) return ffmpegPathCache
  ffmpegResolved = true

  const candidates: string[] = []
  // 1. electron-builder extraResources：resources/ffmpeg/ffmpeg(.exe)
  const isPackaged = process.defaultApp === undefined && !process.env.VITE_DEV_SERVER_URL
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  if (isPackaged) {
    candidates.push(path.join(process.resourcesPath ?? '', 'ffmpeg', exeName))
  } else {
    // 2. dev：项目 node_modules/ffmpeg-static（npm 包自带静态二进制）
    // dev 时 __dirname = electron/dist/...，向根回溯找 node_modules
    let dir = __dirname
    for (let i = 0; i < 5; i++) {
      candidates.push(path.join(dir, 'node_modules', 'ffmpeg-static', exeName))
      dir = path.dirname(dir)
    }
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        ffmpegPathCache = c
        return c
      }
    } catch { /* ignore */ }
  }
  // 3. 系统 PATH
  const sys = findInPath(exeName)
  if (sys) {
    ffmpegPathCache = sys
    return sys
  }
  return null
}

/** 在 PATH 环境变量里找可执行文件（后端 shutil.which 的等价实现） */
function findInPath(exeName: string): string | null {
  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const full = path.join(dir, exeName)
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full
    } catch { /* ignore */ }
  }
  return null
}

/** zyfile:// 协议允许的媒体扩展名（与后端 /asset 端点白名单一致） */
const ZYFILE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.mp4', '.webm', '.mov', '.mp3', '.wav', '.ogg'])
const ZYFILE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
}

/** 注册 zyfile:// 协议（须在 app ready 后调用；registerSchemesAsPrivileged 更早）。
 *
 * URL 形态：zyfile:///<URL 编码的绝对路径>
 * 安全：路径规范化后必须含 /design/assets/ 段（对齐后端 /asset 端点校验），
 * 扩展名白名单；仅此目录的媒体文件可读。 */
export function registerZyfileScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'zyfile', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ])
}

/** 挂载 zyfile:// 协议处理器（app ready 后调用） */
export function setupZyfileHandler(): void {
  protocol.handle('zyfile', (request) => {
    try {
      const u = new URL(request.url)
      // zyfile:///C:/xxx → pathname 去掉前导 /；URL 编码解码
      let p = decodeURIComponent(u.pathname)
      if (p.startsWith('/') && p.length > 2 && p[2] === ':') p = p.slice(1)
      const resolved = path.resolve(p)
      // 安全校验：必须含 design/assets 段
      const parts = resolved.split(path.sep)
      const hasAssets = parts.some((seg, i) => seg === 'design' && parts[i + 1] === 'assets')
      if (!hasAssets) return new Response('forbidden', { status: 403 })
      const ext = path.extname(resolved).toLowerCase()
      if (!ZYFILE_EXTS.has(ext)) return new Response('unsupported type', { status: 400 })
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return new Response('not found', { status: 404 })
      }
      return serveMediaFile(resolved, ext, request)
    } catch {
      return new Response('bad request', { status: 400 })
    }
  })
}

/* ============================================================
 * 媒体文件响应（HTTP Range 语义支持）
 * <video> 播放 MP4 时 Chromium 媒体栈会发独立 Range 请求（seek/续播/moov
 * 在文件尾时的后缀探测）。原实现无视 Range 一律 200 全量响应——播放器
 * 期望从字节 X 开始的 206 却收到从 0 开始的数据，数据源偏移错配，
 * 表现为「播几秒后卡住」。此处按 RFC 7233 处理：
 * - 无 Range → 200 + Accept-Ranges + Content-Length + 正确 MIME
 * - Range: bytes=a-b / a- / -n（后缀）→ 206 + Content-Range + 分段流
 * - 起点越界 → 416
 * ============================================================ */

/** 构建本地文件分段流（Node stream → Web ReadableStream，零拷贝桥接） */
function createFileStream(absPath: string, start: number, length: number): ReadableStream<Uint8Array> {
  const nodeStream = fs.createReadStream(absPath, { start, end: start + length - 1 })
  return Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
}

/** 按请求头 Range 语义返回 200/206/416 响应（MIME 从扩展名映射） */
function serveMediaFile(absPath: string, ext: string, request: Request): Response {
  const size = fs.statSync(absPath).size
  const mime = ZYFILE_MIME[ext] ?? 'application/octet-stream'
  const rangeHeader = request.headers.get('range')

  // 无 Range：全量 200（Accept-Ranges 声明支持分段，播放器才会用 Range 续播/seek）
  if (!rangeHeader) {
    return new Response(createFileStream(absPath, 0, size), {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(size),
        'Accept-Ranges': 'bytes',
      },
    })
  }

  // 解析 Range: bytes=a-b | a- | -n（单段足够——Chromium 媒体请求不带 multipart）
  const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/)
  if (!m || (m[1] === '' && m[2] === '')) {
    return new Response('invalid range', { status: 416, headers: { 'Accept-Ranges': 'bytes' } })
  }
  let start: number
  let end: number
  if (m[1] === '') {
    // 后缀形式 -n：读最后 n 字节
    const n = parseInt(m[2], 10)
    if (n === 0) return new Response('invalid range', { status: 416, headers: { 'Accept-Ranges': 'bytes' } })
    start = Math.max(0, size - n)
    end = size - 1
  } else {
    start = parseInt(m[1], 10)
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1)
  }
  // 起点越界 → 416（带 Content-Length: 完整大小，播放器据此重置）
  if (start >= size) {
    return new Response('range not satisfiable', {
      status: 416,
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${size}` },
    })
  }
  const length = end - start + 1
  return new Response(createFileStream(absPath, start, length), {
    status: 206,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${size}`,
    },
  })
}

/** 注册 ffmpeg 域 IPC（ffmpeg:run / ffmpeg:path 共 2 个通道） */
export function registerFfmpegIpc(): void {
  /** 返回 ffmpeg 绝对路径（存在性探测后的缓存值）；不可用返回 null */
  ipcMain.handle('ffmpeg:path', (): string | null => resolveFfmpegPath())

  /**
   * 执行 ffmpeg 命令。
   * @param args 完整命令行参数（不含 exe），如 ['-y', '-i', in, out]
   * @param timeoutMs 超时毫秒（默认 600s，与后端 stitch 一致）
   * @returns {rc, stderr}——rc=0 成功；-1 启动失败或超时
   */
  ipcMain.handle('ffmpeg:run', (
    _event,
    args: string[],
    timeoutMs?: number,
  ): Promise<{ rc: number; stderr: string }> => {
    const exe = resolveFfmpegPath()
    if (!exe || !Array.isArray(args) || args.length === 0) {
      return Promise.resolve({ rc: -1, stderr: 'ffmpeg not available' })
    }
    // 安全：参数只允许传给 ffmpeg 的合法命令行（无 shell 注入面——spawn 数组形式不走 shell）
    const timeout = Math.min(Math.max(timeoutMs ?? 600_000, 1_000), 1_800_000)
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(exe, args, {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        })
      } catch (e) {
        resolve({ rc: -1, stderr: `无法启动 ffmpeg: ${(e as Error).message}` })
        return
      }
      let stderr = ''
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString()
        if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024)
      })
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
        resolve({ rc: -1, stderr: `timeout (${timeout}ms)\n${stderr.slice(-512)}` })
      }, timeout)
      child.on('error', (e) => {
        clearTimeout(timer)
        resolve({ rc: -1, stderr: e.message })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ rc: code ?? -1, stderr })
      })
    })
  })
}
