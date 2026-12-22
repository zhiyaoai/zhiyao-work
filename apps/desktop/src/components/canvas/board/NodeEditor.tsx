import { useEffect, useRef, useState } from 'react'
import { Save, Loader2 } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useAIStore } from '@/store/useAIStore'
import { flushEditor } from '@/lib/flushRegistry'
import UniverEditor from '@/components/EditorArea/UniverEditor'
import { PptEditor } from '@/components/EditorArea/PptEditor'
import { CodeEditor } from '@/components/EditorArea/CodeEditor'
import { MarkdownEditor } from '@/components/EditorArea/MarkdownEditor'
import { ImageViewer, isImageFile } from '@/components/EditorArea/ImageViewer'
import { OfficeViewer, isOfficeFile, isExcelFile, isWordFile } from '@/components/EditorArea/OfficeViewer'
import { MindView } from './nodes/OfficeViews'
import { isBinaryOfficeFile, extOfOfficeFile } from '@/store/useAppStore'
import { canvasToast } from '../toast'

/* ──────────────────────────────────────────────── */

/** 自动保存 debounce 间隔：编辑停顿后落盘（与 doc 节点「失焦落盘」心智一致） */
const AUTOSAVE_MS = 1500

/** 等数据态兜底超时：openFile 读取通道异常挂起（如无 project 时 base64 恒
 *  undefined）时转圈永不结束——8s 后转「无法读取」提示，不再无限转圈。 */
const CONTENT_WAIT_TIMEOUT_MS = 8000

/** 嵌入可编辑的二进制判定：与读取侧（useAppStore.isBinaryOfficeFile）同一份清单。
 *  历史教训（2026-11-03 转圈 bug）：此处曾自带 isXlsx/isDocx 正则副本，与读取侧
 *  BINARY_OFFICE_EXTS 漂移——.doc 读取按二进制进 binaryContents，渲染却落文本
 *  分支等 fileContents（key 恒 undefined）→ 节点永久转圈。判定收敛到唯一源。 */
const isEmbeddableBinary = isBinaryOfficeFile

/**
 * 节点内直接编辑器（节点即编辑器模型 / PRD §5.2）
 * - xlsx/docx → Univer 引擎；pptx → PptEditor；code/txt/html/json → CodeEditor（CodeMirror）
 * - 数据通道 useAppStore：挂载 openFile 按类型读盘（文本→fileContents，二进制→binaryContents）
 * - 自动保存：onChange 进 store 缓存 → 1.5s 停顿后落盘 + 进 AI 上下文（静默，失败才 toast）
 * - suspended（节点进入全屏纵深）时卸载引擎：防止节点实例与全屏 BoardNodeEditor
 *   双实例编辑同一文件互相覆盖；退出全屏重新挂载读盘渲染最新内容
 */
