import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2, FileSpreadsheet, FileType, X } from 'lucide-react'
import * as XLSX from 'xlsx'
import JSZip from 'jszip'
import { registerFlusher, unregisterFlusher } from '@/lib/flushRegistry'

/**
 * Univer 双内核编辑器：xlsx -> preset-sheets-core / docx -> preset-docs-core
 * 数据流: base64 --(SheetJS/JSZip+OOXML直解)--> Univer snapshot --(Facade)--> 编辑 --(save)--> snapshot --(SheetJS/docx)--> base64
 * Univer 官方文件级导入导出为 Pro 能力,此处用开源解析库桥接 snapshot(官方推荐做法)
 * 热更新: 外部(AI edit_document)写回文件后 binaryContents 变化经 props 回流,
 *         与自身保存回流区分(lastEmittedRef),外部变更自动重建实例加载新内容
 */

interface Props {
  path: string
  base64: string
  onChange: (b64: string) => void
}

const SHEET_EXTS = ['xlsx', 'xls', 'xlsm']

function getExt(path: string): string {
  return path.split('.').pop()?.toLowerCase() ?? ''
}

function getFileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? 'document'
}

/* ---------------------------------- xlsx 桥 ---------------------------------- */

function isDateFormat(z: unknown): boolean {
  return typeof z === 'string' && /[ymdhs]/i.test(z) && !z.includes('#')
}

/* -------- xlsx 样式层:JSZip 直解 OOXML(SheetJS 社区版不读/不写单元格样式) --------
 * 导入: xl/styles.xml(fonts/fills/borders/cellXfs/numFmts) + 各 worksheet 的 s= 索引
 *       -> Univer styles 表 + cellData[r][c].s 引用;任何异常降级为纯值模式(即旧表现)
 * 枚举对照见 @univerjs/core: BorderStyleTypes(0-13) HorizontalAlign(1-6) VerticalAlign(1-3) WrapStrategy(1-3)
 */

const BORDER_OOXML_TO_UNIVER: Record<string, number> = {
  none: 0, thin: 1, hair: 2, dotted: 3, dashed: 4, dashDot: 5, dashDotDot: 6,
  double: 7, medium: 8, mediumDashed: 9, mediumDashDot: 10, mediumDashDotDot: 11,
  slantDashDot: 12, thick: 13,
}

const BORDER_UNIVER_TO_OOXML: Record<number, string> = {
  1: 'thin', 2: 'hair', 3: 'dotted', 4: 'dashed', 5: 'dashDot', 6: 'dashDotDot',
  7: 'double', 8: 'medium', 9: 'mediumDashed', 10: 'mediumDashDot', 11: 'mediumDashDotDot',
  12: 'slantDashDot', 13: 'thick',
}

const HALIGN_OOXML_TO_UNIVER: Record<string, number> = {
  left: 1, start: 1, center: 2, right: 3, end: 3, justify: 4, both: 4, distributed: 6,
}

const HALIGN_UNIVER_TO_OOXML: Record<number, string> = {
  1: 'left', 2: 'center', 3: 'right', 4: 'justify', 6: 'distributed',
}

const VALIGN_OOXML_TO_UNIVER: Record<string, number> = { top: 1, center: 2, bottom: 3 }

const VALIGN_UNIVER_TO_OOXML: Record<number, string> = { 1: 'top', 2: 'center', 3: 'bottom' }

// xlsx 内置数字格式(id<164);自定义格式(id>=164)在 <numFmts> 声明
const BUILTIN_NUMFMT: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%',
  11: '0.00E+00', 12: '# ?/?', 13: '# ??/??', 14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm',
  17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss',
  22: 'm/d/yy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 45: 'mm:ss',
  46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
}

// Excel 主题色槽位近似值(0=lt1白 1=dk1黑 2=lt2 3=dk2 4-9=accent1-6 10/11=链接色)
const THEME_COLOR_FALLBACK: Record<number, string> = {
  0: '#FFFFFF', 1: '#000000', 2: '#EEECE1', 3: '#1F497D', 4: '#4F81BD', 5: '#C0504D',
  6: '#9BBB59', 7: '#8064A2', 8: '#4BACC6', 9: '#F79646', 10: '#0000FF', 11: '#800080',
}

function applyTint(hex: string, tint: number): string {
  if (!tint || Number.isNaN(tint)) return hex
  const out = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).map((v) => {
    const t = tint > 0 ? v + (255 - v) * tint : v * (1 + tint)
    return Math.round(Math.min(255, Math.max(0, t)))
  })
  return '#' + out.map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join('')
}

// <color rgb="FFFF0000" | theme="1" | indexed="64" tint="..."/> -> '#RRGGBB' | null
function ooxmlColorToRgb(el: Element | null): string | null {
  if (!el) return null
  const rgb = el.getAttribute('rgb')
  if (rgb && /^[0-9A-Fa-f]{8}$/.test(rgb)) return '#' + rgb.slice(2).toUpperCase()
  if (rgb && /^[0-9A-Fa-f]{6}$/.test(rgb)) return '#' + rgb.toUpperCase()
  const theme = el.getAttribute('theme')
  if (theme != null && THEME_COLOR_FALLBACK[Number(theme)] != null) {
    return applyTint(THEME_COLOR_FALLBACK[Number(theme)], Number(el.getAttribute('tint') ?? 0))
  }
  const indexed = el.getAttribute('indexed')
  if (indexed === '64') return '#000000'
  if (indexed === '65') return '#FFFFFF'
  return null
}

// 单个 <xf>(cellXfs 条目) -> Univer IStyleData;无任何可映射属性时返回 null(全默认样式)
function xfToUniverStyle(
  xf: Element,
  fonts: Element[],
  fills: Element[],
  borders: Element[],
  numFmts: Record<number, string>,
): any | null {
  const st: any = {}
  const font = fonts[Number(xf.getAttribute('fontId') ?? '0')]
  if (font) {
    const nameEl = font.getElementsByTagName('name')[0]
    const szEl = font.getElementsByTagName('sz')[0]
    if (nameEl?.getAttribute('val')) st.ff = nameEl.getAttribute('val')
    const fs = Number(szEl?.getAttribute('val'))
    if (fs > 0) st.fs = fs
    if (font.getElementsByTagName('b').length > 0) st.bl = 1
    if (font.getElementsByTagName('i').length > 0) st.it = 1
    if (font.getElementsByTagName('strike').length > 0) st.st = { s: 1 }
    if (font.getElementsByTagName('u').length > 0) st.ul = { s: 1 }
    const cl = ooxmlColorToRgb(font.getElementsByTagName('color')[0])
    if (cl) st.cl = { rgb: cl }
  }
  const fill = fills[Number(xf.getAttribute('fillId') ?? '0')]
  if (fill) {
    const pat = fill.getElementsByTagName('patternFill')[0]
    if (pat?.getAttribute('patternType') === 'solid') {
      const bg = ooxmlColorToRgb(pat.getElementsByTagName('fgColor')[0])
        ?? ooxmlColorToRgb(pat.getElementsByTagName('bgColor')[0])
      if (bg) st.bg = { rgb: bg }
    }
  }
  const border = borders[Number(xf.getAttribute('borderId') ?? '0')]
  if (border) {
    const bd: Record<string, any> = {}
    const sides: Array<[string, string]> = [
      ['left', 'l'], ['right', 'r'], ['top', 't'], ['bottom', 'b'],
    ]
    for (const [ooxmlSide, univerSide] of sides) {
      const el = border.getElementsByTagName(ooxmlSide)[0]
      if (!el) continue
      const univerStyle = BORDER_OOXML_TO_UNIVER[el.getAttribute('style') ?? '']
      if (univerStyle == null || univerStyle === 0) continue
      const cl = ooxmlColorToRgb(el.getElementsByTagName('color')[0]) ?? '#000000'
      bd[univerSide] = { s: univerStyle, cl: { rgb: cl } }
    }
    if (Object.keys(bd).length > 0) st.bd = bd
  }
  const numFmtId = Number(xf.getAttribute('numFmtId') ?? '0')
  if (numFmtId !== 0 && numFmts[numFmtId] && numFmts[numFmtId] !== 'General') {
    st.n = { pattern: numFmts[numFmtId] }
  }
  const align = xf.getElementsByTagName('alignment')[0]
  if (align) {
    const h = align.getAttribute('horizontal')
    if (h && HALIGN_OOXML_TO_UNIVER[h] != null) st.ht = HALIGN_OOXML_TO_UNIVER[h]
    // Excel 默认垂直底部对齐(Univer 默认居中),有 alignment 声明时显式化,保证与 WPS 观感一致
    const v = align.getAttribute('vertical')
    st.vt = v && VALIGN_OOXML_TO_UNIVER[v] != null ? VALIGN_OOXML_TO_UNIVER[v] : 3
    if (align.getAttribute('wrapText') === '1') st.tb = 3
    const indent = Number(align.getAttribute('indent') ?? '0')
    if (indent > 0) st.pd = { l: Math.round(indent * 8) }
  }
  return Object.keys(st).length > 0 ? st : null
}

interface XlsxSheetFormat {
  defaultRowHeightPt?: number    // sheetFormatPr@defaultRowHeight(磅)
  defaultColWidthChars?: number  // sheetFormatPr@defaultColWidth(字符数)
  mdw: number                    // 工作簿默认字体最大数字宽(px),列宽字符数->像素换算基数
}

interface XlsxStyleEnv {
  styles: Record<string, any>                     // Univer styles 表 (styleId -> IStyleData)
  sheetStyles: Map<string, Map<string, string>>   // sheet 名 -> 'r-c' -> styleId
  sheetFormats: Map<string, XlsxSheetFormat>      // sheet 名 -> 默认行高列宽 + MDW
}

