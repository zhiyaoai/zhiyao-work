import { useEffect, useState, useRef, useCallback, type CSSProperties } from 'react'
import JSZip from 'jszip'
import { Presentation, AlertTriangle, ChevronLeft, ChevronRight } from 'lucide-react'
import { registerFlusher, unregisterFlusher } from '@/lib/flushRegistry'

interface PptEditorProps {
  path: string
  base64: string
  onChange: (base64: string) => void
}

type TextKind = 'title' | 'body' | 'table' | 'other'

interface TextItem {
  text: string
  kind: TextKind
  shapeName: string
}

interface SlideData {
  number: number
  fileName: string
  rawXml: string
  items: TextItem[]
}

const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'

const KIND_LABEL: Record<TextKind, string> = {
  title: '标题',
  body: '正文',
  table: '表格',
  other: '文本',
}

function classifyText(tEl: Element): { kind: TextKind; shapeName: string } {
  let el: Element | null = tEl.parentElement
  let phType = ''
  let shapeName = ''
  let inTable = false
  while (el) {
    const ln = el.localName
    if (ln === 'graphicFrame') inTable = true
    if (ln === 'sp' && !shapeName) {
      const cNvPrs = el.getElementsByTagNameNS(P_NS, 'cNvPr')
      if (cNvPrs.length) shapeName = cNvPrs[0].getAttribute('name') ?? ''
      const phs = el.getElementsByTagNameNS(P_NS, 'ph')
      if (phs.length) phType = phs[0].getAttribute('type') ?? ''
    }
    el = el.parentElement
  }
  let kind: TextKind = 'other'
  if (inTable) kind = 'table'
  else if (phType === 'title' || phType === 'ctrTitle') kind = 'title'
  else if (phType === 'body' || phType === 'subTitle' || phType === '') kind = 'body'
  return { kind, shapeName }
}

function extractItems(xml: string): TextItem[] {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xml, 'application/xml')
  const tElements = doc.getElementsByTagNameNS(A_NS, 't')
  const items: TextItem[] = []
  for (let i = 0; i < tElements.length; i++) {
    const t = tElements[i]
    const { kind, shapeName } = classifyText(t)
    items.push({ text: t.textContent ?? '', kind, shapeName })
  }
  return items
}

function updateXmlTexts(xml: string, newTexts: string[]): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xml, 'application/xml')
  // getElementsByTagNameNS 返回 live NodeList：下方插入 <a:br/>/<a:r> 会改变索引，
  // 先拷贝静态快照保证 newTexts[i] 与原 <a:t> 的一一对应不被插入元素打乱
  const tElements = Array.from(doc.getElementsByTagNameNS(A_NS, 't'))
  for (let i = 0; i < tElements.length && i < newTexts.length; i++) {
    const tEl = tElements[i]
    const text = newTexts[i]
    if (!text.includes('\n')) {
      tEl.textContent = text
      continue
    }
    // P1-8：换行写回 <a:br/>——PowerPoint 不渲染 <a:t> 文本节点内的裸换行符，
    // 需拆成多个 run 以 <a:br/> 分隔；新 run 拷贝原 <a:rPr> 保留字符样式
    const run = tEl.parentElement
    const parent = run?.parentElement ?? null
    if (!run || !parent || run.localName !== 'r') {
      // 非常规结构（如 <a:fld> 域文本）：退化为空格，避免生成非法结构
      tEl.textContent = text.replace(/\n/g, ' ')
      continue
    }
    const lines = text.split('\n')
    tEl.textContent = lines[0]
    let anchor: Node = run
    for (let k = 1; k < lines.length; k++) {
      const br = doc.createElementNS(A_NS, 'br')
      parent.insertBefore(br, anchor.nextSibling)
      anchor = br
      const newRun = doc.createElementNS(A_NS, 'r')
      const rPr = run.getElementsByTagNameNS(A_NS, 'rPr')[0]
      if (rPr) newRun.appendChild(rPr.cloneNode(true))
      const newT = doc.createElementNS(A_NS, 't')
      newT.textContent = lines[k]
      newRun.appendChild(newT)
      parent.insertBefore(newRun, anchor.nextSibling)
      anchor = newRun
    }
  }
  return new XMLSerializer().serializeToString(doc)
}