export function NodeEditorEmbed({ path, suspended }: { path: string; suspended?: boolean }) {
  const fileContents = useAppStore((s) => s.fileContents)
  const binaryContents = useAppStore((s) => s.binaryContents)
  const binaryErrors = useAppStore((s) => s.binaryErrors)
  const openFile = useAppStore((s) => s.openFile)
  const updateFileContent = useAppStore((s) => s.updateFileContent)
  const updateBinaryContent = useAppStore((s) => s.updateBinaryContent)
  const saveFile = useAppStore((s) => s.saveFile)
  const saveBinaryFile = useAppStore((s) => s.saveBinaryFile)

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 待保存标记：卸载时若仍有 pending 变更立即保存 */
  const dirtyRef = useRef(false)

  // 挂载：按类型读盘（已缓存不重读）
  useEffect(() => {
    if (!suspended) void openFile(path)
  }, [path, suspended, openFile])

  const flushSave = async () => {
    if (!dirtyRef.current) return
    dirtyRef.current = false
    try {
      if (isEmbeddableBinary(path) && extOfOfficeFile(path) !== 'xmind') {
        await flushEditor(path)
        await saveBinaryFile(path)
      } else {
        await saveFile(path)
      }
      const app = useAppStore.getState()
      const text = app.fileContents[path]
      if (text !== undefined) useAIStore.getState().updateFileInContext(path, text)
    } catch (e) {
      canvasToast(`自动保存失败：${(e as Error).message}`, 'error')
    }
  }

  const scheduleSave = () => {
    dirtyRef.current = true
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      void flushSave()
    }, AUTOSAVE_MS)
  }

  // 卸载：清定时器并立即保存未落盘变更（防关闭节点丢编辑）
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      void flushSave()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* 等数据态兜底：openFile 读取通道挂起（无 project / IPC 异常）时转圈无终点。
   *  8s 超时后按通道显示「无法读取」——二进制通道先看 binaryErrors（openFile
   *  失败即写入，含真实错误信息），文本通道超时提示（错误信息文本侧没有记录位）。
   *  钩子必须在 suspended 条件 return 之前（React 钩子序稳定），suspended 翻转
   *  只切换渲染分支，不增减钩子数。 */
  const [waitTimedOut, setWaitTimedOut] = useState(false)
  useEffect(() => {
    setWaitTimedOut(false)
    if (binaryContents[path] !== undefined || fileContents[path] !== undefined) return
    const timer = setTimeout(() => setWaitTimedOut(true), CONTENT_WAIT_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [path, binaryContents[path], fileContents[path]])

  if (suspended) {
    return (
      <div className="flex h-full items-center justify-center text-[11px] text-zy-text-dim">
        已在全屏编辑中 · 关闭全屏返回
      </div>
    )
  }

  /* 二进制办公文档：Univer / PptEditor（等 base64 就绪）——判定与读取侧同源 */
  if (isEmbeddableBinary(path)) {
    const base64 = binaryContents[path]
    if (base64 === undefined) {
      const err = binaryErrors[path]
      return (
        <div className="flex h-full flex-col items-center justify-center gap-1.5 px-2 text-center">
          {err ? (
            <>
              <span className="text-[11px] text-zy-danger">无法读取文档</span>
              <span className="text-[10px] text-zy-text-dim">{err}</span>
            </>
          ) : waitTimedOut ? (
            <span className="text-[11px] text-zy-danger">无法读取文档（读取超时）</span>
          ) : (
            <Loader2 className="h-4 w-4 animate-spin text-zy-text-dim" />
          )}
        </div>
      )
    }
    // flex column 容器：UniverEditor/PptEditor 根节点均为 flex-1 min-h-0，
    // 在普通 block 容器中高度塌 0 → 只渲染工具栏、无画布（旧版同类问题复现）
    const ext = extOfOfficeFile(path)
    const isPptKind = ext === 'pptx' || ext === 'ppt'
    // xmind 无嵌入编辑器（Univer/PptEditor 都不承载）→ 只读 MindView（自管 base64 读取）
    if (ext === 'xmind') {
      return (
        <div className="nowheel nodrag h-full min-h-0">
          <MindView path={path} />
        </div>
      )
    }
    return (
      <div className="nowheel nodrag flex h-full min-h-0 flex-col">
        {isPptKind ? (
          <PptEditor path={path} base64={base64} onChange={(b64) => { updateBinaryContent(path, b64); scheduleSave() }} />
        ) : (
          <UniverEditor path={path} base64={base64} onChange={(b64) => { updateBinaryContent(path, b64); scheduleSave() }} />
        )}
      </div>
    )
  }

  /* 文本类：CodeEditor（等文本就绪；含 txt/code/html/json/md 兜底） */
  const text = fileContents[path]
  if (text === undefined) {
    return (
      <div className="flex h-full items-center justify-center">
        {waitTimedOut ? (
          <span className="text-[11px] text-zy-danger">无法读取文件（读取超时）</span>
        ) : (
          <Loader2 className="h-4 w-4 animate-spin text-zy-text-dim" />
        )}
      </div>
    )
  }
  return (
    <div className="nowheel nodrag flex h-full min-h-0 flex-col">
      <CodeEditor path={path} value={text} embedded onChange={(v) => { updateFileContent(path, v); scheduleSave() }} />
    </div>
  )
}

/* ──────────────────────────────────────────────── */

/**
 * 画板节点全屏编辑器（移植原版 EditorArea 的编辑能力到画板纵深）
 * - 分发与 EditorArea 完全一致：md → MarkdownEditor（编辑/预览/分栏）、
 *   xlsx/csv/docx/pptx/xmind/pdf → OfficeViewer（内部含 Univer 表格引擎 / PptEditor / MindmapViewer）、
 *   图片 → ImageViewer、其余文本（code/html/json）→ CodeEditor
 * - 数据通道复用 useAppStore：openFile 按类型自动读盘（文本→fileContents，二进制 office→binaryContents）
 * - 保存与主界面同链路：saveFile / flushEditor+saveBinaryFile；落盘后 updateFileInContext 让 AI 感知
 * - 纯浏览器降级：office 二进制读取依赖 Electron（binaryErrors 提示），文本编辑不受影响
 */
export function BoardNodeEditor({ path }: { path: string }) {
  const fileContents = useAppStore((s) => s.fileContents)
  const binaryContents = useAppStore((s) => s.binaryContents)
  const binaryErrors = useAppStore((s) => s.binaryErrors)
  const dirtyPaths = useAppStore((s) => s.dirtyPaths)
  const openFile = useAppStore((s) => s.openFile)
  const updateFileContent = useAppStore((s) => s.updateFileContent)
  const updateBinaryContent = useAppStore((s) => s.updateBinaryContent)
  const saveFile = useAppStore((s) => s.saveFile)
  const saveBinaryFile = useAppStore((s) => s.saveBinaryFile)
  const [saving, setSaving] = useState(false)

  const content = fileContents[path] ?? ''
  const binaryContent = binaryContents[path] ?? ''
  const isDirty = dirtyPaths.has(path)

  const isImage = isImageFile(path)
  const isOffice = isOfficeFile(path)
  const isEditableOffice = isExcelFile(path) || isWordFile(path)
  const isMarkdown = /\.(md|markdown|mdown|mkd)$/i.test(path)
  const imageUrl = `file:///${path.replace(/\\/g, '/')}`
  const name = path.split('/').pop() ?? path

  // 首挂载：无缓存则读盘（openFile 按类型分流；已缓存不重读）
  useEffect(() => {
    void openFile(path)
  }, [path, openFile])

  const handleSave = async () => {
    setSaving(true)
    try {
      if (isEditableOffice) {
        await flushEditor(path)
        await saveBinaryFile(path)
      } else {
        await saveFile(path)
      }
      // 保存成功后进入 AI 上下文（与画板 doc 节点内编辑同链路）
      const saved = useAppStore.getState().fileContents[path]
      if (saved !== undefined) useAIStore.getState().updateFileInContext(path, saved)
      canvasToast('已保存 · 修改进入上下文，AI 可感知')
    } catch (e) {
      canvasToast(`保存失败：${(e as Error).message}`, 'error')
    } finally {
      setSaving(false)
    }
  }

  const showSaveBtn = !isImage && (!isOffice || isEditableOffice)

  return (
    <div className="flex h-full flex-col">
      {/* 头部：文件名 + 路径 + 保存（dirty 状态实时反映） */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-zy-border px-3">
        <span className="min-w-0 shrink-0 truncate text-xs font-medium text-zy-text">{name}</span>
        <span className="min-w-0 flex-1 truncate text-[10px] text-zy-text-dim" title={path}>
          {path}
        </span>
        {showSaveBtn && (
          <button
            onClick={() => void handleSave()}
            disabled={!isDirty || saving}
            className="btn-ghost h-7 shrink-0 px-2 text-xs disabled:opacity-30"
            title="保存"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {isDirty ? '保存' : '已保存'}
          </button>
        )}
      </div>

      {/* 编辑器主体：与 EditorArea 同一套分发（flex column——编辑器根均为 flex-1 min-h-0，block 容器会高度塌 0） */}
      <div className="flex min-h-0 flex-1 flex-col">
        {isImage ? (
          <ImageViewer key={path} path={path} url={imageUrl} />
        ) : isOffice ? (
          <OfficeViewer
            key={path}
            path={path}
            content={content}
            url={imageUrl}
            binaryContent={binaryContent}
            binaryError={binaryErrors[path] ?? ''}
            onBinaryChange={(b64) => updateBinaryContent(path, b64)}
          />
        ) : isMarkdown ? (
          <MarkdownEditor
            key={path}
            path={path}
            value={content}
            onChange={(v) => updateFileContent(path, v)}
          />
        ) : (
          <CodeEditor
            key={path}
            path={path}
            value={content}
            onChange={(v) => updateFileContent(path, v)}
          />
        )}
      </div>
    </div>
  )
}
