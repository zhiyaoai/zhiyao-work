/**
 * 上游引用绑定区（对标即梦/Seedance 官方 @引用语法）：连线后把参数绑定
 * 写入下游节点 prompt **开头**，正文用 @图片N 引用参考图。
 *
 * 格式（v4，头部绑定区，2026-09 显示=发送 协议收口）：
 *   图片1是首帧：本段视频从该画面继续（上段尾帧，画面无缝衔接）  ← continuity 边占图片1（去剧情化文案）
 *   图片N是{桶名}（相似度{weight}%）：{源标题}  ← 权重百分比入文案（≠100 时）
 *   图片N是{桶名}：{源标题}                    ← 权重 100（默认）时省略
 *   音频N：{源标题}                            ← 音频上游（正文 @音频N 引用）
 *
 * v4（2026-09 尾帧协议收口）：continuity 首帧不再是"无编号尾注行"（v3 的
 * 「尾帧链：xxx」），而是正式占图片1——参考图从图片2 起编号。目的：节点上
 * 显示的 prompt = provider 发送的 prompt = 模型理解的编号，三层一致；
 * 后端 seedance 看到新格式行即原样发送（尾帧图插 image[0] 对齐图片1 声明）。
 * 编号从连线那一刻锁死，不再随上游执行状态变化（旧 v3 会从"延长模式"翻转
 * 为"尾帧链"，中途变号导致正文 @图片N 全部作废）。
 *
 * v3 权重语义保留：后端各 provider 对 weight 的消费并不统一
 * （agnes/replicate/cyberbara 传原生 character_weight/style_weight，但仅限
 * 角色/风格两条边；seedance/openai_compat 完全忽略）。把权重写进绑定行文案
 * 是唯一对所有模型生效的通道：`相似度80%` 语义等价 Midjourney --cw，多模态
 * 模型对 prompt 中的相似度描述有良好遵循。100%（默认）省略保持文案干净。
 *
 * 编号对齐（关键）：图片1=continuity 首帧（如有），其后按桶序
 *   character → prop → scene → reference → style 连续编号，
 *   桶内按标题数值升序——与后端 collect_ref_images 按绑定区声明重排对齐
 *   （绑定区是编号唯一事实源，数组服从声明）。
 *
 * context 边的 image 上游不写绑定行（走文本上下文通道，不进参考数组；
 * 需要图参考时应使用 reference 边）。
 *
 * 绑定区始终位于 prompt 最前；正文在后。删线/删节点/改边类型时全量重算。
 * 旧版（v3「尾帧链/首帧锚定/延长模式」行、v1 末尾「{标题}（{语义}）=角色N」行）
 * 在重算时自动迁移剥离。
 */
import type { Edge, Node } from '@xyflow/react'
import type { CanvasEdgeType, CanvasNodeType } from './types'

/** 边语义 → 绑定区行中的桶名（即梦语义词；顺序即参考数组顺序） */
const REF_BUCKET: Partial<Record<CanvasEdgeType, string>> = {
  character: '角色',
  prop: '道具',
  scene: '场景',
  reference: '参考图',
  style: '风格',
}

/** 桶间顺序：与后端 resolve_node_inputs → provider all_refs 合并顺序对齐
 *  （character_refs → prop/scene/reference 合并桶 → style_refs） */
const BUCKET_ORDER: Partial<Record<CanvasEdgeType, number>> = {
  character: 0,
  prop: 1,
  scene: 2,
  reference: 3,
  style: 4,
}

/** 是否媒体下游（绑定区只写入 image/video/audio 节点的 prompt） */
export function isMediaNode(nodeType: CanvasNodeType | string | undefined): boolean {
  return nodeType === 'image' || nodeType === 'video' || nodeType === 'audio'
}

/** 标题自然序（数值感知：「图像节点2」<「图像节点10」） */
const titleNumericAsc = (a: string, b: string): number =>
  a.localeCompare(b, 'zh-Hans-CN', { numeric: true })

