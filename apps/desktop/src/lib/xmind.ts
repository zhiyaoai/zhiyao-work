import JSZip from 'jszip'
import type { IPureNode } from 'markmap-common'

/** 思维导图节点（工具层与视图层共用） */
export interface MindNode {
  text: string
  children?: MindNode[]
}

export const MINDMAP_MAX_NODES = 800
export const MINDMAP_MAX_TEXT = 200
export const MINDMAP_MAX_DEPTH = 10

let idCounter = 0
function nextId(): string {
  idCounter += 1
  return `zy${idCounter.toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function clampText(t: string): string {
  return t.replace(/\s+/g, ' ').trim().slice(0, MINDMAP_MAX_TEXT)
}

interface OutlineEntry {
  depth: number
  text: string
}

/**
 * 解析 markdown 大纲为扁平条目（标题 + 列表混合）：
 * - `#`~`######` 标题：层级 = # 数量
 * - `-`/`*`/`+`/`1.` 列表：自适应缩进步长（2/4 空格/tab 均可），挂在最近标题之下
 * - 其余非空行跳过
 */
function parseOutlineEntries(md: string): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  let lastHeadingDepth = 0
  let listIndentMap = new Map<number, number>()
  let prevListDepth = 0
  let prevListIndent = -1

  const resetListCtx = () => {
    listIndentMap = new Map()
    prevListDepth = 0
    prevListIndent = -1
  }

  for (const rawLine of md.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ')
    if (!line.trim()) continue
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (heading) {
      lastHeadingDepth = heading[1].length
      resetListCtx()
      entries.push({ depth: lastHeadingDepth, text: clampText(heading[2]) })
      continue
    }
    const list = line.match(/^(\s*)(?:[-*+]|\d{1,3}[.)])\s+(.+?)\s*$/)
    if (list) {
      const indent = list[1].length
      const text = clampText(list[2].replace(/\*\*(.+?)\*\*/g, '$1'))
      let depth: number
      if (listIndentMap.size === 0) {
        depth = (lastHeadingDepth > 0 ? lastHeadingDepth : 0) + 1
      } else if (listIndentMap.has(indent)) {
        depth = listIndentMap.get(indent)!
      } else if (indent > prevListIndent) {
        depth = prevListDepth + 1
      } else {
        let best = -1
        for (const [ind, dep] of listIndentMap) {
          if (ind <= indent && ind > best) best = ind
        }
        depth = best >= 0 ? listIndentMap.get(best)! : 1
      }
      depth = Math.max(1, Math.min(MINDMAP_MAX_DEPTH, depth))
      listIndentMap.set(indent, depth)
      prevListDepth = depth
      prevListIndent = indent
      entries.push({ depth, text })
    }
    // 其余行（正文段落/代码块等）跳过
  }
  return entries
}

/**
 * markdown 大纲 → 思维导图树。
 * 唯一顶层条目时它即根节点；多个顶层条目时包一层虚拟根（fallbackTitle）。
 */
export function parseOutlineMarkdown(md: string, fallbackTitle = '思维导图'): MindNode | null {
  const entries = parseOutlineEntries(md)
  if (entries.length === 0) return null
  const roots: MindNode[] = []
  const stack: { depth: number; node: MindNode }[] = []
  for (const { depth, text } of entries) {
    const node: MindNode = { text }
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) (parent.node.children ??= []).push(node)
    else roots.push(node)
    stack.push({ depth, node })
  }
  if (roots.length === 1) return roots[0]
  return { text: fallbackTitle, children: roots }
}

/** 结构化 nodes 输入归一：首节点为根；多根或空 children 时包虚拟根 */
export function nodesToTree(nodes: unknown, fallbackTitle = '思维导图'): MindNode | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null
  const toNode = (raw: unknown, depth: number): MindNode | null => {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as { text?: unknown; children?: unknown }
    if (typeof obj.text !== 'string' || !obj.text.trim()) return null
    const node: MindNode = { text: clampText(obj.text) }
    if (Array.isArray(obj.children) && obj.children.length > 0 && depth < MINDMAP_MAX_DEPTH) {
      const kids = obj.children.map((c) => toNode(c, depth + 1)).filter((n): n is MindNode => n !== null)
      if (kids.length > 0) node.children = kids
    }
    return node
  }
  const top = nodes.map((n) => toNode(n, 1)).filter((n): n is MindNode => n !== null)
  if (top.length === 0) return null
  if (top.length === 1) return top[0]
  return { text: fallbackTitle, children: top }
}

