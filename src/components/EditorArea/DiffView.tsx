/**
 * 编辑器 Diff 视图：展示 AI 对文件的修改（新增/删除/等值行）
 *
 * 对标 Trae：AI 修改文件后，在编辑器区域直观看到变更内容。
 * edit 类型按 hunk 拆分，支持块级接受/拒绝（「应用审阅」合成最终内容写回），
 * create/delete 类型保持整文件粒度（接受=保留，撤销=恢复）。
 */
import { useEffect, useMemo, useState } from 'react'
import { Check, RotateCcw, X, FilePlus, FileEdit, FileX } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useDialogStore } from '@/store/useDialogStore'
import { computeLineDiff, splitHunks, applyHunkDecisions } from '@/lib/diff'
import type { DiffLine, DiffHunk } from '@/lib/diff'
import { getLanguage } from '@/lib/fs'
import type { FileChange } from '@/types'

interface DiffViewProps {
  /** 要展示 diff 的文件路径 */
  path: string
}

/** hunk 前后展示的上下文行数 */
const CONTEXT_LINES = 2

/** 单个 hunk 的审阅决策（未决策 = 保留：内容已在磁盘上，无需写回） */
type HunkDecision = 'accepted' | 'rejected'

/** edit 类型 diff 区的扁平渲染项 */
type RenderItem =
  | { kind: 'fold'; count: number }
  | { kind: 'ctx'; line: DiffLine }
  | { kind: 'header'; hunkIdx: number }
  | { kind: 'hunk'; hunkIdx: number; line: DiffLine }

/** 把 diff 行序列编排为「折叠条 + 上下文 + hunk 头 + 变更行」的渲染序列 */
function buildRenderItems(lines: DiffLine[], hunks: DiffHunk[]): RenderItem[] {
  const items: RenderItem[] = []
  let cursor = 0
  for (let k = 0; k < hunks.length; k++) {
    const h = hunks[k]
    const ctxStart = Math.max(cursor, h.startIdx - CONTEXT_LINES)
    if (ctxStart > cursor) items.push({ kind: 'fold', count: ctxStart - cursor })
    for (let i = ctxStart; i < h.startIdx; i++) items.push({ kind: 'ctx', line: lines[i] })
    items.push({ kind: 'header', hunkIdx: k })
    for (let i = h.startIdx; i <= h.endIdx; i++) items.push({ kind: 'hunk', hunkIdx: k, line: lines[i] })
    const ctxEnd = Math.min(h.endIdx + CONTEXT_LINES, lines.length - 1)
    for (let i = h.endIdx + 1; i <= ctxEnd; i++) items.push({ kind: 'ctx', line: lines[i] })
    cursor = ctxEnd + 1
  }
  if (cursor < lines.length) items.push({ kind: 'fold', count: lines.length - cursor })
  return items
}