// Excel 列宽单位是"默认字体数字最大宽度(MDW)"的字符数:Calibri 11 -> 7px(8.43 字符=64px),
// 宋体 11 -> 8px(8.38 字符=72px,即 WPS 中文默认);按字体族系数近似,未知字体按西文系数
function calcDefaultMdw(fontName: string, sizePt: number): number {
  const sizePx = sizePt * 4 / 3
  const ratio = /sim\s*sun|宋体|nsimsun/i.test(fontName) ? 0.546 : 0.477
  return Math.max(4, Math.round(sizePx * ratio))
}

// 解析 styles.xml + 各 worksheet 的 s= 索引,组装 Univer styles 表;失败抛错由调用方降级
async function extractXlsxStyleEnv(base64: string): Promise<XlsxStyleEnv> {
  if (!base64) throw new Error('empty base64')
  const zip = await JSZip.loadAsync(base64, { base64: true })
  const stylesXml = await zip.file('xl/styles.xml')?.async('string')
  if (!stylesXml) throw new Error('no xl/styles.xml')
  const parser = new DOMParser()
  const sdoc = parser.parseFromString(stylesXml, 'application/xml')

  const numFmts: Record<number, string> = { ...BUILTIN_NUMFMT }
  const fmtEls = sdoc.getElementsByTagName('numFmt')
  for (let i = 0; i < fmtEls.length; i++) {
    const id = Number(fmtEls[i].getAttribute('numFmtId'))
    const code = fmtEls[i].getAttribute('formatCode')
    if (id && code) numFmts[id] = code
  }
  const fonts = Array.from(sdoc.getElementsByTagName('fonts')[0]?.getElementsByTagName('font') ?? [])
  const fills = Array.from(sdoc.getElementsByTagName('fills')[0]?.getElementsByTagName('fill') ?? [])
  const borders = Array.from(sdoc.getElementsByTagName('borders')[0]?.getElementsByTagName('border') ?? [])
  const xfEls = Array.from(sdoc.getElementsByTagName('cellXfs')[0]?.getElementsByTagName('xf') ?? [])

  // 工作簿默认字体(fonts[0],即 Normal 样式)决定列宽字符->像素的换算基数 MDW
  const dFont = fonts[0]
  const dFontName = dFont?.getElementsByTagName('name')[0]?.getAttribute('val') ?? ''
  const dFontSize = Number(dFont?.getElementsByTagName('sz')[0]?.getAttribute('val') ?? '11')
  const mdw = calcDefaultMdw(dFontName, Number.isFinite(dFontSize) && dFontSize > 0 ? dFontSize : 11)

  const styleDedup = new Map<string, string>()
  const styles: Record<string, any> = {}
  const xfStyleIds: (string | null)[] = xfEls.map((xf) => {
    const st = xfToUniverStyle(xf, fonts, fills, borders, numFmts)
    if (!st) return null
    const key = JSON.stringify(st)
    let sid = styleDedup.get(key)
    if (!sid) {
      sid = `s${styleDedup.size}`
      styleDedup.set(key, sid)
      styles[sid] = st
    }
    return sid
  })

  const wbXml = await zip.file('xl/workbook.xml')?.async('string')
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  if (!wbXml || !relsXml) throw new Error('no workbook.xml/rels')
  const wbDoc = parser.parseFromString(wbXml, 'application/xml')
  const relsDoc = parser.parseFromString(relsXml, 'application/xml')
  const relTarget = new Map<string, string>()
  const rels = relsDoc.getElementsByTagName('Relationship')
  for (let i = 0; i < rels.length; i++) {
    const id = rels[i].getAttribute('Id')
    const target = rels[i].getAttribute('Target')
    if (id && target) relTarget.set(id, target)
  }
  const sheetStyles = new Map<string, Map<string, string>>()
  const sheetFormats = new Map<string, XlsxSheetFormat>()
  const sheetEls = wbDoc.getElementsByTagName('sheet')
  for (let i = 0; i < sheetEls.length; i++) {
    const name = sheetEls[i].getAttribute('name')
    const rid =
      sheetEls[i].getAttribute('r:id')
      ?? sheetEls[i].getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')
    let target = rid ? relTarget.get(rid) : undefined
    if (!name || !target) continue
    if (target.startsWith('/')) target = target.slice(1)
    else if (!target.startsWith('xl/')) target = 'xl/' + target
    const wsXml = await zip.file(target)?.async('string')
    if (!wsXml) continue
    const wsDoc = parser.parseFromString(wsXml, 'application/xml')
    // sheetFormatPr:WPS/Excel 每表声明的默认行高(磅)与默认列宽(字符),SheetJS 不暴露,须直读 XML
    const fmt: XlsxSheetFormat = { mdw }
    const fmtPr = wsDoc.getElementsByTagName('sheetFormatPr')[0]
    const drh = Number(fmtPr?.getAttribute('defaultRowHeight'))
    if (Number.isFinite(drh) && drh > 0) fmt.defaultRowHeightPt = drh
    const dcw = Number(fmtPr?.getAttribute('defaultColWidth'))
    if (Number.isFinite(dcw) && dcw > 0) fmt.defaultColWidthChars = dcw
    sheetFormats.set(name, fmt)
    const cellMap = new Map<string, string>()
    const cEls = wsDoc.getElementsByTagName('c')
    for (let j = 0; j < cEls.length; j++) {
      const ref = cEls[j].getAttribute('r')
      const s = cEls[j].getAttribute('s')
      if (!ref || s == null) continue
      const sid = xfStyleIds[Number(s)]
      if (!sid) continue
      const pos = XLSX.utils.decode_cell(ref)
      cellMap.set(`${pos.r}-${pos.c}`, sid)
    }
    if (cellMap.size > 0) sheetStyles.set(name, cellMap)
  }
  if (sheetStyles.size === 0 && sheetFormats.size === 0) throw new Error('no cell styles')
  return { styles, sheetStyles, sheetFormats }
}

async function xlsxToSnapshot(base64: string, fileName: string): Promise<any> {
  // cellStyles:true 才会填充 !rows/!cols(行高/列宽/隐藏),SheetJS 默认丢弃这些维度信息
  const wb = XLSX.read(base64, { type: 'base64', cellStyles: true })
  // 样式层独立于 SheetJS:JSZip 直解 OOXML;xls(OLE2)/损坏文件等异常自动降级纯值模式
  let styleEnv: XlsxStyleEnv | null = null
  try {
    styleEnv = await extractXlsxStyleEnv(base64)
    if (styleEnv) {
      const firstCells = [...styleEnv.sheetStyles.values()][0]?.size ?? 0
      console.info(`[UniverEditor] xlsx 样式桥生效: styles=${Object.keys(styleEnv.styles).length}, 首表带样式单元格=${firstCells}`)
    } else {
      console.warn('[UniverEditor] xlsx 样式桥返回空(该文件无单元格样式)')
    }
  } catch (e) {
    console.error('[UniverEditor] xlsx 样式解析失败,降级纯值模式:', e, '| base64 len:', base64.length, '| head:', base64.slice(0, 80))
    styleEnv = null
  }
  const sheets: Record<string, any> = {}
  const sheetOrder: string[] = []
  wb.SheetNames.forEach((name, idx) => {
    const ws = wb.Sheets[name]
    const sid = `sheet_${idx + 1}`
    sheetOrder.push(sid)
    const cellData: Record<number, Record<number, any>> = {}
    let maxR = -1
    let maxC = -1
    const cellStyles = styleEnv?.sheetStyles.get(name) ?? null
    const range = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null
    // 只上色的空格子(有 s= 无值)不在 SheetJS 的 !ref 内,扩展遍历边界避免丢样式
    if (cellStyles && range) {
      for (const k of cellStyles.keys()) {
        const [rr, cc] = k.split('-').map(Number)
        if (rr > range.e.r) range.e.r = rr
        if (cc > range.e.c) range.e.c = cc
      }
    }
    if (range) {
      for (let r = range.s.r; r <= range.e.r; r++) {
        for (let c = range.s.c; c <= range.e.c; c++) {
          const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined
          const cellSid = cellStyles?.get(`${r}-${c}`)
          if (!cell || (cell.v === undefined && !cell.f)) {
            // 无值但有样式的格子也要建 cell(如只上色的空单元格)
            if (cellSid) {
              if (!cellData[r]) cellData[r] = {}
              cellData[r][c] = { s: cellSid }
              if (r > maxR) maxR = r
              if (c > maxC) maxC = c
            }
            continue
          }
          const d: any = {}
          if (cell.t === 'n' && !isDateFormat(cell.z)) {
            d.v = cell.v
          } else if (cell.t === 'b') {
            d.v = cell.v
          } else {
            d.v = cell.w ?? (cell.v != null ? String(cell.v) : '')
          }
          if (cell.f) d.f = String(cell.f)
          if (cellSid) d.s = cellSid
          if (!cellData[r]) cellData[r] = {}
          cellData[r][c] = d
          if (r > maxR) maxR = r
          if (c > maxC) maxC = c
        }
      }
    }
    const mergeData = (ws['!merges'] ?? []).map((m) => ({
      startRow: m.s.r,
      startColumn: m.s.c,
      endRow: m.e.r,
      endColumn: m.e.c,
    }))
    const columnData: Record<number, any> = {}
    const rowData: Record<number, any> = {}
    const fmt = styleEnv?.sheetFormats.get(name)
    const mdw = fmt?.mdw ?? 7
    // 列宽:OOXML 以"默认字体 MDW 字符数"存储,按工作簿默认字体换算像素(与 WPS 渲染一致);
    // 降级无样式桥时按 Calibri(MDW=7) 估算;wpx 是 SheetJS 按 MDW=6 算的,仅作最后兜底
    ;(ws['!cols'] ?? []).forEach((col, i) => {
      if (!col) return
      const d: any = {}
      let w = 0
      if (typeof col.width === 'number') w = Math.round(col.width * mdw + 5)
      else if (typeof col.wch === 'number') w = Math.round(col.wch * mdw + 5)
      else if (typeof col.wpx === 'number') w = Math.round(col.wpx)
      if (w > 0) d.w = w
      if (col.hidden) d.hd = 1
      if (Object.keys(d).length > 0) columnData[i] = d
    })
    // 行高:hpt(磅)->px 用 1pt=4/3px 真实换算;SheetJS 的 hpx 未换算(恒等于 hpt)不可用
    ;(ws['!rows'] ?? []).forEach((row, i) => {
      if (!row) return
      const d: any = {}
      if (typeof row.hpt === 'number' && row.hpt > 0) d.h = Math.round(row.hpt * 4 / 3)
      if (row.hidden) d.hd = 1
      if (Object.keys(d).length > 0) rowData[i] = d
    })
    // 默认行高列宽:覆盖 Univer 内置 24px/88px(明显大于 Excel/WPS 常见的 18~20px/64~72px),
    // 未声明时按 Calibri 默认(行高 15pt,列宽 8.43 字符)兜底
    const defaultRowHeight = fmt?.defaultRowHeightPt != null
      ? Math.round(fmt.defaultRowHeightPt * 4 / 3)
      : 20
    const defaultColumnWidth = fmt?.defaultColWidthChars != null
      ? Math.round(fmt.defaultColWidthChars * mdw + 5)
      : Math.round(8.43 * mdw + 5)
    sheets[sid] = {
      id: sid,
      name: name || `Sheet${idx + 1}`,
      rowCount: Math.max(50, maxR + 30),
      columnCount: Math.max(20, maxC + 8),
      cellData,
      mergeData,
      columnData,
      rowData,
      defaultRowHeight,
      defaultColumnWidth,
    }
  })
  if (sheetOrder.length === 0) {
    sheetOrder.push('sheet_1')
    sheets.sheet_1 = { id: 'sheet_1', name: 'Sheet1', rowCount: 50, columnCount: 20, cellData: {} }
  }
  return {
    id: 'zy_workbook',
    name: fileName,
    locale: 'zhCN',
    styles: styleEnv?.styles ?? {},
    sheetOrder,
    sheets,
  }
}

