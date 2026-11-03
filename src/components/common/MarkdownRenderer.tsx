import { useState, useMemo, memo } from 'react'
import { Copy, Check, FileDown, ChevronDown, ChevronRight } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useBoardStore, kindForFile } from '@/store/useBoardStore'
import { Tooltip } from '@/components/Tooltip'

/**
 * 解析 unified diff hunk 文本并应用到原内容（精确 patch）
 *
 * 支持 `@@ -start,count +start,count @@` hunk 格式，多个 hunk 按行号顺序应用。
 * 复用 src/lib/diff.ts 的反向逻辑（正向应用 patch，而非生成 diff）。
 *
 * @param original 当前文件原内容
 * @param diffText unified diff 文本
 * @returns 应用后的内容；若无法识别 hunk 格式，返回 null
 */
function applyUnifiedDiff(original: string, diffText: string): string | null {
  const resultLines = original.split('\n')
  const diffLines = diffText.split('\n')

  // 收集所有 hunk（@@ 头 + 后续 +/-/空格 行）
  type Hunk = { oldStart: number; lines: string[] }
  const hunks: Hunk[] = []
  let curHunk: Hunk | null = null
  let sawHunk = false
  for (const line of diffLines) {
    if (line.startsWith('@@')) {
      // 形如 `@@ -10,5 +10,7 @@ context`
      const m = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/)
      if (!m) return null
      sawHunk = true
      const oldStart = parseInt(m[1], 10)
      curHunk = { oldStart, lines: [] }
      hunks.push(curHunk)
    } else if (line.startsWith('---') || line.startsWith('+++')) {
      // 头部行，跳过
      continue
    } else if (curHunk) {
      // 仅收集 +/-/空格 前缀的行；其他行（如 `\ No newline at end of file`）忽略
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
        curHunk.lines.push(line)
      }
    }
  }
  // 没有任何 hunk → 无法应用
  if (!sawHunk || hunks.length === 0) return null

  // 从前向后应用 hunk，跟踪累计行偏移（删除/新增引起的行数变化）
  let offset = 0
  for (const hunk of hunks) {
    const startIdx = hunk.oldStart - 1 + offset // 转为 0-based 数组下标
    if (startIdx < 0 || startIdx > resultLines.length) return null
    let i = startIdx
    const newSegment: string[] = []
    for (const line of hunk.lines) {
      if (line.startsWith(' ')) {
        // 上下文行：保留原行（验证可选，这里宽容处理）
        newSegment.push(line.slice(1))
        i++
      } else if (line.startsWith('-')) {
        // 删除行：跳过原行
        i++
      } else if (line.startsWith('+')) {
        // 新增行：插入
        newSegment.push(line.slice(1))
      }
    }
    // 替换 resultLines[startIdx..i-1] 为 newSegment
    resultLines.splice(startIdx, i - startIdx, ...newSegment)
    offset += newSegment.length - (i - startIdx)
  }
  return resultLines.join('\n')
}

/** 轻量 Markdown 渲染器，支持流式不完整内容 */
export const MarkdownRenderer = memo(function MarkdownRenderer({ content }: { content: string }) {
  const blocks = parseBlocks(content)
  return (
    <div className="space-y-2 selectable">
      {blocks.map((block, i) => {
        if (block.type === 'code') {
          if (block.lang === 'diff') return <DiffBlock key={i} code={block.code} />
          return <CodeBlock key={i} code={block.code} lang={block.lang} />
        }
        if (block.type === 'heading') return <Heading key={i} level={block.level!} text={block.text} />
        if (block.type === 'list') return <ListBlock key={i} items={block.items!} />
        if (block.type === 'quote') return <QuoteBlock key={i} text={block.text} />
        if (block.type === 'hr') return <hr key={i} className="border-zy-border-soft my-2" />
        if (block.type === 'image') return <ImageBlock key={i} alt={block.alt} url={block.url} />
        if (block.type === 'table') return <TableBlock key={i} header={block.header} rows={block.rows} aligns={block.aligns} />
        return <Paragraph key={i} text={block.text} />
      })}
    </div>
  )
})

