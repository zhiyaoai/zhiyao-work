import { useMemo, useState, useCallback, lazy, Suspense } from 'react'
import { FileSpreadsheet, FileType, AlertTriangle, Table2, ChevronLeft, ChevronRight, Bot, Loader2, RefreshCw } from 'lucide-react'
import { PptEditor } from './PptEditor'
import { useAppStore } from '@/store/useAppStore'
import { useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'

/** Univer 引擎编辑器(xlsx/docx):懒加载,独立 chunk,首次打开时才拉取 */
const UniverEditor = lazy(() => import('./UniverEditor'))

/** 思维导图视图(xmind):懒加载(markmap+d3 较大,独立 chunk) */
const MindmapViewer = lazy(() => import('./MindmapViewer').then((m) => ({ default: m.MindmapViewer })))

/** lazy chunk 加载占位 */
function EditorFallback() {
  return (
    <div className="flex flex-col items-center justify-center h-full gap-2">
      <Loader2 className="w-5 h-5 text-zy-accent animate-spin" />
      <p className="text-xs text-zy-text-dim">正在加载编辑器…</p>
    </div>
  )
}

const PDF_EXTS = ['pdf']
const CSV_EXTS = ['csv', 'tsv']
const EXCEL_EXTS = ['xlsx', 'xls', 'xlsm']
const PPT_EXTS = ['pptx', 'ppt']
const WORD_EXTS = ['docx', 'doc']
const MINDMAP_EXTS = ['xmind']

function getExt(path: string): string {
  return path.split('.').pop()?.toLowerCase() ?? ''
}

export function isPdfFile(path: string): boolean {
  return PDF_EXTS.includes(getExt(path))
}

export function isCsvFile(path: string): boolean {
  return CSV_EXTS.includes(getExt(path))
}

export function isExcelFile(path: string): boolean {
  return EXCEL_EXTS.includes(getExt(path))
}

export function isPptFile(path: string): boolean {
  return PPT_EXTS.includes(getExt(path))
}

export function isWordFile(path: string): boolean {
  return WORD_EXTS.includes(getExt(path))
}

export function isMindmapFile(path: string): boolean {
  return MINDMAP_EXTS.includes(getExt(path))
}

/** 是否为办公文档（需 OfficeViewer 处理，排除已有 CodeEditor/ImageViewer 处理的类型） */
export function isOfficeFile(path: string): boolean {
  return isPdfFile(path) || isCsvFile(path) || isExcelFile(path) || isPptFile(path) || isWordFile(path) || isMindmapFile(path)
}

interface Props {
  path: string
  content: string
  url: string
  /** 二进制办公文档的 base64 缓存（Excel/Word/PPT 编辑用） */
  binaryContent: string
  /** 二进制内容变更回调（编辑后回写 store） */
  onBinaryChange: (base64: string) => void
  /** 二进制文档打开失败的错误信息（readFileBase64 异常时由 store 写入） */
  binaryError?: string
}

/** CSV/TSV 简易解析：支持引号包裹字段（含逗号/换行） */
function parseCsv(text: string, delimiter: string = ','): string[][] {
  const rows: string[][] = []
  let field = ''
  let row: string[] = []
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else {
      if (ch === '"') {
        inQuotes = true
      } else if (ch === delimiter) {
        row.push(field)
        field = ''
      } else if (ch === '\n') {
        row.push(field)
        rows.push(row)
        row = []
        field = ''
      } else if (ch === '\r') {
        // skip
      } else {
        field += ch
      }
    }
  }
  if (field || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

const CSV_PAGE_SIZE = 200

/** CSV/TSV 表格预览器：分页 + 虚拟滚动友好 */
function CsvViewer({ path, content }: { path: string; content: string }) {
  const delimiter = getExt(path) === 'tsv' ? '\t' : ','
  const rows = useMemo(() => parseCsv(content, delimiter), [content, delimiter])
  const [page, setPage] = useState(0)

  // 表头固定取全文首行，数据行独立分页（否则每页都会把第一行数据当表头吞掉）
  const header = rows[0] ?? []
  const dataRows = rows.length > 0 ? rows.slice(1) : []
  const totalPages = Math.max(1, Math.ceil(dataRows.length / CSV_PAGE_SIZE))
  const currentPage = Math.min(page, totalPages - 1)
  const bodyRows = dataRows.slice(currentPage * CSV_PAGE_SIZE, (currentPage + 1) * CSV_PAGE_SIZE)
  let maxCols = header.length
  for (const r of rows) if (r.length > maxCols) maxCols = r.length
  if (maxCols < 1) maxCols = 1

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-zy-bg-soft">
      {/* 工具栏 */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-zy-border-soft shrink-0">
        <Table2 className="w-4 h-4 text-zy-accent" />
        <span className="text-xs text-zy-text-soft">
          {dataRows.length} 行 × {maxCols} 列
        </span>
        <div className="flex-1" />
        <button
          onClick={() => setPage((p) => Math.max(0, p - 1))}
          disabled={currentPage === 0}
          className="btn-ghost h-6 w-6 p-0 disabled:opacity-30"
          title="上一页"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
        <span className="text-xs text-zy-text-dim tabular-nums">
          {currentPage + 1} / {totalPages}
        </span>
        <button
          onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
          disabled={currentPage >= totalPages - 1}
          className="btn-ghost h-6 w-6 p-0 disabled:opacity-30"
          title="下一页"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 表格 */}
      <div className="flex-1 min-h-0 overflow-auto">
        <table className="w-full text-xs border-collapse">
          <thead className="sticky top-0 z-10">
            <tr className="bg-zy-bg">
              <th className="px-2 py-1.5 text-right text-zy-text-dim border-b border-r border-zy-border-soft font-normal tabular-nums">#</th>
              {Array.from({ length: maxCols }).map((_, ci) => (
                <th
                  key={ci}
                  className="px-3 py-1.5 text-left text-zy-text-soft border-b border-r border-zy-border-soft font-medium whitespace-nowrap"
                >
                  {header[ci] ?? ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bodyRows.map((row, ri) => (
              <tr key={ri} className="hover:bg-zy-accent/5">
                <td className="px-2 py-1 text-right text-zy-text-dim border-b border-r border-zy-border-soft tabular-nums">
                  {currentPage * CSV_PAGE_SIZE + ri + 1}
                </td>
                {Array.from({ length: maxCols }).map((_, ci) => (
                  <td
                    key={ci}
                    className="px-3 py-1 text-zy-text-soft border-b border-r border-zy-border-soft whitespace-nowrap max-w-xs truncate"
                    title={row[ci] ?? ''}
                  >
                    {row[ci] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/** PDF 预览器：Chromium 原生 PDF 渲染（iframe） */
function PdfViewer({ url, path }: { url: string; path: string }) {
  const [error, setError] = useState(false)

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 text-zy-text-dim">
        <AlertTriangle className="w-8 h-8 text-zy-danger" />
        <p className="text-sm">无法加载 PDF</p>
        <p className="text-xs">{path}</p>
      </div>
    )
  }

  return (
    <iframe
      src={url}
      title={path}
      className="w-full h-full border-0 bg-white"
      onError={() => setError(true)}
    />
  )
}

/** 二进制办公文档打开失败占位（readFileBase64 异常时显示，替代空白/卡死） */
function OpenErrorView({ path, message }: { path: string; message: string }) {
  return (
    <div className="flex flex-col items-center justify-center h-full gap-2 text-center px-8">
      <AlertTriangle className="w-8 h-8 text-zy-danger" />
      <p className="text-sm text-zy-text-soft font-medium">无法打开文件</p>
      <p className="text-xs text-zy-text-dim max-w-md break-all">{message}</p>
      <p className="text-xs text-zy-text-dim break-all">{path}</p>
      <p className="text-xs text-zy-text-dim mt-1">可关闭标签后重试，或检查文件是否被移动/占用</p>
    </div>
  )
}

/** 旧二进制格式占位（.doc/.xls/.ppt 触发；新格式走对应编辑器）——提供一键转换为新格式 */
function BinaryDocPlaceholder({ path, ext, binaryContent }: { path: string; ext: string; binaryContent: string }) {
  const [converting, setConverting] = useState(false)
  const [error, setError] = useState('')
  const isExcel = ext === 'xls'
  const isWord = ext === 'doc'
  const Icon = isExcel ? FileSpreadsheet : FileType
  const label = isExcel ? 'Excel 表格（旧格式）' : isWord ? 'Word 文档（旧格式）' : 'PowerPoint 演示文稿（旧格式）'
  const newExt = isExcel ? 'xlsx' : isWord ? 'docx' : 'pptx'
  const fileName = path.split(/[\\/]/).pop() ?? path

  // 一键转换：调后端 convert_document，成功后写入新文件（前台模式自动打开）
  const handleConvert = useCallback(async () => {
    if (converting || !binaryContent) return
    setConverting(true)
    setError('')
    try {
      const token = useAuthStore.getState().token
      // COM 引擎冷启动较慢（Word/PowerPoint 进程拉起），超时放宽到 120s
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 120000)
      const res = await fetch(`${API_BASE_URL}/api/client/tools/convert_document`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ file_name: fileName, file_base64: binaryContent, target_format: newExt }),
        signal: ctrl.signal,
      })
      clearTimeout(timer)
      if (!res.ok) {
        let detail = `${res.status}`
        try {
          const errJson = await res.json()
          detail = errJson?.detail ?? detail
        } catch { /* 非 JSON 响应 */ }
        throw new Error(
          res.status === 503
            ? '本机未安装 Microsoft Office 或 LibreOffice，无法转换'
            : `转换失败: ${detail}`
        )
      }
      const json = await res.json()
      const newBase64: string = json?.data?.file_base64 ?? ''
      if (!newBase64) throw new Error('后端未返回转换结果')

      // 目标路径：原名换后缀；重名自动加 _converted 后缀（最多 _converted99）
      const baseName = path.slice(0, -(ext.length + 1))
      let targetPath = `${baseName}.${newExt}`
      const st = useAppStore.getState()
      const root = st.modeProjects[st.mode]?.project?.rootPath || (await st.getFallbackCwd()) || ''
      const desktopAPI = (window as unknown as {
        desktopAPI?: { exists: (root: string, p: string) => Promise<boolean> }
      }).desktopAPI
      if (desktopAPI?.exists && root) {
        let n = 1
        while (n < 100 && (await desktopAPI.exists(root, targetPath))) {
          targetPath = n === 1 ? `${baseName}_converted.${newExt}` : `${baseName}_converted${n}.${newExt}`
          n++
        }
      }
      // 前台模式自动预缓存并打开新文件
      await st.createBinaryFile(targetPath, newBase64)
    } catch (e) {
      setError((e as Error).message || '转换失败')
    } finally {
      setConverting(false)
    }
  }, [converting, binaryContent, fileName, newExt, ext, path])

  return (
    <div className="flex flex-col items-center justify-center h-full gap-3 text-center px-8">
      <Icon className="w-14 h-14 text-zy-accent/60" />
      <div>
        <p className="text-sm text-zy-text-soft font-medium">{label}</p>
        <p className="text-xs text-zy-text-dim mt-1 max-w-sm">
          旧二进制格式（.{ext}），编辑器仅支持 .{newExt}。可一键转换为新格式（保留数据与样式），转换后自动打开。
        </p>
      </div>
      <button
        onClick={handleConvert}
        disabled={converting || !binaryContent}
        className="btn-primary h-8 px-4 text-xs flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {converting ? (
          <>
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在转换…
          </>
        ) : (
          <>
            <RefreshCw className="w-3.5 h-3.5" />
            转换为 .{newExt}
          </>
        )}
      </button>
      {!binaryContent && (
        <p className="text-xs text-zy-text-dim">文件内容未加载，无法转换</p>
      )}
      {error && <p className="text-xs text-zy-danger max-w-sm break-all">{error}</p>}
      <div className="flex items-center gap-1.5 text-xs text-zy-text-dim bg-zy-bg rounded-md px-3 py-1.5">
        <Bot className="w-3.5 h-3.5" />
        <span>或对 AI 说：「把 {fileName} 转换为新格式」</span>
      </div>
    </div>
  )
}

export function OfficeViewer({ path, content, url, binaryContent, onBinaryChange, binaryError }: Props) {
  const ext = getExt(path)

  const renderContent = useCallback(() => {
    if (binaryError) {
      return <OpenErrorView path={path} message={binaryError} />
    }
    if (isPdfFile(path)) {
      return <PdfViewer url={url} path={path} />
    }
    if (isCsvFile(path)) {
      return <CsvViewer path={path} content={content} />
    }
    if (isExcelFile(path)) {
      // .xls 旧二进制格式 Univer 不支持导入，走占位提示（可一键转换）；.xlsx/.xlsm 走 UniverEditor
      if (ext === 'xls') {
        return <BinaryDocPlaceholder path={path} ext={ext} binaryContent={binaryContent} />
      }
      return <UniverEditor path={path} base64={binaryContent} onChange={onBinaryChange} />
    }
    if (isWordFile(path)) {
      // .doc 旧二进制格式无法用 Univer 编辑，走占位提示（可一键转换）
      if (ext === 'docx') {
        return <UniverEditor path={path} base64={binaryContent} onChange={onBinaryChange} />
      }
      return <BinaryDocPlaceholder path={path} ext={ext} binaryContent={binaryContent} />
    }
    if (isPptFile(path)) {
      if (ext === 'pptx') {
        return <PptEditor path={path} base64={binaryContent} onChange={onBinaryChange} />
      }
      return <BinaryDocPlaceholder path={path} ext={ext} binaryContent={binaryContent} />
    }
    if (isMindmapFile(path)) {
      return <MindmapViewer path={path} base64={binaryContent} />
    }
    return null
  }, [path, content, url, ext, binaryContent, onBinaryChange, binaryError])

  return (
    <div className="flex flex-col flex-1 min-h-0 rounded-lg overflow-hidden bg-zy-bg-soft">
      <div className="flex flex-col flex-1 min-h-0">
        <Suspense fallback={<EditorFallback />}>{renderContent()}</Suspense>
      </div>
      {/* 底部信息条 */}
      <div className="flex items-center gap-3 px-3 h-5 bg-zy-bg-soft border-t border-zy-border-soft text-xs text-zy-text-dim shrink-0">
        <span>
          {isPdfFile(path) ? 'PDF' : isCsvFile(path) ? 'CSV' : isExcelFile(path) ? 'Excel' : isWordFile(path) ? 'Word' : isPptFile(path) ? 'PPT' : isMindmapFile(path) ? 'XMind' : ext.toUpperCase()}
        </span>
        <span className="ml-auto">{path}</span>
      </div>
    </div>
  )
}