/** 计算某下游节点应携带的绑定区行列表（媒体上游、跨桶连续编号）
 *  v4（2026-09 显示=发送协议）：continuity 上游占图片1（首帧），参考图从
 *  图片2 起编号——编号从连线锁死，不随上游执行状态翻转 */
export function buildRefLines(targetId: string, nodes: Node[], edges: Edge[]): string[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]))
  const incoming = edges.filter((e) => e.target === targetId)
  const mediaEdges = incoming
    .map((e) => {
      const src = nodeMap.get(e.source)
      if (!src) return null
      const nt = (src.data as { nodeType?: CanvasNodeType } | undefined)?.nodeType
        ?? ((src.type !== 'wf' ? src.type : undefined) as CanvasNodeType | undefined)
      if (nt !== 'image' && nt !== 'audio' && nt !== 'video') return null
      const d = (e.data ?? {}) as { edgeType?: CanvasEdgeType; weight?: number }
      const et = d.edgeType ?? 'context'
      const w = typeof d.weight === 'number' ? d.weight : 100
      return { src, nt, et, w }
    })
    .filter((x): x is { src: Node; nt: 'image' | 'audio' | 'video'; et: CanvasEdgeType; w: number } => x !== null)

  // 图片桶（进参考数组）：character/prop/scene/reference/style，context 不入
  const imageBuckets = new Map<CanvasEdgeType, Array<{ src: Node; et: CanvasEdgeType; w: number }>>()
  const audioSources: Node[] = []
  const continuitySources: Array<{ src: Node; nt: 'image' | 'video' }> = []
  for (const { src, nt, et, w } of mediaEdges) {
    if (nt === 'audio') {
      audioSources.push(src)
    } else if (et === 'continuity' && (nt === 'image' || nt === 'video')) {
      continuitySources.push({ src, nt })
    } else if (nt === 'image' && et in REF_BUCKET) {
      if (!imageBuckets.has(et)) imageBuckets.set(et, [])
      imageBuckets.get(et)!.push({ src, et, w })
    }
    // context 边的 image 上游：不写绑定行（不进参考数组）
  }

  const lines: string[] = []
  // v4 首帧占图片1：continuity 上游排在绑定区最前（多条 continuity 时按标题
  // 数值升序，第 1 条占图片1，其余条目依次 2、3…——多 continuity 极罕见，
  // 后端只取第一条作首帧，其余为声明性文案）
  continuitySources.sort((a, b) =>
    titleNumericAsc(
      ((a.src.data as { title?: string } | undefined)?.title as string) || '',
      ((b.src.data as { title?: string } | undefined)?.title as string) || '',
    ),
  )
  for (const { src } of continuitySources) {
    // 行文案去剧情化（2026-09）：源标题是给人看的剧情描述（"段2·手机被卖·…"），
    // 生成模型无"段"概念，剧情词会被误读（以为画面内容是"手机被卖"/时间点在第2段）。
    // 绑定区是协议行——只写指令语义；剧情级衔接描述由 AI 写在正文【组接与尾帧】段
    lines.push(`图片1是首帧：本段视频从该画面继续（上段尾帧，画面无缝衔接）`)
  }
  // 图片桶：桶间按 BUCKET_ORDER 排（与后端参考数组序一致），桶内按标题数值升序；
  // 图片编号跨桶连续（continuity 占图片1 后从图片2 起）——与即梦「图片2是角色XX」同构
  const sortedBuckets = [...imageBuckets.entries()].sort(
    (a, b) => (BUCKET_ORDER[a[0]] ?? 9) - (BUCKET_ORDER[b[0]] ?? 9),
  )
  let imgNo = continuitySources.length > 0 ? 1 : 0
  for (const [et, items] of sortedBuckets) {
    items.sort((a, b) =>
      titleNumericAsc(
        ((a.src.data as { title?: string } | undefined)?.title as string) || '',
        ((b.src.data as { title?: string } | undefined)?.title as string) || '',
      ),
    )
    const bucket = REF_BUCKET[et] ?? '参考图'
    for (const item of items) {
      imgNo += 1
      const title = ((item.src.data as { title?: string } | undefined)?.title as string) || ''
      const wPart = item.w !== 100 && item.w > 0 ? `（相似度${item.w}%）` : ''
      lines.push(`图片${imgNo}是${bucket}${wPart}：${title}`)
    }
  }
  // 音频桶：编号独立（@音频N），按标题数值升序
  audioSources.sort((a, b) =>
    titleNumericAsc(
      ((a.data as { title?: string } | undefined)?.title as string) || '',
      ((b.data as { title?: string } | undefined)?.title as string) || '',
    ),
  )
  audioSources.forEach((src, i) => {
    const title = ((src.data as { title?: string } | undefined)?.title as string) || ''
    lines.push(`音频${i + 1}：${title}`)
  })
  return lines
}