/* -------- xlsx 导出样式层:SheetJS 基础包上二次注入 styles.xml + <c s=> -------- */

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// '#RRGGBB' -> 'FFRRGGBB'(OOXML ARGB);非法返回 null
function rgbToArgb(rgb: unknown): string | null {
  if (typeof rgb !== 'string') return null
  const m = /^#?([0-9A-Fa-f]{6})$/.exec(rgb)
  return m ? 'FF' + m[1].toUpperCase() : null
}

const BUILTIN_NUMFMT_TO_ID: Record<string, number> = {}
for (const [id, code] of Object.entries(BUILTIN_NUMFMT)) {
  if (!(code in BUILTIN_NUMFMT_TO_ID)) BUILTIN_NUMFMT_TO_ID[code] = Number(id)
}

// 在 XLSX.write 产物上注入单元格样式;失败抛错由调用方降级为纯值包
async function injectXlsxStyles(baseB64: string, snap: any): Promise<string> {
  const styles: Record<string, any> = snap?.styles ?? {}
  const usedStyleIds = new Set<string>()
  for (const sid of snap?.sheetOrder ?? []) {
    const cellData = snap?.sheets?.[sid]?.cellData ?? {}
    for (const r of Object.keys(cellData)) {
      for (const c of Object.keys(cellData[r])) {
        const sId = cellData[r][c]?.s
        if (typeof sId === 'string' && styles[sId]) usedStyleIds.add(sId)
      }
    }
  }
  if (usedStyleIds.size === 0) return baseB64

  // 去重登记:fills 必须保留前两位 none/gray125;fonts/borders 各保留 1 个默认条目
  const fontsXml: string[] = ['<font><sz val="11"/><color rgb="FF000000"/><name val="Calibri"/><family val="2"/></font>']
  const fillsXml: string[] = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ]
  const bordersXml: string[] = ['<border><left/><right/><top/><bottom/><diagonal/></border>']
  const numFmtsXml: string[] = []
  const fontIds = new Map<string, number>()
  const fillIds = new Map<string, number>()
  const borderIds = new Map<string, number>()
  const patternIds = new Map<string, number>()
  let nextCustomFmtId = 164
  const cellXfsXml: string[] = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']
  const styleXfIdx = new Map<string, number>()

  for (const sId of usedStyleIds) {
    const st = styles[sId] ?? {}
    let fontXml = ''
    if (st.bl) fontXml += '<b/>'
    if (st.it) fontXml += '<i/>'
    if (st.st?.s) fontXml += '<strike/>'
    if (st.ul?.s) fontXml += '<u val="single"/>'
    if (typeof st.fs === 'number' && st.fs > 0) fontXml += `<sz val="${st.fs}"/>`
    const fontColor = rgbToArgb(st.cl?.rgb)
    if (fontColor) fontXml += `<color rgb="${fontColor}"/>`
    if (st.ff) fontXml += `<name val="${escapeXml(String(st.ff))}"/>`
    let fontId = 0
    if (fontXml) {
      const known = fontIds.get(fontXml)
      if (known != null) {
        fontId = known
      } else {
        fontId = fontsXml.length
        fontIds.set(fontXml, fontId)
        fontsXml.push(`<font>${fontXml}</font>`)
      }
    }
    let fillId = 0
    const bg = rgbToArgb(st.bg?.rgb)
    if (bg) {
      const fillXml = `<fill><patternFill patternType="solid"><fgColor rgb="${bg}"/><bgColor rgb="${bg}"/></patternFill></fill>`
      const known = fillIds.get(fillXml)
      if (known != null) {
        fillId = known
      } else {
        fillId = fillsXml.length
        fillIds.set(fillXml, fillId)
        fillsXml.push(fillXml)
      }
    }
    let borderId = 0
    if (st.bd && typeof st.bd === 'object') {
      const mk = (el: any, name: string): string => {
        const oo = el ? BORDER_UNIVER_TO_OOXML[el.s] : undefined
        if (!oo) return `<${name}/>`
        const cl = rgbToArgb(el.cl?.rgb) ?? 'FF000000'
        return `<${name} style="${oo}"><color rgb="${cl}"/></${name}>`
      }
      const borderXml = `<border>${mk(st.bd.l, 'left')}${mk(st.bd.r, 'right')}${mk(st.bd.t, 'top')}${mk(st.bd.b, 'bottom')}<diagonal/></border>`
      if (borderXml !== bordersXml[0]) {
        const known = borderIds.get(borderXml)
        if (known != null) {
          borderId = known
        } else {
          borderId = bordersXml.length
          borderIds.set(borderXml, borderId)
          bordersXml.push(borderXml)
        }
      }
    }
    let numFmtId = 0
    const pattern = st.n?.pattern
    if (typeof pattern === 'string' && pattern && pattern !== 'General') {
      const builtin = BUILTIN_NUMFMT_TO_ID[pattern]
      if (builtin != null) {
        numFmtId = builtin
      } else if (patternIds.has(pattern)) {
        numFmtId = patternIds.get(pattern)!
      } else {
        numFmtId = nextCustomFmtId++
        patternIds.set(pattern, numFmtId)
        numFmtsXml.push(`<numFmt numFmtId="${numFmtId}" formatCode="${escapeXml(pattern)}"/>`)
      }
    }
    let alignAttrs = ''
    const h = st.ht != null ? HALIGN_UNIVER_TO_OOXML[st.ht] : undefined
    if (h) alignAttrs += ` horizontal="${h}"`
    const v = st.vt != null ? VALIGN_UNIVER_TO_OOXML[st.vt] : undefined
    if (v) alignAttrs += ` vertical="${v}"`
    if (st.tb === 3) alignAttrs += ' wrapText="1"'
    if (typeof st.pd?.l === 'number' && st.pd.l > 0) alignAttrs += ` indent="${Math.max(1, Math.round(st.pd.l / 8))}"`
    const xfBody = alignAttrs ? `<alignment${alignAttrs}/>` : ''
    const applies = 'applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1"'
    const xfXml = xfBody
      ? `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0" ${applies} applyAlignment="1">${xfBody}</xf>`
      : `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0" ${applies}/>`
    styleXfIdx.set(sId, cellXfsXml.length)
    cellXfsXml.push(xfXml)
  }

  const zip = await JSZip.loadAsync(baseB64, { base64: true })
  // SheetJS 写包时 worksheets 按追加顺序命名 sheet1..N,与 snap.sheetOrder 一一对应
  const wsRe = /^xl\/worksheets\/sheet(\d+)\.xml$/
  for (const path of Object.keys(zip.files)) {
    const m = wsRe.exec(path)
    if (!m) continue
    const orderSid = snap?.sheetOrder?.[Number(m[1]) - 1]
    const cellData = orderSid ? snap?.sheets?.[orderSid]?.cellData ?? {} : {}
    const cellXf = new Map<string, number>()
    for (const r of Object.keys(cellData)) {
      for (const c of Object.keys(cellData[r])) {
        const sId = cellData[r][c]?.s
        if (typeof sId !== 'string') continue
        const xf = styleXfIdx.get(sId)
        if (xf == null) continue
        cellXf.set(XLSX.utils.encode_cell({ r: Number(r), c: Number(c) }), xf)
      }
    }
    if (cellXf.size === 0) continue
    const file = zip.file(path)
    if (!file) continue
    const xml = await file.async('string')
    const rewritten = xml.replace(/<c\s+([^>]*?)(\/?)>/g, (whole: string, attrs: string, selfClose: string) => {
      const rm = /r="([A-Z]+\d+)"/.exec(attrs)
      if (!rm) return whole
      const xf = cellXf.get(rm[1])
      if (xf == null) return whole
      const cleaned = attrs.replace(/\ss="\d+"/g, '').trim()
      return cleaned ? `<c ${cleaned} s="${xf}"${selfClose}>` : `<c r="${rm[1]}" s="${xf}"${selfClose}>`
    })
    zip.file(path, rewritten)
  }
  const numFmtsPart = numFmtsXml.length > 0 ? `<numFmts count="${numFmtsXml.length}">${numFmtsXml.join('')}</numFmts>` : ''
  const styleSheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    numFmtsPart +
    `<fonts count="${fontsXml.length}">${fontsXml.join('')}</fonts>` +
    `<fills count="${fillsXml.length}">${fillsXml.join('')}</fills>` +
    `<borders count="${bordersXml.length}">${bordersXml.join('')}</borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${cellXfsXml.length}">${cellXfsXml.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
  zip.file('xl/styles.xml', styleSheetXml)
  return await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' })
}

async function snapshotToXlsxBase64(snap: any): Promise<string> {
  const wb = XLSX.utils.book_new()
  for (const sid of snap.sheetOrder ?? []) {
    const sh = snap.sheets?.[sid] ?? {}
    const ws: XLSX.WorkSheet = {}
    let maxR = 0
    let maxC = 0
    let has = false
    const cellData = sh.cellData ?? {}
    for (const r of Object.keys(cellData)) {
      for (const c of Object.keys(cellData[r])) {
        const cd = cellData[r][c] ?? {}
        const out: XLSX.CellObject = {} as any
        const v = cd.v
        if (cd.f) {
          ;(out as any).f = String(cd.f).replace(/^=/, '')
          if (typeof v === 'number') {
            out.t = 'n'
            out.v = v
          } else if (typeof v === 'boolean') {
            out.t = 'b'
            out.v = v
          } else {
            out.t = 's'
            out.v = v == null ? '' : String(v)
          }
        } else if (typeof v === 'number') {
          out.t = 'n'
          out.v = v
        } else if (typeof v === 'boolean') {
          out.t = 'b'
          out.v = v
        } else {
          out.t = 's'
          out.v = v == null ? '' : String(v)
        }
        const ri = Number(r)
        const ci = Number(c)
        ws[XLSX.utils.encode_cell({ r: ri, c: ci })] = out
        if (ri > maxR) maxR = ri
        if (ci > maxC) maxC = ci
        has = true
      }
    }
    ws['!ref'] = has ? XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } }) : 'A1'
    if (Array.isArray(sh.mergeData) && sh.mergeData.length) {
      ws['!merges'] = sh.mergeData.map((m: any) => ({
        s: { r: m.startRow, c: m.startColumn },
        e: { r: m.endRow, c: m.endColumn },
      }))
    }
    const columnData = sh.columnData ?? {}
    const cols: XLSX.ColInfo[] = []
    for (const c of Object.keys(columnData)) {
      const cd = columnData[c] ?? {}
      const out: XLSX.ColInfo = {}
      if (typeof cd.w === 'number' && cd.w > 0) {
        // 直接写 width(字符数):SheetJS 的 wch 路径会被其内部 MDW=6 二次换算引入偏差;
        // 导出包默认字体固定 Calibri(MDW=7,见 injectXlsxStyles fonts[0]),按 7 反算
        out.width = Math.max(2, Math.round(((cd.w - 5) / 7) * 100) / 100)
      }
      if (cd.hd) out.hidden = true
      if (out.width != null || out.hidden) cols[Number(c)] = out
    }
    if (cols.length) ws['!cols'] = cols
    // 行高/隐藏写回:px->磅(1px=0.75pt);只设 hpt 不设 hpx,避免 SheetJS 的 hpx 伪换算干扰
    const rd = sh.rowData ?? {}
    const rows: XLSX.RowInfo[] = []
    for (const r of Object.keys(rd)) {
      const d = rd[r] ?? {}
      const out: XLSX.RowInfo = {}
      if (typeof d.h === 'number' && d.h > 0) out.hpt = Math.round((d.h * 3 / 4) * 100) / 100
      if (d.hd) out.hidden = true
      if (out.hpt != null || out.hidden) rows[Number(r)] = out
    }
    if (rows.length) ws['!rows'] = rows
    XLSX.utils.book_append_sheet(wb, ws, sh.name || `Sheet${sid}`)
  }
  // 默认行高写回 sheetFormatPr(SheetJS 的 sheetFormat 选项为全局,取首表声明值)
  const firstSheet = snap.sheets?.[snap.sheetOrder?.[0] ?? ''] ?? null
  const writeOpts: XLSX.WritingOptions = { bookType: 'xlsx', type: 'base64' }
  if (typeof firstSheet?.defaultRowHeight === 'number' && firstSheet.defaultRowHeight > 0) {
    ;(writeOpts as any).sheetFormat = {
      defaultRowHeight: String(Math.round((firstSheet.defaultRowHeight * 3 / 4) * 10) / 10),
    }
  }
  const base = XLSX.write(wb, writeOpts) as string
  try {
    return await injectXlsxStyles(base, snap)
  } catch {
    return base
  }
}

/* ---------------------------------- docx 桥 ---------------------------------- */

// 枚举值对照（@univerjs/core HorizontalAlign/SpacingRule，见 node_modules
// @univerjs/core/lib/types/.../i-document-data.d.ts）：
// HorizontalAlign LEFT=1 CENTER=2 RIGHT=3 JUSTIFIED=4 BOTH=5 DISTRIBUTED=6
// SpacingRule AUTO=0 AT_LEAST=1 EXACT=2
const ALIGN_OOXML_TO_UNIVER: Record<string, number> = {
  left: 1,
  start: 1,
  center: 2,
  right: 3,
  end: 3,
  both: 4,
  distribute: 6,
}

const ALIGN_UNIVER_TO_OOXML: Record<number, string> = {
  1: 'left',
  2: 'center',
  3: 'right',
  4: 'both',
  5: 'both',
  6: 'distribute',
}

interface DocxRun {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  fontSize?: number
  font?: string
}

interface DocxPara {
  runs: DocxRun[]
  alignment?: string
  firstLineIndent?: number
  hangingIndent?: number
  indentStart?: number
  indentEnd?: number
  lineRule?: 'auto' | 'atLeast' | 'exact'
  lineSpacing?: number
  spaceBefore?: number
  spaceAfter?: number
}

interface DocxSection {
  pageWidth?: number
  pageHeight?: number
  marginTop?: number
  marginRight?: number
  marginBottom?: number
  marginLeft?: number
}

interface DocxDefaults {
  para: Partial<Omit<DocxPara, 'runs'>>
  run: Partial<Omit<DocxRun, 'text'>>
}

const TWIP = 1 / 20

const attrNum = (el: Element | null | undefined, name: string): number | undefined => {
  const raw = el?.getAttribute(name)
  if (raw == null || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

const flagOn = (el: Element | null, tag: string): boolean => {
  const t = el?.getElementsByTagName(tag)[0]
  if (!t) return false
  const v = t.getAttribute('w:val')
  return v !== '0' && v !== 'false' && v !== 'off' && v !== 'none'
}

const parseRunProps = (
  rPr: Element | null | undefined,
  base: Partial<Omit<DocxRun, 'text'>>,
): Partial<Omit<DocxRun, 'text'>> => {
  const out: Partial<Omit<DocxRun, 'text'>> = { ...base }
  if (!rPr) return out
  if (flagOn(rPr, 'w:b')) out.bold = true
  if (flagOn(rPr, 'w:i')) out.italic = true
  if (flagOn(rPr, 'w:u')) out.underline = true
  const sz = attrNum(rPr.getElementsByTagName('w:sz')[0], 'w:val')
  if (sz != null) out.fontSize = sz / 2
  const fonts = rPr.getElementsByTagName('w:rFonts')[0]
  if (fonts) out.font = fonts.getAttribute('w:eastAsia') || fonts.getAttribute('w:ascii') || out.font
  return out
}

// 单位换算：OOXML 长度 twips(1pt=20twips)、字号半磅；*Chars/*Lines 为 1/100 字符/行。
// WPS 中文文档常用 firstLineChars(首行缩进字符数)，缺绝对值时按基准字号换算，
// 否则"首行缩进 2 字符"会整段丢失。
const applyParaProps = (pPr: Element, out: Partial<DocxPara>, baseFontSize: number): void => {
  const jc = pPr.getElementsByTagName('w:jc')[0]?.getAttribute('w:val')
  if (jc) out.alignment = jc
  const ind = pPr.getElementsByTagName('w:ind')[0]
  if (ind) {
    const firstLine = attrNum(ind, 'w:firstLine')
    const firstLineChars = attrNum(ind, 'w:firstLineChars')
    const hanging = attrNum(ind, 'w:hanging')
    const hangingChars = attrNum(ind, 'w:hangingChars')
    const start = attrNum(ind, 'w:start') ?? attrNum(ind, 'w:left')
    const end = attrNum(ind, 'w:end') ?? attrNum(ind, 'w:right')
    if (firstLine != null) out.firstLineIndent = firstLine * TWIP
    else if (firstLineChars != null) out.firstLineIndent = (firstLineChars / 100) * baseFontSize
    if (hanging != null) out.hangingIndent = hanging * TWIP
    else if (hangingChars != null) out.hangingIndent = (hangingChars / 100) * baseFontSize
    if (start != null) out.indentStart = start * TWIP
    if (end != null) out.indentEnd = end * TWIP
  }
  const sp = pPr.getElementsByTagName('w:spacing')[0]
  if (sp) {
    // lineRule=auto 时 line 为 240 的倍数(240=单倍行距)，与 Univer SpacingRule.AUTO
    // 的"倍数"语义一一对应；atLeast/exact 为绝对行高(twips)。
    const before = attrNum(sp, 'w:before')
    const beforeLines = attrNum(sp, 'w:beforeLines')
    const after = attrNum(sp, 'w:after')
    const afterLines = attrNum(sp, 'w:afterLines')
    const line = attrNum(sp, 'w:line')
    const rule = (sp.getAttribute('w:lineRule') ?? 'auto') as 'auto' | 'atLeast' | 'exact'
    if (before != null) out.spaceBefore = before * TWIP
    else if (beforeLines != null) out.spaceBefore = (beforeLines / 100) * 12
    if (after != null) out.spaceAfter = after * TWIP
    else if (afterLines != null) out.spaceAfter = (afterLines / 100) * 12
    if (line != null) {
      out.lineRule = rule
      out.lineSpacing = rule === 'auto' ? line / 240 : line * TWIP
    }
  }
}

// styles.xml：docDefaults 提供全文默认值（默认字号/字体/行距），
// 段落样式表按 basedOn 链一层层合并——标题居中/正文缩进常驻在样式里而非正文 XML。
function parseStylesXml(stylesXml: string): {
  defaults: DocxDefaults
  paraStyles: Record<string, { para: Partial<DocxPara>; run: Partial<Omit<DocxRun, 'text'>> }>
} {
  const defaults: DocxDefaults = { para: {}, run: {} }
  const paraStyles: Record<string, { para: Partial<DocxPara>; run: Partial<Omit<DocxRun, 'text'>> }> = {}
  if (!stylesXml) return { defaults, paraStyles }
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(stylesXml, 'application/xml')
  } catch {
    return { defaults, paraStyles }
  }
  if (doc.getElementsByTagName('parsererror').length) return { defaults, paraStyles }
  const dd = doc.getElementsByTagName('w:docDefaults')[0]
  if (dd) {
    const pPr = dd.getElementsByTagName('w:pPrDefault')[0]?.getElementsByTagName('w:pPr')[0]
    if (pPr) applyParaProps(pPr, defaults.para, 10.5)
    defaults.run = parseRunProps(dd.getElementsByTagName('w:rPrDefault')[0]?.getElementsByTagName('w:rPr')[0], {})
  }
  const raw: Record<string, { basedOn?: string; pPr?: Element; rPr?: Element }> = {}
  Array.from(doc.getElementsByTagName('w:style')).forEach((s) => {
    if (s.getAttribute('w:type') !== 'paragraph') return
    const id = s.getAttribute('w:styleId')
    if (!id) return
    raw[id] = {
      basedOn: s.getElementsByTagName('w:basedOn')[0]?.getAttribute('w:val') ?? undefined,
      pPr: s.getElementsByTagName('w:pPr')[0],
      rPr: s.getElementsByTagName('w:rPr')[0] ?? s.getElementsByTagName('w:pPr')[0]?.getElementsByTagName('w:rPr')[0],
    }
  })
  const resolve = (
    id: string,
    seen: Set<string>,
  ): { para: Partial<DocxPara>; run: Partial<Omit<DocxRun, 'text'>> } => {
    if (!id || seen.has(id)) return { para: {}, run: {} }
    seen.add(id)
    const node = raw[id]
    if (!node) return { para: {}, run: {} }
    const parent = resolve(node.basedOn ?? '', seen)
    const para: Partial<DocxPara> = { ...parent.para }
    const run = parseRunProps(node.rPr, parent.run)
    if (node.pPr) applyParaProps(node.pPr, para, run.fontSize ?? defaults.run.fontSize ?? 10.5)
    return { para, run }
  }
  Object.keys(raw).forEach((id) => {
    paraStyles[id] = resolve(id, new Set())
  })
  return { defaults, paraStyles }
}

// docx 半桥块结构：按 body 顺序记录段落与表格。表格保存原始 OOXML XML，
// 保存时原样写回（只读保留），段落经快照编辑后重新序列化。
interface DocxTableBlock {
  type: 'table'
  xml: string
  rows: number
  cols: number
}
type DocxBlock = { type: 'para' } | DocxTableBlock

// 表格占位段文本：快照中代表一个只读表格块，保存序列化时按此模式识别剔除
const TABLE_PLACEHOLDER = (rows: number, cols: number) => `〔表格 ${rows} 行 × ${cols} 列 · 只读保留〕`
const TABLE_PLACEHOLDER_RE = /^〔表格 \d+ 行 × \d+ 列 · 只读保留〕$/

function parseDocumentXml(docXml: string, stylesXml: string): { paragraphs: DocxPara[]; section: DocxSection; blocks: DocxBlock[] } {
  const { defaults, paraStyles } = parseStylesXml(stylesXml)
  const doc = new DOMParser().parseFromString(docXml, 'application/xml')
  const section: DocxSection = {}
  const readSectPr = (sectPr: Element | null | undefined): void => {
    if (!sectPr) return
    const sz = sectPr.getElementsByTagName('w:pgSz')[0]
    const w = attrNum(sz, 'w:w')
    const h = attrNum(sz, 'w:h')
    if (w != null) section.pageWidth = w * TWIP
    if (h != null) section.pageHeight = h * TWIP
    const mar = sectPr.getElementsByTagName('w:pgMar')[0]
    const top = attrNum(mar, 'w:top')
    const right = attrNum(mar, 'w:right') ?? attrNum(mar, 'w:end')
    const bottom = attrNum(mar, 'w:bottom')
    const left = attrNum(mar, 'w:left') ?? attrNum(mar, 'w:start')
    if (top != null) section.marginTop = top * TWIP
    if (right != null) section.marginRight = right * TWIP
    if (bottom != null) section.marginBottom = bottom * TWIP
    if (left != null) section.marginLeft = left * TWIP
  }
  const collectRuns = (p: Element, base: Partial<Omit<DocxRun, 'text'>>): DocxRun[] => {
    const runs: DocxRun[] = []
    Array.from(p.getElementsByTagName('w:r')).forEach((r) => {
      const style = parseRunProps(r.getElementsByTagName('w:rPr')[0], base)
      Array.from(r.children).forEach((t) => {
        if (t.tagName === 'w:t') {
          const text = t.textContent ?? ''
          if (text) runs.push({ ...style, text })
        } else if (t.tagName === 'w:tab') {
          runs.push({ ...style, text: '\t' })
        } else if (t.tagName === 'w:br' || t.tagName === 'w:cr') {
          runs.push({ ...style, text: '\n' })
        }
      })
    })
    return runs
  }
  const parseParagraph = (p: Element): DocxPara => {
    const pPr = p.getElementsByTagName('w:pPr')[0]
    const styleId = pPr?.getElementsByTagName('w:pStyle')[0]?.getAttribute('w:val')
    const style = (styleId && paraStyles[styleId]) || { para: {}, run: {} }
    const para: DocxPara = { runs: [], ...defaults.para, ...style.para }
    // 段落标记 rPr + 样式 rPr + docDefaults rPr 三层合成 run 基础样式
    const pMark = parseRunProps(pPr?.getElementsByTagName('w:rPr')[0], {})
    const base = { ...defaults.run, ...style.run, ...pMark }
    if (pPr) applyParaProps(pPr, para, base.fontSize ?? 10.5)
    para.runs = collectRuns(p, base)
    return para
  }
  const body = doc.getElementsByTagName('w:body')[0]
  if (!body) return { paragraphs: [{ runs: [] }], section, blocks: [{ type: 'para' }] }
  const paragraphs: DocxPara[] = []
  const blocks: DocxBlock[] = []
  Array.from(body.children).forEach((node) => {
    if (node.tagName === 'w:sectPr') {
      readSectPr(node)
    } else if (node.tagName === 'w:p') {
      blocks.push({ type: 'para' })
      paragraphs.push(parseParagraph(node))
    } else if (node.tagName === 'w:tbl') {
      // 半桥：表格内容不进编辑器（占位段提示位置），原始 XML 存 blocks 供保存原样写回
      const rows = node.getElementsByTagName('w:tr').length
      const firstTr = node.getElementsByTagName('w:tr')[0]
      const cols = firstTr ? firstTr.getElementsByTagName('w:tc').length : 0
      blocks.push({ type: 'table', xml: new XMLSerializer().serializeToString(node), rows, cols })
      paragraphs.push({ runs: [{ text: TABLE_PLACEHOLDER(rows, cols) }] })
    }
  })
  if (paragraphs.length === 0) {
    paragraphs.push({ runs: [] })
    blocks.push({ type: 'para' })
  }
  return { paragraphs, section, blocks }
}

// 解析结果 → Univer 快照：段落级格式写入 paragraphs[].paragraphStyle（枚举/单位见上方对照表），
// 内联样式写入 textRuns[].ts（ff/fs/it/bl 为数值，ul 按 ITextDecoration 需为对象）。
function docxParagraphsToSnapshot(paragraphs: DocxPara[], section: DocxSection): any {
  let stream = ''
  const paras: any[] = []
  const textRuns: any[] = []
  paragraphs.forEach((para) => {
    const start = stream.length
    let off = start
    para.runs.forEach((run) => {
      const st = off
      const ed = st + run.text.length
      const ts: any = {}
      if (run.bold) ts.bl = 1
      if (run.italic) ts.it = 1
      if (run.underline) ts.ul = { s: 1 }
      if (run.fontSize) ts.fs = run.fontSize
      if (run.font) ts.ff = run.font
      if (Object.keys(ts).length) textRuns.push({ st, ed, ts })
      off = ed
      stream += run.text
    })
    stream += '\r'
    const paragraphStyle: any = {}
    const align = ALIGN_OOXML_TO_UNIVER[para.alignment ?? '']
    if (align != null) paragraphStyle.horizontalAlign = align
    if (para.firstLineIndent != null) paragraphStyle.indentFirstLine = { v: para.firstLineIndent }
    if (para.hangingIndent != null) paragraphStyle.hanging = { v: para.hangingIndent }
    if (para.indentStart != null) paragraphStyle.indentStart = { v: para.indentStart }
    if (para.indentEnd != null) paragraphStyle.indentEnd = { v: para.indentEnd }
    if (para.lineSpacing != null) {
      paragraphStyle.lineSpacing = para.lineSpacing
      paragraphStyle.spacingRule = para.lineRule === 'auto' ? 0 : para.lineRule === 'atLeast' ? 1 : 2
    }
    if (para.spaceBefore != null) paragraphStyle.spaceAbove = { v: para.spaceBefore }
    if (para.spaceAfter != null) paragraphStyle.spaceBelow = { v: para.spaceAfter }
    const p: any = { startIndex: stream.length - 1 }
    if (Object.keys(paragraphStyle).length) p.paragraphStyle = paragraphStyle
    paras.push(p)
  })
  stream += '\n'
  return {
    id: 'zy_doc',
    // IReferenceSource 容器：Univer 内部 mutation 会对 tableSource 等引用容器
    // 路径做 json1 插入，快照缺失该容器时 OT 引擎报 "Cannot insert into missing item"
    tableSource: {},
    body: {
      dataStream: stream,
      textRuns,
      paragraphs: paras,
      sectionBreaks: [{ startIndex: stream.length - 1 }],
    },
    // documentStyle 为 IDocumentData 必填字段（pageSize/边距），缺失时渲染引擎
    // 无法计算页面矩形，文档整体空白且不可点击编辑。取 sectPr 换算值，缺省回退
    // A4 纵向 + Word 标准边距(pt)。
    documentStyle: {
      pageSize: {
        width: section.pageWidth ?? 595,
        height: section.pageHeight ?? 842,
      },
      pageOrient: 0,
      marginTop: section.marginTop ?? 72,
      marginBottom: section.marginBottom ?? 72,
      marginLeft: section.marginLeft ?? 90,
      marginRight: section.marginRight ?? 90,
    },
  }
}

// P1-7→半桥：返回 hasTables 标记 + blocks（段落/表格顺序）。表格 XML 原样保存在 blocks，
// 保存时经 rebuildDocxWithTables 原样写回，段落内容不丢、表格只读保留。
async function docxToSnapshot(base64: string): Promise<{ snapshot: any; hasTables: boolean; blocks: DocxBlock[] }> {
  if (!base64) return { snapshot: docxParagraphsToSnapshot([{ runs: [] }], {}), hasTables: false, blocks: [] }
  // mammoth→HTML 桥会丢弃段落级 OOXML 属性（对齐/缩进/行距），这里直接解包
  // OOXML 读 word/document.xml + word/styles.xml，段落样式经 basedOn 链合并后保真还原。
  const zip = await JSZip.loadAsync(base64, { base64: true })
  const docXml = (await zip.file('word/document.xml')?.async('string')) ?? ''
  const stylesXml = (await zip.file('word/styles.xml')?.async('string')) ?? ''
  const { paragraphs, section, blocks } = parseDocumentXml(docXml, stylesXml)
  return {
    snapshot: docxParagraphsToSnapshot(paragraphs, section),
    hasTables: blocks.some((b) => b.type === 'table'),
    blocks,
  }
}

async function packDocToBase64(doc: any): Promise<string> {
  const { Packer } = await import('docx')
  const blob = await Packer.toBlob(doc)
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

async function snapshotToDocxBase64(snap: any): Promise<string> {
  const { Document, Paragraph, TextRun } = await import('docx')
  const body = snap?.body
  if (!body?.dataStream) {
    const doc = new Document({ sections: [{ children: [new Paragraph('')] }] })
    return await packDocToBase64(doc)
  }
  let stream = String(body.dataStream)
  if (stream.endsWith('\n')) stream = stream.slice(0, -1)
  const paraTexts = stream.split('\r')
  const runs: any[] = body.textRuns ?? []
  const paras: any[] = body.paragraphs ?? []
  const children = paraTexts.map((text, pi) => {
    let start = 0
    for (let k = 0; k < pi; k++) start += paraTexts[k].length + 1
    const end = start + text.length
    const segs: { text: string; ts: any }[] = []
    let cur = start
    runs
      .filter((r) => r.st < end && r.ed > start)
      .sort((a, b) => a.st - b.st)
      .forEach((r) => {
        const rs = Math.max(r.st, cur)
        const re = Math.min(r.ed, end)
        if (rs > cur) segs.push({ text: stream.slice(cur, rs), ts: null })
        if (re > rs) segs.push({ text: stream.slice(rs, re), ts: r.ts })
        if (re > cur) cur = re
      })
    if (cur < end) segs.push({ text: stream.slice(cur, end), ts: null })
    const trs = segs
      .filter((s) => s.text)
      .map((s) => {
        const props: any = { text: s.text.replace(/\n/g, ' ') }
        const ts = s.ts ?? {}
        if (ts.bl) props.bold = true
        if (ts.it) props.italics = true
        if (ts.ul) props.underline = {}
        if (ts.fs) props.size = Math.round(ts.fs * 2)
        if (ts.ff) props.font = String(ts.ff)
        return new TextRun(props)
      })
    // paragraphs[pi].paragraphStyle → docx Paragraph 属性（对齐/缩进/行距/段前段后）
    const ps = paras[pi]?.paragraphStyle ?? {}
    const pProps: any = { children: trs }
    if (ps.horizontalAlign != null) pProps.alignment = ALIGN_UNIVER_TO_OOXML[ps.horizontalAlign]
    const indent: any = {}
    if (ps.indentFirstLine?.v != null) indent.firstLine = Math.round(ps.indentFirstLine.v * 20)
    if (ps.hanging?.v != null) indent.hanging = Math.round(ps.hanging.v * 20)
    if (ps.indentStart?.v != null) indent.left = Math.round(ps.indentStart.v * 20)
    if (ps.indentEnd?.v != null) indent.right = Math.round(ps.indentEnd.v * 20)
    if (Object.keys(indent).length) pProps.indent = indent
    const spacing: any = {}
    if (ps.spaceAbove?.v != null) spacing.before = Math.round(ps.spaceAbove.v * 20)
    if (ps.spaceBelow?.v != null) spacing.after = Math.round(ps.spaceBelow.v * 20)
    if (ps.lineSpacing != null) {
      // SpacingRule AUTO=0(倍数) AT_LEAST=1 EXACT=2 → docx lineRule 同语义；
      // auto 存 240 分之一行，atLeast/exact 存 twips。
      spacing.lineRule = ps.spacingRule === 1 ? 'atLeast' : ps.spacingRule === 2 ? 'exact' : 'auto'
      spacing.line =
        ps.spacingRule === 1 || ps.spacingRule === 2
          ? Math.round(ps.lineSpacing * 20)
          : Math.round(ps.lineSpacing * 240)
    }
    if (Object.keys(spacing).length) pProps.spacing = spacing
    return new Paragraph(pProps)
  })
  // documentStyle → sections properties.page（页面尺寸/边距），保证回存 docx 版式不回退
  const ds = snap?.documentStyle
  const ptToTwip = (v: unknown): number | undefined =>
    typeof v === 'number' ? Math.round(v * 20) : undefined
  const page: any = {}
  const pw = ptToTwip(ds?.pageSize?.width)
  const ph = ptToTwip(ds?.pageSize?.height)
  if (pw != null && ph != null) page.size = { width: pw, height: ph }
  const mt = ptToTwip(ds?.marginTop)
  const mr = ptToTwip(ds?.marginRight)
  const mb = ptToTwip(ds?.marginBottom)
  const ml = ptToTwip(ds?.marginLeft)
  if (mt != null || mr != null || mb != null || ml != null) {
    const margin: any = {}
    if (mt != null) margin.top = mt
    if (mr != null) margin.right = mr
    if (mb != null) margin.bottom = mb
    if (ml != null) margin.left = ml
    page.margin = margin
  }
  const sect: any = { children }
  if (Object.keys(page).length) sect.properties = { page }
  const doc = new Document({ sections: [sect] })
  return await packDocToBase64(doc)
}

/* ------------------------- docx 表格半桥（保存路径） -------------------------
 * 原文档含表格时：不走 docx 库全量重建（会丢表格），而是 JSZip 打开原文档，
 * 仅替换 word/document.xml 的 <w:body> 段落内容——编辑后的段落重新序列化为
 * <w:p> XML，表格 XML 原样插回原位置，sectPr 版式原样保留。
 * 段落对齐策略：按 blocks 顺序消费快照段落（占位段剔除）；快照段落多于
 * 原 para 位时多出部分追加到 body 末尾（表格后）。
 */

const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

// Univer horizontalAlign 枚举 → OOXML w:jc val
const ALIGN_UNIVER_TO_JC: Record<number, string> = { 1: 'left', 2: 'center', 3: 'right', 4: 'both', 6: 'distribute' }

/** 快照 → <w:p> XML 数组（跳过表格占位段）。样式映射与 snapshotToDocxBase64 保持一致。 */
export function snapshotParasToXml(snap: any): string[] {
  const body = snap?.body
  if (!body?.dataStream) return []
  let stream = String(body.dataStream)
  if (stream.endsWith('\n')) stream = stream.slice(0, -1)
  const paraTexts = stream.split('\r')
  const runs: any[] = body.textRuns ?? []
  const paras: any[] = body.paragraphs ?? []
  const out: string[] = []
  paraTexts.forEach((text, pi) => {
    if (TABLE_PLACEHOLDER_RE.test(text)) return
    let start = 0
    for (let k = 0; k < pi; k++) start += paraTexts[k].length + 1
    const end = start + text.length
    // 切分本段的样式片段（与 docx 库路径同逻辑）
    const segs: { text: string; ts: any }[] = []
    let cur = start
    runs
      .filter((r) => r.st < end && r.ed > start)
      .sort((a, b) => a.st - b.st)
      .forEach((r) => {
        const rs = Math.max(r.st, cur)
        const re = Math.min(r.ed, end)
        if (rs > cur) segs.push({ text: stream.slice(cur, rs), ts: null })
        if (re > rs) segs.push({ text: stream.slice(rs, re), ts: r.ts })
        if (re > cur) cur = re
      })
    if (cur < end) segs.push({ text: stream.slice(cur, end), ts: null })
    // 段落属性
    const ps = paras[pi]?.paragraphStyle ?? {}
    let pPr = ''
    const jc = ps.horizontalAlign != null ? ALIGN_UNIVER_TO_JC[ps.horizontalAlign] : undefined
    const spacing: string[] = []
    if (ps.spaceAbove?.v != null) spacing.push(`w:before="${Math.round(ps.spaceAbove.v * 20)}"`)
    if (ps.spaceBelow?.v != null) spacing.push(`w:after="${Math.round(ps.spaceBelow.v * 20)}"`)
    if (ps.lineSpacing != null) {
      const rule = ps.spacingRule === 1 ? 'atLeast' : ps.spacingRule === 2 ? 'exact' : 'auto'
      const line = rule === 'auto' ? Math.round(ps.lineSpacing * 240) : Math.round(ps.lineSpacing * 20)
      spacing.push(`w:line="${line}" w:lineRule="${rule}"`)
    }
    if (spacing.length) pPr += `<w:spacing ${spacing.join(' ')} />`
    const ind: string[] = []
    if (ps.indentFirstLine?.v != null) ind.push(`w:firstLine="${Math.round(ps.indentFirstLine.v * 20)}"`)
    if (ps.hanging?.v != null) ind.push(`w:hanging="${Math.round(ps.hanging.v * 20)}"`)
    if (ps.indentStart?.v != null) ind.push(`w:left="${Math.round(ps.indentStart.v * 20)}"`)
    if (ps.indentEnd?.v != null) ind.push(`w:right="${Math.round(ps.indentEnd.v * 20)}"`)
    if (ind.length) pPr += `<w:ind ${ind.join(' ')} />`
    if (jc) pPr += `<w:jc w:val="${jc}" />`
    // run 序列化
    const runXml = segs
      .filter((s) => s.text)
      .map((s) => {
        const ts = s.ts ?? {}
        let rPr = ''
        if (ts.bl) rPr += '<w:b />'
        if (ts.it) rPr += '<w:i />'
        if (ts.ul) rPr += '<w:u w:val="single" />'
        if (ts.fs) rPr += `<w:sz w:val="${Math.round(ts.fs * 2)}" />`
        if (ts.ff) rPr += `<w:rFonts w:ascii="${xmlEscape(String(ts.ff))}" w:eastAsia="${xmlEscape(String(ts.ff))}" w:hAnsi="${xmlEscape(String(ts.ff))}" />`
        const t = xmlEscape(s.text.replace(/\n/g, ' '))
        return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${t}</w:t></w:r>`
      })
      .join('')
    out.push(`<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${runXml}</w:p>`)
  })
  return out
}

