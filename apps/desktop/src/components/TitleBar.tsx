﻿import { useState, useEffect, useRef } from 'react'
import { Minus, Square, X, Copy, Plus, Cpu, Gem, User, Settings, Info, LogOut, ChevronDown, Loader2, Check } from 'lucide-react'
import { useAppStore, persistProjectTabs } from '@/store/useAppStore'
import { useAuthStore } from '@/store/useAuthStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useUpdateStore, isDesktopApp } from '@/lib/updateCheck'
import { Tooltip } from '@/components/Tooltip'
import logoUrl from '../../build/logo.png'

/** 项目标签显示名：路径末段（去尾斜杠），兜底整路径 */
function pathBasename(p: string): string {
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'))
  return i >= 0 ? t.slice(i + 1) : t
}

/**
 * 顶栏项目标签行（P5 反馈#5）：最近项目列表横向排布为标签，
 * 当前激活项目高亮，点击标签切换项目（重新打开该路径），加号 = 打开新项目。
 * - 单项目激活模型：非激活标签点击 → buildProjectHandleForPath 重建 handle 后 openProject
 * - 标签带关闭 ×（从 recentProjects 移除该路径——主进程尚无移除 API，前端态先行）
 * - 右键 = 打开系统文件管理器定位（复用 desktopAPI？暂不接，避免未验证 IPC）
 */
function ProjectTabs() {
  const project = useAppStore((s) => s.project)
  const projectTabs = useAppStore((s) => s.projectTabs)
  const openProjectFn = useAppStore((s) => s.openProject)
  const [switching, setSwitching] = useState<string | null>(null)

  /** 点击标签切换项目：同项目忽略。
   *  性能（P5 反馈：切换卡顿）——优先复用 projectBuckets 里的旧句柄：
   *  桶在 = 该项目打开过，tree 快照/watcher 句柄原样可用，跳过全盘扫描（秒回）；
   *  桶不在（历史项目重启后）才走 buildProjectHandleForPath 磁盘扫描。
   *  路径失效（返回 null）toast 提示 */
  const switchTo = async (rootPath: string) => {
    if (project?.rootPath === rootPath) return
    setSwitching(rootPath)
    try {
      // 桶命中：直接复用句柄（openProject 内部会用桶内 tree/状态恢复现场）
      const bucketHandle = useAppStore.getState().projectBuckets[rootPath]?.project ?? null
      const handle = bucketHandle
        ? bucketHandle
        : await import('@/lib/fs').then((m) => m.buildProjectHandleForPath(rootPath))
      if (handle) openProjectFn(handle)
      else {
        const { canvasToast } = await import('@/components/canvas/toast')
        canvasToast(`项目路径不可访问：${rootPath}`)
      }
    } finally {
      setSwitching(null)
    }
  }

  /** 打开新项目（加号）：系统目录选择器 */
  const openNew = async () => {
    const { openProjectWithElectron } = await import('@/lib/fs')
    const handle = await openProjectWithElectron()
    if (handle) openProjectFn(handle)
  }

  const activePath = project?.rootPath ?? null
  // 标签序（P5 反馈：切换标签位置不能动）：projectTabs 固定序（store 维护，
  // 切回旧项目不重排）；激活项目不在列表（如浏览器 fs-access 模式无 rootPath）时追加尾部
  const known = new Set(projectTabs)
  const paths = activePath && !known.has(activePath)
    ? [...projectTabs, activePath]
    : projectTabs

  /**
   * 关闭激活标签（多标签时）：摘标签 + 删桶 + 切到相邻标签（左邻优先）。
   * 不能走 closeProject（置 project=null → attachFallbackProject 落默认
   * 工作目录，标签行反而多出一个）。摘除后立即 switchTo 恢复激活态，
   * project 无空窗期，不触发 fallback。
   * 桶删除后若路径不可访问，switchTo 会 toast 提示且不崩（标签已摘无残留）。
   */
  const closeActive = async () => {
    const closing = activePath as string
    const idx = paths.indexOf(closing)
    const neighbor = idx > 0 ? paths[idx - 1] : paths[idx + 1]
    if (!neighbor) {
      // 单标签：真正关闭（closeProject → 落默认工作目录）
      useAppStore.getState().closeProject()
      return
    }
    // 摘标签行 + 删该项目桶（与关闭非激活标签同构，仅多删桶）
    useAppStore.setState((s) => {
      const next = s.projectTabs.filter((x) => x !== closing)
      persistProjectTabs(next)
      const buckets = { ...s.projectBuckets }
      delete buckets[closing]
      return {
        projectTabs: next,
        recentProjects: s.recentProjects.filter((x) => x !== closing),
        projectBuckets: buckets,
      }
    })
    // 切到相邻项目：openProject 会把 lastProject 指向 neighbor，
    // 被关项目的 lastProject 记录被自然覆盖，无需额外清理
    await switchTo(neighbor)
  }

  return (
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto thin-scrollbar">
      {paths.map((p) => {
        const active = p === activePath
        const name = pathBasename(p)
        return (
          <Tooltip key={p} label={p} side="bottom">
            <button
              onClick={() => void switchTo(p)}
              className={`group/tab relative flex h-[30px] max-w-44 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs transition-colors ${
                active
                  ? 'bg-zy-bg-soft font-medium text-zy-text'
                  : 'text-zy-text-soft hover:bg-zy-elev-hover/10 hover:text-zy-text'
              }`}
              aria-current={active ? 'page' : undefined}
            >
              {switching === p && <Loader2 className="h-3 w-3 animate-spin text-zy-text-dim" />}
              <span className="truncate">{name}</span>
              {/* 关闭标签：仅剩一个标签时隐藏 ×（保底留一个项目，不落空工作区）。
                  多标签：激活标签先切相邻再摘（closeActive），非激活直接摘 */}
              {paths.length > 1 ? (
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label="关闭标签"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (active) {
                      void closeActive()
                    } else {
                      // 非激活标签：仅从标签行摘除（recentProjects 同步摘除，桶保留可再开；
                      // persistProjectTabs 持久化标签行——重启后已关标签不回魂）
                      useAppStore.setState((s) => {
                        const next = s.projectTabs.filter((x) => x !== p)
                        persistProjectTabs(next)
                        return {
                          projectTabs: next,
                          recentProjects: s.recentProjects.filter((x) => x !== p),
                        }
                      })
                    }
                  }}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-zy-text-dim opacity-0 transition-all hover:bg-zy-elev-hover/20 hover:text-zy-text group-hover/tab:opacity-100"
                >
                  <X className="h-2.5 w-2.5" />
                </span>
              ) : null}
            </button>
          </Tooltip>
        )
      })}
      <Tooltip label="打开项目（新增标签）" side="bottom">
        <button
          onClick={() => void openNew()}
          className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg text-zy-text-soft transition-colors hover:bg-zy-elev-hover/10 hover:text-zy-text"
          aria-label="打开项目"
        >
          <Plus className="h-[15px] w-[15px]" />
        </button>
      </Tooltip>
    </div>
  )
}