/** 绑定区/旧版引用行整行匹配：
 *  v4 头部行：图片1是首帧：xxx（…）← continuity 占图片1（显示=发送协议）
 *  v3 头部行：图片N是{桶名}（相似度M%）：xxx / 图片N是{桶名}：xxx /
 *    音频N：xxx / 尾帧链：xxx（…）/ 延长模式：xxx（…）/ 首帧锚定：xxx
 *  v1 末尾行（升级迁移用）：{标题}（{语义}）=角色N / {标题}=图N 等
 *  粘连容错（2026-09 实测 bug）：「延长模式：xxx（…）【标题】xxx」——标题追加
 *  粘到行尾导致整行不匹配，重算不剥离旧行 → 新旧行叠加。匹配放宽为
 *  括号后允许任意尾缀（粘连内容会在剥离时整行丢弃，正文以最新重算为准）
 *  P0（2026-09 v3 崩溃修复）：v3 相似度段必须纳入识别——漏掉时新行不被当
 *  绑定行剥离，订阅重算把整段 prompt 当正文反复前插，无限 setState 卡死 UI */
export function isRefLine(line: string): boolean {
  return /^图片\d+是首帧：.+$/.test(line)
    || /^图片\d+是(角色|道具|场景|参考图|风格)(（相似度\d+%）)?：.+$/.test(line)
    || /^音频\d+：.+$/.test(line)
    || /^首帧锚定：.+$/.test(line)
    || /^尾帧链：.+/.test(line)
    || /^延长模式：.+$/.test(line)
    || /^(.{1,60}?)(（[^（）]{2,8}）)?=(角色|道具|场景|风格|参考|首帧|图|音)\d+$/.test(line)
}

/** 对一个 prompt 应用期望的绑定区（头部区块替换 + 旧版末尾行迁移剥离；正文不动）
 *  返回 null 表示无需变化（幂等收敛，避免无效 set 触发重渲染/落盘） */
export function applyRefLines(prompt: string, want: string[]): string | null {
  const lines = (prompt || '').split('\n')
  // 剥离头部 v2 绑定行
  let head = 0
  while (head < lines.length && isRefLine(lines[head])) head++
  // 剥离尾部 v1 引用行（旧版迁移）
  let tail = lines.length
  while (tail > head && isRefLine(lines[tail - 1])) tail--
  const userPart = lines.slice(head, tail).join('\n')
  const curBlock = lines.slice(0, head)
  if (curBlock.join('\n') === want.join('\n')) return null
  return [...want, ...(userPart ? [userPart] : [])].join('\n')
}

/** 为新建图像/音频节点生成带编号的标题（图像节点1、2…；编号取现有最大值+1） */
export function numberedTitle(base: string, existing: Array<{ title?: string }>): string {
  let max = 0
  for (const n of existing) {
    const m = new RegExp(`^${base}(\\d+)$`).exec(n.title || '')
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `${base}${max + 1}`
}
