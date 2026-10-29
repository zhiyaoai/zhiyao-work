import { useState } from 'react'
import { HelpCircle } from 'lucide-react'
import { useAIStore } from '@/store/useAIStore'

/**
 * 对标 Trae 交互卡片：ask_user 工具触发后渲染可点击选项 + 补充输入
 * P1c 从 AIPanel 提取为共享组件（状态存于 useAIStore，AIPanel 与画板 ChatDock 共同渲染）。
 */
export function UserChoiceCard() {
  const pending = useAIStore((s) => s.pendingUserChoice)
  const resolveUserChoice = useAIStore((s) => s.resolveUserChoice)
  const [supplement, setSupplement] = useState('')
  if (!pending) return null
  // 兜底：防御性归一化 options，避免上层传入非数组导致 .map 崩溃黑屏
  const options = Array.isArray(pending.options)
    ? pending.options.map((o) => String(o)).filter((s) => s.length > 0)
    : typeof pending.options === 'string'
      ? [pending.options]
      : []
  return (
    <div className="bg-zy-bg-elev px-3 py-3 space-y-2 shrink-0 max-h-[300px] overflow-y-auto rounded-t-lg border-t border-zy-border-soft">
      <div className="flex items-start gap-2">
        <HelpCircle className="w-4 h-4 text-zy-blue mt-0.5 shrink-0" />
        <p className="text-sm text-zy-text">{pending.question}</p>
      </div>
      {options.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {options.map((opt, i) => (
            <button
              key={i}
              onClick={() => resolveUserChoice(opt)}
              className="text-left text-sm px-3 py-2 rounded-md border border-zy-border-soft hover:border-zy-blue hover:bg-zy-blue/10 text-zy-text-soft hover:text-zy-text transition-colors"
            >
              {opt}
            </button>
          ))}
        </div>
      )}
      {pending.allowSupplement && (
        <div className="flex gap-1.5">
          <input
            type="text"
            value={supplement}
            onChange={(e) => setSupplement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && supplement.trim()) {
                resolveUserChoice(supplement.trim())
                setSupplement('')
              }
            }}
            placeholder="补充说明..."
            className="flex-1 text-sm px-2.5 py-1.5 rounded-md border border-zy-border-soft bg-zy-bg text-zy-text placeholder:text-zy-text-dim focus:outline-none focus:border-zy-blue"
          />
          <button
            onClick={() => {
              if (supplement.trim()) {
                resolveUserChoice(supplement.trim())
                setSupplement('')
              }
            }}
            className="text-sm px-3 py-1.5 rounded-md bg-zy-blue/20 text-zy-blue hover:bg-zy-blue/30 transition-colors"
          >
            提交
          </button>
        </div>
      )}
      {/* P2-15 修复：增加取消/跳过按钮，避免问答卡片永久残留 */}
      {/* P2 修复（2026-09，T-7）：跳过不再发送空串——空 user 消息会让模型困惑，
          改发显式占位说明，模型据此明确"继续当前任务而非等待回答" */}
      <button
        onClick={() => resolveUserChoice('（用户跳过了此问题，请基于现有信息继续当前任务）')}
        className="px-3 h-7 rounded-md text-xs text-zy-text-dim hover:text-zy-text hover:bg-zy-bg-elev transition-colors"
        title="跳过此问题"
      >
        跳过
      </button>
    </div>
  )
}
