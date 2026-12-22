/* 自定义画板边组件（P0-3 变量引用显式化）
 *
 * 对标 Midjourney --cref/--sref/--cw/--sw：把"边类型 + 权重"显式化到画板连接线上。
 * - 连线中点显示药丸标签：彩色点 + 类型名 + 权重（如 "角色·80"）
 * - 点击齿轮展开面板：可切换 edgeType（上下文/角色/风格/场景/道具/参考图）+ 权重滑块
 * - 不同 edgeType 用不同颜色，与 image 节点的命名 source handle 颜色一一对应
 * - 易用性（2026-09）：参考边改细实线 1.4px（旧 6 3 虚线在节点密集时视觉噪声大）；
 *   悬停/选中时叠加"极光光束"流动层——底层轨道半透明 + 上层高亮短段沿线流动
 *   （dash 偏移动画），上下游连接关系一眼可辨
 */
import { useState } from 'react'
import { Settings2 } from 'lucide-react'
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
} from '@xyflow/react'
import type { CanvasEdgeType } from '@/lib/canvas/types'
import { useBoardStore } from '@/store/useBoardStore'

/** 所有画板边统一使用的 React Flow edge.type（区别于默认 bezier） */
export const EDGE_TYPE = 'canvas'

/** 边类型元数据：标签 / 缩写 / 颜色 —— 颜色贯穿 source handle、连线、药丸标签 */
export const EDGE_META: Record<CanvasEdgeType, { label: string; short: string; color: string }> = {
  character: { label: '角色参考', short: '角色', color: '#ec4899' },
  style: { label: '风格参考', short: '风格', color: '#a855f7' },
  scene: { label: '场景参考', short: '场景', color: '#14b8a6' },
  prop: { label: '道具参考', short: '道具', color: '#f97316' },
  reference: { label: '参考图', short: '参考', color: '#3b82f6' },
  continuity: { label: '连续性锚定', short: '连续', color: '#eab308' },
  context: { label: '上下文', short: '上下文', color: 'rgba(255,255,255,0.55)' },
  /** R72 镜头序列：成片时间轴顺序边（实线视觉，区别于参考边虚线） */
  shot: { label: '镜头顺序', short: '镜头', color: '#22d3ee' },
}

/** image/video 节点右侧的命名 source handle 列表（顺序决定垂直排列）。
 * 从对应 handle 拉出的连线即携带该 edgeType，onConnect 据 sourceHandle 推断。
 *
 * 2026-11-06 定稿：全部语义手柄常驻显示（原"展开手柄 hover/选中渐显"已按
 * 用户反馈"不要悬停展示"移除，always 字段随之删除）。
 */
export interface CanvasSourceHandle {
  id: CanvasEdgeType
  label: string
  color: string
  /** 仅 video 节点显示 */
  videoOnly?: boolean
}

export const CANVAS_SOURCE_HANDLES: CanvasSourceHandle[] = [
  { id: 'character', label: '角色参考', color: EDGE_META.character.color },
  { id: 'continuity', label: '连续性锚定', color: EDGE_META.continuity.color },
  { id: 'shot', label: '镜头顺序', color: EDGE_META.shot.color, videoOnly: true },
  { id: 'style', label: '风格参考', color: EDGE_META.style.color },
  { id: 'scene', label: '场景参考', color: EDGE_META.scene.color },
  { id: 'prop', label: '道具参考', color: EDGE_META.prop.color },
  { id: 'reference', label: '参考图', color: EDGE_META.reference.color },
]

/** 手柄颜色查找（context 等已不在手柄列表中的类型从此取色，不依赖数组下标） */
export const CONTEXT_EDGE_COLOR = EDGE_META.context.color

/** 供颜色解析统一使用的查找函数：手柄列表优先，context 走常量回退 */
export function handleColorOf(edgeType: string): string {
  return CANVAS_SOURCE_HANDLES.find((h) => h.id === edgeType)?.color ?? CONTEXT_EDGE_COLOR
}

const ALL_EDGE_TYPES: CanvasEdgeType[] = ['context', 'character', 'style', 'scene', 'prop', 'reference', 'continuity', 'shot']

