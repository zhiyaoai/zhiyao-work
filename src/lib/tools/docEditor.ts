/**
 * 客户端文档编辑引擎（edit_document 工具本地化，2026-10 架构下沉）
 *
 * 替代后端 openpyxl/python-docx/python-pptx 编辑链路——整文件 base64 上云、
 * 云端改、整文件传回的往返被删除，用户文档不再经过服务器。
 *
 * 语义与后端严格对齐（AI 的工具协议不变）：
 *  - Excel: edit_cell / fill_rows（SheetJS 读改写，null 跳过保留原值）
 *  - Word:  append_paragraph / append_blocks / insert_blocks / delete_paragraph /
 *           set_style / replace_paragraph / replace_text（jszip 解包 word/document.xml
 *           做 XML 手术，¶N 锚点口径与 docParser 的 parseDocx 完全一致）
 *  - PPT:   replace_text / set_title / append_slide / delete_slide / set_notes
 *           （jszip 解包 ppt/slides/*.xml + presentation.xml）
 *
 * 保真边界（如实声明）：段落/文本级编辑保留原有 XML 节点（run 格式、表格结构
 * 原样保留）；append_blocks 生成的新块使用本项目 create_docx 同款视觉规范
 * （蓝底白字表头 + 斑马纹表格）。
 */

import * as XLSX from 'xlsx'
import JSZip from 'jszip'

export interface EditDocParams {
  operation: string
  sheet?: string | null
  cell?: string | null
  value?: string | number | null
  rows?: unknown[][] | null
  text?: string | null
  style?: string | null
  find?: string | null
  replace?: string | null
  blocks?: unknown[] | null
  after?: string | null
  slideIndex?: number | null
  paraIndex?: number | null
  bullets?: string[] | null
  notes?: string | null
}

export interface EditDocResult {
  fileBase64: string
  summary: string
}

/** 主入口：编辑 base64 文件，返回编辑后的新 base64。fileName 用于识别格式 */
export async function editDocumentBase64(
  fileName: string,
  base64: string,
  p: EditDocParams,
): Promise<EditDocResult> {
  const name = (fileName || '').toLowerCase()
  if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) return editExcel(base64, p)
  if (name.endsWith('.docx')) return editDocx(base64, p)
  if (name.endsWith('.pptx')) return editPptx(base64, p)
  throw new Error(`暂不支持编辑该格式（仅 .xlsx/.xlsm/.docx/.pptx）: ${fileName}`)
}

/* ============ Excel（SheetJS） ============ */

/** 数值智能转换：纯数字字符串写为数值（可参与公式）；前导零保持文本（与后端 _smart_cell_value 一致） */
function smartCellValue(val: unknown): string | number {
  if (typeof val === 'string' && /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(val)) {
    return val.includes('.') ? parseFloat(val) : parseInt(val, 10)
  }
  return val as string
}

function colToIndex(col: string): number {
  let n = 0
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

function indexToCol(n: number): string {
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function editExcel(base64: string, p: EditDocParams): EditDocResult {
  if (p.operation !== 'edit_cell' && p.operation !== 'fill_rows') {
    throw new Error(`Excel 不支持操作 ${p.operation}`)
  }
  // cellStyles: 尽量保留样式（SheetJS 社区版样式能力有限，值/结构完整保留）
  const wb = XLSX.read(base64, { type: 'base64', cellStyles: true })
  const sheetName = p.sheet && wb.SheetNames.includes(p.sheet) ? p.sheet : wb.SheetNames[0]
  if (p.sheet && !wb.SheetNames.includes(p.sheet)) {
    throw new Error(`工作表不存在: ${p.sheet}（可用: ${wb.SheetNames.join(', ')}）`)
  }
  const ws = wb.Sheets[sheetName]

  if (p.operation === 'edit_cell') {
    const cell = (p.cell || '').trim().toUpperCase()
    const m = cell.match(/^([A-Z]{1,3})([1-9][0-9]*)$/)
    if (!m) throw new Error(`非法单元格地址: ${p.cell}（示例: A1 / B12）`)
    if (p.value == null) throw new Error('edit_cell 需要 value 参数')
    ws[cell] = { t: 's', ...ws[cell], v: smartCellValue(p.value) }
    if (typeof ws[cell].v === 'number') ws[cell].t = 'n'
    else ws[cell].t = 's'
    // 更新范围引用
    updateRange(ws, colToIndex(m[1]), Number(m[2]))
    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'base64', cellStyles: true }) as string
    return { fileBase64: out, summary: `${sheetName}!${cell} = ${JSON.stringify(p.value)}` }
  }

  // fill_rows
  const rows = p.rows
  if (!Array.isArray(rows) || !rows.length) throw new Error('fill_rows 需要 rows 参数（二维数组，至少 1 行）')
  if (rows.length > 5000) throw new Error(`fill_rows 单次最多 5000 行（收到 ${rows.length} 行），请分批调用`)
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri]
    if (!Array.isArray(row) || !row.length) throw new Error(`rows[${ri}] 不是非空数组`)
    if (row.length > 256) throw new Error(`rows[${ri}] 有 ${row.length} 列，超过单次上限 256 列`)
  }
  const start = (p.cell || 'A1').trim().toUpperCase()
  const sm = start.match(/^([A-Z]{1,3})([1-9][0-9]*)$/)
  if (!sm) throw new Error(`非法起始单元格地址: ${p.cell}（示例: A1 / B12）`)
  const colStart = colToIndex(sm[1])
  const rowStart = Number(sm[2])
  const maxCols = Math.max(...rows.map((r) => r.length))
  if (rowStart + rows.length - 1 > 1_048_576) throw new Error(`起始行 ${rowStart} + ${rows.length} 行超出 Excel 上限 1048576`)
  if (colStart + maxCols - 1 > 16_384) throw new Error(`起始列 + ${maxCols} 列超出 Excel 上限 16384 列（XFD）`)

  rows.forEach((row, ri) => {
    row.forEach((val, ci) => {
      if (val == null) return // null = 跳过保留原值（与后端一致）
      const addr = `${indexToCol(colStart + ci)}${rowStart + ri}`
      const v = smartCellValue(val)
      ws[addr] = { ...(ws[addr] ?? {}), t: typeof v === 'number' ? 'n' : 's', v }
    })
  })
  updateRange(ws, colStart + maxCols - 1, rowStart + rows.length - 1)
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'base64', cellStyles: true }) as string
  const endAddr = `${indexToCol(colStart + maxCols - 1)}${rowStart + rows.length - 1}`
  return { fileBase64: out, summary: `${sheetName}!${start}:${endAddr} 批量写入 ${rows.length} 行 × ${maxCols} 列` }
}

