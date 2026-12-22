/**
 * 画板本地执行编排器（2026-10 架构修复：执行下沉客户端）。
 *
 * 背景：原 /canvas/execute 把「编排 + 文件操作 + ffmpeg」全放服务端，云端部署后
 * assets_dir 指向用户本机、服务端文件系统不可达，生图/生视频/成片全断。
 *
 * 本模块 = 后端 canvas_executor 的客户端镜像（拓扑分层/链注入/重试评分/尾帧链/
 * stitch 串接语义一一对应），职责分工：
 * - 客户端（本模块）：拓扑编排、并行调度、节点状态回写、下载落盘、ffmpeg
 * - 云端（/canvas/node-execute）：查模型库 → KeyPool → 调生成 API → 计费 → 返回 URL
 *
 * 仅桌面端 Electron 可用（依赖 desktopAPI 文件/ffmpeg IPC）；网页版走云端 /execute。
 */

import type { Node, Edge } from '@xyflow/react'
import { API_BASE_URL } from '@/config/app'
import { useBoardStore } from '@/store/useBoardStore'
import { useAuthStore } from '@/store/useAuthStore'
import { useAppStore } from '@/store/useAppStore'
import { safeRootPath } from '@/lib/fs'

/* ============ 类型 ============ */

/** 单节点输出（与后端 node_outputs 同构） */
interface NodeOutput {
  node_type: string
  title?: string
  /** 展示 URL（zyfile:// 或公开远程；代理/鉴权 URL 下载失败时为空） */
  output_url?: string
  output_urls?: string[]
  /** 原始产物 URL（含代理签名 URL）——下游回源/重试用（2026-11-02 修订 5+8：
   *  zyfile:// 展示 URL 对下游不可 fetch，回源要 HTTP 源） */
  remote_output_url?: string | null
  remote_output_urls?: string[]
  local_path?: string | null
  local_paths?: (string | null)[]
  plain_text?: string | null
  last_frame_url?: string | null
  last_frame_path?: string | null
  shot_index?: number
  shot_group?: string
  error?: string
}

/** 链注入解析结果（与后端 resolve_node_inputs 同构） */
interface ResolvedInputs {
  texts: string[]
  image_url: string | null
  image_urls: string[]
  character_refs: Array<{ url: string; weight: number; title: string; role: string }>
  style_refs: Array<{ url: string; weight: number; title: string; role: string }>
  scene_refs: Array<{ url: string; weight: number; title: string; role: string }>
  prop_refs: Array<{ url: string; weight: number; title: string; role: string }>
  reference_imgs: Array<{ url: string; weight: number; title: string; role: string }>
  continuity_url: string | null
  video_url: string | null
  audio_url: string | null
  shots: Array<{ url: string; local_path: string | null; shot_index: number; shot_group: string; title: string; node_id: string }>
}

/** SSE 事件（本地编排器直接回调，不走网络流） */
export type LocalSSEEvent = Record<string, unknown>

/* ============ 工具 ============ */

