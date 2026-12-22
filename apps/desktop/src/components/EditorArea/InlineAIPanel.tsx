import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, X, Check, RotateCcw, Sparkles } from 'lucide-react'
import type { EditorView } from '@codemirror/view'
import { callLLMLightweight } from '@/store/useAIStore'
import { computeLineDiff, type DiffLine } from '@/lib/diff'
import { getLanguage } from '@/lib/fs'

/** 行内 AI（w3-2，对标 Cursor Ctrl+K）：选区 → 浮层输入指令 → AI 改写 → diff 预览 → 接受写回。
 *  AI 通道复用 callLLMLightweight（save=false 不污染对话历史、无 tools、mode 空串防提示词污染）。 */

const INLINE_AI_SYSTEM =
  '你是代码编辑助手。根据用户的改写指令修改给定代码，输出修改后的完整代码。\n' +
  '规则：\n' +
  '1. 只输出改写后的完整代码本身，不要输出任何解释、说明或 markdown 代码块标记\n' +
  '2. 保持原有代码风格（缩进、引号、命名习惯）\n' +
  '3. 不要添加指令未要求的新功能或注释\n' +
  '4. 若指令与代码语义冲突（如删除不存在的函数），输出最接近指令意图的合理结果'

/** diff 预览最大行数：超长改写截断展示，接受时仍写入完整结果 */
const MAX_DIFF_LINES = 60

interface InlineAIPanelProps {
  view: EditorView
  path: string
  /** 选区/目标行区间（文档绝对偏移） */
  from: number
  to: number
  originalText: string
  onClose: () => void
}

type Phase = 'input' | 'loading' | 'preview' | 'error'

