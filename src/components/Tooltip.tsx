import { useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * 全局自定义 Tooltip v2（2026-10 UI 项 3 修复）
 *
 * v1 痛点（用户反馈）：①无箭头（不像产品级 tooltip）；②absolute 定位在
 * overflow 容器（左侧目录栏等）内被裁切，气泡显示不全。
 *
 * v2 方案：createPortal 到 body + fixed 定位 + getBoundingClientRect 实时测位。
 * - 裁切根治：fixed 脱离所有 overflow 祖先（业界标准做法：Radix/Tippy/antd
 *   全部 portal 到 body——不是 CSS 能绕开的，必须换文档流位置）
 * - 箭头：CSS 三角（border 三透明一实色），随 side 自动转角
 * - 出现/消失：opacity 过渡 150ms；显示前按目标元素实时测位（resize/scroll
 *   不跟随——hover 目标本身滚动时指针已离开，重建成本高于收益）
 *
 * 用法：<Tooltip label="文案"><button/></Tooltip>
 * 多行传 multiline；贴底元素 side="top"（如底栏）；窄列右侧 side="right"。
 */
type Side = 'bottom' | 'top' | 'right'

export function Tooltip({
  label,
  children,
  side = 'bottom',
  multiline = false,
  className,
}: {
  label: string
  children: ReactNode
  side?: Side
  /** 多行文案：whitespace-pre-line + 左对齐（单行默认 nowrap 居中） */
  multiline?: boolean
  /** 透传到包裹元素的类（flex 布局承接 flex-1 等伸展语义，v1 遗留兼容） */
  className?: string
}) {
  const wrapRef = useRef<HTMLSpanElement>(null)
  const [rect, setRect] = useState<DOMRect | null>(null)

  const show = () => {
    const el = wrapRef.current
    if (el) setRect(el.getBoundingClientRect())
  }
  const hide = () => setRect(null)

  // 根元素用 span（inline-flex）：Markdown 文件路径 chip 等场景 Tooltip 处于 <p> 内，
  // div 嵌 p 是非法 DOM 嵌套（React hydration 告警 + 浏览器自动纠错可能拆散渲染）
  if (!label) return <span className={className} ref={wrapRef}>{children}</span>

  // 定位计算：锚点 = 目标元素 rect；气泡尺寸由内容决定，fixed 后二次校正交由
  // 浏览器渲染——箭头中心对齐目标中线（水平 side）或目标顶线（垂直 side）
  let posStyle: React.CSSProperties = {}
  let arrowCls = ''
  if (rect) {
    if (side === 'bottom') {
      posStyle = { left: rect.left + rect.width / 2, top: rect.bottom + 8 }
      arrowCls = 'bottom-full -translate-x-1/2 left-1/2 border-b-zy-bg-elev border-x-transparent border-t-transparent'
    } else if (side === 'top') {
      posStyle = { left: rect.left + rect.width / 2, top: rect.top - 8 }
      arrowCls = 'top-full -translate-x-1/2 left-1/2 border-t-zy-bg-elev border-x-transparent border-b-transparent'
    } else {
      posStyle = { left: rect.right + 8, top: rect.top + rect.height / 2 }
      // 箭头在气泡左缘（right-full 贴左描边）、三角朝左指向目标：
      // border-r 实色生成朝左三角（2026-10 修复：旧 left-full 把箭头放右缘背对目标）
      arrowCls = 'right-full -translate-y-1/2 top-1/2 border-r-zy-bg-elev border-y-transparent border-l-transparent'
    }
  }
  const anchorAlign = side === 'bottom'
    ? { transform: 'translateX(-50%)' }
    : side === 'top'
      // 顶向必须同时上移自身高度（translateY(-100%)），否则气泡顶边贴着锚点、
      // 气泡本体向下覆盖目标按钮无法点击（2026-10 反馈 #2：底栏按钮被气泡遮挡）
      ? { transform: 'translate(-50%, -100%)' }
      : { transform: 'translateY(-50%)' }

  return (
    <span
      ref={wrapRef}
      className={`inline-flex ${className ?? ''}`}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      {children}
      {rect &&
        createPortal(
          <span
            style={{ ...posStyle, ...anchorAlign }}
            className={`fixed z-[9999] max-w-[280px] rounded-md border border-zy-border-soft bg-zy-bg-elev px-2 py-1 text-[11px] leading-4 text-zy-text shadow-zy-sm ${
              multiline ? 'whitespace-pre-line text-left' : 'whitespace-nowrap'
            }`}
            role="tooltip"
          >
            {label}
            {/* 箭头：CSS 三角，指向目标元素 */}
            <span
              aria-hidden
              className={`absolute h-0 w-0 border-[5px] ${arrowCls}`}
            />
          </span>,
          document.body,
        )}
    </span>
  )
}