export function DiffView({ path }: DiffViewProps) {
  const change = useAppStore((s) => s.fileChanges[path])
  const clearFileChange = useAppStore((s) => s.clearFileChange)
  const revertFileChange = useAppStore((s) => s.revertFileChange)
  const applyFileReviewResult = useAppStore((s) => s.applyFileReviewResult)
  const setDiffViewPath = useAppStore((s) => s.setDiffViewPath)

  // 计算 diff 与 hunk 划分（memoize：仅在 change 内容变化时重算）
  const { lines, hunks, stats } = useMemo(() => {
    if (!change || change.type !== 'edit') {
      return { lines: [] as DiffLine[], hunks: [] as DiffHunk[], stats: { additions: 0, deletions: 0 } }
    }
    const { lines, stats } = computeLineDiff(change.oldContent, change.newContent)
    return { lines, hunks: splitHunks(lines), stats }
  }, [change?.oldContent, change?.newContent, change?.type])

  // hunk 决策表：hunkIdx -> accepted/rejected（缺省 = 未决策，按保留处理）
  const [decisions, setDecisions] = useState<Record<number, HunkDecision>>({})
  // 切换文件或记录更新时重置决策
  useEffect(() => {
    setDecisions({})
  }, [path, change?.timestamp])

  // edit 类型才有 hunk 编排（须在 early return 之前调用 hook）
  const isEdit = !!change && change.type === 'edit' && hunks.length > 0
  const renderItems = useMemo(
    () => (isEdit ? buildRenderItems(lines, hunks) : []),
    [isEdit, lines, hunks],
  )

  if (!change) {
    return (
      <div className="flex items-center justify-center h-full text-sm text-zy-text-dim">
        无变更记录
      </div>
    )
  }

  const typeMeta = getTypeMeta(change)
  const lang = getLanguage(path)

  const decidedCount = Object.keys(decisions).length
  const rejectedCount = Object.values(decisions).filter((v) => v === 'rejected').length

  const handleDecide = (hunkIdx: number, decision: HunkDecision | undefined) => {
    setDecisions((prev) => {
      const next = { ...prev }
      if (decision === undefined) delete next[hunkIdx]
      else next[hunkIdx] = decision
      return next
    })
  }

  /** 接受/应用审阅：有拒绝块则合成内容写回，否则等价整文件接受 */
  const handleApplyReview = async () => {
    if (!isEdit || rejectedCount === 0) {
      clearFileChange(path)
      setDiffViewPath(null)
      return
    }
    const rejectedIdxs = new Set(
      Object.entries(decisions)
        .filter(([, v]) => v === 'rejected')
        .map(([k]) => Number(k)),
    )
    const content = applyHunkDecisions(lines, hunks, rejectedIdxs)
    try {
      await applyFileReviewResult(path, content)
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '应用审阅失败', message: (e as Error).message })
    }
  }

  const handleRevert = async () => {
    try {
      await revertFileChange(path)
      setDiffViewPath(null)
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '撤销失败', message: (e as Error).message })
    }
  }

  const handleClose = () => {
    setDiffViewPath(null)
  }

  return (
    <div className="flex flex-col h-full">
      {/* Diff 头部：文件信息 + 操作按钮 */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-zy-border-soft bg-zy-bg-soft shrink-0">
        <typeMeta.icon className={`w-4 h-4 ${typeMeta.color}`} />
        <span className="text-sm font-medium text-zy-text">{typeMeta.label}</span>
        <code className="text-xs text-zy-cyan bg-zy-bg-elev px-1.5 py-0.5 rounded-md">{path}</code>
        <span className="text-xs text-zy-text-dim">{lang}</span>
        <div className="flex items-center gap-2 ml-2">
          <span className="text-xs text-zy-green font-medium">+{stats.additions}</span>
          <span className="text-xs text-zy-danger font-medium">-{stats.deletions}</span>
          {isEdit && (
            <span className="text-xs text-zy-text-dim">
              审阅 {decidedCount}/{hunks.length}
            </span>
          )}
        </div>
        <div className="flex-1" />
        <button
          onClick={handleApplyReview}
          className="btn-primary h-7 px-3 text-xs flex items-center gap-1"
          title={rejectedCount > 0 ? '拒绝的块恢复原文，其余保留并写回文件' : '保留 AI 的全部修改'}
        >
          <Check className="w-3 h-3" />
          {rejectedCount > 0 ? `应用审阅（拒绝 ${rejectedCount} 块）` : '接受变更'}
        </button>
        {change.type !== 'delete' && (
          <button
            onClick={handleRevert}
            className="btn-ghost h-7 px-3 text-xs flex items-center gap-1"
            title="撤销 AI 的修改，恢复原文"
          >
            <RotateCcw className="w-3 h-3" />
            撤销
          </button>
        )}
        <button
          onClick={handleClose}
          className="btn-ghost h-7 w-7 p-0"
          title="收起 diff（返回变更列表）"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Diff 内容 */}
      <div className="flex-1 overflow-auto bg-zy-bg font-mono text-[12px] leading-[1.6]">
        {change.type === 'delete' ? (
          /* 删除文件：展示被删除的全部内容（标记为删除行） */
          <div className="min-w-max">
            {change.oldContent.split('\n').map((line, i) => (
              <DiffRow
                key={i}
                type="del"
                text={line}
                oldNo={i + 1}
                newNo={null}
              />
            ))}
          </div>
        ) : change.type === 'create' ? (
          /* 创建文件：展示全部新增内容 */
          <div className="min-w-max">
            {change.newContent.split('\n').map((line, i) => (
              <DiffRow
                key={i}
                type="add"
                text={line}
                oldNo={null}
                newNo={i + 1}
              />
            ))}
          </div>
        ) : hunks.length === 0 ? (
          /* 编辑但无实质变更 */
          <div className="flex items-center justify-center h-full text-sm text-zy-text-dim">
            无差异行
          </div>
        ) : (
          /* 编辑文件：按 hunk 展示，未变更区域折叠 */
          <div className="min-w-max">
            {renderItems.map((item, i) => {
              if (item.kind === 'fold') {
                return (
                  <div
                    key={`fold-${i}`}
                    className="flex items-center gap-2 px-4 py-0.5 bg-zy-bg-soft/40 text-[11px] text-zy-text-dim/70 select-none border-y border-zy-border-soft/20"
                  >
                    <span>⋯</span>
                    <span>{item.count} 行未更改</span>
                  </div>
                )
              }
              if (item.kind === 'ctx') {
                return (
                  <DiffRow
                    key={`ctx-${i}`}
                    type="equal"
                    text={item.line.text}
                    oldNo={item.line.oldNo}
                    newNo={item.line.newNo}
                  />
                )
              }
              if (item.kind === 'header') {
                const hunk = hunks[item.hunkIdx]
                return (
                  <HunkHeader
                    key={`header-${i}`}
                    hunk={hunk}
                    decision={decisions[item.hunkIdx]}
                    onDecide={(d) => handleDecide(item.hunkIdx, d)}
                  />
                )
              }
              const rejected = decisions[item.hunkIdx] === 'rejected'
              return (
                <DiffRow
                  key={`line-${i}`}
                  type={item.line.type}
                  text={item.line.text}
                  oldNo={item.line.oldNo}
                  newNo={item.line.newNo}
                  dimmed={rejected}
                />
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/** hunk 头部：行号定位 + 统计 + 块级接受/拒绝按钮 */
function HunkHeader({
  hunk,
  decision,
  onDecide,
}: {
  hunk: DiffHunk
  decision: HunkDecision | undefined
  onDecide: (decision: HunkDecision | undefined) => void
}) {
  return (
    <div className="flex items-center gap-2 px-4 py-1 bg-zy-bg-soft/60 border-y border-zy-border-soft/40 text-[11px] select-none sticky top-0 z-10">
      <span className="text-zy-text-dim font-mono">
        @@ -{hunk.oldStart} +{hunk.newStart} @@
      </span>
      {hunk.additions > 0 && <span className="text-zy-green font-medium">+{hunk.additions}</span>}
      {hunk.deletions > 0 && <span className="text-zy-danger font-medium">-{hunk.deletions}</span>}
      <div className="flex-1" />
      {decision ? (
        <button
          onClick={() => onDecide(undefined)}
          className={`flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium ${
            decision === 'accepted'
              ? 'text-zy-green bg-zy-green/10'
              : 'text-zy-danger bg-zy-danger/10'
          }`}
          title="点击撤销该块的决策"
        >
          {decision === 'accepted' ? (
            <>
              <Check className="w-3 h-3" /> 已保留
            </>
          ) : (
            <>
              <X className="w-3 h-3" /> 已拒绝
            </>
          )}
        </button>
      ) : (
        <>
          <button
            onClick={() => onDecide('accepted')}
            className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] text-zy-green hover:bg-zy-green/10"
            title="保留该块的修改"
          >
            <Check className="w-3 h-3" /> 接受
          </button>
          <button
            onClick={() => onDecide('rejected')}
            className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] text-zy-danger hover:bg-zy-danger/10"
            title="拒绝该块，应用审阅时恢复原文"
          >
            <X className="w-3 h-3" /> 拒绝
          </button>
        </>
      )}
    </div>
  )
}

/** 单行 diff 渲染 */
function DiffRow({
  type,
  text,
  oldNo,
  newNo,
  dimmed,
}: {
  type: 'equal' | 'add' | 'del'
  text: string
  oldNo: number | null
  newNo: number | null
  /** 被拒绝的 hunk 行：置灰提示「将恢复原文」 */
  dimmed?: boolean
}) {
  const bgClass = dimmed
    ? 'bg-transparent'
    : type === 'add'
      ? 'bg-zy-green/10'
      : type === 'del'
        ? 'bg-zy-danger/10'
        : 'bg-transparent'
  const textClass = dimmed
    ? 'text-zy-text-dim/60 line-through'
    : type === 'add'
      ? 'text-zy-green'
      : type === 'del'
        ? 'text-zy-danger'
        : 'text-zy-text-soft'
  const sign = type === 'add' ? '+' : type === 'del' ? '-' : ' '

  return (
    <div className={`flex items-start ${bgClass} hover:bg-zy-bg-elev/40`}>
      {/* 旧行号 */}
      <div className="w-12 shrink-0 text-right pr-2 text-zy-text-dim/50 select-none border-r border-zy-border-soft/50">
        {oldNo ?? ''}
      </div>
      {/* 新行号 */}
      <div className="w-12 shrink-0 text-right pr-2 text-zy-text-dim/50 select-none border-r border-zy-border-soft/50">
        {newNo ?? ''}
      </div>
      {/* 变更符号 */}
      <div className={`w-5 shrink-0 text-center select-none ${textClass}`}>{sign}</div>
      {/* 行内容 */}
      <div className={`flex-1 pr-4 whitespace-pre ${textClass}`}>
        {text || ' '}
      </div>
    </div>
  )
}

/** 变更类型元信息 */
function getTypeMeta(change: FileChange): {
  icon: typeof FilePlus
  color: string
  label: string
} {
  switch (change.type) {
    case 'create':
      return { icon: FilePlus, color: 'text-zy-green', label: 'AI 新建文件' }
    case 'edit':
      return { icon: FileEdit, color: 'text-zy-accent', label: 'AI 修改文件' }
    case 'delete':
      return { icon: FileX, color: 'text-zy-danger', label: 'AI 删除文件' }
  }
}