/** 生成 8 位随机 hex（对齐后端 uuid4().hex[:8]） */
function hex8(): string {
  return Array.from({ length: 4 }, () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')).join('')
}

/** Windows 保留设备名（大小写不敏感）——文件名命中会被系统吞掉或报错 */
const WIN_RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'])

/**
 * 节点标题 → 产物文件名语义前缀（2026-11-04 产物语义化命名方案 §4.1）。
 * 与后端 canvas_executor._slugify 同族规则：去 Windows 非法字符/emoji/控制字符，
 * 分隔符归一连字符，截断 40 字符；shot 节点带编号时前缀补零（shot03_）；
 * 清洗后为空回退 nodeType。旧文件不迁移（读取链路按 url 引用）。
 */
function slugifyTitle(title: unknown, nodeType: string, shotIndex?: unknown): string {
  let prefix = ''
  if (shotIndex !== undefined && shotIndex !== null && !Number.isNaN(Number(shotIndex))) {
    const si = Math.trunc(Number(shotIndex))
    if (si >= 0) prefix = `shot${String(si).padStart(2, '0')}_`
  }
  let cleaned = String(title ?? '')
  // 去 emoji / 符号区 / 变体选择符 / 控制字符
  cleaned = cleaned.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{0000}-\u{001F}]/gu, '')
  // Windows 非法字符 + 常用中英文分隔符 → 连字符
  cleaned = cleaned.replace(/[\\/:*?"<>|：·—，。？！（）() ]/g, '-')
  // 折叠连续连字符 + NTFS 尾陷阱（结尾空格/点会被系统静默剥离，§10-1）：首尾剥后截断
  cleaned = cleaned.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').replace(/[.\s]+$/, '').slice(0, 40).replace(/[.\s-]+$/, '')
  if (!cleaned || WIN_RESERVED.has(cleaned.split('-')[0].toUpperCase())) {
    cleaned = cleaned ? `${nodeType}-${cleaned}` : nodeType
  }
  return `${prefix}${cleaned}`
}

/** 产物落盘文件名：{语义前缀}_{hex8}{ext}（语义化命名，与后端同规范） */
function assetFilename(title: unknown, nodeType: string, ext: string, shotIndex?: unknown): string {
  return `${slugifyTitle(title, nodeType, shotIndex)}_${hex8()}${ext}`
}

/** 扩展名按节点类型（与后端 _download_asset 同口径） */
function extFor(nodeType: string): string {
  return nodeType === 'video' ? '.mp4' : nodeType === 'audio' ? '.mp3' : '.png'
}

/** Electron 桌面 API（本模块仅桌面端调用）——类型同 src/lib/fs.ts 的 DesktopFSAPI */
interface DesktopFSLike {
  writeFileBase64: (rootPath: string, relPath: string, base64: string) => Promise<void>
  readFileBase64: (rootPath: string, relPath: string) => Promise<{ base64: string; mime: string; size: number }>
  exists: (rootPath: string, relPath: string) => Promise<boolean>
  writeFile: (rootPath: string, relPath: string, content: string) => Promise<void>
  deleteFile: (rootPath: string, relPath: string) => Promise<void>
  ffmpegPath: () => Promise<string | null>
  ffmpegRun: (args: string[], timeoutMs?: number) => Promise<{ rc: number; stderr: string }>
}

function desktop(): DesktopFSLike | null {
  return (window as unknown as { desktopAPI?: DesktopFSLike }).desktopAPI ?? null
}

/** 本地编排是否可用（桌面端 + 已选项目目录） */
export function isLocalExecutorAvailable(): boolean {
  const project = useAppStore.getState().project
  return desktop() !== null && !!safeRootPath(project)
}

/* ============ 文件操作（Electron IPC） ============ */

/**
 * 下载网关产物 URL 到 design/assets/ 并写盘，返回 "design/assets/<filename>"。
 * 三形态路由（2026-11-02 修订 5/8）：
 * 1. /api/ 开头（服务端签名代理 URL，如 asset-proxy）——拼 API_BASE_URL + 登录
 *    Bearer；DEV 模式 API_BASE_URL 为空串（相对路径走 Vite 代理）→ **渲染层
 *    fetch**（Node fetch 只认绝对 URL，主进程会 Failed to parse URL）；生产
 *    非空 → 主进程 llm:downloadAsset（大文件走主进程，避免渲染层内存压力）。
 * 2. 普通网关 URL + authHeaders（平台 Key 禁下发、BYOK 鉴权端点）→ 主进程
 *    llm:downloadAsset 带鉴权头（渲染层 fetch 会被 CORS 拦的网关端点）。
 * 3. 普通公开 URL → 渲染层 fetch 直连（原路径）。
 * 失败返回 null 并 console.error 记录原因（调用方容错，但错误可观测——
 * 静默吞错曾导致「生成成功但图片不落盘不显示」无迹可查）。
 */
async function downloadAsset(
  url: string,
  nodeType: string,
  authHeaders?: Record<string, string>,
  title?: unknown,
  shotIndex?: unknown,
): Promise<string | null> {
  const project = useAppStore.getState().project
  const rootPath = safeRootPath(project)
  if (!rootPath || !url) return null

  // 形态 0：data: URI（网关 b64_json 直出产物）——本地解码直写盘，零网络。
  // 此前落入"普通公开 URL"分支用 fetch(data:)，被 CSP connect-src 拦截
  // （data: 不是 connect-src 协议），"生成成功但图片不落盘"。
  const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i.exec(url)
  if (m) {
    try {
      const rel = `design/assets/${assetFilename(title, nodeType, extFor(nodeType), shotIndex)}`
      await desktop()!.writeFileBase64(rootPath, rel, m[2])
      return rel
    } catch (e) {
      console.error('[localExecutor] data URI 写盘失败:', (e as Error).message)
      return null
    }
  }

  /** 主进程下载（大文件/鉴权端点）：llm:downloadAsset 返回 base64 分块写盘 */
  const viaMain = async (absUrl: string, headers?: Record<string, string>): Promise<string | null> => {
    const api = (window as unknown as {
      desktopAPI?: { llmDownloadAsset?: (cfg: { url: string; authHeaders?: Record<string, string> }) => Promise<{ ok: boolean; base64?: string; status?: number; error?: string }> }
    }).desktopAPI
    if (!api?.llmDownloadAsset) return null
    const r = await api.llmDownloadAsset({ url: absUrl, authHeaders: headers })
    if (!r.ok || !r.base64) {
      console.error('[localExecutor] 下载落盘失败:', url.slice(0, 120), r.error ?? `HTTP ${r.status ?? '?'}`)
      return null
    }
    const rel = `design/assets/${assetFilename(title, nodeType, extFor(nodeType), shotIndex)}`
    await desktop()!.writeFileBase64(rootPath, rel, r.base64)
    return rel
  }

  try {
    // 形态 1：服务端签名代理 URL（/api/ 相对路径）
    if (url.startsWith('/api/')) {
      const token = useAuthStore.getState().token
      const hdrs: Record<string, string> = { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
      if (API_BASE_URL === '') {
        // DEV：API_BASE_URL 空串（相对路径走 Vite 代理）→ 渲染层 fetch
        const resp = await fetch(url, { headers: hdrs })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const buf = await resp.arrayBuffer()
        const rel = `design/assets/${assetFilename(title, nodeType, extFor(nodeType), shotIndex)}`
        const bytes = new Uint8Array(buf)
        let bin = ''
        const CHUNK = 0x8000
        for (let i = 0; i < bytes.length; i += CHUNK) {
          bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
        }
        await desktop()!.writeFileBase64(rootPath, rel, btoa(bin))
        return rel
      }
      // 生产：主进程（API_BASE_URL 非空 → 绝对 URL）
      return await viaMain(`${API_BASE_URL}${url}`, hdrs)
    }
    // 形态 2：鉴权网关 URL（平台模型无 Key 下发、BYOK 鉴权端点）→ 主进程带鉴权头
    if (authHeaders) {
      return await viaMain(url, authHeaders)
    }
    // 形态 3：普通公开 URL → 渲染层直连
    const resp = await fetch(url)
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
    const buf = await resp.arrayBuffer()
    const filename = assetFilename(title, nodeType, extFor(nodeType), shotIndex)
    const rel = `design/assets/${filename}`
    // ArrayBuffer → base64（分块避免参数栈溢出）
    const bytes = new Uint8Array(buf)
    let bin = ''
    const CHUNK = 0x8000
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
    }
    await desktop()!.writeFileBase64(rootPath, rel, btoa(bin))
    return rel
  } catch (e) {
    console.error('[localExecutor] 下载落盘失败:', url.slice(0, 120), (e as Error).message)
    return null
  }
}

/** PNG 完整性校验（IEND 尾块）——与后端 _png_complete 同构 */
async function pngComplete(rootPath: string, relPath: string): Promise<boolean> {
  try {
    const fs = desktop()
    if (!fs) return false
    // 读文件尾：读全文 base64 太重——用 exists + 大小预检 + 尾 8 字节校验。
    // Electron 现有 IPC 无「读文件尾」通道，读整文件的 base64 后只检尾 8 字节。
    const { base64 } = await fs.readFileBase64(rootPath, relPath)
    if (base64.length < 16) return false
    // base64 4 字符 → 3 字节；尾 8 字节 ≈ 尾 11 个 base64 字符。直接解最后 12 字符（9 字节）。
    const tail = atob(base64.slice(-12))
    // IEND 块末 8 字节：4 字节 "IEND" + 4 字节 CRC——检查最后 8 字节的前 4 字节
    return tail.slice(-8, -4) === 'IEND'
  } catch {
    return false
  }
}

/** ffmpeg 抽尾帧（尾帧链第三层保障）——与后端 _extract_last_frame_fallback 同构。
 *  outRel 语义化：{视频语义名}_lf_{hex}.png（沿用视频本体文件名，与视频聚簇） */
async function extractLastFrameFallback(videoRel: string | null): Promise<string | null> {
  if (!videoRel) return null
  const project = useAppStore.getState().project
  const rootPath = safeRootPath(project)
  if (!rootPath) return null
  const fs = desktop()
  if (!fs) return null
  try {
    const absVideo = `${rootPath}/${videoRel}`
    if (!(await fs.exists(rootPath, videoRel))) return null
    // 语义前缀取视频本体文件名（去 ext），保尾帧图与视频文件名聚簇
    const stem = videoRel.split('/').pop()?.replace(/\.[^.]+$/, '') || 'video'
    const outRel = `design/assets/${stem}_lf_${hex8()}.png`
    const outAbs = `${rootPath}/${outRel}`
    const { rc } = await fs.ffmpegRun([
      '-y', '-sseof', '-0.1', '-i', absVideo,
      '-update', '1', '-frames:v', '1', outAbs,
    ], 120_000)
    if (rc !== 0) return null
    return outRel
  } catch {
    return null
  }
}

/* ============ 链注入（与后端 resolve_node_inputs 语义对齐） ============ */

/**
 * 按边类型分桶收集上游输出。关键差异（相对后端）：本地路径引用直接转
 * file:// URL（本地编排器与文件同机，无需经过云端 /asset 端点回源），
 * 发往云端 node-execute 前再统一转 data URI（见 toCloudInputs）。
 */
function resolveNodeInputs(
  nodeId: string,
  edges: Edge[],
  nodeOutputs: Map<string, NodeOutput>,
): ResolvedInputs {
  const texts: string[] = []
  const imageUrls: string[] = []
  const characterRefs: ResolvedInputs['character_refs'] = []
  const styleRefs: ResolvedInputs['style_refs'] = []
  const sceneRefs: ResolvedInputs['scene_refs'] = []
  const propRefs: ResolvedInputs['prop_refs'] = []
  const referenceImgs: ResolvedInputs['reference_imgs'] = []
  const shots: ResolvedInputs['shots'] = []
  let imageUrl: string | null = null
  let videoUrl: string | null = null
  let audioUrl: string | null = null
  let continuityUrl: string | null = null

  /** 上游 output_url 处理：保持原 url（远程网关 URL）。
   *  本地副本（local_path）的存在性由消费方处理：stitch 直接探测本地文件，
   *  toCloudInputs 把本地引用转 data URI——云端网关无法回访用户本机。 */
  const resolveUrl = (out: NodeOutput): string | null => {
    return out.output_url ?? null
  }

  for (const e of edges) {
    if (e.target !== nodeId) continue
    const uid = e.source
    const out = nodeOutputs.get(uid)
    if (!out) continue
    const edgeData = (e.data ?? {}) as { edgeType?: string; weight?: number }
    const edgeType = edgeData.edgeType ?? 'context'
    const weight = edgeData.weight ?? 100

    if (out.plain_text) texts.push(out.plain_text)
    const url = resolveUrl(out)
    if (!url) continue
    const ntype = out.node_type ?? ''

    if (edgeType === 'shot') {
      if (ntype === 'video') {
        shots.push({
          url, local_path: out.local_path ?? null,
          shot_index: out.shot_index ?? 9999,
          shot_group: out.shot_group ?? '',
          title: out.title ?? '', node_id: uid,
        })
      }
      continue
    }
    if (ntype === 'image') {
      const item = { url, weight, title: out.title ?? '', role: edgeType }
      if (edgeType === 'character') characterRefs.push(item)
      else if (edgeType === 'style') styleRefs.push(item)
      else if (edgeType === 'scene') sceneRefs.push(item)
      else if (edgeType === 'prop') propRefs.push(item)
      else if (edgeType === 'reference') referenceImgs.push(item)
      else if (edgeType === 'continuity') { if (!continuityUrl) continuityUrl = url }
      else {
        if (!imageUrl) imageUrl = url
        imageUrls.push(url)
      }
    } else if (ntype === 'video') {
      if (edgeType === 'continuity') {
        // 尾帧注入优先级：本地抽取帧 > 网关尾帧 URL > 降级延长模式。
        // 本地帧（design/assets/ 相对路径）经 toCloudInputs 转 data URI——字节级
        // 送达上游，不依赖二次网络拉取。网关 URL 直传不可靠：seedance 竞态兜底
        // 探测返回的 /videos/{id}/last_frame 是鉴权端点（后端探测带 Bearer 才 200），
        // 网关处理 image 数组时匿名抓取必失败——URL 仅在无本地帧时兜底（真实
        // CDN 链接网关可自取）
        const lfPath = out.last_frame_path
        const lfUrl = out.last_frame_url
        if (lfPath) {
          if (!continuityUrl) continuityUrl = lfPath
        } else if (lfUrl) {
          if (!continuityUrl) continuityUrl = lfUrl
        } else if (url && !videoUrl) {
          videoUrl = url // 降级：上游无尾帧，走视频延长语义
        }
      } else if (!videoUrl) {
        videoUrl = url
      }
    } else if (ntype === 'audio' && !audioUrl) {
      audioUrl = url
    }
  }

  return {
    texts, image_url: imageUrl, image_urls: imageUrls,
    character_refs: characterRefs, style_refs: styleRefs,
    scene_refs: sceneRefs, prop_refs: propRefs,
    // 如实上报：reference_imgs 只装真正的 reference 边。scene/prop 折叠进参考桶
    // 是服务端 canvas_executor 的职责（merge 后下发 provider）——客户端再合
    // 一份是 10 月直连网关时代的残留，两边都合 → 同图双份污染日志与请求体，
    // 人与 AI 对账全被误导（2026-11-04 用户实证 #4/#5 同图两行）
    reference_imgs: referenceImgs,
    continuity_url: continuityUrl,
    video_url: videoUrl, audio_url: audioUrl,
    shots,
  }
}

/**
 * 发往云端前把 resolved_inputs 里的本地引用转 data URI。
 * 后端 provider 的 local_url_to_data_uri 只识别自家 /asset 端点与 file:///——
 * 云端机器上都不存在，必须在客户端内联。参考图上限 4 张（对齐后端 provider 惯例，
 * 防大 payload 打爆请求体）。
 */
async function toCloudInputs(resolved: ResolvedInputs): Promise<ResolvedInputs> {
  const project = useAppStore.getState().project
  const rootPath = safeRootPath(project)
  const fs = desktop()
  if (!rootPath || !fs) return resolved

  const toDataUri = async (url: string | null | undefined): Promise<string | null> => {
    if (!url) return null
    // 远程 URL 直传（云端网关可自行拉取）
    if (/^https?:\/\//i.test(url)) return url
    // 本地 asset 端点引用 → 解出绝对路径 → base64
    let abs: string | null = null
    const m = url.match(/[?&]path=([^&]+)/)
    if (url.includes('/api/client/canvas/asset') && m) {
      abs = decodeURIComponent(m[1])
    } else if (url.startsWith('zyfile:///')) {
      // 2026-10 架构下沉后本地引用的统一形态（上传图/生成图/尾帧图展示 URL 均是它）：
      // zyfile:///C:/Users/... → 剥协议前缀 + URL 解码 → 绝对路径
      abs = decodeURIComponent(url.replace('zyfile:///', ''))
    } else if (url.startsWith('file:///')) {
      abs = url.replace('file:///', '').replace(/^\/([A-Za-z]:)/, '$1')
    } else if (url.startsWith('design/assets/')) {
      abs = `${rootPath}/${url}`
    } else if (/^[A-Za-z]:[\\/]/.test(url)) {
      // Windows 绝对路径形态（.zyflow 重开后 absolutizeFlowPath 绝对化的 lastFramePath）
      abs = url
    } else if (url.startsWith('/')) {
      // POSIX 绝对路径形态（同上）
      abs = url
    }
    if (!abs) return url
    try {
      // 分隔符归一化：zyfile:/// 与 file:/// 是正斜杠，Windows rootPath 是反斜杠——
      // 不归一 startsWith 必失配（大小写不敏感场景同源字符串生成，无需 lower）
      const rootFwd = rootPath.replace(/\\/g, '/')
      const absFwd = abs.replace(/\\/g, '/')
      const rel = absFwd.startsWith(rootFwd) ? absFwd.slice(rootFwd.length).replace(/^\/+/, '') : null
      if (!rel) return url
      const { base64, mime } = await fs.readFileBase64(rootPath, rel)
      return `data:${mime};base64,${base64}`
    } catch {
      return null
    }
  }

  const mapRefs = async (refs: ResolvedInputs['character_refs']): Promise<ResolvedInputs['character_refs']> => {
    const out: ResolvedInputs['character_refs'] = []
    for (const r of refs) {
      const u = await toDataUri(r.url)
      if (u) out.push({ ...r, url: u })
    }
    return out
  }

  const out: ResolvedInputs = { ...resolved }
  out.character_refs = await mapRefs(resolved.character_refs)
  out.style_refs = await mapRefs(resolved.style_refs)
  out.scene_refs = await mapRefs(resolved.scene_refs)
  out.prop_refs = await mapRefs(resolved.prop_refs)
  out.reference_imgs = await mapRefs(resolved.reference_imgs)
  out.continuity_url = await toDataUri(resolved.continuity_url)
  out.image_url = await toDataUri(resolved.image_url)
  out.image_urls = (await Promise.all(resolved.image_urls.map(toDataUri))).filter((u): u is string => !!u)
  out.video_url = await toDataUri(resolved.video_url)
  out.audio_url = await toDataUri(resolved.audio_url)
  // shots 不进云端口点（stitch 全本地）
  return out
}

/* ============ 拓扑分层（Kahn 分层，与后端 topological_layers 同构） ============ */

function topologicalLayers(nodes: Node[], edges: Edge[], executeNodeIds: string[] | null): Node[][] {
  const runSet = executeNodeIds ? new Set(executeNodeIds) : null
  const ids = new Set(nodes.map((n) => n.id))
  const inDegree = new Map<string, number>(nodes.map((n) => [n.id, 0]))
  const adj = new Map<string, string[]>(nodes.map((n) => [n.id, []]))

  for (const e of edges) {
    if (ids.has(e.source) && ids.has(e.target)) {
      adj.get(e.source)!.push(e.target)
      inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1)
    }
  }

  const layers: Node[][] = []
  const remaining = new Set(ids)
  while (remaining.size > 0) {
    const layerIds = [...remaining].filter((id) => (inDegree.get(id) ?? 0) === 0)
    const layer = layerIds.length > 0 ? layerIds : [...remaining]
    const layerNodes = nodes.filter((n) => layer.includes(n.id) && (runSet === null || runSet.has(n.id)))
    if (layerNodes.length > 0) layers.push(layerNodes)
    for (const id of layer) {
      remaining.delete(id)
      for (const nb of adj.get(id) ?? []) {
        inDegree.set(nb, (inDegree.get(nb) ?? 0) - 1)
      }
    }
  }
  return layers
}

/* ============ 云端单节点调用 ============ */

/** 生成请求图片上传清单日志（2026-11-03 用户排查用）：按"顺序 + 通道 + 节点标题
 *  + 原始路径"打控制台——必须在 toCloudInputs 转换**前**打（此时还是原始
 *  路径/URL，肉眼可对账；转换后全是 base64 没有对账价值）。 */
function logUploadManifest(
  nodeType: string,
  nodeTitle: string,
  resolved: ResolvedInputs,
): void {
  const items: Array<{ order: number; kind: string; title: string; url: string }> = []
  let order = 0
  const push = (kind: string, title: string, url: string | null | undefined) => {
    if (!url) return
    order += 1
    items.push({ order, kind, title, url })
  }
  // 收集顺序与 resolveNodeInputs 一致；kind 标注入通道（用户对账用）
  push('continuity 首帧/尾帧', '', resolved.continuity_url)
  for (const r of resolved.character_refs) push('character 角色', r.title, r.url)
  for (const r of resolved.prop_refs) push('prop 道具', r.title, r.url)
  for (const r of resolved.scene_refs) push('scene 场景', r.title, r.url)
  for (const r of resolved.reference_imgs) push('reference 参考', r.title, r.url)
  for (const r of resolved.style_refs) push('style 风格', r.title, r.url)
  push('context 兜底图', '', resolved.image_url)
  for (const u of resolved.image_urls) push('context 多图', '', u)
  push('video 延长(上游视频)', '', resolved.video_url)

  if (items.length === 0) return
  console.group(
    `%c[生成] 图片上传清单（${nodeType}·${nodeTitle || '未命名'}·共 ${items.length} 张）`,
    'color:#0ea5e9;font-weight:bold',
  )
  for (const it of items) {
    console.log(`#${it.order} [${it.kind}]${it.title ? `「${it.title}」` : ''} ${it.url}`)
  }
  console.groupEnd()
}

/** 单节点取消注册表（2026-11-06 P1 队列单点取消）：nodeId → 独立 AbortController。
 *  与共享 signal 组合成"任一触发即取消"（外部全停 / 队列单点停止都能中断该节点的
 *  云端调用）。节点结束（成败/取消）自动注销。 */
const nodeCancelMap = new Map<string, AbortController>()

/** 取消单个正在执行的节点（任务栏队列条目停止按钮）。
 *  返回是否命中（节点不在执行中时 false——已结束的取消无意义） */
export function cancelCanvasNode(nodeId: string): boolean {
  const ac = nodeCancelMap.get(nodeId)
  if (!ac) return false
  ac.abort()
  nodeCancelMap.delete(nodeId)
  return true
}

/** 外部 signal + 节点独立 signal 的组合监听器：任一触发即中断节点调用 */
function combinedSignal(nodeId: string, outer: AbortSignal | undefined): AbortSignal | undefined {
  if (!outer) {
    const ac = new AbortController()
    nodeCancelMap.set(nodeId, ac)
    return ac.signal
  }
  if (outer.aborted) {
    const ac = new AbortController()
    ac.abort()
    return ac.signal
  }
  const ac = new AbortController()
  nodeCancelMap.set(nodeId, ac)
  outer.addEventListener('abort', () => ac.abort(), { once: true })
  return ac.signal
}

/** 调云端 /canvas/node-execute（查模型→调 API→计费），返回生成结果 URL */
async function callCloudNodeExecute(
  node: Node,
  resolved: ResolvedInputs,
  customModels: Record<string, { model: string; base_url: string; api_key: string }>,
  signal?: AbortSignal,
): Promise<{ ok: true; data: { output_url: string | null; output_urls: string[]; plain_text: string | null; last_frame_url: string | null; consistency_score: number; download_headers?: Record<string, string> | null } } | { ok: false; error: string }> {
  const token = useAuthStore.getState().token
  try {
    const resp = await fetch(`${API_BASE_URL}/api/client/canvas/node-execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        node: {
          id: node.id,
          type: node.data.nodeType ?? 'text',
          position: node.position,
          data: node.data as Record<string, unknown>,
        },
        resolved_inputs: resolved,
        ...(Object.keys(customModels).length > 0 ? { custom_models: customModels } : {}),
      }),
      signal,
    })

    // SSE 形态（2026-11-02 修订5）：分钟级任务走长连接+15s 心跳保活（旧同步
    // HTTP 会被 nginx/Vite 代理 read timeout 掐死 → 502）。响应为
    // text/event-stream——服务端任务完成后推一条 data JSON（含 code/data，
    // 与旧 JSON 响应同构）；心跳为注释行（冒号开头），流读取自动忽略。
    const ct = resp.headers.get('content-type') || ''
    if (ct.includes('text/event-stream')) {
      if (!resp.ok && resp.status !== 200) {
        return { ok: false, error: `HTTP ${resp.status}` }
      }
      const reader = resp.body!.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      // 读到第一条 data: 行即终态（服务端只在完成/失败时推 data；心跳是注释行）
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        // 按行扫描：取第一个 data: 前缀行。
        // 关键（2026-11-06 空图二阶事故修复）：只解析「确认完整」的行——split
        // 出的最后一段可能只是半行（chunk 边界截断，b64_json 产物时终态 data 行
        // 达 MB 级跨多个 chunk 到达），对半行 JSON.parse 必炸且被误报"SSE data
        // 解析失败"。只有换行结尾之前的行才完整；半行留在 buf 等下一 chunk 拼
        const lines = buf.split('\n')
        const completeCount = buf.endsWith('\n') ? lines.length : lines.length - 1
        for (let i = 0; i < completeCount; i++) {
          const line = lines[i]
          if (line.startsWith('data:')) {
            const jsonStr = line.slice(5).trim()
            try {
              const res = JSON.parse(jsonStr)
              if (res?.code !== 200) {
                return { ok: false, error: res?.message || `code ${res?.code}` }
              }
              return { ok: true, data: res.data }
            } catch {
              return { ok: false, error: `SSE data 解析失败: ${jsonStr.slice(0, 120)}` }
            }
          }
        }
        buf = lines[lines.length - 1] ?? ''
      }
      return { ok: false, error: 'SSE 流结束但未收到结果（连接被代理断开？）' }
    }

    // 兼容旧 JSON 形态（后端未部署 SSE 版本时的过渡期）
    const res = await resp.json()
    if (!resp.ok || res?.code !== 200) {
      return { ok: false, error: res?.message || `HTTP ${resp.status}` }
    }
    return { ok: true, data: res.data }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      return { ok: false, error: '已中止' }
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/* ============ stitch 成片（本地 ffmpeg，与后端 StitchProvider 同构） ============ */

/** 自然序 key（"场次10" > "场次2"） */
function naturalSortKey(s: string): [string, Array<string | number>] {
  const parts = s.split(/(\d+)/)
  return [parts[0].toLowerCase(), parts.map((p, i) => (i % 2 === 1 ? Number(p) : p.toLowerCase()))]
}

interface StitchResult {
  ok: boolean
  outputRel?: string
  error?: string
  qualityFlags?: Record<string, string[]>
  shotCount?: number
}

/** 本地成片：shots 排序 → 黑帧质检 → concat(cut)/xfade(fade) 串接 */
async function runStitchNode(
  node: Node,
  resolved: ResolvedInputs,
  nodeOutputs: Map<string, NodeOutput>,
  emit: (evt: LocalSSEEvent) => void,
): Promise<void> {
  const project = useAppStore.getState().project
  const rootPath = safeRootPath(project)
  const fs = desktop()
  if (!rootPath || !fs) {
    emit({ type: 'node_error', node_id: node.id, error: '本地文件系统不可用（成片需要桌面端）' })
    nodeOutputs.set(node.id, { node_type: 'stitch', error: 'no fs' })
    return
  }
  emit({ type: 'node_start', node_id: node.id, node_type: 'stitch', model: 'ffmpeg' })

  const nodeData = node.data as Record<string, unknown>
  const shots = resolved.shots ?? []
  if (shots.length === 0) {
    emit({ type: 'node_error', node_id: node.id, error: '成片节点没有镜头输入（需用 shot 边连入视频镜头节点）' })
    nodeOutputs.set(node.id, { node_type: 'stitch', error: 'no shots' })
    return
  }

  // 排序：场次自然序 → 场次内 shotIndex 升序
  const sorted = [...shots].sort((a, b) => {
    const ga = a.shot_group || ''
    const gb = b.shot_group || ''
    if (ga.toLowerCase() !== gb.toLowerCase()) return ga.toLowerCase() < gb.toLowerCase() ? -1 : 1
    const ka = naturalSortKey(ga)
    const kb = naturalSortKey(gb)
    const cmp = String(ka[1]).localeCompare(String(kb[1]))
    if (cmp !== 0) return cmp
    return (a.shot_index ?? 9999) - (b.shot_index ?? 9999)
  })

  // 逐段探测本地文件（local_path 优先；无则下载到 design/assets）
  const segAbsPaths: string[] = []
  const qualityFlags: Record<string, string[]> = {}
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]
    let segAbs: string | null = null
    if (s.local_path && (await fs.exists(rootPath, s.local_path))) {
      segAbs = `${rootPath}/${s.local_path}`
    } else {
      const rel = await downloadAsset(s.url, 'video', undefined, s.title, s.shot_index)
      if (rel) segAbs = `${rootPath}/${rel}`
    }
    if (!segAbs) {
      qualityFlags[s.node_id] = [...(qualityFlags[s.node_id] ?? []), 'download_failed']
      continue
    }
    // 黑帧质检（段首 0.5s）
    const { rc, stderr } = await fs.ffmpegRun([
      '-t', '0.8', '-i', segAbs,
      '-vf', 'blackdetect=d=0.3:pix_th=0.05', '-an', '-f', 'null', '-',
    ], 60_000)
    if (rc === 0 && (stderr.includes('blackdetect') || stderr.includes('black_start'))) {
      qualityFlags[s.node_id] = [...(qualityFlags[s.node_id] ?? []), 'black_edge']
    }
    segAbsPaths.push(segAbs)
  }

  if (segAbsPaths.length === 0) {
    emit({ type: 'node_error', node_id: node.id, error: '所有镜头段下载失败，无法串接' })
    emit({ type: 'node_quality_flags', node_id: node.id, quality_flags: qualityFlags })
    nodeOutputs.set(node.id, { node_type: 'stitch', error: 'all download failed' })
    return
  }

  const transition = (nodeData.transition as string) || 'cut'
  const stitchTitle = slugifyTitle(nodeData.title ?? '', 'stitch')
  const outRel = `design/assets/stitch-${stitchTitle}_${hex8()}.mp4`
  const outAbs = `${rootPath}/${outRel}`
  let rc = -1
  let stderr = ''

  if (transition === 'fade' && segAbsPaths.length > 1) {
    // xfade：逐段归一化 → 级联叠化。归一化段写 design/assets/.stitch-tmp/（完成后不清理，
    // 与后端 tempfile 策略差异：Electron 无系统 tmp 通道，放在 assets 隐藏目录，量小可接受）
    const tmpDirRel = `design/assets/.stitch-tmp-${hex8()}`
    const normAbs: string[] = []
    for (let i = 0; i < segAbsPaths.length; i++) {
      const n = `${rootPath}/${tmpDirRel}/norm_${String(i).padStart(3, '0')}.mp4`
      const r = await fs.ffmpegRun([
        '-y', '-i', segAbsPaths[i],
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
        '-c:a', 'aac', '-ar', '44100', '-ac', '2', n,
      ])
      if (r.rc !== 0) {
        emit({ type: 'node_error', node_id: node.id, error: `镜头 ${i + 1} 归一化失败（ffmpeg ${r.rc}）` })
        emit({ type: 'node_quality_flags', node_id: node.id, quality_flags: qualityFlags })
        nodeOutputs.set(node.id, { node_type: 'stitch', error: 'normalize failed' })
        return
      }
      normAbs.push(n)
    }
    // 时长探测（最后一个 time=）
    const durations: number[] = []
    for (const n of normAbs) {
      const r = await fs.ffmpegRun(['-i', n, '-f', 'null', '-'], 60_000)
      const matches = [...r.stderr.matchAll(/time=(\d+):(\d+):(\d+\.?\d*)/g)]
      if (matches.length === 0) durations.push(0)
      else {
        const [, h, m, s] = matches[matches.length - 1]
        durations.push(Number(h) * 3600 + Number(m) * 60 + Number(s))
      }
    }
    // 级联 xfade + acrossfade
    const fadeD = 0.3
    const vFilters: string[] = []
    const aFilters: string[] = []
    let prevV = '[0:v]'
    let prevA = '[0:a]'
    let offsetAcc = 0
    const args: string[] = []
    for (const n of normAbs) args.push('-i', n)
    for (let k = 1; k < normAbs.length; k++) {
      offsetAcc += Math.max(0, durations[k - 1] - fadeD)
      const isLast = k === normAbs.length - 1
      const vOut = isLast ? '[vout]' : `[v${k}]`
      const aOut = isLast ? '[aout]' : `[a${k}]`
      vFilters.push(`${prevV}[${k}:v]xfade=transition=fade:duration=${fadeD}:offset=${offsetAcc.toFixed(3)}${vOut}`)
      aFilters.push(`${prevA}[${k}:a]acrossfade=d=${fadeD}${aOut}`)
      prevV = vOut
      prevA = aOut
    }
    const fc = [...vFilters, ...aFilters].join(';')
    const r1 = await fs.ffmpegRun([
      ...args, '-filter_complex', fc,
      '-map', '[vout]', '-map', '[aout]',
      '-c:v', 'libx264', '-crf', '18', '-c:a', 'aac',
      '-preset', 'veryfast', outAbs,
    ], 1_200_000)
    if (r1.rc !== 0) {
      // 降级：无音轨段 acrossfade 绑定失败 → 静音成片
      const r2 = await fs.ffmpegRun([
        ...args, '-filter_complex', vFilters.join(';'),
        '-map', '[vout]', '-an',
        '-c:v', 'libx264', '-crf', '18',
        '-preset', 'veryfast', outAbs,
      ], 1_200_000)
      rc = r2.rc
      stderr = r2.stderr
    } else {
      rc = 0
    }
  } else {
    // cut：concat demuxer 无重编码。list.txt 写入 assets 目录
    const listRel = `design/assets/.stitch-list-${hex8()}.txt`
    const listContent = segAbsPaths.map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n')
    await fs.writeFile(rootPath, listRel, listContent)
    const r = await fs.ffmpegRun([
      '-y', '-f', 'concat', '-safe', '0', '-i', `${rootPath}/${listRel}`,
      '-c', 'copy', outAbs,
    ], 1_200_000)
    rc = r.rc
    stderr = r.stderr
    // 清理 list 文件
    await fs.deleteFile(rootPath, listRel).catch(() => { /* ignore */ })
  }

  if (rc !== 0 || !(await fs.exists(rootPath, outRel))) {
    emit({ type: 'node_error', node_id: node.id, error: `ffmpeg 串接失败（${rc}）: ${stderr.slice(-200)}` })
    emit({ type: 'node_quality_flags', node_id: node.id, quality_flags: qualityFlags })
    nodeOutputs.set(node.id, { node_type: 'stitch', error: 'ffmpeg failed' })
    return
  }

  // 展示 URL：zyfile:// 自定义协议（主进程注册，仅放行 design/assets 媒体文件，
  // webSecurity: true 下 file:// 被拦——zyfile 是 Electron 原生的安全通道）
  const displayUrl = `zyfile:///${outAbs.replace(/\\/g, '/').replace(/^\//, '')}`
  nodeOutputs.set(node.id, {
    node_type: 'stitch',
    output_url: displayUrl,
    output_urls: [displayUrl],
    local_path: outRel,
    plain_text: null,
  })
  emit({
    type: 'node_success', node_id: node.id, node_type: 'stitch',
    output_url: displayUrl, output_urls: [displayUrl],
    local_path: outRel, plain_text: null,
    shot_count: segAbsPaths.length,
    quality_flags: qualityFlags,
  })
}

/* ============ 主编排入口 ============ */

/**
 * 本地执行画板工作流（桌面端）。
 * 语义与后端 execute_canvas 对齐：预填充 → 分层 → 同层并行 → 链注入 →
 * 云端生成 → 下载落盘 → 尾帧链 → stitch 本地串接。
 *
 * @param subNodes 参与执行的节点（含上游依赖）
 * @param subEdges 同上边集
 * @param nodeIdsToRun 目标执行节点（其余为上下文复用）
 * @param emit SSE 事件回调（直接推给 handleSSEEvent，与云端模式同一消费端）
 * @param signal 取消信号（AbortController）
 */
export async function executeCanvasLocal(
  subNodes: Node[],
  subEdges: Edge[],
  nodeIdsToRun: string[],
  emit: (evt: LocalSSEEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const project = useAppStore.getState().project
  const rootPath = safeRootPath(project)
  const fs = desktop()
  if (!rootPath || !fs) throw new Error('本地执行需要桌面端 + 已选择项目目录')

  const nodeOutputs = new Map<string, NodeOutput>()
  const runSet = new Set(nodeIdsToRun)

  // 自定义生成模型已退役（2026-11-03 第六十九轮）：工作流全走后台平台模型，
  // custom_models 不再构建上报（chat BYOK 保留但与此链路无关）。服务端
  // canvas_executor 的 custom 兼容分支等旧客户端全量升级后清理。
  const customModels: Record<string, { model: string; base_url: string; api_key: string }> = {}

  // 预填充：note 节点文本 + 非 run_set 节点的已有输出（复用，不重跑）
  for (const n of subNodes) {
    const nid = n.id
    const ntype = (n.data.nodeType ?? 'text') as string
    const ndata = n.data as Record<string, unknown>
    if (ntype === 'note') {
      nodeOutputs.set(nid, { node_type: 'note', plain_text: String(ndata.noteHtml ?? '') })
      continue
    }
    if (!runSet.has(nid)) {
      const existingUrl = ndata.outputUrl as string | undefined
      const existingText = ndata.plainText as string | undefined
      if (existingUrl || existingText) {
        nodeOutputs.set(nid, {
          node_type: ntype,
          output_url: existingUrl,
          local_path: (ndata.localPath as string | undefined) ?? null,
          plain_text: existingText ?? null,
          title: String(ndata.title ?? ''),
          last_frame_url: (ndata.lastFrameUrl as string | undefined) ?? null,
          last_frame_path: (ndata.lastFramePath as string | undefined) ?? null,
          shot_index: ndata.shotIndex as number | undefined,
          shot_group: ndata.shotGroup as string | undefined,
        })
      }
    }
  }

  // 分层
  const layers = topologicalLayers(subNodes, subEdges, nodeIdsToRun)
  emit({ type: 'workflow_start', total: nodeIdsToRun.length, parallel: true })

  for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
    const layer = layers[layerIdx]
    const layerNodeIds = layer.map((n) => n.id)
    emit({ type: 'layer_start', layer: layerIdx, node_ids: layerNodeIds })

    await Promise.all(layer.map(async (node) => {
      const nid = node.id
      const ntype = (node.data.nodeType ?? 'text') as string
      const ndata = node.data as Record<string, unknown>

      // upload 模式：跳过
      if (ndata.inputMode === 'upload' && ndata.outputUrl) {
        nodeOutputs.set(nid, {
          node_type: ntype, output_url: String(ndata.outputUrl),
          local_path: (ndata.localPath as string | undefined) ?? null,
          plain_text: (ndata.plainText as string | undefined) ?? null,
          title: String(ndata.title ?? ''),
          last_frame_url: (ndata.lastFrameUrl as string | undefined) ?? null,
          last_frame_path: (ndata.lastFramePath as string | undefined) ?? null,
          shot_index: ndata.shotIndex as number | undefined,
          shot_group: ndata.shotGroup as string | undefined,
        })
        emit({ type: 'node_skip', node_id: nid, node_type: ntype })
        return
      }

      // stitch：本地 ffmpeg（不走云端）
      if (ntype === 'stitch') {
        const resolved = resolveNodeInputs(nid, subEdges, nodeOutputs)
        await runStitchNode(node, resolved, nodeOutputs, emit)
        return
      }

      const modelId = ndata.modelId as string | undefined
      if (!modelId) {
        emit({ type: 'node_error', node_id: nid, error: '未配置模型' })
        nodeOutputs.set(nid, { node_type: ntype, error: 'no model' })
        return
      }

      emit({ type: 'node_start', node_id: nid, node_type: ntype, model: modelId })
      // 进度模拟（3s 间隔线性递增，最大 95%）
      let progressTick = 0
      const progressTimer = setInterval(() => {
        progressTick += 3
        emit({ type: 'node_progress', node_id: nid, progress: Math.min(95, Math.trunc(progressTick / 300 * 100)) })
      }, 3000)

      try {
        const resolved = resolveNodeInputs(nid, subEdges, nodeOutputs)
        // 图片上传清单日志（2026-11-03）：必须在 toCloudInputs 转换前打——
        // 转换后全是 base64，无法对账哪张是哪张
        logUploadManifest(ntype, String(ndata.title ?? ''), resolved)
        const cloudInputs = await toCloudInputs(resolved)
        // P1 单点取消：独立 signal 挂进注册表（cancelCanvasNode 可中断本调用），
        // 与共享 signal 组合——外部全停/队列单点停止任一触发即取消
        const nodeSignal = combinedSignal(nid, signal)
        const result = await callCloudNodeExecute(node, cloudInputs, customModels, nodeSignal)

        if (!result.ok) {
          emit({ type: 'node_error', node_id: nid, error: result.error })
          nodeOutputs.set(nid, { node_type: ntype, error: result.error })
          return
        }

        const { output_urls: outputUrls, plain_text: plainText, last_frame_url: lastFrameUrl, download_headers: dlHeaders } = result.data

        // 下载落盘（image/video/audio）——平台模型产物鉴权头透传主进程下载
        // 文件名语义化（2026-11-04）：携带节点 title + shotIndex 前缀
        const authHeaders = dlHeaders ?? undefined
        const localPaths: (string | null)[] = []
        if (['image', 'video', 'audio'].includes(ntype)) {
          for (const u of outputUrls) {
            localPaths.push(await downloadAsset(u, ntype, authHeaders, ndata.title, ndata.shotIndex))
          }
        }
        const localPath = localPaths[0] ?? null

        // 展示 URL：下载成功 → zyfile://（本地渲染，不依赖网关 URL 可达性）；
        // 失败回退规则（2026-11-02 修订5 + 2026-11-03 代理扩展）：仅**公开** URL
        // 才回退远程（浏览器 <video>/<img> 可达）。两类 URL 对浏览器必死：
        // ①带 authHeaders 的网关鉴权端点；②服务端签名代理 URL（/api/ 相对路径，
        //   需要登录 Bearer，<video> 标签不带）——一律宁缺勿错：空串 + download_failed
        //   标记，节点显示"下载失败可重试"而非死链。
        const rootFwd = rootPath.replace(/\\/g, '/')
        const dlFailed = outputUrls.some((_, i) => !localPaths[i])
        const displayUrls = outputUrls.map((u, i) => {
          const lp = localPaths[i]
          if (lp) return `zyfile:///${rootFwd}/${lp}`
          if (authHeaders || u.startsWith('/api/')) return '' // 鉴权/代理端点：浏览器不可达，宁缺勿错
          return u
        })

        // 尾帧链（video 节点）：网关尾帧 URL → 下载 + IEND 校验（3 次重试）→ ffmpeg 兜底
        let lastFrameLocal: string | null = null
        if (ntype === 'video' && lastFrameUrl) {
          for (let attempt = 0; attempt < 3; attempt++) {
            const rel = await downloadAsset(lastFrameUrl, 'image', authHeaders, ndata.title, ndata.shotIndex)
            if (rel && (await pngComplete(rootPath, rel))) {
              lastFrameLocal = rel
              break
            }
            if (attempt < 2) await new Promise((r) => setTimeout(r, 2500))
          }
        }
        if (ntype === 'video' && !lastFrameLocal) {
          lastFrameLocal = await extractLastFrameFallback(localPath)
        }

        nodeOutputs.set(nid, {
          node_type: ntype,
          title: String(ndata.title ?? ''),
          output_url: displayUrls[0] ?? undefined,
          output_urls: displayUrls,
          local_path: localPath,
          local_paths: localPaths,
          plain_text: plainText ?? null,
          // 下游回源/重试用原始 URL（代理 URL 带签名可重下载；公开 URL 直连），
          // 不落 zyfile://（下游节点要的是可 fetch 的 HTTP 源）
          remote_output_url: outputUrls[0] ?? null,
          remote_output_urls: outputUrls,
          last_frame_url: lastFrameUrl ?? null,
          last_frame_path: lastFrameLocal,
          shot_index: ndata.shotIndex as number | undefined,
          shot_group: ndata.shotGroup as string | undefined,
        })

        emit({
          type: 'node_success', node_id: nid, node_type: ntype,
          output_url: displayUrls[0], output_urls: displayUrls,
          local_path: localPath, local_paths: localPaths,
          plain_text: plainText ?? null,
          consistency_score: result.data.consistency_score,
          last_frame_url: lastFrameUrl ?? null,
          last_frame_path: lastFrameLocal,
          last_frame_display_url: lastFrameLocal
            ? `zyfile:///${rootPath.replace(/\\/g, '/')}/${lastFrameLocal}` : null,
        })
        // 鉴权端点下载失败警告（2026-11-02 修订5）：产物生成成功但本地落盘失败
        // （如网关 401）——明示用户重试，不静默给死链
        if (dlFailed) {
          emit({
            type: 'node_quality_flags', node_id: nid,
            quality_flags: { [nid]: ['download_failed'] },
          })
        }
      } finally {
        clearInterval(progressTimer)
        // P1 单点取消：节点结束（成败/取消）注销——注册表只持有运行中节点
        nodeCancelMap.delete(nid)
      }
    }))

    emit({ type: 'layer_done', layer: layerIdx, node_ids: layerNodeIds })

    // 依赖闸门：本层失败节点 → 直接下游标记 upstream_failed
    const failedIds = layerNodeIds.filter((id) => {
      const out = nodeOutputs.get(id)
      return out && !out.output_url && !out.plain_text
    })
    for (const e of subEdges) {
      if (failedIds.includes(e.source) && !nodeOutputs.has(e.target) && runSet.has(e.target)) {
        nodeOutputs.set(e.target, { node_type: 'unknown', error: 'upstream_failed' })
      }
    }
  }

  emit({ type: 'workflow_done', completed: nodeOutputs.size })
}
