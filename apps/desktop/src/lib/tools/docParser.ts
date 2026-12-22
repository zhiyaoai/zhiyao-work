/**
 * 客户端文档解析器（parse_document 工具本地化，2026-10 架构下沉）
 *
 * 替代后端 pandas/pypdf/python-docx/python-pptx 解析链路——整个文件 base64
 * 上云再传回的往返被删除，用户文档不再经过服务器（隐私 + 速度）。
 *
 * 输出格式与原后端严格同构（AI 与 edit_document 的锚点协议依赖它）：
 *  - Excel/CSV: "## Sheet: {name} ({rows} 行 × {cols} 列)\n\n| markdown |"
 *  - docx:      "[¶N] 段落"（N=paragraphs 真实序号 1-based，空段占号；
 *               Heading→#，List→-/1.，表格→markdown 表格块）
 *  - pptx:      "--- Slide N ---" 逐页文本
 *  - pdf/text:  "--- Page N ---" / 原文
 *
 * 实现选择：
 *  - Excel/CSV: SheetJS（xlsx 包，已在依赖中）
 *  - docx/pptx: jszip 解包 OOXML 直接读 XML（docx 的 w:p 序号与 python-docx
 *               的 doc.paragraphs 一致——两者都来自 word/document.xml 的
 *               body 直接子节点遍历，这是 ¶N 锚点正确性的根基）
 *  - PDF: pdfjs-dist（Mozilla 官方，worker 走 vite 打包资源）
 */

import * as XLSX from 'xlsx'
import JSZip from 'jszip'

export interface ParsedSheet {
  name: string
  row_count: number
  col_count: number
  markdown: string
  truncated: boolean
}

export interface ParseDocResult {
  format: 'excel' | 'csv' | 'pdf' | 'docx' | 'pptx' | 'text'
  sheets?: ParsedSheet[]
  text?: string
  total_rows?: number
  total_pages?: number
  total_paragraphs?: number
  total_tables?: number
  truncated?: boolean
}

/** 主入口：解析 base64 文件内容。max_rows 与后端语义一致（行数/字符预算） */
export async function parseDocumentBase64(
  fileName: string,
  base64: string,
  maxRows = 200,
): Promise<ParseDocResult> {
  const name = (fileName || '').toLowerCase()
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) return parseExcel(base64, maxRows)
  if (name.endsWith('.csv')) return parseCsv(base64, maxRows)
  if (name.endsWith('.pdf')) return parsePdf(base64, maxRows)
  if (name.endsWith('.docx')) return parseDocx(base64, maxRows)
  if (name.endsWith('.pptx')) return parsePptx(base64, maxRows)
  return parseText(base64, maxRows)
}

/* ============ Excel（SheetJS） ============ */

function parseExcel(base64: string, maxRows: number): ParseDocResult {
  const wb = XLSX.read(base64, { type: 'base64' })
  const sheets: ParsedSheet[] = []
  let total = 0
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName]
    const rows: unknown[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false })
    const rowCount = rows.length
    const truncated = rowCount > maxRows
    const head = rows.slice(0, maxRows)
    sheets.push({
      name: sheetName,
      row_count: rowCount,
      col_count: Math.max(0, ...head.map((r) => r.length)),
      markdown: rowsToMarkdown(head),
      truncated,
    })
    total += rowCount
  }
  return {
    format: 'excel',
    sheets,
    total_rows: total,
    truncated: sheets.some((s) => s.truncated),
  }
}

function parseCsv(base64: string, maxRows: number): ParseDocResult {
  const wb = XLSX.read(base64, { type: 'base64', raw: false })
  const ws = wb.Sheets[wb.SheetNames[0]]
  const rows: unknown[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false })
  const truncated = rows.length > maxRows
  const head = rows.slice(0, maxRows)
  return {
    format: 'csv',
    sheets: [{
      name: 'Sheet1',
      row_count: rows.length,
      col_count: Math.max(0, ...head.map((r) => r.length)),
      markdown: rowsToMarkdown(head),
      truncated,
    }],
    total_rows: rows.length,
    truncated,
  }
}