type Block =
  | { type: 'paragraph'; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'hr' }
  | { type: 'image'; alt: string; url: string }
  | { type: 'table'; header: string[]; rows: string[][]; aligns: Array<'left' | 'center' | 'right'> }

/** 分隔行检测：|---|---|、:-:|---:、---|---（无首尾管道符）、|---|（单列）
 *  GFM 只要求每列 ≥1 个连字符；每段只允许 : 与 - 组成 */
function isTableSeparator(line: string): boolean {
  let s = line.trim()
  if (!s.includes('|')) return false
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  if (s.trim() === '') return false
  return s.split('|').every((p) => /^:?-{1,}:?$/.test(p.trim()))
}

/** tab 表格行：含制表符、不含管道符的非空行（模型规避管道符语法时的容错格式）。
 *  排除列表/引用/标题/代码围栏起始行，避免误吞这些块类型 */
function isTabRow(line: string): boolean {
  const t = line.trim()
  if (t === '' || !t.includes('\t') || t.includes('|')) return false
  if (t.startsWith('```') || /^#{1,4}\s/.test(t) || /^[-*]\s/.test(t) || /^\d+[.)]\s/.test(t) || t.startsWith('> ')) return false
  return true
}

/** 当前行是否为表格起始（供段落合并循环终止用）：
 *  管道符表格：当前行含 | 且下一行为分隔行；
 *  tab 表格：当前行与下一行均为 tab 行（块至少 2 行才成表） */
function isTableStart(lines: string[], i: number): boolean {
  const cur = lines[i]
  const next = i + 1 < lines.length ? lines[i + 1] : ''
  if (cur.includes('|') && next.includes('|') && isTableSeparator(next)) return true
  if (isTabRow(cur) && isTabRow(next)) return true
  return false
}

function parseBlocks(text: string): Block[] {
  const lines = text.split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // 代码块
    const fence = line.match(/^```(\w*)/)
    if (fence) {
      const lang = fence[1] || 'text'
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      // 流式：可能未闭合
      if (i < lines.length) i++
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }
    // 标题
    const heading = line.match(/^(#{1,4})\s+(.*)/)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
      i++
      continue
    }
    // 表格：检测表头行 + 分隔行
    // 表头行：| col1 | col2 | ... 或  col1 | col2 | ...
    if (line.includes('|') && i + 1 < lines.length) {
      const sepLine = lines[i + 1].trim()
      // 分隔行：|---|---|...（每列 ≥1 个连字符，支持单列）
      if (isTableSeparator(sepLine)) {
        // 解析表头
        const header = parseTableRow(line)
        if (header && header.length >= 1) {
          // 解析对齐
          const aligns = parseTableAlign(sepLine, header.length)
          // 解析数据行（后续以 | 开头或包含 | 的行）
          const rows: string[][] = []
          let j = i + 2
          while (j < lines.length) {
            const rowLine = lines[j]
            if (rowLine.trim() === '') break
            if (!rowLine.includes('|')) break
            // 不能是代码块、标题、列表
            if (rowLine.startsWith('```') || /^#{1,4}\s/.test(rowLine) || /^[-*]\s/.test(rowLine)) break
            const row = parseTableRow(rowLine)
            if (row && row.length >= 1) {
              rows.push(row)
              j++
            } else {
              break
            }
          }
          blocks.push({ type: 'table', header, rows, aligns })
          i = j
          continue
        }
      }
    }
    // tab 分隔表格容错：模型规避管道符语法时用制表符对齐画表（Work 模式禁令误读的典型产物）。
    // 要求连续 ≥2 行 tab 行才成表，单行 tab 仍按普通文本处理
    if (isTabRow(line)) {
      const tabRows: string[][] = []
      let j = i
      while (j < lines.length && isTabRow(lines[j])) {
        tabRows.push(lines[j].trim().split('\t').map((c) => c.trim()))
        j++
      }
      if (tabRows.length >= 2) {
        const header = tabRows[0].filter((c) => c !== '')
        if (header.length >= 1) {
          blocks.push({
            type: 'table',
            header,
            rows: tabRows.slice(1).map((r) => r.filter((c, idx) => !(c === '' && (idx === 0 || idx === r.length - 1)))),
            aligns: header.map(() => 'left' as const),
          })
          i = j
          continue
        }
      }
    }
    // 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }
    // 独立图片行：![alt](url) 或 ![alt](data:image/...)
    const imgMatch = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)\s*$/)
    if (imgMatch) {
      blocks.push({ type: 'image', alt: imgMatch[1], url: imgMatch[2] })
      i++
      continue
    }
    // 引用
    if (line.startsWith('> ')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].startsWith('> ')) {
        quoteLines.push(lines[i].slice(2))
        i++
      }
      blocks.push({ type: 'quote', text: quoteLines.join('\n') })
      continue
    }
    // 列表
    if (/^[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^[-*]\s+/, ''))
        i++
      }
      blocks.push({ type: 'list', items })
      continue
    }
    // 空行
    if (line.trim() === '') {
      i++
      continue
    }
    // 段落（连续非空行合并）
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].startsWith('```') &&
      !/^#{1,4}\s/.test(lines[i]) &&
      !/^[-*]\s/.test(lines[i]) &&
      !lines[i].startsWith('> ') &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      !isTableStart(lines, i)
    ) {
      paraLines.push(lines[i])
      i++
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') })
  }
  return blocks
}