function getTitleText(items: TextItem[], texts: string[]): string {
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind === 'title' && texts[i]?.trim()) return texts[i]
  }
  return ''
}

function getBodyTexts(items: TextItem[], texts: string[], limit: number): string[] {
  const out: string[] = []
  for (let i = 0; i < items.length && out.length < limit; i++) {
    if (items[i].kind !== 'title' && texts[i]?.trim()) out.push(texts[i])
  }
  return out
}

/* ------------------- ④ 真实布局缩略图（形状几何 + 图片） -------------------
 * 解析 slide XML 的形状坐标（EMU，与 presentation.xml 的 sldSz 同单位），
 * 等比缩放到缩略图尺寸绝对定位渲染；文本用编辑值实时替换（itemIdx 对齐
 * extractItems 的文档序 <a:t>），图片经 rels → media base64 内联显示。
 * 无外部渲染依赖，浏览器无法显示的格式（emf/wmf）降级为占位框。
 */

// rels 文件的 Relationship 命名空间；R 属性前缀（r:embed）命名空间
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const R_ATTR_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

// 默认 16:9 幻灯片尺寸（EMU），presentation.xml 解析失败时兜底
const DEFAULT_SLD_W = 12192000
const DEFAULT_SLD_H = 6858000

const EMU_PER_PT = 12700 // OOXML 角标单位换算：1pt = 12700 EMU

interface LayoutPara {
  tIdxs: number[] // 本段落各 run 的 <a:t> 全局索引（对应 texts[]）
  align: 'l' | 'ctr' | 'r' | 'just'
}

interface SlideShape {
  x: number
  y: number
  cx: number
  cy: number
  kind: 'text' | 'image' | 'table'
  isTitle: boolean
  paras: LayoutPara[]
  anchor: 't' | 'ctr' | 'b'
  fontSizePt: number | null // a:rPr sz（半点）
  mediaPath?: string // 图片形状：zip 内 media 路径
}

interface SlideLayout {
  shapes: SlideShape[]
  hasGeometry: boolean // 任一形状带有效几何（否则渲染降级为文本模拟）
}

/** rels Target（相对 slide 目录）→ zip 内绝对路径（如 ../media/a.png → ppt/media/a.png） */
function resolveZipPath(baseDir: string, target: string): string {
  const stack = baseDir.split('/')
  for (const seg of target.split('/')) {
    if (seg === '..') stack.pop()
    else if (seg && seg !== '.') stack.push(seg)
  }
  return stack.join('/')
}

const ALGN_MAP: Record<string, LayoutPara['align']> = { l: 'l', ctr: 'ctr', r: 'r', just: 'just' }

