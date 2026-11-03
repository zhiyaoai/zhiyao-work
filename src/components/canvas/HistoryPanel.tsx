/**
 * 修改历史时间线（P3A 重设计 2026-10-30）
 *
 * 与「AI 变更审阅」弹窗的分工（用户决策 2026-10-30）：
 * - 审阅弹窗（ChangesPanel）：只做 diff 审阅——文件级总 diff（改前→现在）、
 *   逐文件/全部接受与撤销。不承担时间线职责
 * - 本面板（源代码管理）：只做回滚锚点——按「一次对话 = 一轮」分组，组头
 *   「第 N 轮 + 时间 + 撤回到该轮」，组内只读展示该轮修改过的文件路径
 *
 * 撤回语义：撤回到第 N 轮 = 保留该轮及之前的修改，撤销其后所有轮次
 * （rollbackToCheckpoint 差异收敛 + 其后 checkpoint 删除）。
 * 基线数据天然来自快照（不随后续修改刷新），符合「每一轮内容固定」的验收规则。
 */
import { useEffect, useMemo, useState } from 'react'
import { RotateCcw, History as HistoryIcon } from 'lucide-react'
import { useDialogStore } from '@/store/useDialogStore'
import {
  getCheckpoints,
  rollbackToCheckpoint,
  subscribeCheckpoints,
  type Checkpoint,
} from '@/lib/checkpoint'
import type { FileChange } from '@/types'

export function HistoryPanel() {
  const [cps, setCps] = useState<Checkpoint[]>([])
  const [rollingId, setRollingId] = useState<string | null>(null)

  useEffect(() => {
    const sync = () => setCps(getCheckpoints())
    sync()
    return subscribeCheckpoints(sync)
  }, [])

  // 按「一次对话」归组为轮（过滤 pre-rollback 快照——撤回动作自身产物，不算一轮）
  const rounds = useMemo(() => {
    const effective = cps
      .filter((c) => c.reason !== 'pre-rollback')
      .sort((a, b) => a.seq - b.seq)
    const groups: Checkpoint[][] = []
    for (const cp of effective) {
      const last = groups[groups.length - 1]
      if (last && cp.sendId !== null && last[0].sendId === cp.sendId) {
        last.push(cp)
      } else {
        groups.push([cp])
      }
    }
    return groups.map((group, i) => {
      const last = group[group.length - 1]
      // 轮文件 = 该对话内出现过变更的全部文件（跨批次并集，只读展示）
      const seen = new Map<string, FileChange['type']>()
      for (const cp of group) {
        for (const p of Object.keys(cp.files)) {
          seen.set(p, (last.files[p] ?? cp.files[p]).type)
        }
      }
      const files = [...seen.entries()].map(([path, type]) => ({ path, type }))
      return { cp: last, roundNo: i + 1, files }
    }).filter((r) => r.files.length > 0)
  }, [cps])

  const fmtTime = (ts: number) => {
    const d = new Date(ts)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
  }

  const handleRevert = async (round: (typeof rounds)[number]) => {
    if (rollingId) return
    const laterPaths = new Set(
      rounds.filter((r) => r.roundNo > round.roundNo).flatMap((r) => r.files.map((f) => f.path)),
    )
    const msg = laterPaths.size > 0
      ? `将撤销第 ${round.roundNo} 轮之后的所有修改（涉及 ${laterPaths.size} 个文件），保留第 ${round.roundNo} 轮及更早的修改。确定撤回？`
      : `这是最近一轮。撤回将把第 ${round.roundNo} 轮之后的修改还原（当前无更晚的轮次）。确定撤回？`
    const ok = await useDialogStore.getState().askConfirm({
      title: `撤回到第 ${round.roundNo} 轮之后`,
      message: msg,
    })
    if (!ok) return
    setRollingId(round.cp.id)
    try {
      const { restored, failed, skipped } = await rollbackToCheckpoint(round.cp.id)
      if (failed.length > 0 || skipped.length > 0) {
        const parts: string[] = []
        if (failed.length > 0) parts.push(`失败 ${failed.length} 个：${failed.join('、')}`)
        if (skipped.length > 0) parts.push(`二进制文件无法自动撤回（请手动处理）：${skipped.join('、')}`)
        await useDialogStore.getState().askAlert({
          title: '部分文件撤回未完成',
          message: `${parts.join('\n')}\n其余 ${restored.length} 个已恢复到第 ${round.roundNo} 轮结束时的状态。`,
        })
      }
    } catch (e) {
      await useDialogStore.getState().askAlert({ title: '撤回失败', message: (e as Error).message })
    } finally {
      setRollingId(null)
    }
  }

  if (rounds.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
        <HistoryIcon className="h-6 w-6 text-zy-text-dim/60" />
        <p className="text-xs text-zy-text-dim">
          暂无修改记录——AI 每次对话的修改会按轮记录在这里，可随时撤回到某一轮
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col">
      {/* 最新轮在上 */}
      {[...rounds].reverse().map((r) => (
        <div key={r.cp.id} className="border-b border-zy-border-soft/50 px-2 py-2">
          {/* 组头：轮次 + 时间 + 撤回按钮 */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-zy-text">第 {r.roundNo} 轮修改</span>
            <span className="text-[10px] text-zy-text-dim">{fmtTime(r.cp.createdAt)}</span>
            <div className="flex-1" />
            {r.roundNo < rounds.length && (
              <button
                disabled={rollingId === r.cp.id}
                onClick={() => handleRevert(r)}
                className="btn-ghost h-5 px-1.5 text-[10px] flex items-center gap-1 disabled:opacity-50"
                title={`撤销第 ${r.roundNo} 轮之后的所有修改（保留该轮）`}
              >
                {rollingId === r.cp.id ? (
                  <RotateCcw className="h-3 w-3 animate-spin" />
                ) : (
                  <RotateCcw className="h-3 w-3" />
                )}
                撤回
              </button>
            )}
          </div>
          {/* 组内：该轮修改过的文件（只读） */}
          <div className="mt-1 flex flex-col gap-0.5">
            {r.files.map((f) => (
              <div key={f.path} className="flex items-center gap-1.5 px-1 py-0.5" title={f.path}>
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    f.type === 'create'
                      ? 'bg-zy-green'
                      : f.type === 'delete'
                        ? 'bg-zy-danger'
                        : 'bg-zy-accent'
                  }`}
                />
                <span className="truncate text-[10px] text-zy-text-soft">{f.path}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
      <p className="px-3 py-2 text-[10px] leading-relaxed text-zy-text-dim">
        一次对话记为一轮；「撤回」撤销该轮之后的所有增删改（该轮保留）。
      </p>
    </div>
  )
}
