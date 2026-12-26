import { useEffect, useState } from 'react'
import { FolderOpen, ListChecks, BrainCircuit, Search, Sun, Moon, Monitor, GitBranch } from 'lucide-react'
import { useBoardStore, type BoardSideView } from '@/store/useBoardStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { resolveTheme } from '@/lib/theme'
import type { ThemeName } from '@/types'
import { Tooltip } from '@/components/Tooltip'

/** ActivityBar 导航项（demo .rail-btn）：四视图 + 任务角标预留 */
const VIEWS: Array<{ id: BoardSideView; icon: typeof FolderOpen; label: string }> = [
  { id: 'files', icon: FolderOpen, label: '目录' },
  { id: 'tasks', icon: ListChecks, label: '任务' },
  { id: 'context', icon: BrainCircuit, label: '上下文' },
  { id: 'search', icon: Search, label: '搜索' },
  { id: 'history', icon: GitBranch, label: '源代码管理' },
]

/** 主题切换循环顺序（demo Rail 底部：日夜切换钮） */
const THEME_CYCLE: ThemeName[] = ['zhiyaow-dark', 'github-light', 'auto']

/**
 * 画板工作台最左窄 Rail（demo v9 .rail 1:1）
 * - 56px 通栏：顶部 logo（44px 外框/34px 图标，与导航容器、侧栏卡片左对齐）
 * - 分段导航容器 .rail-nav：与侧栏卡片同背景/同描边/12px 圆角、同顶对齐（top:60px）
 *   ——点击异视图自动展开侧栏并切换；同视图再点收起（activateSideView 原逻辑）
 * - 底部：主题切换（夜间/日间/跟随系统三态循环），原头像菜单已移除
 *   （2026-10 布局：头像/积分/模型集中在顶栏右侧，用户菜单由顶栏头像承接）
 */
export function ActivityBar() {
  const sideView = useBoardStore((s) => s.sideView)
  const sideOpen = useBoardStore((s) => s.sideOpen)
  const activateSideView = useBoardStore((s) => s.activateSideView)
  const theme = useSettingsStore((s) => s.theme)
  const setTheme = useSettingsStore((s) => s.setTheme)
  const resolved = resolveTheme(theme)

  const nextTheme = () => {
    const idx = THEME_CYCLE.indexOf(theme)
    setTheme(THEME_CYCLE[(idx + 1) % THEME_CYCLE.length])
  }

  // 系统主题变化时（auto 态）重取解析值，保证图标实时
  const [, force] = useState(0)
  useEffect(() => {
    if (theme !== 'auto') return
    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const h = () => force((n) => n + 1)
    mql.addEventListener('change', h)
    return () => mql.removeEventListener('change', h)
  }, [theme])

  const themeIcon = theme === 'auto' ? Monitor : resolved === 'github-light' ? Sun : Moon
  const ThemeIcon = themeIcon
  const themeTip = theme === 'auto' ? '主题：跟随系统（点击切换）' : resolved === 'github-light' ? '主题：日间（点击切换）' : '主题：夜间（点击切换）'

  return (
    // P5 反馈#2：Rail 本体无背景（画布从底下透出，对标 demo .rail transparent），
    // 仅导航容器/主题钮自带面板底色；高度撑满悬浮层
    <div className="flex h-full w-14 shrink-0 flex-col items-center pb-3 pt-2">
      {/* 顶部 logo 已移至顶栏左侧（反馈#2：与项目标签同高 30px）。
          导航容器与侧栏卡片同顶对齐（同 top:10px 附近起） */}
      {/* 导航容器（P5 反馈#1）：
          - 侧栏收起：独立小卡（bg-soft + 描边 + 圆角），画布从 Rail 底下透出
          - 侧栏展开：去独立背景——与右侧展开的列表合并为同一张背景卡
            （背景由 BoardSidebar 浮卡左延承担，本容器透明只保留按钮） */}
      <nav
        aria-label="侧栏视图"
        className={`flex w-11 shrink-0 flex-col items-stretch gap-0.5 p-[3px] transition-colors ${
          sideOpen
            ? 'rounded-none border border-transparent bg-transparent'
            : 'rounded-xl border border-zy-border-soft bg-zy-bg-soft'
        }`}
      >
        {VIEWS.map((v) => {
          const active = sideOpen && sideView === v.id
          return (
            <Tooltip key={v.id} label={v.label} side="right">
              <button
                onClick={() => activateSideView(v.id)}
                aria-label={v.label}
                aria-pressed={active}
                // P5 反馈#1：选中态去白底去边框（只留 accent 图标高亮），
                // 无 border 抖动——展开/收起按钮位与 Rail 内间距恒定不变
                className={`relative flex h-[38px] w-[38px] items-center justify-center rounded-[9px] transition-colors [&_svg]:stroke-[1.6] ${
                  active
                    ? 'text-zy-accent'
                    : 'text-zy-text-dim hover:bg-zy-elev-hover/10 hover:text-zy-text'
                }`}
              >
                <v.icon className="h-[18px] w-[18px]" />
              </button>
            </Tooltip>
          )
        })}
      </nav>

      <div className="my-1.5 h-px w-4 bg-zy-border" aria-hidden="true" />

      {/* 底部主题切换（demo #themeToggle）：夜间→日间→跟随系统循环 */}
      <div className="mt-auto">
        <Tooltip label={themeTip} side="right">
          <button
            onClick={nextTheme}
            className="flex h-[38px] w-[38px] items-center justify-center rounded-[9px] text-zy-text-dim transition-colors hover:bg-zy-elev-hover/10 hover:text-zy-text [&_svg]:stroke-[1.6]"
            aria-label="切换主题"
          >
            <ThemeIcon className="h-[17px] w-[17px]" />
          </button>
        </Tooltip>
      </div>
    </div>
  )
}
