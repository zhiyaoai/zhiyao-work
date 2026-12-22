import { Check, X, ShieldAlert, FileX } from 'lucide-react'
import { classifyCommand } from '@/lib/tools'

/**
 * P1-2 / P1c: 命令审批卡片（从 AIPanel 提取为共享组件）
 * 状态存于 useAIStore.pendingCommandApproval（跨模式切换/组件卸载不丢失 resolve）；
 * AIPanel 与画板工作台 ChatDock 共同渲染（同一时刻只有一处挂载）。
 *
 * kind='delete'（第六十三轮 P0）：文件删除审批变体——dangerous 级不可逆操作
 * （delete_file 删用户文件），红色警示 + FileX 图标 + 「批准删除」按钮。
 */
export function CommandApprovalCard({
  command,
  kind = 'command',
  onApprove,
  onReject,
}: {
  command: string
  kind?: 'command' | 'delete'
  onApprove: () => void
  onReject: () => void
}) {
  if (kind === 'delete') {
    return (
      <div className="bg-zy-bg-elev/50 px-3 py-2.5 space-y-2 shrink-0 max-h-[280px] overflow-y-auto rounded-t-lg border-t border-zy-border-soft">
        <div className="flex items-center gap-1.5 text-xs text-zy-danger">
          <ShieldAlert className="w-3.5 h-3.5" />
          <span className="font-semibold">文件删除审批</span>
          <span className="text-zy-text-dim">(危险级 · 不可恢复)</span>
        </div>
        <div className="px-2 py-1.5 bg-zy-bg-soft rounded-md font-mono text-xs text-zy-danger break-all flex items-start gap-1.5">
          <FileX className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="break-all">{command}</span>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={onApprove} className="h-7 px-3 text-xs flex items-center gap-1 rounded-md bg-zy-danger/90 text-white hover:bg-zy-danger">
            <Check className="w-3 h-3" />
            批准删除
          </button>
          <button onClick={onReject} className="btn-ghost h-7 px-3 text-xs flex items-center gap-1">
            <X className="w-3 h-3" />
            拒绝
          </button>
        </div>
      </div>
    )
  }
  const level = classifyCommand(command)
  return (
    <div className="bg-zy-bg-elev/50 px-3 py-2.5 space-y-2 shrink-0 max-h-[280px] overflow-y-auto rounded-t-lg border-t border-zy-border-soft">
      <div className="flex items-center gap-1.5 text-xs text-zy-warning">
        <ShieldAlert className="w-3.5 h-3.5" />
        <span className="font-semibold">命令审批请求</span>
        <span className="text-zy-text-dim">({level === 'modify' ? '修改级' : '未知'})</span>
      </div>
      <div className="px-2 py-1.5 bg-zy-bg-soft rounded-md font-mono text-xs text-zy-green break-all">
        <span className="text-zy-text-dim">$</span> {command}
      </div>
      <div className="flex items-center gap-2">
        <button onClick={onApprove} className="btn-primary h-7 px-3 text-xs flex items-center gap-1">
          <Check className="w-3 h-3" />
          批准执行
        </button>
        <button onClick={onReject} className="btn-ghost h-7 px-3 text-xs flex items-center gap-1">
          <X className="w-3 h-3" />
          拒绝
        </button>
      </div>
    </div>
  )
}