export function CanvasEdge({
  id,
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  selected,
}: EdgeProps) {
  const updateEdgeData = useBoardStore((s) => s.updateEdgeData)
  const [open, setOpen] = useState(false)
  const d = (data as Record<string, unknown> | undefined) ?? {}
  const edgeType = (d.edgeType as CanvasEdgeType) ?? 'context'
  const weight = typeof d.weight === 'number' ? d.weight : 100
  const meta = EDGE_META[edgeType] ?? EDGE_META.context

  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  })

  // P0 修复（2026-09）：走 boardStore action（落盘 + refLines 重算 + 不被回滚），
  // 旧 useReactFlow().setEdges 直改内部 state 在受控模式下会被 store 更新覆盖
  const update = (patch: Partial<{ edgeType: CanvasEdgeType; weight: number }>) => {
    updateEdgeData(id, patch)
  }

  // 易用性（2026-09）：悬停/选中时叠加极光流动层。React Flow 交互边默认
  // interactionWidth=20 捕获悬停（粗透明描边承载事件），鼠标易命中；
  // selected 由 store 驱动（点线选中同效）。流动层 = 底层轨道半透明 +
  // 上层 wf-edge-flow 短段沿路径流动（CSS dash 动画 + drop-shadow 光晕，
  // currentColor 取边色——极光感来自光晕渐隐尾部）
  const [hovered, setHovered] = useState(false)
  const glowing = hovered || selected

  return (
    <>
      {/* 悬停/选中光效层：半透明宽轨道（模糊底）+ 流动光束（上层） */}
      {glowing && (
        <>
          <path d={path} fill="none" stroke={meta.color} strokeWidth={7} strokeOpacity={0.18} strokeLinecap="round" style={{ pointerEvents: 'none' }} />
          <path d={path} fill="none" className="wf-edge-flow" stroke={meta.color} strokeWidth={2.4} strokeLinecap="round" style={{ pointerEvents: 'none' }} />
        </>
      )}
      {/* 全部边统一细实线 0.8px（2026-09 用户决策：shot 与参考边同租，仅靠颜色区分） */}
      <BaseEdge
        path={path}
        markerEnd={markerEnd}
        style={{
          stroke: meta.color,
          strokeWidth: edgeType === 'shot' ? 1.2 : 0.8,
        }}
        className="transition-[stroke-width] duration-150"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      />
      <EdgeLabelRenderer>
        <div
          className="nodrag nopan absolute flex items-center gap-1 rounded-full border border-zy-border bg-zy-bg-elev px-1.5 py-0.5 text-[10px] text-zy-text-soft shadow-md"
          style={{
            transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            // P0 修复（2026-09）：EdgeLabelRenderer 渲染层容器为 pointer-events:none
            // （React Flow 防挡画布设计），官方要求可交互标签元素必须显式开启
            // pointerEvents:'all'——旧版没设，齿轮按钮点击事件全部穿透，面板从未打开过
            pointerEvents: 'all',
          }}
        >
          <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} />
          <span>{edgeType === 'shot' ? `镜头序·${weight}` : `${meta.short}·${weight}`}</span>
          {/* U4（2026-11-04）：齿轮仅 hover 边/选中时显示——常显时每条边一个
              齿轮视觉噪音大（画板 20 边 = 20 个齿轮）；hover/选中才是编辑意图态 */}
          {(hovered || selected || open) && (
            <button
              className="ml-0.5 text-zy-text-dim hover:text-zy-text"
              onClick={(e) => {
                e.stopPropagation()
                setOpen((v) => !v)
              }}
              title="编辑边类型与权重"
            >
              <Settings2 className="w-3 h-3" />
            </button>
          )}
          {open && (
            <div
              className="absolute left-1/2 top-full z-50 mt-1 w-40 -translate-x-1/2 rounded-lg border border-zy-border bg-zy-bg-elev p-2 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-1.5 grid grid-cols-2 gap-1">
                {ALL_EDGE_TYPES.map((t) => (
                  <button
                    key={t}
                    className={`flex items-center gap-1 rounded px-1.5 py-1 text-[10px] ${
                      edgeType === t ? 'bg-zy-accent/15 text-zy-accent' : 'text-zy-text-soft hover:bg-zy-bg-soft'
                    }`}
                    onClick={() => update({ edgeType: t })}
                  >
                    <span
                      className="inline-block h-2 w-2 rounded-full"
                      style={{ background: EDGE_META[t].color }}
                    />
                    {EDGE_META[t].short}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={weight}
                  onChange={(e) => update({ weight: Number(e.target.value) })}
                  className="h-1 flex-1 accent-[rgb(var(--zy-accent))]"
                />
                <span className="w-7 text-right text-[10px] text-zy-text-dim">{weight}</span>
              </div>
            </div>
          )}
        </div>
      </EdgeLabelRenderer>
    </>
  )
}
