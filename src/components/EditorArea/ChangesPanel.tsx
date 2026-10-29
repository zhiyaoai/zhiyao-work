/**
 * 多文件变更批量预览面板
 *
 * 对标 Trae：AI 一次对话修改多个文件后，统一展示所有变更，
 * 支持逐个查看 diff、一键全部接受、一键全部撤销。
 */
import { useEffect, useMemo, useState } from 'react'
import { Check, RotateCcw, X, FilePlus, FileEdit, FileX, ChevronRight, History, Camera } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useDialogStore } from '@/store/useDialogStore'
import { computeLineDiff } from '@/lib/diff'
import {
  getCheckpoints,
  rollbackToCheckpoint,
  subscribeCheckpoints,
  type Checkpoint,
} from '@/lib/checkpoint'
import type { FileChange } from '@/types'

interface ChangesPanelProps {
  /** 关闭面板 */
  onClose: () => void
}

export function ChangesPanel({ onClose }: ChangesPanelProps) {
  const fileChanges = useAppStore((s) => s.fileChanges)
  const clearAllFileChanges = useAppStore((s) => s.clearAllFileChanges)
  const revertAllFileChanges = useAppStore((s) => s.revertAllFileChanges)
  const clearFileChange = useAppStore((s) => s.clearFileChange)
  const revertFileChange = useAppStore((s) => s.revertFileChange)
  const setDiffViewPath = useAppStore((s) => s.setDiffViewPath)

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
    // 只切 diffViewPath 不关面板：两种宿主（经典 EditorArea / 画板浮层）都按
    // diffViewPath 三元优先渲染 DiffView，面板关掉再开才能看 diff 就是 onClose() 画蛇添足所致
    setDiffViewPath(path)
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
    clearAllFileChanges()
    onClose()
  }

  const handleRevertAll = async () => {
    await revertAllFileChanges()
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

      {/* P3A（gap-roadmap）：步骤级回溯时间线——工具批次边界自动打点，点击回滚到该时刻 */}
      <CheckpointTimeline />

      {/* 变更文件列表 */}
      <div className="flex-1 overflow-auto">
        {changes.map((change) => {
          const meta = getTypeMeta(change.type)
          const stats =
            change.type === 'create'
              ? { additions: change.newContent.split('\n').length, deletions: 0 }
              : change.type === 'delete'
                ? { additions: 0, deletions: change.oldContent.split('\n').length }
                : computeLineDiff(change.oldContent, change.newContent).stats
          const Icon = meta.icon
          return (
            <div
              key={change.path}
              className="group flex items-center gap-2 px-3 py-2 border-b border-zy-border-soft/50 hover:bg-zy-bg-elev/50 transition-colors"
            >
              <Icon className={`w-3.5 h-3.5 shrink-0 ${meta.color}`} />
              <button
                onClick={() => handleView(change.path)}
                className="flex-1 min-w-0 text-left flex items-center gap-1"
                title="查看 diff 详情"
              >
                <code className="text-xs text-zy-text truncate">{change.path}</code>
                <ChevronRight className="w-3 h-3 text-zy-text-dim opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
              <span className="text-xs text-zy-green font-medium shrink-0">+{stats.additions}</span>
              <span className="text-xs text-zy-danger font-medium shrink-0">-{stats.deletions}</span>
              <div className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                {change.type !== 'delete' && (
                  <button
                    onClick={() => handleRevertOne(change.path)}
                    className="btn-ghost h-6 w-6 p-0"
                    title="撤销此文件"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                )}
                <button
                  onClick={() => handleAcceptOne(change.path)}
                  className="btn-ghost h-6 w-6 p-0 text-zy-green"
                  title="接受此文件"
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
      <FileEdit className="w-4 h-4 text-zy-accent" />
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

/**
 * P3A（gap-roadmap 2026-10-28）：步骤级回溯时间线
 * - AI 任务执行期间，每个含文件写入的工具批次边界自动打 checkpoint
 * - 点击任意 checkpoint = 回滚到该时刻（回滚前自动再打点，可撤销回滚）
 * - 折叠态默认收起（一行入口），不打扰常规审阅流
 */
function CheckpointTimeline() {
  const [open, setOpen] = useState(false)
  const [cps, setCps] = useState<Checkpoint[]>([])
  const [rolling, setRolling] = useState(false)

  useEffect(() => {
    const sync = () => setCps(getCheckpoints())
    sync()
    return subscribeCheckpoints(sync)
  }, [])

  if (cps.length === 0) return null

  const fmtTime = (ts: number) => {
    const d = new Date(ts)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  }

  const handleRollback = async (cp: Checkpoint) => {
    if (rolling) return
    const ok = await useDialogStore.getState().askConfirm({
      title: '回滚到该步骤',
      message: `将把 ${Object.keys(cp.files).length} 个文件恢复到「${cp.label}」时刻（${fmtTime(cp.createdAt)}）的状态。\n回滚前会自动保存当前快照，可再次撤销回滚。确定继续？`,
    })
    if (!ok) return
    setRolling(true)
    try {
      const { restored, failed } = await rollbackToCheckpoint(cp.id)
      if (failed.length > 0) {
        await useDialogStore.getState().askAlert({
          title: '部分文件回滚失败',
          message: `失败 ${failed.length} 个：${failed.join('、')}\n成功的 ${restored.length} 个已恢复。`,
        })
      }
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '回滚失败', message: (e as Error).message })
    } finally {
      setRolling(false)
    }
  }

  return (
    <div className="border-b border-zy-border-soft/50 bg-zy-bg-soft/40">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-zy-bg-elev/50"
      >
        <History className="h-3.5 w-3.5 text-zy-accent" />
        <span className="text-[11px] font-medium text-zy-text-soft">
          回溯时间线
        </span>
        <span className="rounded-full bg-zy-accent/15 px-1.5 text-[10px] font-medium text-zy-accent">
          {cps.length}
        </span>
        <ChevronRight
          className={`ml-auto h-3.5 w-3.5 text-zy-text-dim transition-transform ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open && (
        <div className="max-h-44 overflow-y-auto px-3 pb-2 thin-scrollbar">
          {cps.map((cp, i) => (
            <button
              key={cp.id}
              disabled={rolling}
              onClick={() => handleRollback(cp)}
              className={`flex w-full items-start gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-zy-elev-hover/10 disabled:opacity-50 ${
                i === 0 ? 'bg-zy-accent/5' : ''
              }`}
              title="回滚到该步骤"
            >
              <Camera className="mt-0.5 h-3 w-3 shrink-0 text-zy-text-dim" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11px] text-zy-text">{cp.label}</div>
                <div className="text-[10px] text-zy-text-dim">
                  {fmtTime(cp.createdAt)} · {Object.keys(cp.files).length} 个文件基线
                  {cp.reason === 'pre-rollback' && ' · 回滚前快照'}
                </div>
              </div>
              <RotateCcw className="mt-0.5 h-3 w-3 shrink-0 text-zy-text-dim" />
            </button>
          ))}
          <p className="mt-1 px-1.5 text-[10px] leading-relaxed text-zy-text-dim">
            AI 每次文件写入批次自动留点；点击任意时间点回滚（回滚前自动保存快照，可再撤销）。
          </p>
        </div>
      )}
    </div>
  )
}