function rowsToMarkdown(rows: unknown[][]): string {
  if (!rows.length) return ''
  const width = Math.max(...rows.map((r) => r.length))
  const esc = (v: unknown) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    '| ' + rows[0].concat(Array(width - rows[0].length).fill('')).map(esc).join(' | ') + ' |',
    '| ' + Array(width).fill('---').join(' | ') + ' |',
  ]
  for (const r of rows.slice(1)) {
    const padded = r.concat(Array(width - r.length).fill(''))
    lines.push('| ' + padded.map(esc).join(' | ') + ' |')
  }
  return lines.join('\n')
}

/* ============ docx（jszip 解包 OOXML） ============ */

async function parseDocx(base64: string, maxRows: number): Promise<ParseDocResult> {
  const zip = await JSZip.loadAsync(base64, { base64: true })
  const xmlFile = zip.file('word/document.xml')
  if (!xmlFile) throw new Error('非法 docx：缺少 word/document.xml')
  const xml = await xmlFile.async('string')
  const doc = new DOMParser().parseFromString(xml, 'application/xml')

  const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const body = doc.getElementsByTagNameNS(NS_W, 'body')[0]
  if (!body) throw new Error('非法 docx：body 节点缺失')

  const outLines: string[] = []
  const maxChars = maxRows * 200
  let totalChars = 0
  let pIdx = 0
  let tIdx = 0
  let truncated = false

  // 与 python-docx 相同的遍历：body 直接子节点顺序（w:p 段落 / w:tbl 表格）
  for (const child of Array.from(body.childNodes)) {
    const el = child as Element
    if (el.localName === 'p') {
      pIdx += 1
      // 段落文本 = 所有 w:t 文本节点连接（python-docx para.text 同构）
      const texts = Array.from(el.getElementsByTagNameNS(NS_W, 't')).map((t) => t.textContent ?? '')
      const text = texts.join('').trim()
      // 样式名（w:pStyle val，如 Heading1 → python-docx "Heading 1" 风格映射）
      const styleEl = el.getElementsByTagNameNS(NS_W, 'pStyle')[0]
      const style = styleEl?.getAttributeNS(NS_W, 'val') ?? ''
      const line = docxParaToMarkdown(text, style)
      if (line) {
        outLines.push(`[¶${pIdx}] ${line}`)
        totalChars += line.length
      }
    } else if (el.localName === 'tbl') {
      tIdx += 1
      const md = docxTableToMarkdown(el, NS_W)
      if (md) {
        const block = `**表格 ${tIdx}**（表格内段落无 ¶ 编号，编辑请走 replace_text）\n\n${md}`
        outLines.push(block)
        totalChars += block.length
      }
    }
    if (totalChars >= maxChars) { truncated = true; break }
  }

  let text = outLines.join('\n\n')
  if (truncated) text = text.slice(0, maxChars) + '\n\n...(已截断)'
  return {
    format: 'docx',
    text,
    total_paragraphs: pIdx,
    total_tables: tIdx,
    total_rows: pIdx,
    truncated,
  }
}

function docxParaToMarkdown(text: string, style: string): string {
  if (!text) return ''
  // w:pStyle 的 val 是 "Heading1" 形态（无空格）；python-docx 的 style.name
  // 是 "Heading 1"——这里归一化处理两种形态
  const m = style.match(/^(?:Heading)\s*(\d)?$/i)
  if (m) {
    const level = Math.max(1, Math.min(6, Number(m[1] ?? 1)))
    return `${'#'.repeat(level)} ${text}`
  }
  if (/^Title$/i.test(style)) return `# ${text}`
  if (/^ListParagraph$/i.test(style)) return `- ${text}`
  return text
}

