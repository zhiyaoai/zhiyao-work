/**
 * 工作流自动分组引擎（2026-11-04 方案：连通分量 = .zyflow 文件）
 *
 * 文件是画板状态的派生物：每次写盘按 edges 计算 wf 节点连通分量，
 * 每个分量落一个 .zyflow 文件。断线/撤销后下一次写盘自然恢复，无需独立记账。
 *
 * 纯函数集（无 store 依赖，可单测）：
 * 1. computeFlowGroups   —— 节点+边 → 连通分量分组（孤立节点自成一组）
 * 2. groupSrcFlowVote    —— 组 → 旧文件名沿用票（srcFlow 多数决 + 顺序仲裁）
 * 3. freshBaseFor        —— 组 → 新文件名基名（代表节点标题 > 类型中文名）
 * 4. pickRepresentNode   —— 组 → 代表节点（命名权重：shot 编号 > 自定义标题）
 */
import type { Edge, Node } from '@xyflow/react'

/** 默认标题表（createDefaultCanvasNodeData 的 DEFAULT_NODE_TITLE 同源口径）——
 *  标题命中默认值视为"未起名"，不作为代表节点候选 */
const DEFAULT_TITLES: Record<string, string> = {
  text: '文本节点',
  note: '注释',
  image: '图像节点',
  video: '视频节点',
  audio: '音频节点',
  stitch: '成片节点',
}

/** nodeType → 中文名（文件名兜底用：无有意义标题的组） */
export const NODE_TYPE_CN: Record<string, string> = {
  text: '文本',
  note: '注释',
  image: '图像',
  video: '视频',
  audio: '音频',
  stitch: '成片',
}

/** 节点标题是否为默认占位（编号后缀如「图像节点1」也算——numberedTitle 产物） */
function isDefaultTitle(title: unknown, nodeType: unknown): boolean {
  if (typeof title !== 'string') return true
  const base = DEFAULT_TITLES[String(nodeType ?? '')] ?? ''
  if (!base) return false
  // 「图像节点」或「图像节点2」（自动编号）都视为未起名
  return title === base || (title.startsWith(base) && /^\d+$/.test(title.slice(base.length)))
}

/** 标题是否为「基名+自动编号」形态（图像节点1/2/3…）。
 *  命名规则修正（验收反馈第五轮）：这类标题也是节点名，参与文件命名——
 *  否则全默认组兜底类型中文名，多组撞名避让导致目录乱跳 */
function hasNumberedTitle(title: unknown, nodeType: unknown): boolean {
  if (typeof title !== 'string') return false
  const base = DEFAULT_TITLES[String(nodeType ?? '')] ?? ''
  if (!base) return false
  return title.startsWith(base) && /^\d+$/.test(title.slice(base.length))
}

/* ────────────────────────────────────────────────────────────
 * 1. 连通分量分组（并查集；边数远小于节点数，O(n α) 足够）
 * ──────────────────────────────────────────────────────────── */

export interface FlowGroup {
  /** 组内节点（按画板序稳定——分组结果顺序确定，命名仲裁依赖它） */
  nodes: Array<Node<Record<string, unknown>>>
  /** 组内节点 id 集（edges 过滤用） */
  ids: Set<string>
}

/** wf 节点 + 边 → 连通分量组列表。孤立节点自成一组（单节点文件） */
export function computeFlowGroups(
  wfNodes: Array<Node<Record<string, unknown>>>,
  edges: Edge[],
): FlowGroup[] {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)!
    // 路径压缩（迭代式，避免深递归）
    let c = x
    while (parent.get(c) !== c) {
      const next = parent.get(c)!
      parent.set(c, r)
      c = next
    }
    return r
  }
  const union = (a: string, b: string) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  for (const n of wfNodes) parent.set(n.id, n.id)
  for (const e of edges) {
    if (parent.has(e.source) && parent.has(e.target)) union(e.source, e.target)
  }
  const byRoot = new Map<string, FlowGroup>()
  for (const n of wfNodes) {
    const root = find(n.id)
    let g = byRoot.get(root)
    if (!g) {
      g = { nodes: [], ids: new Set() }
      byRoot.set(root, g)
    }
    g.nodes.push(n)
    g.ids.add(n.id)
  }
  return [...byRoot.values()]
}

/* ────────────────────────────────────────────────────────────
 * 2. 旧文件名沿用票（方案 §1 规则 2：大的组保留原文件名）
 * ──────────────────────────────────────────────────────────── */

/** 组内 srcFlow 多数决 → 沿用候选。
 *  同票时取组内先出现者（画板序——Map 迭代序=插入序=组内出现序，先见者保持）。
 *  无任何 srcFlow 返回 null（新组，走 freshBaseFor 起新名） */