/** 解析单行表格：| a | b | c | → ['a','b','c'] */
function parseTableRow(line: string): string[] | null {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return null
  // 去除首尾的 |
  let s = trimmed
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  if (s.length === 0) return null
  return s.split('|').map((c) => c.trim())
}

/** 解析表格对齐：|---|:---:|---:| → ['left','center','right'] */
function parseTableAlign(sepLine: string, nCols: number): Array<'left' | 'center' | 'right'> {
  const trimmed = sepLine.trim()
  let s = trimmed
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  const parts = s.split('|')
  const result: Array<'left' | 'center' | 'right'> = []
  for (let k = 0; k < nCols; k++) {
    const p = (parts[k] || '---').trim()
    const left = p.startsWith(':')
    const right = p.endsWith(':')
    if (left && right) result.push('center')
    else if (right) result.push('right')
    else result.push('left')
  }
  return result
}

/** 文件路径检测：匹配 src/index.ts、package.json、config.py:42 等（含扩展名，可选行号） */
const PATH_RE = /^([\w\-./\\]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|py|json|md|css|scss|html|yml|yaml|toml|go|rs|java|c|cpp|h|hpp|sh|ps1|txt|xml|svg|sql))(?::(\d+)(?:-(\d+))?)?$/i

/** 行内格式：代码、加粗、链接 */
function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  // 按顺序匹配：`code`、**bold**、[text](url)
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
  let lastIdx = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<span key={key++}>{text.slice(lastIdx, match.index)}</span>)
    }
    const token = match[0]
    if (token.startsWith('`')) {
      const inner = token.slice(1, -1)
      const pm = inner.match(PATH_RE)
      if (pm) {
        // 文件路径：可点击在画板打开节点并锚定（对标 TraeWork 内联 chip）
        // 画板应用文件第一落点是画板节点：openFileToNode（已有聚焦/已关重开/新建居中）
        // → revealNode 视口飞过去 → 行号交给 openFile 写 pendingRevealLine 锚定
        const openPath = async () => {
          const board = useBoardStore.getState()
          if (!board.hydrated) {
            // 画板未挂载（理论不可达）：回退标签页语义
            await useAppStore.getState().openFile(pm[1], undefined, pm[2] ? Number(pm[2]) : undefined)
            return
          }
          const fileName = pm[1].split(/[\\/]/).pop() ?? pm[1]
          const nodeId = board.openFileToNode(pm[1], kindForFile(fileName), fileName)
          if (nodeId) board.revealNode(nodeId)
          // 预读内容 + 行号锚定（节点内嵌编辑器/全屏态消费）
          await useAppStore.getState().openFile(pm[1], undefined, pm[2] ? Number(pm[2]) : undefined)
        }
        nodes.push(
          <Tooltip key={key++} label={`点击打开 ${inner}`}>
            <code
              onClick={() => void openPath()}
              className="px-1 py-0.5 rounded bg-zy-bg-soft text-zy-accent text-[12px] font-mono cursor-pointer hover:bg-zy-accent/15 transition-colors"
            >
              {inner}
            </code>
          </Tooltip>,
        )
      } else {
        nodes.push(
          <code key={key++} className="px-1 py-0.5 rounded bg-zy-bg-soft text-zy-accent text-[12px] font-mono">
            {inner}
          </code>,
        )
      }
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key++} className="font-semibold text-zy-text">{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('[')) {
      const m = token.match(/\[([^\]]+)\]\(([^)]+)\)/)
      if (m) {
        nodes.push(
          <a key={key++} href={m[2]} target="_blank" rel="noreferrer" className="text-zy-accent hover:underline">
            {m[1]}
          </a>,
        )
      }
    }
    lastIdx = match.index + token.length
  }
  if (lastIdx < text.length) {
    nodes.push(<span key={key++}>{text.slice(lastIdx)}</span>)
  }
  return nodes
}

