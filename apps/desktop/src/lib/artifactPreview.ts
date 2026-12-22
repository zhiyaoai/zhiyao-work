/**
 * 制品流式预览文本（AI 自动生成可视化 · PRD §7 扩展）
 *
 * 背景：服务端 tool_calls 是一次性结构化到达（无参数级增量流），
 * 二进制制品（docx/xlsx/pptx/xmind）打包前无法半成品渲染。
 * 方案：参数已在手——把结构化参数转成 markdown 文本，复用 C1 的
 * artifactStream 分片播放器逐字流入节点（DocStreamView 渲染），
 * 打包落盘完成后 streamText 清空，节点切真实渲染器（Univer/SheetView…）。
 * 用户视角：AI 新建文档/表格/PPT 时，画板节点里内容逐字长出来。
 */

type Args = Record<string, unknown>

/** docx section（create_docx/edit_document 的 blocks 元素）→ 文本行 */
function docxSectionLines(sec: Args, out: string[]): void {
  const type = typeof sec.type === 'string' ? sec.type : 'paragraph'
  const text = typeof sec.text === 'string' ? sec.text : ''
  if (type === 'heading') {
    const level = typeof sec.level === 'number' ? Math.min(Math.max(sec.level, 1), 4) : 1
    out.push(`${'#'.repeat(level)} ${text}`)
  } else if (type === 'table' && Array.isArray(sec.rows)) {
    const rows = sec.rows as unknown[][]
    const first = rows[0] ?? []
    out.push(`| ${first.map((c) => String(c ?? '')).join(' | ')} |`)
    if (rows.length > 1) out.push(`| ${'—'.repeat(Math.max(first.length, 1) * 4)} |`)
    for (const row of rows.slice(1, 12)) {
      out.push(`| ${row.map((c) => String(c ?? '')).join(' | ')} |`)
    }
    if (rows.length > 13) out.push(`… 共 ${rows.length} 行`)
  } else if (text) {
    out.push(text)
  }
}

/** xmind 节点树（create_mindmap 的 nodes）递归 → 大纲文本 */
function mindNodesLines(node: Args, depth: number, out: string[]): void {
  const title = typeof node.title === 'string' ? node.title : typeof node.name === 'string' ? node.name : ''
  if (title) out.push(`${'  '.repeat(depth)}${depth === 0 ? '# ' : '- '}${title}`)
  const children = Array.isArray(node.children) ? (node.children as Args[]) : []
  for (const c of children.slice(0, 8)) mindNodesLines(c, depth + 1, out)
}

/**
 * 工具参数 → 流式预览文本；空串表示无预览（节点只显示生成中徽标）
 */
export function artifactPreviewText(tool: string, args: Args): string {
  const out: string[] = []

  if (tool === 'create_docx' || tool === 'edit_document') {
    const paper = (typeof args.paper === 'object' && args.paper !== null ? args.paper : null) as Args | null
    if (paper && typeof paper.title === 'string' && paper.title) out.push(`# ${paper.title}`)
    const blocks: Args[] = Array.isArray(args.sections)
      ? (args.sections as Args[])
      : Array.isArray(args.append_blocks)
        ? (args.append_blocks as Args[])
        : Array.isArray(args.insert_blocks)
          ? (args.insert_blocks as Args[])
          : []
    for (const sec of blocks) docxSectionLines(sec, out)
  } else if (tool === 'create_excel') {
    const sheets = Array.isArray(args.sheets) ? (args.sheets as Args[]) : []
    for (const sh of sheets) {
      out.push(`## ${typeof sh.name === 'string' && sh.name ? sh.name : 'Sheet'}`)
      const rows = Array.isArray(sh.rows) ? (sh.rows as unknown[][]) : []
      for (const row of rows.slice(0, 25)) {
        out.push(`| ${row.map((c) => String(c ?? '')).join(' | ')} |`)
      }
      if (rows.length > 25) out.push(`… 共 ${rows.length} 行`)
    }
  } else if (tool === 'create_ppt') {
    const slides = Array.isArray(args.slides) ? (args.slides as Args[]) : []
    slides.forEach((s, i) => {
      const title = typeof s.title === 'string' ? s.title : `第 ${i + 1} 页`
      out.push(`## ${i + 1}. ${title}`)
      const bullets = Array.isArray(s.bullets) ? s.bullets : []
      for (const b of bullets) {
        out.push(`- ${typeof b === 'string' ? b : String((b as Args)?.text ?? '')}`)
      }
    })
  } else if (tool === 'create_mindmap') {
    if (typeof args.outline === 'string' && args.outline.trim()) {
      out.push(args.outline.trim())
    } else if (Array.isArray(args.nodes)) {
      for (const n of args.nodes as Args[]) mindNodesLines(n, 0, out)
    }
  } else if (tool === 'write_file' || tool === 'create_file' || tool === 'edit_file') {
    return typeof args.content === 'string' ? args.content : ''
  }

  return out.join('\n')
}