/** 解析一张幻灯片的形状布局。tIdxs 与 extractItems 的 <a:t> 文档序严格对齐。 */
export function parseSlideLayout(xml: string): SlideLayout {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xml, 'application/xml')
  // 全局 <a:t> 编号：与 extractItems 的遍历方式完全一致，保证 tIdx ↔ texts[] 对齐
  const allT = Array.from(doc.getElementsByTagNameNS(A_NS, 't'))
  const tIndex = new Map<Element, number>()
  allT.forEach((t, i) => tIndex.set(t, i))

  const out: Element[] = []
  const walk = (node: Element): void => {
    for (let i = 0; i < node.children.length; i++) {
      const c = node.children[i]
      const ln = c.localName
      if (ln === 'sp' || ln === 'pic' || ln === 'graphicFrame') out.push(c)
      else if (ln === 'grpSp') walk(c) // 组内形状用组内坐标近似（忽略嵌套变换）
    }
  }
  // 形状树根是 p:cSld 下的 p:spTree（spTree 内才是 nvGrpSpPr/grpSpPr/形状们）
  const spTree = doc.getElementsByTagNameNS(P_NS, 'spTree')[0]
  if (spTree) walk(spTree)

  const shapes: SlideShape[] = []
  let hasGeometry = false
  for (const el of out) {
    // off/ext 恒在 a: 命名空间（sp 的 a:xfrm 与 graphicFrame 的 p:xfrm 内均如此）
    const off = el.getElementsByTagNameNS(A_NS, 'off')[0]
    const ext = el.getElementsByTagNameNS(A_NS, 'ext')[0]
    const x = Number(off?.getAttribute('x') ?? NaN)
    const y = Number(off?.getAttribute('y') ?? NaN)
    const cx = Number(ext?.getAttribute('cx') ?? NaN)
    const cy = Number(ext?.getAttribute('cy') ?? NaN)
    const hasBox = [x, y, cx, cy].every((v) => Number.isFinite(v) && v >= 0)
    if (hasBox) hasGeometry = true

    const ln = el.localName
    if (ln === 'pic') {
      const blip = el.getElementsByTagNameNS(A_NS, 'blip')[0]
      const rid = blip?.getAttributeNS(R_ATTR_NS, 'embed') ?? ''
      shapes.push({
        x, y, cx, cy,
        kind: 'image',
        isTitle: false,
        paras: [],
        anchor: 't',
        fontSizePt: null,
        mediaPath: rid ? `@rid:${rid}` : undefined,
      })
      continue
    }

    // 文本/表格形状：ph type 判定标题，段落切分 + run 索引收集
    const ph = el.getElementsByTagNameNS(P_NS, 'ph')[0]
    const phType = ph?.getAttribute('type') ?? ''
    const isTitle = phType === 'title' || phType === 'ctrTitle'
    const paras: LayoutPara[] = []
    const pEls = el.getElementsByTagNameNS(A_NS, 'p')
    for (const p of Array.from(pEls)) {
      const tIdxs: number[] = []
      for (const t of Array.from(p.getElementsByTagNameNS(A_NS, 't'))) {
        const gi = tIndex.get(t)
        if (gi != null) tIdxs.push(gi)
      }
      const algn = p.getElementsByTagNameNS(A_NS, 'pPr')[0]?.getAttribute('algn') ?? ''
      if (tIdxs.length) paras.push({ tIdxs, align: ALGN_MAP[algn] ?? 'l' })
    }
    const bodyPr = el.getElementsByTagNameNS(A_NS, 'bodyPr')[0]
    const anchorAttr = bodyPr?.getAttribute('anchor') ?? ''
    const anchor = anchorAttr === 'ctr' || anchorAttr === 'b' ? anchorAttr : 't'
    const szVal = Number(el.getElementsByTagNameNS(A_NS, 'rPr')[0]?.getAttribute('sz') ?? NaN)
    shapes.push({
      x, y, cx, cy,
      kind: ln === 'graphicFrame' ? 'table' : 'text',
      isTitle,
      paras,
      anchor,
      fontSizePt: Number.isFinite(szVal) ? szVal / 100 : null,
    })
  }
  return { shapes, hasGeometry }
}

/** rels XML → { rId → zip 绝对路径 }（仅图片类型关系） */
export function parseImageRels(relsXml: string): Record<string, string> {
  const parser = new DOMParser()
  const doc = parser.parseFromString(relsXml, 'application/xml')
  const rels = doc.getElementsByTagNameNS(PKG_REL_NS, 'Relationship')
  const map: Record<string, string> = {}
  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i]
    const type = rel.getAttribute('Type') ?? ''
    if (!type.endsWith('/image')) continue
    const id = rel.getAttribute('Id') ?? ''
    const target = rel.getAttribute('Target') ?? ''
    if (id && target) map[id] = resolveZipPath('ppt/slides', target)
  }
  return map
}

const IMG_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
}

// 浏览器 <img> 无法渲染的格式（EMF/WMF/TIFF 矢量图）
const UNSUPPORTED_IMG = new Set(['emf', 'wmf', 'tiff', 'tif'])

interface ThumbViewProps {
  layout: SlideLayout | undefined
  texts: string[]
  mediaUrls: Record<string, string>
  slideW: number
  slideH: number
  /** 缩略图渲染宽度 px；预览卡可传更大值 */
  width: number
}

