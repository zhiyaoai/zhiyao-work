/**
 * AI 变更审阅面板（P3A 分工重设计 2026-10-30）
 *
 * 只做 diff 审阅：平铺展示当前待审阅的变更文件，每行「改前→现在」的文件级总 diff，
 * 支持逐文件接受/撤销、全部接受/全部撤销。
 *
 * 时间线职责已移出（用户决策）：按轮分组的历史/撤回锚点在左侧「历史」面板
 * （HistoryPanel）——diff 数据天然是文件级总量（fileChanges 每文件一份记录，
 * 多轮修改同一文件会覆盖合并），不按轮拆分，避免「点旧轮文件行看到最新内容」的误导。
 */
import { useMemo } from 'react'
import { Check, RotateCcw, X, FilePlus, FileEdit, FileX, ChevronRight } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useDialogStore } from '@/store/useDialogStore'
import { computeLineDiff } from '@/lib/diff'
import { clearAllCheckpoints } from '@/lib/checkpoint'
import type { FileChange } from '@/types'

interface ChangesPanelProps {
  /** 关闭面板 */
  onClose: () => void
}

/** 变更类型元信息 */
function getTypeMeta(type: FileChange['type']): {
  icon: typeof FilePlus
  color: string
  label: string
} {
  switch (type) {
    case 'create':
      return { icon: FilePlus, color: 'text-zy-green', label: '新建' }
    case 'edit':
      return { icon: FileEdit, color: 'text-zy-accent', label: '修改' }
    case 'delete':
      return { icon: FileX, color: 'text-zy-danger', label: '删除' }
  }
}