function Paragraph({ text }: { text: string }) {
  return (
    <p className="text-sm leading-relaxed text-zy-text selectable">
      {text.split('\n').map((line, i) => (
        <span key={i}>
          {renderInline(line)}
          {i < text.split('\n').length - 1 && <br />}
        </span>
      ))}
    </p>
  )
}

function Heading({ level, text }: { level: number; text: string }) {
  const sizes = ['text-base', 'text-sm', 'text-sm', 'text-xs']
  const Tag = (`h${level}` as 'h1' | 'h2' | 'h3' | 'h4')
  return (
    <Tag className={`${sizes[level - 1] ?? 'text-xs'} font-semibold text-zy-text mt-2 flex items-center gap-2 selectable`}>
      {renderInline(text)}
    </Tag>
  )
}

function ListBlock({ items }: { items: string[] }) {
  return (
    <ul className="space-y-0.5 pl-1 selectable">
      {items.map((item, i) => (
        <li key={i} className="flex gap-2 text-sm text-zy-text-soft leading-relaxed">
          <span className="text-zy-text-dim mt-0.5">•</span>
          <span className="selectable">{renderInline(item)}</span>
        </li>
      ))}
    </ul>
  )
}

function QuoteBlock({ text }: { text: string }) {
  return (
    <blockquote className="border-l-2 border-zy-accent pl-3 py-1 bg-zy-bg-elev/50 rounded-r text-sm text-zy-text-soft italic selectable">
      {renderInline(text)}
    </blockquote>
  )
}