/** 顶栏模型 chip（P5 反馈#3）：点击直接在下方弹出对话模型选择列表，
 *  不再跳设置页；列表项含倍率徽标 + 默认标记；底部一行入口进设置管理自定义模型 */
function ModelChip() {
  const selectedModelId = useSettingsStore((s) => s.selectedModelId)
  const serverModels = useSettingsStore((s) => s.serverModels)
  const setSelectedModel = useSettingsStore((s) => s.setSelectedModel)
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen)
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', handler)
    return () => window.removeEventListener('mousedown', handler)
  }, [open])

  const model = typeof selectedModelId === 'number' ? serverModels.find((m) => m.id === selectedModelId) : undefined
  const label = selectedModelId === 'custom' ? '自定义模型' : (model?.name ?? '选择模型')
  // 对话模型：model_type 为 chat 或未标（历史数据缺字段）都算对话模型；image/video/audio/text 过滤掉
  const chatModels = serverModels.filter((m) => !m.model_type || m.model_type === 'chat')

  return (
    <div ref={menuRef} className="relative shrink-0">
      <Tooltip label="切换对话模型" side="bottom">
        <button
          className="flex h-[30px] items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-zy-text transition-colors hover:bg-zy-elev-hover/10"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <Cpu className="h-3.5 w-3.5 text-zy-text-soft" />
          <span className="max-w-40 truncate">{label}</span>
          <ChevronDown className={`h-3 w-3 text-zy-text-dim transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </Tooltip>
      {open && (
        <div className="absolute right-0 top-8 z-50 w-72 overflow-hidden rounded-xl border border-zy-border-soft bg-zy-bg-soft p-1 shadow-overlay">
          {chatModels.length === 0 && (
            <div className="px-2 py-2 text-center text-[11px] text-zy-text-dim">暂无可用对话模型</div>
          )}
          {chatModels.map((m) => {
            const active = m.id === selectedModelId
            return (
              <button
                key={m.id}
                onClick={() => { setSelectedModel(m.id); setOpen(false) }}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                  active ? 'bg-zy-elev-hover/10 text-zy-text' : 'text-zy-text-soft hover:bg-zy-elev-hover/10'
                }`}
              >
                <span className="min-w-0 flex-1 truncate font-medium">{m.name}</span>
                {m.credit_multiplier !== 1 && (
                  <span className="shrink-0 rounded bg-zy-accent/12 px-1 text-[10px] text-zy-accent">
                    ×{m.credit_multiplier}
                  </span>
                )}
                {(m.is_default || m.is_system_default) && (
                  <span className="shrink-0 text-[10px] text-zy-text-dim">默认</span>
                )}
                {active && <Check className="h-3 w-3 shrink-0 text-zy-accent" />}
              </button>
            )
          })}
          {/* 底部固定入口：自定义模型/更多设置仍走设置页 */}
          <button
            onClick={() => { setOpen(false); setSettingsOpen(true) }}
            className="mt-1 flex w-full items-center gap-2 border-t border-zy-border-soft px-2 pt-2 pb-1.5 text-left text-[11px] text-zy-text-dim transition-colors hover:text-zy-text"
          >
            <Settings className="h-3 w-3" />
            管理自定义模型与设置
          </button>
        </div>
      )}
    </div>
  )
}