export function ChangesPanel({ onClose }: ChangesPanelProps) {
  const fileChanges = useAppStore((s) => s.fileChanges)
  const clearAllFileChanges = useAppStore((s) => s.clearAllFileChanges)
  const revertAllFileChanges = useAppStore((s) => s.revertAllFileChanges)
  const setDiffViewPath = useAppStore((s) => s.setDiffViewPath)
  const diffViewPath = useAppStore((s) => s.diffViewPath)
  const clearFileChange = useAppStore((s) => s.clearFileChange)
  const revertFileChange = useAppStore((s) => s.revertFileChange)

  const changes = Object.values(fileChanges)

  // 汇总统计：总增删行数 + 各类型数量
  const summary = useMemo(() => {
    let additions = 0
    let deletions = 0
    let creates = 0
    let edits = 0
    let deletes = 0
    for (const c of changes) {
      if (c.type === 'create') {
        creates++
        additions += c.newContent.split('\n').length
      } else if (c.type === 'delete') {
        deletes++
        deletions += c.oldContent.split('\n').length
      } else {
        edits++
        const { stats } = computeLineDiff(c.oldContent, c.newContent)
        additions += stats.additions
        deletions += stats.deletions
      }
    }
    return { additions, deletions, creates, edits, deletes }
  }, [changes])

  const handleView = (path: string) => {
    // 写 diffViewPath 由宿主分栏展开（画板浮层左列表右 diff；再点已选中文件收折）
    setDiffViewPath(diffViewPath === path ? null : path)
  }

  const handleAcceptOne = (path: string) => {
    clearFileChange(path)
  }

  const handleRevertOne = async (path: string) => {
    try {
      await revertFileChange(path)
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '撤销失败', message: (e as Error).message })
    }
  }

  const handleAcceptAll = () => {
    // 全部接受：活记录清空 + 历史时间线清空（下次改动从第 1 轮重新计数）
    clearAllFileChanges()
    clearAllCheckpoints()
    onClose()
  }

  const handleRevertAll = async () => {
    await revertAllFileChanges()
    clearAllCheckpoints()
    onClose()
  }

  if (changes.length === 0) {
    return (
      <div className="flex flex-col h-full">
        <PanelHeader count={0} onClose={onClose} />
        <div className="flex-1 flex items-center justify-center text-sm text-zy-text-dim">
          暂无待审阅的变更
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full">
      <PanelHeader count={changes.length} onClose={onClose} />

      {/* 汇总统计 + 批量操作 */}
      <div className="flex items-center gap-3 px-3 py-2 border-b border-zy-border-soft bg-zy-bg-soft shrink-0">
        <span className="text-xs text-zy-text-dim">
          {summary.creates > 0 && `${summary.creates} 新建 · `}
          {summary.edits > 0 && `${summary.edits} 修改 · `}
          {summary.deletes > 0 && `${summary.deletes} 删除 · `}
          <span className="text-zy-green font-medium">+{summary.additions}</span>{' '}
          <span className="text-zy-danger font-medium">-{summary.deletions}</span>
        </span>
        <div className="flex-1" />
        <button
          onClick={handleRevertAll}
          className="btn-ghost h-7 px-3 text-xs flex items-center gap-1"
          title="撤销所有 AI 修改，恢复原文"
        >
          <RotateCcw className="w-3 h-3" />
          全部撤销
        </button>
        <button
          onClick={handleAcceptAll}
          className="btn-primary h-7 px-3 text-xs flex items-center gap-1"
          title="接受所有 AI 修改"
        >
          <Check className="w-3 h-3" />
          全部接受
        </button>
      </div>

      {/* 文件列表：每行点开右侧展开「改前→现在」总 diff */}
      <div className="flex-1 overflow-auto thin-scrollbar">
        {changes.map((change) => {
          const meta = getTypeMeta(change.type)
          const stats =
            change.type === 'create'
              ? { additions: change.newContent.split('\n').length, deletions: 0 }
              : change.type === 'delete'
                ? { additions: 0, deletions: change.oldContent.split('\n').length }
                : computeLineDiff(change.oldContent, change.newContent).stats
          const Icon = meta.icon
          const active = diffViewPath === change.path
          return (
            <div
              key={change.path}
              className={`group flex items-center gap-2 px-3 py-2 border-b border-zy-border-soft/50 transition-colors ${
                active ? 'bg-zy-accent/10' : 'hover:bg-zy-bg-elev/50'
              }`}
            >
              <Icon className={`w-3.5 h-3.5 shrink-0 ${meta.color}`} />
              <button
                onClick={() => handleView(change.path)}
                className="flex-1 min-w-0 text-left flex items-center gap-1"
                title="查看 diff 详情"
              >
                <code
                  className={`text-xs truncate ${
                    active ? 'text-zy-accent' : 'text-zy-text'
                  }`}
                >
                  {change.path}
                </code>
                <ChevronRight className="w-3 h-3 text-zy-text-dim opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
              <span className="text-xs text-zy-green font-medium shrink-0">+{stats.additions}</span>
              <span className="text-xs text-zy-danger font-medium shrink-0">-{stats.deletions}</span>
              <div className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                {change.type !== 'delete' && (
                  <button
                    onClick={() => handleRevertOne(change.path)}
                    className="btn-ghost h-6 w-6 p-0"
                    title="撤销此文件（恢复 AI 修改前）"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                )}
                <button
                  onClick={() => handleAcceptOne(change.path)}
                  className="btn-ghost h-6 w-6 p-0 text-zy-green"
                  title="接受此文件（保留修改）"
                >
                  <Check className="w-3 h-3" />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** 面板头部 */
function PanelHeader({ count, onClose }: { count: number; onClose: () => void }) {
  return (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-zy-border-soft bg-zy-bg-soft shrink-0">
      <span className="text-sm font-semibold text-zy-text">AI 变更审阅</span>
      {count > 0 && (
        <span className="text-xs text-zy-accent font-medium px-1.5 py-0.5 bg-zy-accent/20 rounded-md">
          {count} 个文件
        </span>
      )}
      <div className="flex-1" />
      <button onClick={onClose} className="btn-ghost h-7 w-7 p-0" title="关闭面板">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