/** 扩展 worksheet 的 !ref 范围以覆盖新写入的单元格 */
function updateRange(ws: XLSX.WorkSheet, maxCol: number, maxRow: number): void {
  const ref = (ws['!ref'] as string) || 'A1:A1'
  const range = XLSX.utils.decode_range(ref)
  range.e.c = Math.max(range.e.c, maxCol - 1)
  range.e.r = Math.max(range.e.r, maxRow - 1)
  ws['!ref'] = XLSX.utils.encode_range(range)
}

/* ============ Word（jszip XML 手术） ============ */

const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

function w(tag: string): string { return `w:${tag}` }

async function editDocx(base64: string, p: EditDocParams): Promise<EditDocResult> {
  const zip = await JSZip.loadAsync(base64, { base64: true })
  const xmlFile = zip.file('word/document.xml')
  if (!xmlFile) throw new Error('非法 docx：缺少 word/document.xml')
  const xml = await xmlFile.async('string')
  const parser = new DOMParser()
  const doc = parser.parseFromString(xml, 'application/xml')
  const body = doc.getElementsByTagNameNS(NS_W, 'body')[0]
  if (!body) throw new Error('非法 docx：body 节点缺失')

  // 顶层段落列表（与 docParser.parseDocx 的 ¶N 编号同口径：body 直接子级 w:p）
  const topParagraphs = () => Array.from(body.childNodes).filter(
    (n) => (n as Element).localName === 'p',
  ) as Element[]
  // 全文段落（含表格内）——replace_text 用
  const allParagraphs = () => Array.from(doc.getElementsByTagNameNS(NS_W, 'p'))

  const paraText = (pe: Element): string =>
    Array.from(pe.getElementsByTagNameNS(NS_W, 't')).map((t) => t.textContent ?? '').join('')

  const findUniqueByNeedle = (needle: string, op: string): Element => {
    const hits = allParagraphs().filter((pe) => paraText(pe).includes(needle))
    if (!hits.length) {
      const preview = allParagraphs().map(paraText).filter((t) => t.trim()).slice(0, 12)
        .map((t) => t.slice(0, 40)).join(' | ')
      throw new Error(`${op} 未找到匹配文本: ${needle.slice(0, 60)}。请先 parse_document 读取最新内容，再从文档原文中逐字复制匹配串（匹配须在同一段落内）。文档开头预览: ${preview.slice(0, 300)}`)
    }
    if (hits.length > 1) {
      throw new Error(`${op} 文本 ${needle.slice(0, 40)} 命中 ${hits.length} 处，需唯一匹配——请扩大匹配串范围。严禁删除文件后重建绕过锚点校验，内容会丢失`)
    }
    return hits[0]
  }

  const paraByIndex = (paraIndex: number): Element => {
    const paras = topParagraphs()
    if (paraIndex < 1 || paraIndex > paras.length) {
      throw new Error(`para_index ${paraIndex} 超出范围（本文档共 ${paras.length} 个顶层段落）。请先 parse_document 读取最新结构，用输出中的 [¶N] 编号。注意：表格内段落无 ¶ 编号`)
    }
    return paras[paraIndex - 1]
  }

  /** 创建带单 run 的段落元素 */
  const makePara = (text: string, styleId?: string): Element => {
    const pe = doc.createElementNS(NS_W, w('p'))
    if (styleId) {
      const pPr = doc.createElementNS(NS_W, w('pPr'))
      const pStyle = doc.createElementNS(NS_W, w('pStyle'))
      pStyle.setAttributeNS(NS_W, w('val'), styleId)
      pPr.appendChild(pStyle)
      pe.appendChild(pPr)
    }
    const re = doc.createElementNS(NS_W, w('r'))
    const te = doc.createElementNS(NS_W, w('t'))
    te.setAttribute('xml:space', 'preserve')
    te.textContent = text
    re.appendChild(te)
    pe.appendChild(re)
    return pe
  }

  /** 样式 id 解析：styles.xml 里 w:styleId ↔ w:name（"Heading 1"）映射 */
  const styleIdByName = new Map<string, string>()
  const stylesFile = zip.file('word/styles.xml')
  if (stylesFile) {
    const stylesXml = parser.parseFromString(await stylesFile.async('string'), 'application/xml')
    for (const st of Array.from(stylesXml.getElementsByTagNameNS(NS_W, 'style'))) {
      const nameEl = st.getElementsByTagNameNS(NS_W, 'name')[0]
      const name = (nameEl?.getAttributeNS(NS_W, 'val') ?? '').toLowerCase().replace(/\s+/g, '')
      const id = st.getAttributeNS(NS_W, 'styleId') ?? ''
      if (name && id) styleIdByName.set(name, id)
    }
  }
  const resolveStyle = (style: string): string => {
    const key = style.toLowerCase().replace(/\s+/g, '')
    if (!styleIdByName.has(key)) {
      throw new Error(`样式不存在: ${style}（可用: ${[...styleIdByName.keys()].slice(0, 10).join(' / ')}）`)
    }
    return styleIdByName.get(key)!
  }

  let summary = ''

  switch (p.operation) {
    case 'append_paragraph': {
      if (p.text == null) throw new Error('append_paragraph 需要 text 参数')
      const pe = makePara(String(p.text), p.style ? resolveStyle(p.style) : undefined)
      body.appendChild(pe)
      summary = `追加段落: ${String(p.text).slice(0, 50)}`
      break
    }
    case 'append_blocks': {
      const blocks = p.blocks
      if (!Array.isArray(blocks) || !blocks.length) throw new Error('append_blocks 需要 blocks 参数（内容块数组，至少 1 块）')
      if (blocks.length > 200) throw new Error(`append_blocks 单次最多 200 块（收到 ${blocks.length}），请分批调用`)
      const els = renderBlocks(doc, body, blocks, makePara, resolveStyle)
      els.forEach((el) => body.appendChild(el))
      const counts: Record<string, number> = {}
      for (const b of blocks as Array<{ type?: string }>) counts[b.type ?? '?'] = (counts[b.type ?? '?'] ?? 0) + 1
      summary = `追加 ${blocks.length} 块（${Object.entries(counts).map(([t, n]) => `${t}×${n}`).join(', ')}）`
      break
    }
    case 'insert_blocks': {
      const blocks = p.blocks
      if (!Array.isArray(blocks) || !blocks.length) throw new Error('insert_blocks 需要 blocks 参数')
      if (blocks.length > 200) throw new Error(`insert_blocks 单次最多 200 块（收到 ${blocks.length}），请分批调用`)
      let anchor: Element
      let anchorDesc: string
      if (p.paraIndex != null) {
        anchor = paraByIndex(p.paraIndex)
        anchorDesc = `¶${p.paraIndex}`
      } else {
        const after = p.after || ''
        if (!after) throw new Error('insert_blocks 需要 para_index（推荐）或 after（锚点文本）参数')
        anchor = findUniqueByNeedle(after, 'insert_blocks')
        anchorDesc = after.slice(0, 30)
      }
      const els = renderBlocks(doc, body, blocks, makePara, resolveStyle)
      for (const el of els.reverse()) anchor.after(el) // 倒序紧贴锚点，保持块顺序
      summary = `在 ${anchorDesc} 后插入 ${blocks.length} 块`
      break
    }
    case 'delete_paragraph': {
      let para: Element
      if (p.paraIndex != null) {
        para = paraByIndex(p.paraIndex)
      } else {
        const find = p.find || ''
        if (!find) throw new Error('delete_paragraph 需要 para_index 或 find 参数')
        para = findUniqueByNeedle(find, 'delete_paragraph')
      }
      const removed = paraText(para).slice(0, 50)
      para.parentNode?.removeChild(para)
      summary = `删除段落: ${removed}`
      break
    }
    case 'set_style': {
      const style = p.style || ''
      if (!style) throw new Error('set_style 需要 style 参数（如 Heading 1）')
      const para = p.paraIndex != null ? paraByIndex(p.paraIndex) : (() => {
        const find = p.find || ''
        if (!find) throw new Error('set_style 需要 para_index 或 find 参数')
        return findUniqueByNeedle(find, 'set_style')
      })()
      const styleId = resolveStyle(style)
      // 段落 pPr：已有则改 pStyle，没有则建
      let pPr = para.getElementsByTagNameNS(NS_W, 'pPr')[0]
      if (!pPr) {
        pPr = doc.createElementNS(NS_W, w('pPr'))
        para.insertBefore(pPr, para.firstChild)
      }
      let pStyle = pPr.getElementsByTagNameNS(NS_W, 'pStyle')[0]
      if (!pStyle) {
        pStyle = doc.createElementNS(NS_W, w('pStyle'))
        pPr.insertBefore(pStyle, pPr.firstChild)
      }
      pStyle.setAttributeNS(NS_W, w('val'), styleId)
      summary = `段落 ${paraText(para).slice(0, 30)} 样式 → ${style}`
      break
    }
    case 'replace_paragraph': {
      if (p.paraIndex == null) throw new Error('replace_paragraph 需要 para_index（parse_document 输出的 [¶N]）+ text 参数')
      if (p.text == null) throw new Error('replace_paragraph 需要 text 参数（新段落全文）')
      const para = paraByIndex(p.paraIndex)
      const oldPreview = paraText(para).slice(0, 50)
      // 沿用原段首个 run 格式写全文：清掉所有 run，重建单 run（首 run 的 rPr 移植）
      const runs = Array.from(para.getElementsByTagNameNS(NS_W, 'r'))
      const firstRPr = runs[0]?.getElementsByTagNameNS(NS_W, 'rPr')[0]?.cloneNode(true) as Element | undefined
      runs.forEach((r) => r.parentNode?.removeChild(r))
      const re = doc.createElementNS(NS_W, w('r'))
      if (firstRPr) re.appendChild(firstRPr)
      const te = doc.createElementNS(NS_W, w('t'))
      te.setAttribute('xml:space', 'preserve')
      te.textContent = String(p.text)
      re.appendChild(te)
      para.appendChild(re)
      if (p.style) {
        const styleId = resolveStyle(p.style)
        let pPr = para.getElementsByTagNameNS(NS_W, 'pPr')[0]
        if (!pPr) {
          pPr = doc.createElementNS(NS_W, w('pPr'))
          para.insertBefore(pPr, para.firstChild)
        }
        let pStyle = pPr.getElementsByTagNameNS(NS_W, 'pStyle')[0]
        if (!pStyle) {
          pStyle = doc.createElementNS(NS_W, w('pStyle'))
          pPr.insertBefore(pStyle, pPr.firstChild)
        }
        pStyle.setAttributeNS(NS_W, w('val'), styleId)
      }
      summary = `整段替换 ¶${p.paraIndex}: ${oldPreview} → ${String(p.text).slice(0, 50)}`
      break
    }
    case 'replace_text': {
      const find = p.find || ''
      const replace = p.replace ?? ''
      if (!find) throw new Error('replace_text 需要 find 参数')
      let count = 0
      for (const para of allParagraphs()) {
        const text = paraText(para)
        if (!text.includes(find)) continue
        const ts = Array.from(para.getElementsByTagNameNS(NS_W, 't'))
        const hitTs = ts.filter((t) => (t.textContent ?? '').includes(find))
        if (hitTs.length) {
          for (const t of hitTs) {
            t.textContent = (t.textContent ?? '').split(find).join(replace)
            count++
          }
        } else {
          // 跨 run：全部文本并入首个 t，其余 run 清空（沿用首 run 格式）
          if (!ts.length) continue
          ts[0].textContent = text.split(find).join(replace)
          for (const t of ts.slice(1)) t.textContent = ''
          count++
        }
      }
      if (!count) {
        const preview = allParagraphs().map(paraText).filter((t) => t.trim()).slice(0, 12)
          .map((t) => t.slice(0, 40)).join(' | ')
        throw new Error(`replace_text 未找到匹配文本: ${find.slice(0, 60)}。请先 parse_document 读取最新内容，再逐字复制匹配串。文档开头预览: ${preview.slice(0, 300)}`)
      }
      summary = `替换 ${find} → ${replace}，命中 ${count} 处`
      break
    }
    default:
      throw new Error(`Word 不支持操作 ${p.operation}`)
  }

  const outXml = new XMLSerializer().serializeToString(doc)
  zip.file('word/document.xml', outXml)
  const out = await zip.generateAsync({ type: 'base64' })
  return { fileBase64: out, summary }
}