function ImageBlock({ alt, url }: { alt: string; url: string }) {
  const [zoomed, setZoomed] = useState(false)
  const [copyOk, setCopyOk] = useState(false)
  // data URL 大小估算（用于显示），blob/http 不计算
  const isData = url.startsWith('data:')
  const sizeLabel = (() => {
    if (!isData) return ''
    const b64 = url.split(',')[1] ?? ''
    const bytes = Math.floor(b64.length * 0.75)
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  })()

  const copyDataUrl = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopyOk(true)
      setTimeout(() => setCopyOk(false), 1500)
    } catch { /* ignore */ }
  }

  return (
    <div className="my-2 rounded-lg border border-zy-border-soft bg-zy-bg-elev/40 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-zy-border-soft bg-zy-bg-elev/60">
        <span className="text-xs text-zy-text-dim truncate flex-1">
          {alt || '图片'}{sizeLabel && <span className="ml-2 text-zy-text-dim/70">· {sizeLabel}</span>}
        </span>
        <div className="flex items-center gap-1">
          {isData && (
            <Tooltip label="复制 data URL">
              <button
                onClick={copyDataUrl}
                className="btn-ghost h-5 px-1.5 text-xs"
              >
                {copyOk ? <Check className="w-3 h-3 text-zy-green" /> : <Copy className="w-3 h-3" />}
              </button>
            </Tooltip>
          )}
          <Tooltip label={zoomed ? '缩小' : '放大'}>
            <button
              onClick={() => setZoomed(!zoomed)}
              className="btn-ghost h-5 px-1.5 text-xs"
            >
              {zoomed ? '缩小' : '放大'}
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="p-2 flex justify-center bg-zy-bg/40">
        <img
          src={url}
          alt={alt}
          onClick={() => setZoomed(!zoomed)}
          className={`cursor-zoom-in transition-all max-w-full h-auto rounded ${zoomed ? 'max-w-none' : 'max-h-96'}`}
          style={zoomed ? { width: 'auto', maxWidth: 'none' } : undefined}
        />
      </div>
    </div>
  )
}