/** 顶栏积分 chip：余额展示，点击打开个人中心（充值） */
function CreditChip() {
  const user = useAuthStore((s) => s.user)
  const setProfileOpen = useAppStore((s) => s.setProfileOpen)
  const credits = user?.credits ?? 0
  return (
    <Tooltip label="积分余额 · 点击充值" side="bottom">
      <button
        className="flex h-7 items-center gap-1.5 rounded-pill border border-zy-border-soft px-2.5 text-xs font-medium text-zy-text transition-colors hover:bg-zy-elev-hover/10"
        onClick={() => setProfileOpen(true)}
      >
        <Gem className="h-3 w-3 text-zy-accent" />
        {credits.toLocaleString()}
      </button>
    </Tooltip>
  )
}

/** 顶栏头像：点击向下弹原版用户菜单（个人中心/设置/关于/退出） */
function HeaderAvatar() {
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const setProfileOpen = useAppStore((s) => s.setProfileOpen)
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen)
  const setAboutOpen = useAppStore((s) => s.setAboutOpen)
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const menuItems = [
    { icon: User, label: '个人中心', onClick: () => setProfileOpen(true) },
    { icon: Settings, label: '设置', onClick: () => setSettingsOpen(true) },
    { icon: Info, label: '关于知钥AI', onClick: () => setAboutOpen(true) },
    { icon: LogOut, label: '退出登录', onClick: () => void logout() },
  ]

  return (
    <div ref={menuRef} className="relative">
      <Tooltip label={user?.username ? `${user.username} · 个人中心` : '个人中心'} side="bottom">
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-br from-zy-accent to-zy-accent-2 text-xs font-semibold text-white transition-[filter] hover:brightness-110"
          aria-label="个人中心"
          aria-expanded={open}
        >
          {(user?.username ?? 'W').slice(0, 1).toUpperCase()}
        </button>
      </Tooltip>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1.5 w-44 rounded-lg border border-zy-border-soft bg-zy-bg-soft py-1">
          {user && (
            <div className="border-b border-zy-border-soft px-3 py-2">
              <p className="truncate text-xs font-medium text-zy-text">{user.username || '未登录'}</p>
              <p className="truncate text-[10px] text-zy-text-dim">{user.email || '-'}</p>
            </div>
          )}
          {menuItems.map((m) => (
            <button
              key={m.label}
              onClick={() => {
                setOpen(false)
                m.onClick()
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zy-text-soft transition-colors hover:bg-zy-bg-elev hover:text-zy-text"
            >
              <m.icon className="h-3.5 w-3.5 shrink-0" />
              {m.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 窗口控制按钮：自定义 hover tooltip（替代原生 title，对标 TraeWork 浮层反馈）
 */
function WinButton({
  onClick,
  tooltip,
  children,
  variant = 'default',
}: {
  onClick: () => void
  tooltip: string
  children: React.ReactNode
  variant?: 'default' | 'danger'
}) {
  return (
    <div className="group relative">
      <button
        onClick={onClick}
        // 图标色由按钮继承（icon 不带自身 text-* 类），
        // 否则 danger hover 的 text-white 会被图标级颜色覆盖，出现"红底灰图标"
        className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors text-zy-text-soft ${
          variant === 'danger'
            ? 'hover:bg-zy-danger hover:text-white'
            : 'hover:bg-zy-elev-hover/10 hover:text-zy-text'
        }`}
      >
        {children}
      </button>
      <span className="pointer-events-none absolute top-full left-1/2 -translate-x-1/2 mt-1 px-1.5 py-0.5 rounded text-[10px] text-zy-text bg-zy-bg-elev border border-zy-border-soft whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity z-50">
        {tooltip}
      </span>
    </div>
  )
}

/**
 * 自定义标题栏（demo v9 .header 1:1：透明渐变顶栏）
 * - 左侧：logo + 项目标签行（最近项目横排，点击切换，加号 = 打开项目）
 * - 右侧：模型 / 积分 / 头像（用户菜单）+ 窗口控制
 * - 渐变背景：上 70% → 中 30% → 透明（画布内容从底部透出，反馈#2 强化）
 * - 旧左侧面板开关/加号切侧栏已移除：侧栏开关由 Rail 导航承担
 * - authMode（登录页态，2026-10-28 修复）：只显示 logo + 窗口控制——
 *   项目标签/模型/积分/头像全是登录后的会话内容，未登录渲染无数据且语义错位
 */
export function TitleBar({ authMode = false }: { authMode?: boolean }) {
  const downloadUrl = useUpdateStore((s) => s.downloadUrl)

  const [isMaximized, setIsMaximized] = useState(false)

  // 监听窗口最大化状态
  useEffect(() => {
    const checkMax = async () => {
      const maxed = await window.desktopAPI?.isMaximized?.()
      setIsMaximized(!!maxed)
    }
    checkMax()
    // 定时轮询最大化状态（监听 resize 事件更可靠）
    const onResize = () => checkMax()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const handleMinimize = () => window.desktopAPI?.minimize()
  const handleMaximize = () => {
    window.desktopAPI?.maximize()
    // 立即更新状态
    setTimeout(async () => {
      const maxed = await window.desktopAPI?.isMaximized?.()
      setIsMaximized(!!maxed)
    }, 50)
  }
  const handleClose = () => window.desktopAPI?.close()

  return (
    <div
      className="relative z-40 flex h-[52px] shrink-0 items-center gap-2 px-3 select-none"
      style={{
        WebkitAppRegion: 'drag',
        // demo .header 1:1：两段式透明渐变（暗 rgba(18,18,22,.72) / 亮 rgba(244,245,248,.78) → 0）
        background: 'linear-gradient(rgb(var(--zy-bg) / var(--hdr-grad-a, .72)), rgb(var(--zy-bg) / 0))',
      } as React.CSSProperties}
    >
      {/* 左侧：logo + 项目标签行（logo 与标签同高 30px；加号在标签行尾部 = 打开项目）。
          authMode（登录页）：无项目可列，标签行不渲染 */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <img src={logoUrl} alt="知钥AI" className="h-[30px] w-[30px] shrink-0 rounded-lg object-cover" />
        {!authMode && <ProjectTabs />}
      </div>

      {/* 右侧：模型 / 积分 / 头像 / 窗口控制。authMode（登录页）：三项会话 chip 不渲染 */}
      <div
        className="flex shrink-0 items-center gap-1.5"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {/* 网页版常驻下载入口（桌面端/后台未配置地址时不显示） */}
        {!isDesktopApp() && downloadUrl && (
          <Tooltip label="下载桌面版，体验更多功能" side="bottom">
            <a
              href={downloadUrl}
              target="_blank"
              rel="noreferrer"
              className="mr-1 flex h-7 items-center gap-1.5 rounded-md bg-zy-accent px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-zy-accent-soft"
            >
              下载桌面版
            </a>
          </Tooltip>
        )}
        {!authMode && (
          <>
            <ModelChip />
            <CreditChip />
            <HeaderAvatar />
          </>
        )}
        <div className="mx-1 h-4 w-px bg-zy-border-soft" aria-hidden="true" />
        <WinButton onClick={handleMinimize} tooltip="最小化">
          <Minus className="w-3.5 h-3.5" />
        </WinButton>
        <WinButton onClick={handleMaximize} tooltip={isMaximized ? '还原' : '最大化'}>
          {isMaximized ? <Copy className="w-3 h-3" /> : <Square className="w-3 h-3" />}
        </WinButton>
        <WinButton onClick={handleClose} tooltip="关闭" variant="danger">
          <X className="w-3.5 h-3.5" />
        </WinButton>
      </div>
    </div>
  )
}