function docxTableToMarkdown(tbl: Element, NS_W: string): string {
  const rowsEl = Array.from(tbl.getElementsByTagNameNS(NS_W, 'tr'))
  const rows: string[][] = []
  for (const tr of rowsEl) {
    const cells = Array.from(tr.getElementsByTagNameNS(NS_W, 'tc')).map((tc) =>
      Array.from(tc.getElementsByTagNameNS(NS_W, 't')).map((t) => t.textContent ?? '').join('').trim().replace(/\n/g, ' ').replace(/\|/g, '\\|'),
    )
    if (cells.length) rows.push(cells)
  }
  if (!rows.length) return ''
  const width = Math.max(...rows.map((r) => r.length))
  for (const r of rows) while (r.length < width) r.push('')
  const lines = [
    '| ' + rows[0].join(' | ') + ' |',
    '| ' + Array(width).fill('---').join(' | ') + ' |',
  ]
  for (const r of rows.slice(1)) lines.push('| ' + r.join(' | ') + ' |')
  return lines.join('\n')
}

/* ============ pptx（jszip 解包 OOXML） ============ */

async function parsePptx(base64: string, maxRows: number): Promise<ParseDocResult> {
  const zip = await JSZip.loadAsync(base64, { base64: true })
  const maxChars = maxRows * 200
  const slidesText: string[] = []
  let totalChars = 0
  let truncated = false

  const slideFiles = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/)![1])
      const nb = Number(b.match(/slide(\d+)\.xml/)![1])
      return na - nb
    })

  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.files[slideFiles[i]].async('string')
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    // a:t 文本节点按出现顺序提取（与 python-pptx 的 text_frame 顺序一致）
    const texts = Array.from(doc.getElementsByTagName('*'))
      .filter((el) => el.localName === 't')
      .map((el) => (el.textContent ?? '').trim())
      .filter(Boolean)
    if (!texts.length) continue
    const block = `--- Slide ${i + 1} ---\n${texts.join('\n')}`
    slidesText.push(block)
    totalChars += block.length
    if (totalChars >= maxChars) { truncated = true; break }
  }

  let text = slidesText.join('\n\n')
  if (truncated) text = text.slice(0, maxChars) + '\n\n...(已截断)'
  return {
    format: 'pptx',
    text,
    total_pages: slideFiles.length,
    total_rows: slidesText.length,
    truncated,
  }
}

/* ============ PDF（pdfjs-dist） ============ */

async function parsePdf(base64: string, maxRows: number): Promise<ParseDocResult> {
  const pdfjs = await import('pdfjs-dist')
  // Electron 渲染进程：用打包内置 worker（vite-plugin-electron 会随 dist 带出）
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()

  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
  const doc = await pdfjs.getDocument({ data: bytes }).promise
  const maxChars = maxRows * 200
  const pagesText: string[] = []
  let totalChars = 0
  let truncated = false

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i)
    const content = await page.getTextContent()
    const txt = content.items
      .map((it) => ('str' in it ? it.str : ''))
      .join('')
      .trim()
    if (!txt) continue
    pagesText.push(`--- Page ${i} ---\n${txt}`)
    totalChars += txt.length
    if (totalChars >= maxChars) { truncated = true; break }
  }

  let text = pagesText.join('\n\n')
  if (truncated) text = text.slice(0, maxChars) + '\n\n...(已截断)'
  return {
    format: 'pdf',
    text,
    total_pages: doc.numPages,
    total_rows: pagesText.length,
    truncated,
  }
}

/* ============ 纯文本 ============ */

function parseText(base64: string, maxRows: number): ParseDocResult {
  const bin = atob(base64)
  const maxChars = maxRows * 200
  const truncated = bin.length > maxChars
  return {
    format: 'text',
    text: truncated ? bin.slice(0, maxChars) + '\n\n...(已截断)' : bin,
    total_rows: bin.split('\n').length,
    truncated,
  }
}
