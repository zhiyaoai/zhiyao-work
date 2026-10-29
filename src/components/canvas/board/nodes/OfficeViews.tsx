import { useEffect, useState } from 'react'
import { Presentation, Network, FileText } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { parseXmindBase64, type MindNode } from '@/lib/xmind'

/**
 * 办公二进制制品渲染器（PRD §5.2 / C2）
 * - PptView：pptx → JSZip 提取每页文本 → 16:9 缩略图列表（当前页 brand 描边 + 页码）
 * - MindView：xmind → parseXmindBase64 → 中心主题胶囊 + 右侧分支行（demo 形态）
 * - DocxView：docx → JSZip 提取段落文本 → 标题行加粗 + 正文行（PRD doc 形态）
 * 全部只读渲染（生成完成后挂载）；生成中进行态由 NodeFrame 外层拦截。
 */

/** 提取正则命中的全部捕获文本 */
function matchAll(text: string, re: RegExp): string[] {
  const out: string[] = []
  let m: RegExpExecArray | null
  const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  while ((m = r.exec(text)) !== null) out.push(m[1])
  return out
}

/* ───────────────────────── PPT ───────────────────────── */

/** 从 pptx slide XML 提取文本序列（<a:t> 节点） */
function extractSlideTexts(xml: string): string[] {
  return matchAll(xml, /<a:t>([^<]*)<\/a:t>/g)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function PptView({ path }: { path: string }) {
  const project = useAppStore((s) => s.project)
  const [pages, setPages] = useState<string[][] | null>(null)
  const [failed, setFailed] = useState(false)
  const [cur, setCur] = useState(0)

  useEffect(() => {
    if (!project) return
    let alive = true
    setPages(null)
    setFailed(false)
    setCur(0)
    ;(async () => {
      const JSZip = (await import('jszip')).default
      const { base64 } = await project.readFileBase64(path)
      const zip = await JSZip.loadAsync(base64, { base64: true })
      // 幻灯片文件名按页码排序
      const slideFiles = Object.keys(zip.files)
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => {
          const na = Number(a.match(/slide(\d+)/)?.[1] ?? 0)
          const nb = Number(b.match(/slide(\d+)/)?.[1] ?? 0)
          return na - nb
        })
      const result: string[][] = []
      for (const name of slideFiles) {
        const xml = await zip.files[name].async('string')
        result.push(extractSlideTexts(xml))
      }
      if (alive) setPages(result)
    })().catch(() => {
      if (alive) setFailed(true)
    })
    return () => {
      alive = false
    }
  }, [path, project])

  if (failed) {
    return <ParseFail icon={Presentation} label="演示文稿解析失败" />
  }
  if (!pages) {
    return <Loading label="正在读取演示文稿…" />
  }

  return (
    <div className="flex h-full flex-col overflow-hidden" aria-label="演示文稿缩略图">
      {/* 16:9 缩略图列表（当前页 brand 描边） */}
      <div className="nowheel flex min-h-0 flex-1 gap-1.5 overflow-x-auto pb-1">
        {pages.map((texts, i) => {
          const title = texts[0] ?? `第 ${i + 1} 页`
          const subs = texts.slice(1, 4)
          return (
            <button
              key={i}
              onClick={() => setCur(i)}
              className={`flex aspect-video w-[132px] shrink-0 flex-col gap-1 rounded-md border p-1.5 text-left transition-colors ${
                i === cur
                  ? 'border-zy-accent'
                  : 'border-zy-border-soft hover:border-zy-accent/50'
              }`}
              title={texts.join(' · ')}
            >
              <span className="truncate text-[10px] font-medium text-zy-text">{title}</span>
              <span className="flex-1 space-y-0.5 overflow-hidden">
                {subs.map((s, j) => (
                  <span key={j} className="block truncate text-[10px] leading-tight text-zy-text-dim">
                    {s}
                  </span>
                ))}
              </span>
            </button>
          )
        })}
      </div>
      <div className="shrink-0 pt-0.5 text-center text-[10px] text-zy-text-dim">
        {pages.length} 页 · {cur + 1}/{pages.length}
      </div>
    </div>
  )
}

/* ───────────────────────── 思维导图 ───────────────────────── */

/** 中心胶囊下最多展示的分支数 */
const MIND_MAX_BRANCHES = 5