/** 内容块渲染（与 create_docx / 后端 _docx_render_blocks 视觉规范对齐） */
function renderBlocks(
  doc: XMLDocument,
  _body: Element,
  blocks: unknown[],
  makePara: (text: string, styleId?: string) => Element,
  resolveStyle: (style: string) => string,
): Element[] {
  const els: Element[] = []
  for (let bi = 0; bi < blocks.length; bi++) {
    const blk = blocks[bi] as Record<string, unknown>
    if (!blk || typeof blk !== 'object') throw new Error(`blocks[${bi}] 必须是对象（含 type 字段）`)
    const btype = String(blk.type ?? '')

    if (btype === 'heading') {
      const text = String(blk.text ?? '')
      if (!text.trim()) throw new Error(`blocks[${bi}] heading 需要 text`)
      const level = Math.max(1, Math.min(4, Number(blk.level ?? 1) || 1))
      let styleId: string | undefined
      try { styleId = resolveStyle(`Heading ${level}`) } catch { styleId = undefined }
      if (styleId) {
        els.push(makePara(text, styleId))
      } else {
        // 无该级标题样式：手动加粗模拟（与后端兜底一致）
        const pe = makePara(text)
        const re = pe.getElementsByTagNameNS(NS_W, 'r')[0]
        const rPr = doc.createElementNS(NS_W, w('rPr'))
        const bold = doc.createElementNS(NS_W, w('b'))
        rPr.appendChild(bold)
        re.insertBefore(rPr, re.firstChild)
        els.push(pe)
      }
    } else if (btype === 'paragraph') {
      const runs = blk.runs as Array<Record<string, unknown>> | undefined
      const style = blk.style as string | undefined
      let pe = makePara('', style ? resolveStyle(String(style)) : undefined)
      if (Array.isArray(runs) && runs.length) {
        const firstRun = pe.getElementsByTagNameNS(NS_W, 'r')[0]
        firstRun.parentNode?.removeChild(firstRun)
        for (const r of runs) {
          const re = doc.createElementNS(NS_W, w('r'))
          const rPr = doc.createElementNS(NS_W, w('rPr'))
          if (r.bold) rPr.appendChild(doc.createElementNS(NS_W, w('b')))
          if (r.italic) rPr.appendChild(doc.createElementNS(NS_W, w('i')))
          if (r.underline) rPr.appendChild(doc.createElementNS(NS_W, w('u')))
          if (r.strike) rPr.appendChild(doc.createElementNS(NS_W, w('strike')))
          const color = r.color ? String(r.color).replace('#', '').toUpperCase() : ''
          if (color && /^[0-9A-F]{6}$/.test(color)) {
            const cEl = doc.createElementNS(NS_W, w('color'))
            cEl.setAttributeNS(NS_W, w('val'), color)
            rPr.appendChild(cEl)
          }
          if (rPr.childNodes.length) re.appendChild(rPr)
          const te = doc.createElementNS(NS_W, w('t'))
          te.setAttribute('xml:space', 'preserve')
          te.textContent = String(r.text ?? '')
          re.appendChild(te)
          pe.appendChild(re)
        }
      } else {
        if (blk.text == null) throw new Error(`blocks[${bi}] paragraph 需要 text 或 runs`)
        pe = makePara(String(blk.text), style ? resolveStyle(String(style)) : undefined)
      }
      els.push(pe)
    } else if (btype === 'bullets') {
      const items = blk.items as string[] | undefined
      if (!Array.isArray(items) || !items.length) throw new Error(`blocks[${bi}] bullets 需要 items 数组`)
      let bulletStyle: string | undefined
      try { bulletStyle = resolveStyle('List Bullet') } catch { bulletStyle = undefined }
      for (const item of items) {
        if (bulletStyle) {
          els.push(makePara(String(item), bulletStyle))
        } else {
          // 无列表样式：手写 "• " 前缀（与后端兜底一致）
          els.push(makePara(`• ${item}`))
        }
      }
    } else if (btype === 'table') {
      const headers = blk.headers as string[] | undefined
      const rows = blk.rows as unknown[][] | undefined
      if (!Array.isArray(rows) || !rows.length) throw new Error(`blocks[${bi}] table 需要 rows 二维数组`)
      if (rows.length > 1000) throw new Error(`blocks[${bi}] table 单次最多 1000 行（收到 ${rows.length}），请分批追加`)
      const hasHeader = Array.isArray(headers) && !!headers.length
      const nCols = hasHeader ? headers!.length : Math.max(...rows.map((r) => (Array.isArray(r) ? r.length : 1)))
      const banded = blk.banded !== false

      const tbl = doc.createElementNS(NS_W, w('tbl'))
      // 表格属性：全宽（w:tblW pct 5000）
      const tblPr = doc.createElementNS(NS_W, w('tblPr'))
      const tblW = doc.createElementNS(NS_W, w('tblW'))
      tblW.setAttributeNS(NS_W, w('type'), 'pct')
      tblW.setAttributeNS(NS_W, w('w'), '5000')
      tblPr.appendChild(tblW)
      // 表格边框（Table Grid）
      const tblBorders = doc.createElementNS(NS_W, w('tblBorders'))
      for (const side of ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']) {
        const bEl = doc.createElementNS(NS_W, w(side))
        bEl.setAttributeNS(NS_W, w('val'), 'single')
        bEl.setAttributeNS(NS_W, w('sz'), '4')
        bEl.setAttributeNS(NS_W, w('color'), '999999')
        tblBorders.appendChild(bEl)
      }
      tblPr.appendChild(tblBorders)
      tbl.appendChild(tblPr)

      const makeCell = (value: string, isHeader: boolean, bandedRow: boolean): Element => {
        const tc = doc.createElementNS(NS_W, w('tc'))
        const tcPr = doc.createElementNS(NS_W, w('tcPr'))
        if (isHeader) {
          // 蓝底白字表头（#2E5B8F）
          const shd = doc.createElementNS(NS_W, w('shd'))
          shd.setAttributeNS(NS_W, w('val'), 'clear')
          shd.setAttributeNS(NS_W, w('fill'), '2E5B8F')
          tcPr.appendChild(shd)
        } else if (banded && bandedRow) {
          // 斑马纹
          const shd = doc.createElementNS(NS_W, w('shd'))
          shd.setAttributeNS(NS_W, w('val'), 'clear')
          shd.setAttributeNS(NS_W, w('fill'), 'F2F2F2')
          tcPr.appendChild(shd)
        }
        tc.appendChild(tcPr)
        const cellPara = doc.createElementNS(NS_W, w('p'))
        const run = doc.createElementNS(NS_W, w('r'))
        const rPr = doc.createElementNS(NS_W, w('rPr'))
        if (isHeader) {
          rPr.appendChild(doc.createElementNS(NS_W, w('b')))
          const color = doc.createElementNS(NS_W, w('color'))
          color.setAttributeNS(NS_W, w('val'), 'FFFFFF')
          rPr.appendChild(color)
        }
        if (rPr.childNodes.length) run.appendChild(rPr)
        const te = doc.createElementNS(NS_W, w('t'))
        te.setAttribute('xml:space', 'preserve')
        te.textContent = String(value)
        run.appendChild(te)
        cellPara.appendChild(run)
        tc.appendChild(cellPara)
        return tc
      }

      const makeRow = (values: unknown[], isHeader = false, ri = 0): Element => {
        const tr = doc.createElementNS(NS_W, w('tr'))
        for (let ci = 0; ci < nCols; ci++) {
          const v = ci < values.length ? values[ci] : ''
          tr.appendChild(makeCell(String(v ?? ''), isHeader, ri % 2 === 1))
        }
        return tr
      }

      if (hasHeader) tbl.appendChild(makeRow(headers as unknown[], true))
      rows.forEach((r, ri) => tbl.appendChild(makeRow(Array.isArray(r) ? r : [r], false, ri)))
      els.push(tbl)
      // 表后空段（防相邻表格粘连）
      els.push(makePara(''))
    } else if (btype === 'page_break') {
      const pe = doc.createElementNS(NS_W, w('p'))
      const re = doc.createElementNS(NS_W, w('r'))
      const br = doc.createElementNS(NS_W, w('br'))
      br.setAttributeNS(NS_W, w('type'), 'page')
      re.appendChild(br)
      pe.appendChild(re)
      els.push(pe)
    } else {
      throw new Error(`blocks[${bi}] 未知类型 ${btype}（支持 heading / paragraph / bullets / table / page_break）`)
    }
  }
  return els
}

