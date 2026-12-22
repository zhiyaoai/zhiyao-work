import { useCallback, useEffect, useRef } from 'react'
import { useBoardStore } from '@/store/useBoardStore'
import { useAppStore } from '@/store/useAppStore'
import { FilePlus, FolderPlus, RefreshCw } from 'lucide-react'
import { ProjectTree } from './ProjectTree'
import { TasksView, ContextView, SessionsView, WorkflowQueueView } from './SideViews'
import { GlobalSearchPanel } from '@/components/EditorArea/GlobalSearchPanel'
import { HistoryPanel } from './HistoryPanel'

const VIEW_TITLES: Record<string, string> = {
  files: '目录',
  tasks: '任务',
  context: '上下文',
  search: '搜索',
  history: '源代码管理',
}

/** 文件树操作事件桥（2026-09）：标题行图标与 ProjectTree 内部状态解耦——
 *  BoardSidebar 派发 window 自定义事件，ProjectTree 监听后执行行内新建/
 *  刷新（creating/renaming 状态都在树组件内，跨组件传 props 会撕裂重命名等逻辑） */
export const TREE_ACTION_EVENT = 'zy-tree-action'
export type TreeActionKind = 'create-file' | 'create-dir' | 'refresh' | 'open-dir'
function emitTreeAction(kind: TreeActionKind) {
  window.dispatchEvent(new CustomEvent(TREE_ACTION_EVENT, { detail: { kind } }))
}

/**
 * 画板侧栏（P1b + 2026-10 demo v9 浮卡化）
 * - files：工作目录文件树（打开状态看目录圆点）+ 运行会话区（PRD §5.6：
 *   上半磁盘真相 / 下半运行会话虚线分隔，无会话折叠仅留入口）
 * - tasks：任务会话列表（按 mode 隔离，与主界面 TaskSwitcher 同源）
 * - context：用户偏好/记忆条目管理（与设置 MemorySettingsTab 同 API）
 * - P4 修复：宽度可拖拽（右缘 sash，180~480，boardStore.sidebarWidth 持久化）
 * - demo v9：浮动卡片——上下左右留边（不通屏）、12px 圆角、与 Rail 导航容器
 *   同背景同描边（bg-zy-bg-soft + border），画布从四周包住侧栏
 */
export function BoardSidebar() {
  const sideView = useBoardStore((s) => s.sideView)
  const sidebarWidth = useBoardStore((s) => s.sidebarWidth)
  const setSidebarWidth = useBoardStore((s) => s.setSidebarWidth)
  const refreshTree = useAppStore((s) => s.refreshTree)

  // P4：sash 拖拽——pointerdown 捕获起点，pointermove 按水平位移直接回写宽度
  // （拖拽期间 body 加 .zy-resizing 禁用过渡，pointerup 全局监听保证移出窗口也能结束）
  const dragStartRef = useRef<{ x: number; startWidth: number } | null>(null)
  const onSashPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      dragStartRef.current = { x: e.clientX, startWidth: sidebarWidth }
      document.body.classList.add('zy-resizing')
    },
    [sidebarWidth],
  )

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const start = dragStartRef.current
      if (!start) return
      setSidebarWidth(start.startWidth + (e.clientX - start.x))
    }
    const onPointerUp = () => {
      if (!dragStartRef.current) return
      dragStartRef.current = null
      document.body.classList.remove('zy-resizing')
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
    }
  }, [setSidebarWidth])

  return (
    // 浮动卡片（P5 反馈#1）：展开时左延覆盖 Rail 通道，与导航按钮合并为同一张背景卡
    // ——卡片 left:6px（与收起态导航容器左缘对齐：56px 通道居中放 44px 容器 = 6px
    // 偏移，展开瞬间左上角不跳动、窗口左缘保留间隙）、宽度 = 50 + sidebarWidth，
    // 内容区 pl-[46px]（绝对 52px）让出导航按钮位
    //（Rail 悬浮层 z-40 在卡片之上，导航按钮保持可点且不被列表内容遮挡）
    <div
      className="pointer-events-none absolute inset-0 z-30"
      aria-hidden="true"
    >
      <div
        className="pointer-events-auto absolute bottom-3 left-[6px] top-2 flex flex-col overflow-hidden rounded-xl border border-zy-border-soft bg-zy-bg-soft transition-[width] duration-200 ease-zy [&_svg]:stroke-[1.5]"
        style={{ width: 50 + sidebarWidth }}
      >
        {/* 面板小标题：pl-[46px]（卡片左缘 6px + 46 = 绝对 52px，对齐导航容器右缘
            50px + 2px 呼吸），与收起态 Rail 按钮右缘视觉衔接，无多余左距 */}
        <div className="flex h-11 shrink-0 items-center pl-[46px] pr-3.5 text-[13px] font-semibold tracking-[0.02em] text-zy-text">
          <span>{VIEW_TITLES[sideView]}</span>
          {sideView === 'files' && (
            <div className="ml-auto flex items-center gap-0.5">
              <button
                onClick={() => emitTreeAction('create-file')}
                className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
                title="新建文件"
                aria-label="新建文件"
              >
                <FilePlus className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => emitTreeAction('create-dir')}
                className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
                title="新建文件夹"
                aria-label="新建文件夹"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => void refreshTree()}
                className="flex h-5 w-5 items-center justify-center rounded text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
                title="刷新"
                aria-label="刷新"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
        <div className="flex min-h-0 flex-1 flex-col pl-[46px] pr-1.5 pb-1.5 pt-1.5">
          {sideView === 'files' && (
            <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
              <ProjectTree />
            </div>
          )}
          {sideView === 'tasks' && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
                <TasksView />
                {/* 工作流执行队列（2026-11-06）：画板生成也是"正在跑的任务"，
                    插在 AI 任务与运行会话之间；无执行历史时组件自折叠返回 null */}
                <div className="mt-1.5">
                  <WorkflowQueueView />
                </div>
              </div>
              {/* 运行会话区（P5 反馈#6：从目录视图移到任务视图下方——
                  会话本质是"正在跑的任务"，与任务列表同位更符合语义 */}
              <div className="mt-1.5 min-h-0 flex-1 overflow-y-auto thin-scrollbar border-t border-dashed border-zy-border pt-1.5">
                <SessionsView />
              </div>
            </div>
          )}
          {sideView === 'context' && <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar"><ContextView /></div>}
          {sideView === 'search' && (
            <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
              {/* P1（gap-roadmap）：全局搜索——Ctrl+Shift+F / Rail 放大镜入口 */}
              <GlobalSearchPanel />
            </div>
          )}
          {sideView === 'history' && (
            <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
              {/* P3A 重设计（2026-10-30）：修改历史时间线——只做回滚锚点
                  （审阅弹窗只保留 diff，时间线从弹窗移出） */}
              <HistoryPanel />
            </div>
          )}
        </div>

        {/* P4：右缘拖拽条（4px 命中区 + hover 高亮，对标 VS Code sash） */}
        <div
          onPointerDown={onSashPointerDown}
          className="absolute right-0 top-0 z-10 h-full w-1 cursor-col-resize transition-colors hover:bg-zy-accent/40"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整侧栏宽度"
        />
      </div>
    </div>
  )
}

/* FilesView（目录树 + 运行会话的旧组合壳）已内联到 BoardSidebar：
   files 只剩纯目录树（运行会话移至 tasks 视图，P5 反馈#6） */