export function MindView({ path }: { path: string }) {
  const project = useAppStore((s) => s.project)
  const [root, setRoot] = useState<MindNode | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!project) return
    let alive = true
    setRoot(null)
    setFailed(false)
    ;(async () => {
      const { base64 } = await project.readFileBase64(path)
      const { root: tree } = await parseXmindBase64(base64)
      if (alive) setRoot(tree)
    })().catch(() => {
      if (alive) setFailed(true)
    })
    return () => {
      alive = false
    }
  }, [path, project])

  if (failed) return <ParseFail icon={Network} label="导图解析失败" />
  if (!root) return <Loading label="正在读取导图…" />

  const branches = (root.children ?? []).slice(0, MIND_MAX_BRANCHES)
  const hidden = (root.children?.length ?? 0) - branches.length

  return (
    <div className="flex h-full flex-col gap-1 overflow-hidden text-left" aria-label="思维导图">
      {/* 中心主题胶囊（brand 填充） */}
      <div className="flex shrink-0 justify-center">
        <span className="max-w-[85%] truncate rounded-pill bg-zy-accent px-2.5 py-0.5 text-[11px] font-medium text-white">
          {root.text}
        </span>
      </div>
      {/* 分支行：连线 + 分支名 + 子叶说明 */}
      <div className="nowheel min-h-0 flex-1 space-y-1 overflow-y-auto pt-1">
        {branches.map((b, i) => (
          <div key={i} className="flex items-start gap-1.5">
            <span className="mt-[7px] h-px w-2.5 shrink-0 bg-zy-border" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[11px] font-medium text-zy-text">{b.text}</div>
              {b.children?.length ? (
                <div className="truncate text-[10px] leading-tight text-zy-text-dim">
                  {b.children
                    .slice(0, 4)
                    .map((c) => c.text)
                    .join(' · ')}
                  {b.children.length > 4 ? ' …' : ''}
                </div>
              ) : null}
            </div>
          </div>
        ))}
        {hidden > 0 && (
          <div className="pl-4 text-[10px] text-zy-text-dim">… 其余 {hidden} 个分支</div>
        )}
      </div>
    </div>
  )
}

/* ───────────────────────── Word（docx） ───────────────────────── */

/** docx 段落：文本 + 是否标题样式 */
interface DocxPara {
  text: string
  head: boolean
}

/** 解析 document.xml → 段落序列（Heading 样式识别为标题行） */
function parseDocxParagraphs(xml: string): DocxPara[] {
  const paras: DocxPara[] = []
  const blocks = xml.split(/<\/w:p>/)
  for (const block of blocks) {
    const texts = matchAll(block, /<w:t[^>]*>([^<]*)<\/w:t>/g)
    const text = texts.join('').trim()
    if (!text) continue
    const style = block.match(/<w:pStyle w:val="([^"]+)"/)?.[1] ?? ''
    const head = /^heading\d+$/i.test(style) || /^Heading/.test(style)
    paras.push({ text, head })
  }
  return paras
}

const DOCX_MAX_LINES = 14

export function DocxView({ path }: { path: string }) {
  const project = useAppStore((s) => s.project)
  const [paras, setParas] = useState<DocxPara[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!project) return
    let alive = true
    setParas(null)
    setFailed(false)
    ;(async () => {
      const JSZip = (await import('jszip')).default
      const { base64 } = await project.readFileBase64(path)
      const zip = await JSZip.loadAsync(base64, { base64: true })
      const entry = zip.files['word/document.xml']
      if (!entry) throw new Error('no document.xml')
      const xml = await entry.async('string')
      if (alive) setParas(parseDocxParagraphs(xml))
    })().catch(() => {
      if (alive) setFailed(true)
    })
    return () => {
      alive = false
    }
  }, [path, project])

  if (failed) return <ParseFail icon={FileText} label="文档解析失败" />
  if (!paras) return <Loading label="正在读取文档…" />

  const shown = paras.slice(0, DOCX_MAX_LINES)
  const hidden = paras.length - shown.length

  return (
    <div className="nowheel h-full overflow-y-auto overscroll-contain pr-1 text-left" aria-label="文档内容">
      {shown.map((p, i) => (
        <p
          key={i}
          className={`text-xs leading-relaxed ${
            p.head ? 'font-medium text-zy-text' : 'text-zy-text-soft'
          }`}
        >
          {p.text}
        </p>
      ))}
      {hidden > 0 && (
        <p className="pt-1 text-[10px] text-zy-text-dim">… 共 {paras.length} 段，双击标题全屏查看</p>
      )}
    </div>
  )
}

/* ───────────────────────── 通用小件 ───────────────────────── */

function Loading({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-zy-text-dim">
      <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
      {label}
    </div>
  )
}

function ParseFail({ icon: Icon, label }: { icon: typeof Presentation; label: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 text-zy-text-dim">
      <Icon className="h-4 w-4" />
      <span className="text-[11px]">{label}</span>
    </div>
  )
}