/** 真实布局缩略图：形状按 EMU 坐标等比缩放绝对定位；无几何时返回 null 走文本模拟降级 */
function SlideThumbView({ layout, texts, mediaUrls, slideW, slideH, width }: ThumbViewProps) {
  if (!layout || !layout.hasGeometry || slideW <= 0 || slideH <= 0) return null
  const scale = width / slideW
  const boxStyle = (s: SlideShape): CSSProperties => ({
    position: 'absolute',
    left: `${s.x * scale}px`,
    top: `${s.y * scale}px`,
    width: `${Math.max(1, s.cx * scale)}px`,
    height: `${Math.max(1, s.cy * scale)}px`,
  })
  return (
    <div
      className="relative bg-white overflow-hidden"
      style={{ width: '100%', aspectRatio: `${slideW} / ${slideH}` }}
    >
      {layout.shapes.map((s, si) => {
        if (s.kind === 'image') {
          const path = s.mediaPath?.startsWith('@rid:') ? undefined : s.mediaPath
          const url = path ? mediaUrls[path] : undefined
          const unsupported =
            path && UNSUPPORTED_IMG.has(path.split('.').pop()?.toLowerCase() ?? '')
          return (
            <div
              key={si}
              style={boxStyle(s)}
              className="overflow-hidden flex items-center justify-center"
            >
              {url ? (
                <img src={url} alt="" className="w-full h-full" style={{ objectFit: 'fill' }} draggable={false} />
              ) : (
                <div
                  className={`w-full h-full ${unsupported ? 'bg-gray-100' : 'bg-gray-200/70'} flex items-center justify-center`}
                >
                  <span className="text-[6px] text-gray-400">{unsupported ? '图片' : 'Loading'}</span>
                </div>
              )}
            </div>
          )
        }
        if (s.kind === 'table') {
          return (
            <div
              key={si}
              style={boxStyle(s)}
              className="border border-gray-300 bg-white flex flex-col overflow-hidden"
            >
              <div className="flex-1 border-b border-gray-200" />
              <div className="flex-1 border-b border-gray-200" />
              <div className="flex-1" />
            </div>
          )
        }
        // 文本形状：段落数估行高；字号优先用 rPr sz，缺省按框高/段数反推
        const lineCount = Math.max(1, s.paras.length)
        const boxHpx = s.cy * scale
        const fallbackPt = (boxHpx / lineCount) * 0.62
        const fontPx = Math.max(
          4,
          Math.min(width * 0.5, (s.fontSizePt ? (s.fontSizePt * EMU_PER_PT) * scale : fallbackPt))
        )
        const paraText = (p: LayoutPara): string =>
          p.tIdxs.map((i) => texts[i] ?? '').join('')
        const alignCls =
          s.paras[0]?.align === 'ctr'
            ? 'text-center'
            : s.paras[0]?.align === 'r'
            ? 'text-right'
            : 'text-left'
        const anchorCls =
          s.anchor === 'ctr' ? 'justify-center' : s.anchor === 'b' ? 'justify-end' : 'justify-start'
        return (
          <div
            key={si}
            style={{ ...boxStyle(s), fontSize: `${fontPx}px`, lineHeight: 1.15 }}
            className={`overflow-hidden flex flex-col ${anchorCls} ${alignCls} ${
              s.isTitle ? 'font-bold text-gray-900' : 'text-gray-700'
            }`}
          >
            {s.paras.map((p, pi) => (
              <div key={pi} className="truncate w-full">
                {paraText(p) || '\u00A0'}
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}

export function PptEditor({ path, base64, onChange }: PptEditorProps) {
  const [slides, setSlides] = useState<SlideData[]>([])
  const [activeSlide, setActiveSlide] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [editValues, setEditValues] = useState<string[]>([])
  // ④ 真实布局缩略图：形状几何 / 图片 dataURL / 幻灯片画布尺寸（EMU）
  const [layouts, setLayouts] = useState<(SlideLayout | undefined)[]>([])
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({})
  const [slideSize, setSlideSize] = useState({ w: DEFAULT_SLD_W, h: DEFAULT_SLD_H })
  const initializedRef = useRef(false)
  const zipRef = useRef<JSZip | null>(null)
  const editValuesRef = useRef<Record<number, string[]>>({})
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    if (initializedRef.current || !base64) return
    void (async () => {
      try {
        const zip = await JSZip.loadAsync(base64, { base64: true })
        zipRef.current = zip

        const slideFiles: { name: string; number: number }[] = []
        zip.forEach((relativePath, file) => {
          const match = relativePath.match(/^ppt\/slides\/slide(\d+)\.xml$/)
          if (match && !file.dir) {
            slideFiles.push({ name: relativePath, number: parseInt(match[1], 10) })
          }
        })
        slideFiles.sort((a, b) => a.number - b.number)

        // ④ 幻灯片画布尺寸（EMU）：presentation.xml 的 p:sldSz，缺失时用 16:9 兜底
        try {
          const presXml = await zip.file('ppt/presentation.xml')?.async('string')
          if (presXml) {
            const pdoc = new DOMParser().parseFromString(presXml, 'application/xml')
            const sldSz = pdoc.getElementsByTagNameNS(P_NS, 'sldSz')[0]
            const pw = Number(sldSz?.getAttribute('cx') ?? NaN)
            const ph = Number(sldSz?.getAttribute('cy') ?? NaN)
            if (Number.isFinite(pw) && pw > 0 && Number.isFinite(ph) && ph > 0) {
              setSlideSize({ w: pw, h: ph })
            }
          }
        } catch {}

        const slideDataList: SlideData[] = []
        const layoutList: (SlideLayout | undefined)[] = []
        const urlMap: Record<string, string> = {}
        for (const sf of slideFiles) {
          const xml = await zip.file(sf.name)!.async('string')
          const items = extractItems(xml)
          slideDataList.push({
            number: sf.number,
            fileName: sf.name,
            rawXml: xml,
            items,
          })
          // ④ 形状布局解析 + rels 图片 rId → zip 路径 → base64 dataURL（跨 slide 去重）
          const layout = parseSlideLayout(xml)
          const relsName = sf.name.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels'
          const relsXml = (await zip.file(relsName)?.async('string')) ?? ''
          const imgMap = relsXml ? parseImageRels(relsXml) : {}
          for (const sh of layout.shapes) {
            if (sh.kind === 'image' && sh.mediaPath?.startsWith('@rid:')) {
              sh.mediaPath = imgMap[sh.mediaPath.slice(5)]
            }
          }
          layoutList.push(layout)
          for (const mediaPath of Object.values(imgMap)) {
            if (!mediaPath || urlMap[mediaPath]) continue
            const ext = mediaPath.split('.').pop()?.toLowerCase() ?? ''
            const mime = IMG_MIME[ext]
            if (!mime || UNSUPPORTED_IMG.has(ext)) continue
            const f = zip.file(mediaPath)
            if (!f) continue
            try {
              urlMap[mediaPath] = `data:${mime};base64,${await f.async('base64')}`
            } catch {}
          }
        }

        if (slideDataList.length === 0) {
          setError(true)
          return
        }

        setSlides(slideDataList)
        setLayouts(layoutList)
        setMediaUrls(urlMap)
        setEditValues(slideDataList[0].items.map((i) => i.text))
        initializedRef.current = true
      } catch (e) {
        console.error('[PptEditor] 解析失败:', e)
        setError(true)
      } finally {
        setLoading(false)
      }
    })()
  }, [base64])

  const selectSlide = (idx: number) => {
    // 切换前 flush 当前未提交的编辑，避免切换/保存时 base64 滞后
    if (idx !== activeSlide && debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = undefined
      void doFlush()
    }
    setActiveSlide(idx)
    const slide = slides[idx]
    if (slide) {
      setEditValues(editValuesRef.current[slide.number] ?? slide.items.map((i) => i.text))
    }
  }

  const doFlush = useCallback(async () => {
    if (!zipRef.current || slides.length === 0) return
    try {
      const zip = zipRef.current
      for (const slide of slides) {
        const newTexts = editValuesRef.current[slide.number] ?? slide.items.map((i) => i.text)
        const updatedXml = updateXmlTexts(slide.rawXml, newTexts)
        zip.file(slide.fileName, updatedXml)
      }
      const b64 = await zip.generateAsync({ type: 'base64' })
      onChange(b64)
    } catch (e) {
      console.error('[PptEditor] 生成 PPTX 失败:', e)
    }
  }, [slides, onChange])

  const handleTextChange = (index: number, value: string) => {
    const slide = slides[activeSlide]
    if (!slide) return

    const newValues = [...editValues]
    newValues[index] = value
    setEditValues(newValues)
    editValuesRef.current[slide.number] = newValues

    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      // 回调已执行，置空让「是否有 pending 编辑」的判断保持准确（stale id 会误触发重复打包）
      debounceRef.current = undefined
      void doFlush()
    }, 800)
  }

  // P0-5：注册到全局 flush 注册表——Ctrl+S/保存按钮在保存前 await flushEditor(path)，
  // 立即写回 debounce(800ms) 窗口内的未提交编辑，避免 saveBinaryFile 读到旧缓存丢编辑
  useEffect(() => {
    registerFlusher(path, async () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
        debounceRef.current = undefined
        await doFlush()
      }
    })
    return () => unregisterFlusher(path)
  }, [path, doFlush])

  useEffect(() => {
    return () => {
      // 卸载前尽力 flush 未提交编辑（debounce pending 时）
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
        debounceRef.current = undefined
        void doFlush()
      }
    }
  }, [doFlush])

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 text-zy-text-dim">
        <AlertTriangle className="w-8 h-8 text-zy-danger" />
        <p className="text-sm">无法解析 PPT 文件</p>
        <p className="text-xs">{path}</p>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 text-zy-text-dim">
        <Presentation className="w-8 h-8 text-zy-accent/60 animate-pulse" />
        <p className="text-sm">加载中...</p>
      </div>
    )
  }

  const activeData = slides[activeSlide]
  const previewTitle = activeData ? getTitleText(activeData.items, editValues) : ''
  const previewBodies = activeData ? getBodyTexts(activeData.items, editValues, 6) : []

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-zy-bg-soft">
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-zy-border-soft shrink-0">
        <Presentation className="w-4 h-4 text-zy-accent" />
        <span className="text-xs text-zy-text-soft">{slides.length} 张幻灯片</span>
        <div className="flex-1" />
        <button
          onClick={() => selectSlide(Math.max(0, activeSlide - 1))}
          disabled={activeSlide === 0}
          className="btn-ghost h-6 w-6 p-0 disabled:opacity-30"
          title="上一张"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
        <span className="text-xs text-zy-text-dim tabular-nums">
          {activeSlide + 1} / {slides.length}
        </span>
        <button
          onClick={() => selectSlide(Math.min(slides.length - 1, activeSlide + 1))}
          disabled={activeSlide >= slides.length - 1}
          className="btn-ghost h-6 w-6 p-0 disabled:opacity-30"
          title="下一张"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex flex-1 min-h-0">
        {/* 缩略图侧栏：按标题/正文语义排版 */}
        <div className="w-44 shrink-0 border-r border-zy-border-soft overflow-y-auto p-2 space-y-2">
          {slides.map((slide, idx) => {
            const texts = editValuesRef.current[slide.number] ?? slide.items.map((i) => i.text)
            const isActive = idx === activeSlide
            const titleText = getTitleText(slide.items, texts)
            const bodyTexts = getBodyTexts(slide.items, texts, 4)
            const hasText = texts.some((t) => t.trim())
            const previewTitleAttr = titleText || (hasText ? texts.join(' ').slice(0, 30) : '（空白）')
            return (
              <button
                key={slide.number}
                onClick={() => selectSlide(idx)}
                className={`w-full text-left rounded-md transition-all overflow-hidden ${
                  isActive
                    ? 'ring-2 ring-zy-accent bg-zy-bg'
                    : 'ring-1 ring-zy-border-soft hover:ring-zy-border hover:bg-zy-bg'
                }`}
                title={previewTitleAttr}
              >
                <div className="relative aspect-video bg-white overflow-hidden">
                  <span className="absolute top-0.5 left-1 text-[8px] text-gray-400 tabular-nums z-10">
                    {idx + 1}
                  </span>
                  {/* ④ 真实布局缩略图：无几何信息时降级为下方文本模拟 */}
                  <SlideThumbView
                    layout={layouts[idx]}
                    texts={texts}
                    mediaUrls={mediaUrls}
                    slideW={slideSize.w}
                    slideH={slideSize.h}
                    width={160}
                  />
                  {layouts[idx]?.hasGeometry ? null : hasText ? (
                    <div className="absolute inset-0 pt-3 px-1.5 pb-1 flex flex-col gap-0.5 overflow-hidden">
                      {titleText ? (
                        <div className="truncate text-gray-900 text-[10px] font-bold leading-tight">
                          {titleText}
                        </div>
                      ) : null}
                      {bodyTexts.map((t, i) => (
                        <div
                          key={i}
                          className="truncate text-gray-600 text-[7px] leading-tight"
                        >
                          {t || '\u00A0'}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center text-[7px] text-gray-300">
                      空白幻灯片
                    </div>
                  )}
                </div>
              </button>
            )
          })}
        </div>

        {/* 编辑区 */}
        <div className="flex-1 min-h-0 overflow-auto bg-zy-bg p-4">
          <div className="max-w-2xl mx-auto">
            {/* 预览卡：优先真实布局渲染（形状定位+图片+编辑文本），无几何时降级为标题/正文摘要 */}
            <div className="bg-white rounded-lg shadow-lg aspect-video mb-4 overflow-hidden">
              {layouts[activeSlide]?.hasGeometry ? (
                <div className="w-full h-full p-2">
                  <SlideThumbView
                    layout={layouts[activeSlide]}
                    texts={editValues}
                    mediaUrls={mediaUrls}
                    slideW={slideSize.w}
                    slideH={slideSize.h}
                    width={600}
                  />
                </div>
              ) : (
                <div className="w-full h-full p-8 flex flex-col justify-start gap-2 overflow-hidden">
                  {editValues.length > 0 ? (
                    <>
                      {previewTitle ? (
                        <div className="truncate text-xl font-bold text-gray-900">
                          {previewTitle}
                        </div>
                      ) : null}
                      {previewBodies.map((t, i) => (
                        <div key={i} className="truncate text-sm text-gray-700">
                          {t}
                        </div>
                      ))}
                      {!previewTitle && previewBodies.length === 0 ? (
                        <div className="text-gray-400 text-sm text-center py-8">
                          此幻灯片无可编辑文本
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="text-gray-400 text-sm text-center py-8">
                      此幻灯片无可编辑文本
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 文本项编辑列表（按语义标签分组标注） */}
            <div className="space-y-2">
              <div className="text-xs text-zy-text-dim mb-1">编辑文本内容（修改后自动保存）</div>
              {editValues.length > 0 && activeData ? (
                activeData.items.map((item, idx) => {
                  const text = editValues[idx] ?? ''
                  const labelColor =
                    item.kind === 'title'
                      ? 'text-zy-accent font-medium'
                      : item.kind === 'table'
                      ? 'text-amber-600'
                      : 'text-zy-text-dim'
                  return (
                    <div key={idx} className="flex items-start gap-2">
                      <span
                        className={`shrink-0 mt-1.5 w-12 text-[10px] tabular-nums text-right ${labelColor}`}
                        title={item.shapeName || KIND_LABEL[item.kind]}
                      >
                        {KIND_LABEL[item.kind]}
                      </span>
                      <textarea
                        value={text}
                        onChange={(e) => handleTextChange(idx, e.target.value)}
                        rows={Math.max(1, Math.min(4, (text.match(/\n/g)?.length ?? 0) + 1))}
                        className="flex-1 px-2 py-1.5 text-xs bg-zy-bg-soft border border-zy-border-soft rounded-md resize-none focus:outline-none focus:border-zy-accent text-zy-text-soft"
                        placeholder="输入文本..."
                      />
                    </div>
                  )
                })
              ) : (
                <p className="text-xs text-zy-text-dim">此幻灯片无可编辑文本（可能仅含图片或图形）。</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