/** 半桥保存：JSZip 打开原 docx，替换 body 段落（编辑后 XML），表格/sectPr 原样保留。 */
export async function rebuildDocxWithTables(originalBase64: string, blocks: DocxBlock[], snap: any): Promise<string> {
  const zip = await JSZip.loadAsync(originalBase64, { base64: true })
  const docFile = zip.file('word/document.xml')
  const docXml = (await docFile?.async('string')) ?? ''
  if (!docXml) return await snapshotToDocxBase64(snap)
  const bodyMatch = docXml.match(/<w:body>([\s\S]*)<\/w:body>/)
  if (!bodyMatch) return await snapshotToDocxBase64(snap)
  const bodyInner = bodyMatch[1]
  // body 末尾的 sectPr（页面版式）原样保留
  const sectMatch = bodyInner.match(/<w:sectPr[\s\S]*<\/w:sectPr>\s*$/)
  const sectXml = sectMatch ? sectMatch[0] : ''
  const paraXmls = snapshotParasToXml(snap)
  let paraIdx = 0
  const children: string[] = []
  for (const b of blocks) {
    if (b.type === 'table') {
      children.push(b.xml)
    } else if (paraIdx < paraXmls.length) {
      children.push(paraXmls[paraIdx++])
    }
  }
  // 编辑新增的段落（超出原 para 位）追加到末尾（表格后）
  while (paraIdx < paraXmls.length) children.push(paraXmls[paraIdx++])
  const newBody = `<w:body>${children.join('')}${sectXml}</w:body>`
  const newXml = docXml.replace(/<w:body>[\s\S]*<\/w:body>/, () => newBody)
  zip.file('word/document.xml', newXml)
  return await zip.generateAsync({ type: 'base64' }) as string
}