/* ============ PPT（jszip XML 手术） ============ */

const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'

async function editPptx(base64: string, p: EditDocParams): Promise<EditDocResult> {
  const zip = await JSZip.loadAsync(base64, { base64: true })
  const slideFiles = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/)![1]) - Number(b.match(/slide(\d+)\.xml/)![1]))
  if (!slideFiles.length) throw new Error('非法 pptx：无幻灯片')

  const parser = new DOMParser()
  const readSlide = async (n: string) =>
    parser.parseFromString(await zip.files[n].async('string'), 'application/xml')
  const writeSlide = (n: string, d: XMLDocument) =>
    zip.file(n, new XMLSerializer().serializeToString(d))

  const paraTextOf = (pe: Element): string =>
    Array.from(pe.getElementsByTagNameNS(NS_A, 't')).map((t) => t.textContent ?? '').join('')

  let summary = ''

  const loadNotesRels = async (slideNum: number) => {
    // 备注页与幻灯片通过 rels 关联；没有则返回 null
    const relsFile = zip.file(`ppt/slides/_rels/slide${slideNum}.xml.rels`)
    if (!relsFile) return null
    const relsXml = parser.parseFromString(await relsFile.async('string'), 'application/xml')
    for (const rel of Array.from(relsXml.getElementsByTagName('*'))) {
      if (rel.localName === 'Relationship' && rel.getAttribute('Type')?.includes('notesSlide')) {
        const target = rel.getAttribute('Target') ?? ''
        const notesPath = `ppt/notesSlides/${target.split('/').pop()}`
        const nf = zip.file(notesPath)
        return nf ? { path: notesPath, doc: parser.parseFromString(await nf.async('string'), 'application/xml') } : null
      }
    }
    return null
  }

  switch (p.operation) {
    case 'replace_text': {
      const find = p.find || ''
      const replace = p.replace ?? ''
      if (!find) throw new Error('replace_text 需要 find 参数')
      let count = 0
      for (const sf of slideFiles) {
        const d = await readSlide(sf)
        let changed = false
        for (const para of Array.from(d.getElementsByTagNameNS(NS_A, 'p'))) {
          const text = paraTextOf(para)
          if (!text.includes(find)) continue
          const ts = Array.from(para.getElementsByTagNameNS(NS_A, 't'))
          const hitTs = ts.filter((t) => (t.textContent ?? '').includes(find))
          if (hitTs.length) {
            for (const t of hitTs) {
              t.textContent = (t.textContent ?? '').split(find).join(replace)
              count++
            }
          } else if (ts.length) {
            ts[0].textContent = text.split(find).join(replace)
            for (const t of ts.slice(1)) t.textContent = ''
            count++
          }
          changed = true
        }
        if (changed) writeSlide(sf, d)
      }
      if (!count) throw new Error(`replace_text 未找到匹配文本: ${find.slice(0, 60)}。请先 parse_document 读取最新内容，再逐字复制匹配串`)
      summary = `替换 ${find} → ${replace}，命中 ${count} 处`
      break
    }
    case 'set_title': {
      if (p.text == null) throw new Error('set_title 需要 text 参数（新标题）')
      const idx = p.slideIndex ?? 0
      if (idx < 1 || idx > slideFiles.length) throw new Error(`幻灯片序号超界: ${idx}（共 ${slideFiles.length} 张）`)
      const d = await readSlide(slideFiles[idx - 1])
      // 标题占位符：p:sp 内 p:nvSpPr/p:nvPr/p:ph type 含 "title"
      let titleSp: Element | null = null
      for (const sp of Array.from(d.getElementsByTagNameNS(NS_P, 'sp'))) {
        const phs = Array.from(sp.getElementsByTagNameNS(NS_P, 'ph'))
        if (phs.some((ph) => (ph.getAttribute('type') ?? '').toLowerCase().includes('title'))) {
          titleSp = sp
          break
        }
      }
      if (!titleSp) throw new Error(`第 ${idx} 张幻灯片没有标题占位符（版式不标准）`)
      const old = paraTextOf(titleSp)
      // 标题文本：清空所有段落，写单段单 run
      const txBody = titleSp.getElementsByTagNameNS(NS_P, 'txBody')[0]
      while (txBody.childNodes.length) txBody.removeChild(txBody.childNodes[0]!)
      const para = d.createElementNS(NS_A, 'a:p')
      const run = d.createElementNS(NS_A, 'a:r')
      const te = d.createElementNS(NS_A, 'a:t')
      te.textContent = String(p.text)
      run.appendChild(te)
      para.appendChild(run)
      txBody.appendChild(para)
      writeSlide(slideFiles[idx - 1], d)
      summary = `第 ${idx} 页标题: ${old.slice(0, 20)} → ${String(p.text).slice(0, 30)}`
      break
    }
    case 'append_slide': {
      if (p.text == null) throw new Error('append_slide 需要 text 参数（新页标题）')
      const bullets = Array.isArray(p.bullets) ? p.bullets : []
      if (bullets.length > 20) throw new Error(`append_slide 单次最多 20 条要点（收到 ${bullets.length}）`)
      const maxNum = Math.max(...slideFiles.map((n) => Number(n.match(/slide(\d+)\.xml/)![1])))
      const newNum = maxNum + 1
      // 基于现有版式：直接克隆最后一张幻灯片的结构，清空文本后填入新内容
      // （保证 rels/layout 引用有效，避免手工拼 XML 引发的版式断裂）
      const templateName = slideFiles[slideFiles.length - 1]
      const templateXml = await zip.files[templateName].async('string')
      const newSlideName = `ppt/slides/slide${newNum}.xml`
      zip.file(newSlideName, templateXml)
      const d = parser.parseFromString(templateXml, 'application/xml')
      // 清空所有文本
      for (const t of Array.from(d.getElementsByTagNameNS(NS_A, 't'))) t.textContent = ''
      // 写标题（第一个 title 占位符）与正文（第一个 body 占位符）
      const sps = Array.from(d.getElementsByTagNameNS(NS_P, 'sp'))
      const titleSp = sps.find((sp) =>
        Array.from(sp.getElementsByTagNameNS(NS_P, 'ph')).some((ph) => (ph.getAttribute('type') ?? '').toLowerCase().includes('title')))
      const bodySp = sps.find((sp) =>
        Array.from(sp.getElementsByTagNameNS(NS_P, 'ph')).some((ph) => {
          const t = (ph.getAttribute('type') ?? '').toLowerCase()
          return t === 'body' || t === 'obj' || ph.getAttribute('type') == null
        }))
      const fillSp = (sp: Element, lines: string[]) => {
        const txBody = sp.getElementsByTagNameNS(NS_P, 'txBody')[0]
        if (!txBody) return
        while (txBody.childNodes.length) txBody.removeChild(txBody.childNodes[0]!)
        lines.forEach((line) => {
          const para = d.createElementNS(NS_A, 'a:p')
          const run = d.createElementNS(NS_A, 'a:r')
          const te = d.createElementNS(NS_A, 'a:t')
          te.textContent = line
          run.appendChild(te)
          para.appendChild(run)
          txBody.appendChild(para)
        })
      }
      if (titleSp) fillSp(titleSp, [String(p.text)])
      if (bodySp) fillSp(bodySp, bullets.map((b) => String(b)))
      zip.file(newSlideName, new XMLSerializer().serializeToString(d))

      // presentation.xml：sldIdLst 追加新页引用 + presentation.xml.rels 加关系
      const presFile = zip.file('ppt/presentation.xml')
      const presRelsFile = zip.file('ppt/_rels/presentation.xml.rels')
      if (!presFile || !presRelsFile) throw new Error('非法 pptx：缺少 presentation.xml')
      const presXml = await presFile.async('string')
      const presRelsXml = await presRelsFile.async('string')
      // 找最大 rId 和 sldId
      const rIds = Array.from(presRelsXml.matchAll(/Id="(rId\d+)"/g)).map((m) => Number(m[1].slice(3)))
      const maxRid = Math.max(...rIds, 1)
      const newRid = `rId${maxRid + 1}`
      const sldIds = Array.from(presXml.matchAll(/id="(\d+)" r:id="rId\d+"/g)).map((m) => Number(m[1]))
      const maxSldId = Math.max(...sldIds, 255)
      const newSldId = maxSldId + 1
      const newRels = presRelsXml.replace(
        '</Relationships>',
        `<Relationship Id="${newRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${newNum}.xml"/></Relationships>`,
      )
      zip.file('ppt/_rels/presentation.xml.rels', newRels)
      const newPres = presXml.replace(
        /(<p:sldIdLst[^>]*>)/,
        `$1<p:sldId id="${newSldId}" r:id="${newRid}"/>`,
      )
      zip.file('ppt/presentation.xml', newPres)
      // content types：新 slide 类型声明
      const ctFile = zip.file('[Content_Types].xml')
      if (ctFile) {
        const ctXml = await ctFile.async('string')
        if (!ctXml.includes(`slide${newNum}.xml`)) {
          zip.file('[Content_Types].xml', ctXml.replace(
            '</Types>',
            `<Override PartName="/ppt/slides/slide${newNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
          ))
        }
      }
      summary = `追加第 ${slideFiles.length + 1} 页: ${String(p.text).slice(0, 30)}（${bullets.length} 要点）`
      break
    }
    case 'delete_slide': {
      const idx = p.slideIndex ?? 0
      if (idx < 1 || idx > slideFiles.length) throw new Error(`幻灯片序号超界: ${idx}（共 ${slideFiles.length} 张）`)
      const target = slideFiles[idx - 1]
      // presentation.xml 移除 sldId 引用
      const presFile = zip.file('ppt/presentation.xml')
      if (!presFile) throw new Error('非法 pptx')
      const presXml = await presFile.async('string')
      // 该 slide 的 rId（从 presentation.xml.rels 反查）
      const relsFile = zip.file('ppt/_rels/presentation.xml.rels')
      const relsXml = relsFile ? await relsFile.async('string') : ''
      const relMatch = relsXml.match(new RegExp(`Id="(rId\\d+)"[^>]*Target="slides/${target.split('/').pop()}"`))
      const rid = relMatch?.[1]
      let newPres = presXml
      if (rid) {
        newPres = presXml.replace(new RegExp(`<p:sldId id="\\d+" r:id="${rid}"/>`), '')
      }
      zip.file('ppt/presentation.xml', newPres)
      zip.remove(target)
      // 备注页一并删除（如有关联）
      const slideRels = zip.file(`ppt/slides/_rels/${target.split('/').pop()}.rels`)
      if (slideRels) {
        const srx = await slideRels.async('string')
        const notesMatch = srx.match(/Target="\.\.\/notesSlides\/([^"]+)"/)
        if (notesMatch) zip.remove(`ppt/notesSlides/${notesMatch[1]}`)
        zip.remove(`ppt/slides/_rels/${target.split('/').pop()}.rels`)
      }
      summary = `删除第 ${idx} 页（剩 ${slideFiles.length - 1} 张）`
      break
    }
    case 'set_notes': {
      if (p.text == null) throw new Error('set_notes 需要 text 参数')
      const idx = p.slideIndex ?? 0
      if (idx < 1 || idx > slideFiles.length) throw new Error(`幻灯片序号超界: ${idx}（共 ${slideFiles.length} 张）`)
      const notes = await loadNotesRels(idx)
      if (!notes) throw new Error(`第 ${idx} 张幻灯片没有备注页（旧版 pptx 或非标准生成）`)
      const bodyPlaceholder = Array.from(notes.doc.getElementsByTagNameNS(NS_P, 'sp')).find((sp) =>
        Array.from(sp.getElementsByTagNameNS(NS_P, 'ph')).some((ph) => (ph.getAttribute('type') ?? '').toLowerCase() === 'body'))
      const targetSp = bodyPlaceholder ?? notes.doc.getElementsByTagNameNS(NS_P, 'sp')[0]
      if (!targetSp) throw new Error('备注页无可用占位符')
      const txBody = targetSp.getElementsByTagNameNS(NS_P, 'txBody')[0]
      while (txBody.childNodes.length) txBody.removeChild(txBody.childNodes[0]!)
      const para = notes.doc.createElementNS(NS_A, 'a:p')
      const run = notes.doc.createElementNS(NS_A, 'a:r')
      const te = notes.doc.createElementNS(NS_A, 'a:t')
      te.textContent = String(p.text)
      run.appendChild(te)
      para.appendChild(run)
      txBody.appendChild(para)
      writeSlide(notes.path, notes.doc)
      summary = `第 ${idx} 页备注已写入: ${String(p.text).slice(0, 40)}`
      break
    }
    default:
      throw new Error(`PPT 不支持操作 ${p.operation}`)
  }

  const out = await zip.generateAsync({ type: 'base64' })
  return { fileBase64: out, summary }
}