/** 统计节点数与最大深度 */
export function countTree(root: MindNode): { count: number; depth: number } {
  let count = 0
  let depth = 0
  const walk = (node: MindNode, d: number) => {
    count += 1
    if (d > depth) depth = d
    node.children?.forEach((c) => walk(c, d + 1))
  }
  walk(root, 1)
  return { count, depth }
}

// ---------- xmind 2020+（Zen）格式 ----------

interface XmindTopic {
  id: string
  class: 'topic'
  title: string
  structureClass?: string
  children?: { attached: XmindTopic[] }
}

function toTopic(node: MindNode, isRoot: boolean): XmindTopic {
  const topic: XmindTopic = { id: nextId(), class: 'topic', title: node.text }
  if (isRoot) topic.structureClass = 'map'
  if (node.children?.length) {
    topic.children = { attached: node.children.map((c) => toTopic(c, false)) }
  }
  return topic
}

function fromTopic(topic: unknown): MindNode | null {
  if (!topic || typeof topic !== 'object') return null
  const obj = topic as { title?: unknown; children?: { attached?: unknown } }
  const text = typeof obj.title === 'string' ? obj.title : ''
  if (!text.trim()) return null
  const node: MindNode = { text: text.slice(0, MINDMAP_MAX_TEXT) }
  const attached = obj.children?.attached
  if (Array.isArray(attached) && attached.length > 0) {
    const kids = attached.map(fromTopic).filter((n): n is MindNode => n !== null)
    if (kids.length > 0) node.children = kids
  }
  return node
}

/** MindNode 树 → xmind 2020 格式 zip（base64），可直接被 XMind 打开 */
export async function buildXmindBase64(root: MindNode, sheetTitle = '画布 1'): Promise<string> {
  const sheetId = nextId()
  const content = [
    {
      id: sheetId,
      class: 'sheet',
      title: sheetTitle,
      topicPositioning: 'fixed',
      rootTopic: toTopic(root, true),
    },
  ]
  const metadata = {
    creator: { name: '知钥AI', version: '0.1.0' },
    activeSheetId: sheetId,
  }
  const manifest = { 'file-entries': { 'content.json': {}, 'metadata.json': {} } }
  const zip = new JSZip()
  zip.file('content.json', JSON.stringify(content))
  zip.file('metadata.json', JSON.stringify(metadata))
  zip.file('manifest.json', JSON.stringify(manifest))
  return zip.generateAsync({ type: 'base64', compression: 'DEFLATE' })
}

/** xmind zip（base64）→ { sheet 标题, 树 }；不支持 XMind 8 旧格式（content.xml） */
export async function parseXmindBase64(base64: string): Promise<{ title: string; root: MindNode }> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(base64, { base64: true })
  } catch {
    throw new Error('无法解析文件：不是有效的 xmind 压缩包')
  }
  if (zip.file('content.xml')) {
    throw new Error('XMind 8 旧格式暂不支持预览，请在 XMind 中另存为新版 .xmind 后重试')
  }
  const contentFile = zip.file('content.json')
  if (!contentFile) {
    throw new Error('无效的 xmind 文件：缺少 content.json')
  }
  let sheets: unknown
  try {
    sheets = JSON.parse(await contentFile.async('string'))
  } catch {
    throw new Error('无效的 xmind 文件：content.json 解析失败')
  }
  const sheet = (Array.isArray(sheets) ? sheets[0] : sheets) as
    | { title?: unknown; rootTopic?: unknown }
    | undefined
  const root = fromTopic(sheet?.rootTopic)
  if (!root) {
    throw new Error('无效的 xmind 文件：缺少根主题')
  }
  const title = typeof sheet?.title === 'string' ? sheet.title : ''
  return { title, root }
}

/** MindNode → markmap 渲染树（fold 由视图层另行控制） */
export function toMarkmapNode(node: MindNode): IPureNode {
  return {
    content: node.text,
    children: node.children?.length ? node.children.map(toMarkmapNode) : [],
  }
}
