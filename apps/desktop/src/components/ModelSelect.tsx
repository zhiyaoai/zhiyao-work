import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'

/**
 * 富下拉选择器（2026-10 设置页下拉 UI 优化）
 *
 * 原生 <select> 的 <option> 只支持纯文本，无法内嵌样式化标签（浏览器硬限制，
 * 仅 macOS Chrome 可对 option 局部着色且不可跨行内嵌元素）——积分倍率徽章
 * （灰底紫字）需要富内容承载，故按行业通行做法（Radix Select / shadcn /
 * antd Select 同思路）实现自定义下拉：
 * - 触发器 = 与 .input 同形态的按钮（尺寸 h-8，与旧 select 视觉无差）
 * - 浮层 = createPortal 到 body + fixed 定位（Tooltip v2 同防裁切策略，
 *   弹窗 overflow 容器不会裁切）
 * - 选项行 = 名称 + 右侧徽章（倍率/直连标识），选中项打勾 + 左缘指示
 * - 交互：点击外部/Esc 关闭；键盘 ↑↓ 移动、Enter 选中（对齐原生 select）
 */

export interface ModelOption {
  /** 选项值（String(id) / custom:<id> / auto / 空串） */
  value: string
  /** 主标签：模型名 */
  label: string
  /** 右侧徽章文案（如 "1x" / "2.5x"）；直连等非倍率标识也走此处 */
  badge?: string
  /** 徽章类型：倍率=紫字（计费提示），直连=中性灰字 */
  badgeTone?: 'multiplier' | 'neutral'
  /** 附加说明（如“（默认）”），拼在主标签后弱化显示 */
  suffix?: string
  /** 分组标题：渲染为不可选的小节头（自定义模型区） */
  group?: string
}

export function ModelSelect({
  value,
  options,
  onChange,
  placeholder = '请选择',
  disabled = false,
  className = '',
}: {
  value: string
  options: ModelOption[]
  onChange: (v: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [activeIdx, setActiveIdx] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const selected = options.find((o) => o.value === value)
  // 可选项索引（分组头不算）——键盘导航只在真实选项间移动
  const itemIdxs = options.map((o, i) => (o.group === undefined ? i : -1)).filter((i) => i >= 0)

  const close = () => setOpen(false)
  const toggle = () => {
    if (disabled) return
    const el = wrapRef.current
    if (!open && el) {
      setRect(el.getBoundingClientRect())
      setActiveIdx(Math.max(0, options.findIndex((o) => o.value === value)))
    }
    setOpen((o) => !o)
  }
  const pick = (v: string) => {
    onChange(v)
    close()
  }

  // 点击外部 / Esc 关闭（与原生 select 行为对齐）
  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node
      if (wrapRef.current?.contains(t) || listRef.current?.contains(t)) return
      close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // 键盘导航：↑↓ 移动、Enter 选中；移动时滚动到可视区
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const cur = itemIdxs.indexOf(activeIdx)
      const next = e.key === 'ArrowDown'
        ? Math.min(itemIdxs.length - 1, cur + 1)
        : Math.max(0, cur - 1)
      const target = itemIdxs[next] ?? itemIdxs[0]
      setActiveIdx(target)
      listRef.current?.querySelectorAll('[data-idx]')[next]?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const opt = options[activeIdx]
      if (opt && opt.group === undefined) pick(opt.value)
    }
  }

  // 浮层定位：优先向下展开；屏幕下方空间不足时向上
  let popStyle: React.CSSProperties = {}
  let popMaxH = 260
  if (rect) {
    const spaceBelow = window.innerHeight - rect.bottom - 8
    const spaceAbove = rect.top - 8
    const downward = spaceBelow >= 200 || spaceBelow >= spaceAbove
    popMaxH = Math.min(260, Math.max(160, downward ? spaceBelow : spaceAbove))
    popStyle = downward
      ? { left: rect.left, top: rect.bottom + 4, minWidth: rect.width }
      : { left: rect.left, bottom: window.innerHeight - rect.top + 4, minWidth: rect.width }
  }

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      {/* 触发器：与 .input 同形态（保持设置页控件视觉统一） */}
      <button
        type="button"
        disabled={disabled}
        onClick={toggle}
        onKeyDown={onKeyDown}
        className={`input h-8 w-full flex items-center justify-between gap-2 text-left text-xs ${
          open ? 'border-zy-accent' : ''
        } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="truncate text-zy-text">{selected ? selected.label : placeholder}</span>
          {selected?.suffix && <span className="shrink-0 text-zy-text-dim">{selected.suffix}</span>}
          {selected?.badge && (
            <span className="shrink-0 rounded bg-zy-bg-soft px-1 py-px text-[10px] font-medium text-zy-accent">
              {selected.badge}
            </span>
          )}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-zy-text-dim transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && rect &&
        createPortal(
          <div
            ref={listRef}
            style={popStyle}
            className="fixed z-[9999] overflow-y-auto thin-scrollbar rounded-md border border-zy-border-soft bg-zy-bg-elev py-1 shadow-zy-sm"
            role="listbox"
          >
            {options.map((o, i) =>
              o.group !== undefined ? (
                <div key={`g-${i}`} className="px-2.5 pt-1.5 pb-0.5 text-[10px] font-medium text-zy-text-dim">
                  {o.group}
                </div>
              ) : (
                <button
                  key={o.value}
                  type="button"
                  data-idx={i}
                  role="option"
                  aria-selected={o.value === value}
                  onClick={() => pick(o.value)}
                  onMouseEnter={() => setActiveIdx(i)}
                  className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors ${
                    o.value === value
                      ? 'bg-zy-bg-soft text-zy-text font-medium'
                      : activeIdx === i
                        ? 'bg-zy-bg-soft/60 text-zy-text'
                        : 'text-zy-text-soft'
                  }`}
                >
                  <Check
                    className={`w-3 h-3 shrink-0 ${o.value === value ? 'text-zy-accent' : 'opacity-0'}`}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {o.label}
                    {o.suffix && <span className="ml-1 text-zy-text-dim">{o.suffix}</span>}
                  </span>
                  {o.badge && (
                    <span
                      className={`shrink-0 rounded px-1.5 py-px text-[10px] font-medium ${
                        o.badgeTone === 'neutral'
                          ? 'bg-zy-bg-soft text-zy-text-dim'
                          : 'bg-zy-bg-soft text-zy-accent'
                      }`}
                    >
                      {o.badge}
                    </span>
                  )}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </div>
  )
}