/* ---------------------------------- 组件 ---------------------------------- */

export default function UniverEditor({ path, base64, onChange }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const base64Ref = useRef(base64)
  const lastEmittedRef = useRef('')
  const reloadingRef = useRef(false)
  // 半桥：docx 原文档的段落/表格块序（表格存原始 OOXML XML），
  // flushSave 时供 rebuildDocxWithTables 原样写回表格
  const blocksRef = useRef<DocxBlock[]>([])
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const [reloadKey, setReloadKey] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errorMsg, setErrorMsg] = useState('')
  // P1-7：原文档含表格标记（docx 专属）。默认 false，每次实例重建重置
  const [hasTables, setHasTables] = useState(false)
  const [tableWarnClosed, setTableWarnClosed] = useState(false)
  const isSheet = SHEET_EXTS.includes(getExt(path))
  const ExtIcon = isSheet ? FileSpreadsheet : FileType

  // 热更新：AI edit_document 等外部写回后 binaryContents 变化经 props 回流。
  // 与自身保存回流（lastEmittedRef 命中）区分，仅外部变更触发实例重建加载新内容。
  useEffect(() => {
    if (!base64) return
    if (base64 === base64Ref.current) return
    if (base64 === lastEmittedRef.current) {
      base64Ref.current = base64
      return
    }
    reloadingRef.current = true
    base64Ref.current = base64
    setStatus('loading')
    setReloadKey((k) => k + 1)
  }, [base64])

  useEffect(() => {
    // P1-7→半桥：实例重建（切文件/热更新重载）时重置表格警告状态与块序缓存
    setHasTables(false)
    setTableWarnClosed(false)
    blocksRef.current = []
    let cancelled = false
    let discarded = false
    let univerInstance: { dispose: () => void } | null = null
    let univerApiInstance: { disposeUnit: (unitId: string) => boolean } | null = null
    let unitInstance: { save?: () => any; getSnapshot?: () => any } | null = null
    let dirty = false
    let saveTimer: number | undefined

    // emit: 保存回流统一出口，同步记录 lastEmitted 供热更新检测排除自身
    const emit = (b64: string): void => {
      lastEmittedRef.current = b64
      base64Ref.current = b64
      onChangeRef.current(b64)
    }

    // 返回 Promise 以支持 flushRegistry 等待完整链路（打包→emit→store 更新）后再落盘；
    // force=true 用于组件卸载时的兜底 flush：此时 cancelled 已置 true，但快照已同步
    // 拷出、打包纯数据无副作用，跳过 cancelled 检查才能把最后的编辑写回 store
    const flushSave = (force = false): Promise<void> => {
      if (!dirty || !unitInstance) return Promise.resolve()
      dirty = false
      try {
        if (isSheet) {
          const snap = (unitInstance as any).save()
          return snapshotToXlsxBase64(snap)
            .then((b64) => {
              // 与 docx 分支同理：异步打包期间实例可能被废弃/卸载，丢弃过期保存
              if (!discarded && (force || !cancelled)) emit(b64)
            })
            .catch((e) => console.error('[UniverEditor] save xlsx failed:', e))
        } else {
          const snap = (unitInstance as any).getSnapshot()
          // 半桥：原文档含表格时走 JSZip 重建（段落重新序列化、表格/sectPr 原样保留），
          // 无表格时走 docx 库全量重建（样式映射更完整）
          const pack = blocksRef.current.some((b) => b.type === 'table')
            ? rebuildDocxWithTables(base64Ref.current, blocksRef.current, snap)
            : snapshotToDocxBase64(snap)
          return pack
            .then((b64) => {
              // 外部修改触发的重载已废弃本实例，丢弃过期保存，避免覆盖 AI 新内容
              if (!discarded && (force || !cancelled)) emit(b64)
            })
            .catch((e) => console.error('[UniverEditor] save docx failed:', e))
        }
      } catch (e) {
        console.error('[UniverEditor] save failed:', e)
        return Promise.resolve()
      }
    }
    const scheduleSave = (): void => {
      dirty = true
      window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(flushSave, 600)
    }

    // P0-5：注册到全局 flush 注册表——Ctrl+S/保存按钮在保存前 await flushEditor(path)，
    // 立即写回 debounce(600ms) 窗口内的未提交编辑，避免 saveBinaryFile 读到旧缓存丢编辑
    registerFlusher(path, () => flushSave())

    // 每个实例独占一层 DOM 隔离容器：reload/热更新期间新旧实例并存，
    // 若共用同一 container，旧实例延迟 dispose 时的 DOM 清理会误删
    // 新实例刚挂载的 UI（表现为工具栏在、文档区空白）。
    const host = containerRef.current
    if (!host) return
    const wrapper = document.createElement('div')
    wrapper.style.width = '100%'
    wrapper.style.height = '100%'
    host.appendChild(wrapper)

    void (async () => {
      try {
        const container = wrapper
        const [presets, presetMod, localeMod] = await Promise.all([
          import('@univerjs/presets'),
          isSheet
            ? import('@univerjs/preset-sheets-core')
            : import('@univerjs/preset-docs-core'),
          isSheet
            ? import('@univerjs/preset-sheets-core/locales/zh-CN')
            : import('@univerjs/preset-docs-core/locales/zh-CN'),
          isSheet
            ? import('@univerjs/preset-sheets-core/lib/index.css')
            : import('@univerjs/preset-docs-core/lib/index.css'),
        ] as const)
        if (cancelled) return
        // P1-6：表格增强 preset（筛选/排序/查找替换/数据验证/条件格式）。
        // 仅表格加载（docs 内核无对应能力）；加载失败降级为仅核心能力，不阻断编辑器启动
        let sheetPresets: any[] = []
        let extraLocales: any[] = []
        if (isSheet) {
          try {
            const [filterMod, sortMod, frMod, dvMod, cfMod] = await Promise.all([
              import('@univerjs/preset-sheets-filter'),
              import('@univerjs/preset-sheets-sort'),
              import('@univerjs/preset-sheets-find-replace'),
              import('@univerjs/preset-sheets-data-validation'),
              import('@univerjs/preset-sheets-conditional-formatting'),
              // 五个 preset 的样式（css import 副作用触发打包器注入，返回值不使用）
              import('@univerjs/preset-sheets-filter/lib/index.css'),
              import('@univerjs/preset-sheets-sort/lib/index.css'),
              import('@univerjs/preset-sheets-find-replace/lib/index.css'),
              import('@univerjs/preset-sheets-data-validation/lib/index.css'),
              import('@univerjs/preset-sheets-conditional-formatting/lib/index.css'),
            ] as const)
            const localeMods = await Promise.all([
              import('@univerjs/preset-sheets-filter/locales/zh-CN'),
              import('@univerjs/preset-sheets-sort/locales/zh-CN'),
              import('@univerjs/preset-sheets-find-replace/locales/zh-CN'),
              import('@univerjs/preset-sheets-data-validation/locales/zh-CN'),
              import('@univerjs/preset-sheets-conditional-formatting/locales/zh-CN'),
            ] as const)
            sheetPresets = [
              (filterMod as any).UniverSheetsFilterPreset(),
              (sortMod as any).UniverSheetsSortPreset(),
              (frMod as any).UniverSheetsFindReplacePreset(),
              (dvMod as any).UniverSheetsDataValidationPreset(),
              (cfMod as any).UniverSheetsConditionalFormattingPreset(),
            ]
            extraLocales = localeMods.map((m) => (m as any).default)
          } catch (e) {
            console.warn('[UniverEditor] 增强 preset 加载失败，降级为核心模式:', e)
          }
        }
        const { createUniver, LocaleType, defaultTheme, mergeLocales } = presets
        const zhCN = (localeMod as any).default
        const preset = isSheet
          ? (presetMod as any).UniverSheetsCorePreset({ container })
          : (presetMod as any).UniverDocsCorePreset({ container })
        const { univer, univerAPI } = createUniver({
          locale: LocaleType.ZH_CN,
          locales: { [LocaleType.ZH_CN]: mergeLocales({}, zhCN, ...extraLocales) },
          theme: defaultTheme,
          presets: [preset, ...sheetPresets],
        })
        univerInstance = univer
        univerApiInstance = univerAPI
        if (isSheet) {
          const snap = await xlsxToSnapshot(base64Ref.current || '', getFileName(path))
          // OOXML 样式解析是 async gap:期间实例可能已被 cleanup dispose
          if (cancelled) return
          unitInstance = univerAPI.createWorkbook(snap)
        } else {
          const { snapshot, hasTables: hasTbl, blocks } = await docxToSnapshot(base64Ref.current)
          // OOXML 解析是 async gap：期间实例可能已被 cleanup dispose，
          // 继续调用会抛 InjectorAlreadyDisposedError（redi 拒绝已销毁容器）
          if (cancelled) return
          setHasTables(hasTbl)
          blocksRef.current = blocks
          unitInstance = univerAPI.createUniverDoc(snapshot)
        }
        if (cancelled) return
        univerAPI.onCommandExecuted(() => scheduleSave())
        // Doc 滚轮修复：Univer Doc 引擎的 wheel 滚动有前置条件——本 doc 必须是
        // current unit（docs-ui DocRenderController 静默丢弃非激活 unit 的 wheel），
        // 且未激活时 render loop 停转。用户悬停滚动但没点进正文时两者都不成立
        // → 表现为「文件内容滚不动」。鼠标移入容器即激活本 unit，滚动无需先点击。
        if (!isSheet) {
          const unitId = (unitInstance as { getId?: () => string })?.getId?.()
          if (unitId) {
            const activateDoc = (): void => {
              void import('@univerjs/core').then(({ IUniverInstanceService }) => {
                try {
                  const injector = (univer as { __getInjector?: () => { get: (t: unknown) => { setCurrentUnitForType?: (id: string) => void } } }).__getInjector?.()
                  injector?.get?.(IUniverInstanceService)?.setCurrentUnitForType?.(unitId)
                } catch { /* 激活失败仅影响滚轮，不影响编辑 */ }
              }).catch(() => {})
            }
            wrapper.addEventListener('mouseenter', activateDoc)
          }
        }
        setStatus('ready')
      } catch (e: any) {
        console.error('[UniverEditor] init failed:', e)
        if (!cancelled) {
          setErrorMsg(e?.message ?? String(e))
          setStatus('error')
        }
      }
    })()

    return () => {
      // 外部修改触发的重载：丢弃未 flush 的旧编辑（直接加载新内容），避免旧内容覆盖 AI 写回
      const reloading = reloadingRef.current
      reloadingRef.current = false
      discarded = reloading
      cancelled = true
      window.clearTimeout(saveTimer)
      // P0-5：注销 flush 注册表（实例即将销毁，闭包不应再被保存入口调用）
      unregisterFlusher(path)
      if (!reloading) {
        try {
          // force=true：cancelled 已置 true，但快照已同步拷出、打包纯数据无副作用，
          // 跳过 cancelled 检查才能把切 tab 前最后的编辑写回 store（原实现此处为死代码）
          void flushSave(true)
        } catch {}
      }
      // dispose 会同步 unmount Univer 内部的 React root，而本 cleanup 正处于
      // React commit 阶段——同步执行会触发 "unmount a root while React is
      // already rendering" 竞态，留下半销毁的旧 UI（含 Confirm 对话框等），
      // 后续点击其按钮会打到已销毁的模型上（json1 "Cannot insert into missing
      // item"）。推迟到渲染周期结束后销毁；reload 期间新旧实例 DOM 子树独立、
      // 互不影响，且 loading 遮罩已挡住过渡帧。
      const u = unitInstance as any
      const api = univerApiInstance
      const univ = univerInstance
      unitInstance = null
      univerInstance = null
      univerApiInstance = null
      window.setTimeout(() => {
        // 先摘除本实例的隔离层（含全部 Univer UI），再 dispose 引擎。
        // 旧实例的清理动作被物理限制在自己的 wrapper 内，永不触碰新实例。
        try {
          wrapper.remove()
        } catch {}
        try {
          if (u?.getId && api?.disposeUnit) {
            api.disposeUnit(u.getId())
          }
        } catch {}
        try {
          univ?.dispose()
        } catch {}
      }, 0)
    }
  }, [path, isSheet, reloadKey])

  return (
    <div className="flex flex-col flex-1 min-h-0 relative bg-white">
      {status === 'loading' && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-zy-bg-soft">
          <ExtIcon className="w-10 h-10 text-zy-accent/60" />
          <div className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 text-zy-accent animate-spin" />
            <p className="text-xs text-zy-text-dim">正在加载 Univer 编辑引擎…</p>
          </div>
        </div>
      )}
      {status === 'error' && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-zy-bg-soft text-center px-8">
          <AlertTriangle className="w-8 h-8 text-zy-danger" />
          <p className="text-sm text-zy-text-soft font-medium">Univer 引擎加载失败</p>
          <p className="text-xs text-zy-text-dim max-w-md break-all">{errorMsg}</p>
          <p className="text-xs text-zy-text-dim">可尝试重新打开该文件</p>
        </div>
      )}
      {status === 'ready' && !isSheet && hasTables && !tableWarnClosed && (
        <div className="flex items-start gap-2 px-3 py-2 bg-amber-500/10 border-b border-amber-400/20 text-amber-600">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <p className="flex-1 text-xs leading-relaxed">
            原文档包含表格：编辑器中以<span className="font-medium">〔表格 N 行 × M 列 · 只读保留〕</span>占位段标记位置，
            表格内容<span className="font-medium">保存时原样保留</span>（占位段删除亦不会丢失），可正常编辑其余文本段落。
          </p>
          <button
            type="button"
            className="p-0.5 rounded hover:bg-amber-500/20 transition-colors"
            aria-label="关闭警告"
            onClick={() => setTableWarnClosed(true)}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 w-full"
        style={{ visibility: status === 'ready' ? 'visible' : 'hidden' }}
      />
    </div>
  )
}