function TableBlock({
  header,
  rows,
  aligns,
}: {
  header: string[]
  rows: string[][]
  aligns: Array<'left' | 'center' | 'right'>
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-zy-border-soft bg-zy-bg my-2">
      <table className="w-full text-[12px] border-collapse selectable">
        <thead>
          <tr className="bg-zy-bg-elev border-b border-zy-border-soft">
            {header.map((h, i) => (
              <th
                key={i}
                className={`px-3 py-2 font-semibold text-zy-text border-r border-zy-border-soft last:border-r-0 text-${aligns[i] ?? 'left'}`}
                style={{ textAlign: aligns[i] ?? 'left' }}
              >
                {renderInline(h)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri} className="border-b border-zy-border-soft/50 last:border-b-0 hover:bg-zy-bg-elev/40 transition-colors">
              {header.map((_, ci) => {
                const cell = row[ci] ?? ''
                return (
                  <td
                    key={ci}
                    className={`px-3 py-2 text-zy-text-soft border-r border-zy-border-soft/30 last:border-r-0 text-${aligns[ci] ?? 'left'}`}
                    style={{ textAlign: aligns[ci] ?? 'left' }}
                  >
                    {renderInline(cell)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className="rounded-lg bg-zy-bg-soft overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1 bg-zy-bg-elev/40 border-b border-zy-border-soft/50">
        <span className="text-xs text-zy-text-dim uppercase tracking-wider">{lang}</span>
        <button onClick={copy} className="btn-ghost h-5 px-1.5 text-xs">
          {copied ? <Check className="w-3 h-3 text-zy-green" /> : <Copy className="w-3 h-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-[12px] leading-relaxed font-mono selectable">
        <code className="text-zy-text">{code}</code>
      </pre>
    </div>
  )
}

function DiffBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  const [applied, setApplied] = useState(false)
  // 应用错误提示（如：不支持的 diff 格式 / 未打开目标文件）
  const [applyError, setApplyError] = useState<string | null>(null)
  const activeTab = useAppStore((s) => s.activeTab)
  const updateFileContent = useAppStore((s) => s.updateFileContent)
  const fileContents = useAppStore((s) => s.fileContents)

  const lines = code.split('\n')
  const additions = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length
  const deletions = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length

  // diff 格式检测：判断是 hunk 还是完整文件，是否可应用
  const { hasHunk, useFull, canApply } = useMemo(() => {
    const dl = code.split('\n')
    const hh = dl.some((l) => l.startsWith('@@'))
    const plusCnt = dl.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length
    const minusCnt = dl.filter((l) => l.startsWith('-') && !l.startsWith('---')).length
    const ctxCnt = dl.filter((l) => l.startsWith(' ')).length
    // useFull：无 hunk、无删除、无上下文，且仅有 + 行（视为完整文件替换）
    const uf = !hh && minusCnt === 0 && ctxCnt === 0 && plusCnt > 0
    // canApply：hunk 或 useFull 二选一；否则不支持
    const ca = hh || uf
    return { hasHunk: hh, useFull: uf, canApply: ca }
  }, [code])

  const copy = () => {
    navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const apply = () => {
    if (!activeTab) {
      setApplyError('请先在编辑器中打开目标文件')
      setTimeout(() => setApplyError(null), 2500)
      return
    }
    // 读取当前文件原内容（用于精确 patch）
    const current = fileContents[activeTab] ?? ''
    let final: string
    if (useFull) {
      // useFull 分支：diff 中的 + 行即为完整新文件内容，直接替换
      const plusLines = code
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1))
      final = plusLines.join('\n')
    } else if (hasHunk) {
      // 非 useFull 分支：解析 @@ hunk 并对当前文件内容做精确 patch
      const patched = applyUnifiedDiff(current, code)
      if (patched === null) {
        setApplyError('不支持的 diff 格式')
        setTimeout(() => setApplyError(null), 2500)
        return
      }
      final = patched
    } else {
      setApplyError('不支持的 diff 格式')
      setTimeout(() => setApplyError(null), 2500)
      return
    }
    updateFileContent(activeTab, final)
    setApplied(true)
    setApplyError(null)
    setTimeout(() => setApplied(false), 2000)
  }

  // 应用按钮提示文本：错误优先，其次应用状态/文件状态/格式支持
  const applyTitle = applyError
    ? applyError
    : !activeTab
      ? '请先打开目标文件'
      : !canApply
        ? '不支持的 diff 格式'
        : applied
          ? '已应用'
          : `应用到 ${activeTab}`

  return (
    <div className="rounded-lg bg-zy-bg-soft overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1 bg-zy-bg-elev/40 border-b border-zy-border-soft/50">
        <div className="flex items-center gap-2 text-xs">
          <span className="text-zy-text-dim uppercase tracking-wider">diff</span>
          <span className="text-zy-green">+{additions}</span>
          <span className="text-zy-danger">-{deletions}</span>
        </div>
        <div className="flex items-center gap-1">
          <Tooltip label={applyTitle}>
            <button
              onClick={apply}
              disabled={!activeTab || applied || !canApply}
              className="btn-ghost h-5 px-1.5 text-xs disabled:opacity-50"
            >
              <FileDown className="w-3 h-3" />
              {applied ? '已应用' : '应用'}
            </button>
          </Tooltip>
          <button onClick={copy} className="btn-ghost h-5 px-1.5 text-xs">
            {copied ? <Check className="w-3 h-3 text-zy-green" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </div>
      {/* 错误提示条（不支持格式 / 未打开目标文件 等） */}
      {applyError && (
        <div className="px-3 py-1 text-[11px] text-zy-danger bg-zy-danger/10 border-b border-zy-danger/20">
          {applyError}
        </div>
      )}
      <pre className="p-2 overflow-x-auto text-[12px] leading-relaxed font-mono selectable">
        {lines.map((line, i) => {
          let cls = 'text-zy-text-soft'
          if (line.startsWith('+') && !line.startsWith('+++')) cls = 'bg-zy-green/10 text-zy-green'
          else if (line.startsWith('-') && !line.startsWith('---')) cls = 'bg-zy-danger/10 text-zy-danger'
          else if (line.startsWith('@@')) cls = 'text-zy-cyan'
          else if (line.startsWith('+++') || line.startsWith('---')) cls = 'text-zy-text-dim'
          return (
            <div key={i} className={`px-2 ${cls}`}>
              {line || ' '}
            </div>
          )
        })}
      </pre>
    </div>
  )
}

void ChevronDown
void ChevronRight
