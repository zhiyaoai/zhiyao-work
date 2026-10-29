/**
 * Worktree 待合入变更卡片（gap-roadmap P3B · 2026-10-28）
 *
 * 隔离执行的任务完成后浮现在对话坞上方：
 * - 展示 worktree 相对主分支的变更清单（文件列表 + diff stat）
 * - 「合入」= merge 到主分支（冲突时提示手动处理）；「放弃」= 清理 worktree + 分支
 * - 多个待合入任务纵向排列（并行任务各自一张卡）
 */

import { useEffect, useState } from 'react'
import { GitMerge, X, Check, FileCode2, Loader2, ShieldAlert } from 'lucide-react'
import {
  getPendingWorktrees,
  mergePendingWorktree,
  discardPendingWorktree,
  subscribePendingWorktrees,
  type PendingWorktree,
} from '@/lib/worktree'
import { useDialogStore } from '@/store/useDialogStore'

export function WorktreeMergeCard() {
  const [items, setItems] = useState<PendingWorktree[]>([])
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    const sync = () => setItems(getPendingWorktrees())
    sync()
    return subscribePendingWorktrees(sync)
  }, [])

  if (items.length === 0) return null

  const handleMerge = async (rec: PendingWorktree) => {
    if (busy) return
    const ok = await useDialogStore.getState().askConfirm({
      title: '合入隔离变更',
      message: `将任务 ${rec.taskId} 在隔离工作区的 ${rec.files.length} 个文件变更合入主工作区（git merge）。确定继续？`,
    })
    if (!ok) return
    setBusy(rec.taskId)
    try {
      const res = await mergePendingWorktree(rec.taskId)
      if (!res.ok) {
        await useDialogStore.getState().askAlert({
          title: res.conflict ? '合并冲突' : '合入失败',
          message: res.error ?? '未知错误',
        })
      }
    } finally {
      setBusy(null)
    }
  }

  const handleDiscard = async (rec: PendingWorktree) => {
    if (busy) return
    const ok = await useDialogStore.getState().askConfirm({
      title: '放弃隔离变更',
      message: `将删除任务 ${rec.taskId} 的隔离工作区与 ${rec.files.length} 个文件变更（不可恢复）。确定放弃？`,
      danger: true,
    })
    if (!ok) return
    setBusy(rec.taskId)
    try {
      await discardPendingWorktree(rec.taskId)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="pointer-events-auto flex flex-col gap-2">
      {items.map((rec) => (
        <div
          key={rec.taskId}
          className="mx-auto w-full max-w-[560px] rounded-xl border border-zy-border bg-zy-bg-soft p-3 shadow-lg backdrop-blur-sm"
        >
          <div className="flex items-center gap-2">
            <GitMerge className="h-4 w-4 shrink-0 text-zy-accent" />
            <span className="text-xs font-semibold text-zy-text">隔离任务待合入</span>
            <span className="rounded-full bg-zy-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-zy-accent">
              {rec.files.length} 个文件
            </span>
            <span className="truncate text-[10px] text-zy-text-dim" title={rec.branch}>
              {rec.branch}
            </span>
          </div>

          {/* 变更清单（最多 5 行 + 省略） */}
          <div className="mt-2 max-h-24 overflow-y-auto rounded-md bg-zy-bg-elev/40 px-2 py-1.5 thin-scrollbar">
            {rec.files.slice(0, 5).map((f) => (
              <div key={f} className="flex items-center gap-1.5 py-0.5">
                <FileCode2 className="h-3 w-3 shrink-0 text-zy-text-dim" />
                <code className="truncate text-[11px] text-zy-text-soft">{f}</code>
              </div>
            ))}
            {rec.files.length > 5 && (
              <div className="py-0.5 text-[10px] text-zy-text-dim">… 其余 {rec.files.length - 5} 个文件</div>
            )}
          </div>

          <div className="mt-2 flex items-center gap-2">
            <div className="min-w-0 flex-1 truncate font-mono text-[10px] text-zy-text-dim" title={rec.stat}>
              {rec.stat.split('\n').pop() ?? ''}
            </div>
            <button
              disabled={busy === rec.taskId}
              onClick={() => handleDiscard(rec)}
              className="btn-ghost h-7 px-2.5 text-[11px] disabled:opacity-50"
            >
              <X className="h-3 w-3" />
              放弃
            </button>
            <button
              disabled={busy === rec.taskId}
              onClick={() => handleMerge(rec)}
              className="btn-primary h-7 px-2.5 text-[11px] disabled:opacity-50"
            >
              {busy === rec.taskId ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Check className="h-3 w-3" />
              )}
              合入主工作区
            </button>
          </div>

          <div className="mt-1.5 flex items-center gap-1 text-[10px] text-zy-text-dim">
            <ShieldAlert className="h-3 w-3 shrink-0" />
            隔离执行的任务未直接改动主工作区——合入前主工作区保持原样
          </div>
        </div>
      ))}
    </div>
  )
}