export function InlineAIPanel({ view, path, from, to, originalText, onClose }: InlineAIPanelProps) {
  const [instruction, setInstruction] = useState('')
  const [phase, setPhase] = useState<Phase>('input')
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // 定位：选区起点视口坐标（相对编辑器容器；浮层挂在 CodeEditor 最外层 relative 容器内）。
  // 左右边界钳制：左不越过编辑区左边距，右不超出编辑器可视宽度
  useEffect(() => {
    const coords = view.coordsAtPos(from)
    const scroller = view.dom.closest('.cm-scroller') ?? view.dom
    const scrollerRect = scroller.getBoundingClientRect()
    if (coords) {
      const rawLeft = coords.left - scrollerRect.left
      const maxLeft = Math.max(8, scroller.clientWidth - 536)
      setPos({ top: coords.top - scrollerRect.top + 22, left: Math.min(Math.max(8, rawLeft), maxLeft) })
    }
  }, [view, from])

  // 打开时聚焦指令输入框
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const language = getLanguage(path) || 'text'

  const submit = async () => {
    const trimmed = instruction.trim()
    if (!trimmed) return
    setPhase('loading')
    setError('')
    // maxTokens 按选区规模估算：字符数/2（≈token 近似）+ 指令余量，上限 4000
    const maxTokens = Math.min(4000, Math.max(500, Math.ceil(originalText.length / 2) + 500))
    const prompt =
      `文件：${path}\n语言：${language}\n改写指令：${trimmed}\n\n需要改写的代码：\n${originalText}`
    try {
      const { text: out } = await callLLMLightweight(prompt, INLINE_AI_SYSTEM, maxTokens)
      // 剥离模型可能违规输出的 markdown 代码块围栏
      const cleaned = out.replace(/^```[\w-]*\n?/, '').replace(/\n?```\s*$/, '')
      if (!cleaned) {
        setError('AI 返回空结果，请检查模型配置或稍后重试')
        setPhase('error')
        return
      }
      setResult(cleaned)
      setPhase('preview')
    } catch (e) {
      setError((e as Error).message || '请求失败')
      setPhase('error')
    }
  }

  const apply = () => {
    view.dispatch({
      changes: { from, to, insert: result },
      selection: { anchor: from + result.length },
    })
    view.focus()
    onClose()
  }

  const retry = () => {
    setPhase('input')
    setInstruction('')
    setResult('')
    inputRef.current?.focus()
  }

  // diff 预览（仅 preview 阶段计算）
  const diffLines = useMemo<DiffLine[]>(
    () => (phase === 'preview' ? computeLineDiff(originalText, result).lines : []),
    [phase, originalText, result],
  )
  const truncated = diffLines.length > MAX_DIFF_LINES
  const shown = truncated ? diffLines.slice(0, MAX_DIFF_LINES) : diffLines
  const changedCount = diffLines.filter((l) => l.type !== 'equal').length

  // 键盘：Esc 关闭浮层并还焦点给编辑器
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      view.focus()
      onClose()
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      if (phase === 'input') void submit()
      else if (phase === 'preview') apply()
    }
  }

  return (
    <div
      ref={containerRef}
      data-inline-ai="1"
      className="absolute z-30 w-[520px] max-w-[92%] rounded-lg bg-zy-bg-soft border border-zy-border-soft shadow-2xl ring-1 ring-black/5 overflow-hidden animate-slide-down"
      style={{ top: pos.top, left: pos.left }}
      onKeyDown={onKeyDown}
    >
      {/* 指令输入区（input/error 阶段共用） */}
      {phase !== 'preview' && (
        <div className="flex items-start gap-2 p-2 border-b border-zy-border-soft">
          <Sparkles className="w-4 h-4 text-zy-accent shrink-0 mt-2" />
          <textarea
            ref={inputRef}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={phase === 'input' ? '描述改写指令…（Ctrl+Enter 提交，Esc 取消）' : ''}
            rows={phase === 'error' ? 2 : 3}
            disabled={phase === 'loading'}
            className="flex-1 bg-transparent outline-none border-none text-sm text-zy-text placeholder:text-zy-text-dim resize-none py-1"
          />
          {phase === 'loading' ? (
            <Loader2 className="w-4 h-4 text-zy-accent animate-spin shrink-0 mt-2" />
          ) : (
            <button
              onClick={() => void submit()}
              disabled={!instruction.trim()}
              className="btn-primary h-7 px-3 text-xs shrink-0 mt-1 disabled:opacity-40"
            >
              改写
            </button>
          )}
          <button onClick={onClose} className="btn-ghost h-6 w-6 p-0 shrink-0 mt-1" title="关闭 (Esc)">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 错误提示 */}
      {phase === 'error' && (
        <div className="px-3 py-2 text-xs text-zy-danger border-b border-zy-border-soft">
          {error}
          <button onClick={retry} className="ml-2 text-zy-accent hover:underline">
            重试
          </button>
        </div>
      )}

      {/* 目标代码摘要：指令阶段展示选区头部，让用户确认作用范围 */}
      {phase !== 'preview' && originalText && (
        <div className="px-3 py-1.5 max-h-[120px] overflow-y-auto thin-scrollbar text-[11px] font-mono text-zy-text-dim border-t border-zy-border-soft/50 whitespace-pre-wrap">
          {originalText.length > 400 ? originalText.slice(0, 400) + '\n…（共 ' + originalText.length + ' 字符）' : originalText}
        </div>
      )}

      {/* diff 预览 + 操作区 */}
      {phase === 'preview' && (
        <>
          <div className="max-h-[280px] overflow-y-auto thin-scrollbar text-[11px] font-mono leading-relaxed">
            {shown.map((line, i) => (
              <div
                key={i}
                className={
                  line.type === 'add'
                    ? 'px-2 bg-zy-green/10 text-zy-green whitespace-pre-wrap'
                    : line.type === 'del'
                      ? 'px-2 bg-zy-danger/10 text-zy-danger/90 whitespace-pre-wrap line-through decoration-zy-danger/40'
                      : 'px-2 text-zy-text-dim whitespace-pre-wrap'
                }
              >
                {line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  '}
                {line.text || ' '}
              </div>
            ))}
            {truncated && (
              <div className="px-2 py-1 text-zy-text-dim">… 预览已截断（共 {diffLines.length} 行），接受时写入完整结果</div>
            )}
          </div>
          <div className="flex items-center gap-2 px-2.5 py-2 border-t border-zy-border-soft">
            <span className="text-[11px] text-zy-text-dim">
              {changedCount > 0 ? `${changedCount} 处变更` : '内容无变化'}
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              <button onClick={retry} className="btn-ghost h-7 px-2.5 text-xs flex items-center gap-1">
                <RotateCcw className="w-3 h-3" />
                重新输入
              </button>
              <button
                onClick={apply}
                disabled={changedCount === 0}
                className="btn-primary h-7 px-3 text-xs flex items-center gap-1 disabled:opacity-40"
              >
                <Check className="w-3 h-3" />
                接受 (Ctrl+Enter)
              </button>
              <button onClick={onClose} className="btn-ghost h-7 w-7 p-0" title="放弃并关闭 (Esc)">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