export function groupSrcFlowVote(
  group: FlowGroup,
): { src: string; votes: number } | null {
  const counts = new Map<string, number>()
  for (const n of group.nodes) {
    const src = (n.data as { srcFlow?: string } | undefined)?.srcFlow
    if (typeof src === 'string' && src) {
      counts.set(src, (counts.get(src) ?? 0) + 1)
    }
  }
  let best: string | null = null
  let bestVotes = 0
  for (const [src, v] of counts) {
    // 多数票覆盖；同票不覆盖（先出现者胜——初始 bestVotes=0，首条 v≥1 必进入）
    if (v > bestVotes || best === null) {
      best = src
      bestVotes = v
    }
  }
  return best ? { src: best, votes: bestVotes } : null
}

/* ────────────────────────────────────────────────────────────
 * 3/4. 新文件名基名与代表节点（方案 §1 规则 1/3）
 * ──────────────────────────────────────────────────────────── */

/** 节点类型权重（代表节点优先级：video(shot)>stitch>image>其余）。
 *  note 权重 0 且标题几乎总是默认——自然沉底，不抢命名 */
const REPRESENT_WEIGHT: Record<string, number> = {
  video: 5,
  stitch: 4,
  image: 3,
  text: 2,
  audio: 2,
  note: 0,
}

/** 选组代表节点（文件命名）：优先有 shot 编号的 video / 标题非默认的节点；
 *  权重同分时取先出现者（画板序稳定，避免文件名抖动） */
export function pickRepresentNode(
  nodes: Array<Node<Record<string, unknown>>>,
): Node<Record<string, unknown>> | undefined {
  let best: Node<Record<string, unknown>> | undefined
  let bestScore = -1
  for (const n of nodes) {
    const d = n.data ?? {}
    const nodeType = String(d.nodeType ?? '')
    let score = REPRESENT_WEIGHT[nodeType] ?? 1
    if (typeof d.shotIndex === 'number') score += 10 // 有编号的镜头节点最能代表"这条工作流"
    // 命名规则修正（验收反馈第五轮）：自动编号标题（图像节点1/2…）也是节点
    // 名——参与命名（否则全默认组兜底类型中文名，撞名避让乱跳）。自定义标题
    // （非「基名+编号」形态）仍最优先
    if (!isDefaultTitle(d.title, nodeType)) score += 6
    else if (hasNumberedTitle(d.title, nodeType)) score += 3
    if (score > bestScore) {
      bestScore = score
      best = n
    }
  }
  return best
}

/** 标题 → 文件名 slug（与 localExecutor.slugifyTitle 同族规则：Windows 非法字符/
 *  emoji/控制字符清洗、分隔符归一、NTFS 尾陷阱防护、40 字符截断） */
export function flowFileSlug(title: string): string {
  let cleaned = String(title ?? '')
  cleaned = cleaned.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{0000}-\u{001F}]/gu, '')
  cleaned = cleaned.replace(/[\\/:*?"<>|：·—，。？！（）() ]/g, '-')
  cleaned = cleaned.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').replace(/[.\s]+$/, '').slice(0, 40).replace(/[.\s-]+$/, '')
  return cleaned
}

/** 组 → 新文件名基名（不含扩展名/避让序号；不含目录前缀）。
 *  代表节点标题（非默认）> 代表节点编号标题（图像节点1）> 组内首个非 note
 *  节点的类型中文名 > "工作流"——编号标题也是节点名，名实一致 */
export function freshBaseFor(group: FlowGroup): string {
  const rep = pickRepresentNode(group.nodes)
  if (rep) {
    const d = rep.data ?? {}
    const nodeType = String(d.nodeType ?? '')
    if (!isDefaultTitle(d.title, nodeType)) {
      const slug = flowFileSlug(String(d.title))
      if (slug) return slug
    }
    // 编号标题（图像节点1）：也是有效节点名（验收反馈第五轮）
    if (hasNumberedTitle(d.title, nodeType)) {
      const slug = flowFileSlug(String(d.title))
      if (slug) return slug
    }
    const named = group.nodes.find((n) => String(n.data?.nodeType ?? '') !== 'note')
    const type = String(named?.data?.nodeType ?? nodeType ?? 'text')
    return NODE_TYPE_CN[type] ?? '工作流'
  }
  return '工作流'
}

/* ────────────────────────────────────────────────────────────
 * 5. 文件树扫描（新文件名防覆盖用户手工文件）
 * ──────────────────────────────────────────────────────────── */

/** 树节点最小结构（FileNode 结构子集——lib 层不依赖 UI 类型） */
interface TreeLike {
  name: string
  kind: string
  children?: TreeLike[]
}

/** 递归收集树上全部 .zyflow 相对路径（新文件名占用判定用：
 *  自动分组起新名时不得覆盖用户手工创建、从未铺开的同名文件） */
export function collectZyflowPaths(
  node: TreeLike | null | undefined,
  out: Set<string>,
  prefix = '.',
): void {
  if (!node) return
  for (const child of node.children ?? []) {
    const p = prefix === '.' ? child.name : `${prefix}/${child.name}`
    if (child.kind === 'dir') collectZyflowPaths(child, out, p)
    else if (child.name.toLowerCase().endsWith('.zyflow')) out.add(p)
  }
}
