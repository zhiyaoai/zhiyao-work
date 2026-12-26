import { useEffect, useRef, useState } from 'react'
import { TitleBar } from '@/components/TitleBar'
import { Onboarding } from '@/components/Onboarding'
import { SettingsModal } from '@/components/SettingsModal'
import { AboutModal } from '@/components/AboutModal'
import { ProfileCenter } from '@/components/ProfileCenter'
import { CommandPalette } from '@/components/CommandPalette'
import { ShortcutCheatsheet } from '@/components/ShortcutCheatsheet'
import { AnnouncementModal } from '@/components/AnnouncementModal'
import { UpdateModal } from '@/components/UpdateModal'
import { AuthScreen } from '@/components/AuthScreen'
import { CanvasWorkbench } from '@/components/canvas/CanvasWorkbench'
import { ErrorBoundary } from '@/components/common/ErrorBoundary'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useAppStore } from '@/store/useAppStore'
import { useDialogStore } from '@/store/useDialogStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAuthStore, fetchProfile, fetchCreditBalance, apiFetch } from '@/store/useAuthStore'
import { useAIStore } from '@/store/useAIStore'
import { getMcpSchemasSnapshot } from '@/store/useAIStore'
import { useBoardStore } from '@/store/useBoardStore'
import { getToolCatalog } from '@/lib/tools/definitions'
import { startUpdatePolling } from '@/lib/updateCheck'
import { startTelemetry } from '@/lib/telemetry'
import { applyTheme, applyAccent, useResolvedTheme } from '@/lib/theme'
import { isExcelFile, isWordFile, isPptFile } from '@/components/EditorArea/OfficeViewer'
import { flushEditor } from '@/lib/flushRegistry'

/** FNV-1a 轻量哈希：外部修改检测的磁盘内容签名（长度前缀降低碰撞概率） */
function fnvHash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

/** 登录页固定主题（夜间 Zhiyao Work Dark + 紫色品牌强调色）
 *  登录/启动加载分支容器上声明的 CSS 变量会截断从 body 继承的
 *  data-theme 主题变量与 applyAccent 写入的 inline 强调色，
 *  使登录页不随日/夜间与强调色设置变化，始终呈现统一品牌视觉 */
const AUTH_SCREEN_THEME = {
  colorScheme: 'dark',
  '--zy-bg': '13 17 23',
  '--zy-bg-soft': '22 27 34',
  '--zy-bg-elev': '30 36 46',
  '--zy-border': '48 54 61',
  '--zy-border-soft': '33 38 45',
  '--zy-text': '230 237 243',
  '--zy-text-soft': '140 149 159',
  '--zy-text-dim': '90 100 111',
  '--zy-accent': '139 92 246',
  '--zy-accent-soft': '124 76 224',
  '--zy-accent-2': '167 139 250',
  '--zy-green': '63 185 80',
  '--zy-warning': '210 153 34',
  '--zy-danger': '248 81 73',
  '--zy-cyan': '57 197 207',
  '--zy-blue': '59 130 246',
  '--zy-purple': '139 92 246',
} as React.CSSProperties

export default function App() {
  const onboardingCompleted = useSettingsStore((s) => s.onboardingCompleted)
  const onboardingOpen = useAppStore((s) => s.onboardingOpen)
  const theme = useSettingsStore((s) => s.theme)
  const accentColor = useSettingsStore((s) => s.accentColor)
  const resolved = useResolvedTheme(theme)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const fetchServerModels = useSettingsStore((s) => s.fetchServerModels)
  const fetchSystemDefaultModels = useSettingsStore((s) => s.fetchSystemDefaultModels)
  const loadConversations = useAIStore((s) => s.loadConversations)
  const [authChecked, setAuthChecked] = useState(false)

  // 应用主题与强调色（'auto' 模式下系统主题变化时通过 resolved 变化自动重新应用）
  useEffect(() => {
    applyTheme(theme)
    applyAccent(accentColor, resolved)
  }, [theme, resolved, accentColor])

  // 更新推送轮询（2026-10）：桌面端检查新版本弹窗；网页版拉取下载地址供下载入口。
  // 免登录接口，启动即查（登录页也可见版本提示），每 24h 复查
  useEffect(() => {
    startUpdatePolling()
    // P5② 遥测：崩溃钩子 + 匿名指标每日聚合上报（默认关，设置页「诊断数据」开启）
    startTelemetry()
  }, [])

  // 启动时检查登录状态：
  // - 已登录：获取用户信息 + 后端模型配置 + 对话历史
  // - 未登录：获取系统默认模型配置
  // 关键：两条路径都必须有 .catch 兜底，避免 fetchProfile 抛错时
  //       setAuthChecked(true) 永不执行 → 程序卡在转圈
  // 注意：useAuthStore 使用了异步加密 storage（safeStorage），hydration 是异步的，
  // 启动时必须等待 persist.hasHydrated() 为 true 再读 token，否则会读到 null 误判未登录
  useEffect(() => {
    const runStartup = () => {
      const token = useAuthStore.getState().token
      if (token) {
        // 已登录：fetchProfile 失败时（token 过期/网络异常）也必须解锁 UI，
        // 否则会永久卡在加载页。失败后由 apiFetch 内部 401 自动 logout 跳登录页
        void fetchProfile()
          .then(() => {
            void fetchServerModels()
            void loadConversations()
            // P1.2 修复：启动自动恢复上次会话。persist 已把 currentConversationId 迁到
            // localStorage（跨重启保留），此处按 id 从后端补全消息——兑现 useAIStore
            // persist 注释承诺的"刷新后 loadConversation 补全"（此前从未实现，重启
            // /刷新后消息区空白）。loadConversation 内部已带失败兜底，这里 fire-and-forget。
            const aiState = useAIStore.getState()
            const resumeId = aiState.currentConversationId
            if (resumeId) {
              void aiState.loadConversation(resumeId).catch(() => {})
            }
            // 工具目录上报（admin 工具管理页数据源）：fire-and-forget，
            // 失败静默——后端不可达时 admin 降级用内置静态目录
            // P2 修复（2026-09，T-2）：目录含 MCP 扩展分组（getMcpSchemasSnapshot
            // 同步读缓存；登录首报时缓存可能未填充，后续窗口聚焦上报会带上）
            void apiFetch('/api/client/tools/catalog-report', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                client_version: 'dev',
                groups: getToolCatalog(
                  getMcpSchemasSnapshot().map((s) => ({
                    name: s.function.name,
                    description: s.function.description,
                  })),
                ),
              }),
            }).catch(() => {})
          })
          .catch((e) => {
            console.warn('[启动] fetchProfile 失败，降级到未登录流程:', e)
            // 失败时仍尝试拉取系统默认模型，保证 UI 可用
            void fetchSystemDefaultModels().catch(() => {})
          })
          .finally(() => setAuthChecked(true))
      } else {
        // 未登录：fetchSystemDefaultModels 失败也解锁（用 catch 兜底，不依赖 finally，
        // 避免某些边界情况下 Promise 永远 pending 时 finally 不触发）
        const timeoutCtrl = new AbortController()
        const timer = setTimeout(() => timeoutCtrl.abort(), 10000)
        void fetchSystemDefaultModels()
          .catch(() => {})
          .finally(() => {
            clearTimeout(timer)
            setAuthChecked(true)
          })
      }
    }

    // 等待 persist hydration 完成（异步加密 storage 需要 IPC 解密 token）
    if (useAuthStore.persist.hasHydrated()) {
      runStartup()
    } else {
      // 监听 hydration 完成事件；10 秒兜底超时避免卡死
      const fallbackTimer = setTimeout(() => {
        console.warn('[启动] persist hydration 超时，强制走未登录流程')
        runStartup()
      }, 10000)
      const unsub = useAuthStore.persist.onFinishHydration(() => {
        clearTimeout(fallbackTimer)
        unsub()
        runStartup()
      })
      return () => {
        clearTimeout(fallbackTimer)
        unsub()
      }
    }
  }, [fetchProfile, fetchServerModels, fetchSystemDefaultModels, loadConversations])

  // ── Token 主动续期（2026-11-03 掉登录修复）──
  // 每 12h 静默续期一次（后端 7 天宽限）：只要 app 在用就永不过期；
  // 失败静默（apiFetch 401 兜底链路会在下次请求时再续）。资源开销：
  // 客户端 setInterval + 服务端每用户每天 2 个纯 JWT 编解码请求，可忽略。
  const token = useAuthStore((s) => s.token)
  useEffect(() => {
    if (!token) return
    const t = window.setInterval(() => {
      void useAuthStore.getState().refreshToken().catch(() => {})
    }, 12 * 60 * 60 * 1000)
    return () => window.clearInterval(t)
  }, [token])

  // 全局快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      // Ctrl+Shift+I/A（沉浸模式/AI 挂件）随旧三模式 UI 批次 D 移除
      if (mod && e.key === 's') {
        e.preventDefault()
        const path = useAppStore.getState().activeTab
        if (path) {
          const isBin = isExcelFile(path) || isWordFile(path) || isPptFile(path)
          // P0-5：先 flush 编辑器 debounce 中的未提交编辑再落盘（600/800ms 窗口内 Ctrl+S 不再丢输入）；
          // P0-3：saveBinaryFile 失败现会抛错，此处 catch 弹窗提示（原 void 写法会静默吞成 unhandled rejection）
          void (async () => {
            try {
              if (isBin) {
                await flushEditor(path)
                await useAppStore.getState().saveBinaryFile(path)
              } else {
                await useAppStore.getState().saveFile(path)
              }
            } catch (e) {
              void useDialogStore.getState().askAlert({ title: '保存失败', message: (e as Error).message })
            }
          })()
        }
      } else if (mod && e.key === 'j') {
        e.preventDefault()
        const s = useAppStore.getState()
        s.setBottomView(s.bottomView ? null : 'terminal')
      } else if (mod && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault()
        // P1（gap-roadmap）：全局搜索面板——Ctrl+Shift+F 唤起侧栏搜索视图
        useBoardStore.getState().activateSideView('search')
      } else if (mod && e.key === 'b') {
        e.preventDefault()
        // P4 修复：改接画板侧栏真实开关（boardStore.sideOpen）。原 toggleSidebar
        // 操作的 useAppStore.sidebarOpen 是无组件消费的死状态，按了没反应
        const bs = useBoardStore.getState()
        bs.activateSideView(bs.sideView)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  // 窗口聚焦刷新：窗口从隐藏切回可见时，拉取最新用户信息、积分余额与模型配置。
  // 解决后台修改数据后前端不同步的问题（如管理员调整积分、会员等级、模型消耗倍率）。
  // 节流：距上次刷新不足 MIN_REFRESH_INTERVAL 则跳过，避免频繁切换窗口产生多余请求。
  // 流式输出期间跳过，避免干扰正在进行的 AI 对话。
  const lastRefreshAt = useRef(0)
  useEffect(() => {
    const MIN_REFRESH_INTERVAL = 10_000 // 最小刷新间隔 10 秒

    const onVisibilityChange = () => {
      // 仅在切回可见时触发
      if (document.visibilityState !== 'visible') return
      // 未登录不刷新
      if (!useAuthStore.getState().token) return
      // AI 对话流式输出中不刷新（避免请求竞争）
      if (useAIStore.getState().isStreaming) return
      // 节流：距上次刷新不足阈值则跳过
      const now = Date.now()
      if (now - lastRefreshAt.current < MIN_REFRESH_INTERVAL) return
      lastRefreshAt.current = now

      // 静默刷新用户信息（含积分余额）、积分余额、模型配置（含消耗倍率）
      void fetchProfile().catch(() => {})
      void fetchCreditBalance().catch(() => {})
      void fetchServerModels().catch(() => {})
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    // Electron 窗口聚焦也触发（visibilitychange 在部分 Electron 版本不可靠）
    window.addEventListener('focus', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', onVisibilityChange)
    }
  }, [])

  // P1-10：外部修改检测——窗口重新聚焦时对比 activeTab 的磁盘内容与内存缓存，
  // 不一致且无未保存编辑时提示重载（desktopAPI 无 stat/mtime 通道，只能内容对比；
  // 主进程 fs:change 事件不携带变更路径且自身保存也会触发，故不用事件驱动）。
  // 用户取消后记录磁盘内容签名，磁盘内容再次变化才重新提示，避免每次聚焦重复打扰。
  // 仅 Electron 项目模式生效；fs-access/upload（浏览器沙箱）与 fallback cwd 场景跳过。
  const externalSnapshots = useRef<Map<string, string>>(new Map())
  const externalChecking = useRef(false)
  const externalLastCheck = useRef(0)
  useEffect(() => {
    const checkExternalChange = () => {
      void (async () => {
        if (externalChecking.current) return
        // 轻节流：窗口抖动引发的密集 focus 不重复读盘（大文件 base64 IPC 开销不小）
        if (Date.now() - externalLastCheck.current < 2000) return
        externalLastCheck.current = Date.now()
        externalChecking.current = true
        try {
          const s = useAppStore.getState()
          const path = s.activeTab
          const project = s.project
          if (!path || !project || project.mode !== 'electron') return
          const isBin = isExcelFile(path) || isWordFile(path) || isPptFile(path)
          // 二进制编辑器有 debounce(600/800ms)：先 flush pending 编辑再对比，
          // 否则编辑后立即切窗再回来会误报「外部修改」
          if (isBin) await flushEditor(path)
          // 有未保存编辑时跳过：用户保存时为最后写入者胜，不在此处制造冲突
          if (useAppStore.getState().dirtyPaths.has(path)) return
          let disk: string
          if (isBin) {
            disk = (await project.readFileBase64(path)).base64
            if (disk === useAppStore.getState().binaryContents[path]) {
              externalSnapshots.current.delete(path)
              return
            }
          } else {
            disk = await project.readFile(path)
            if (disk === useAppStore.getState().fileContents[path]) {
              externalSnapshots.current.delete(path)
              return
            }
          }
          // 与上次提示时的磁盘内容相同（用户已选择忽略）：不再重复打扰
          const sig = `${disk.length}:${fnvHash(disk)}`
          if (externalSnapshots.current.get(path) === sig) return
          externalSnapshots.current.set(path, sig)
          const confirmed = await useDialogStore.getState().askConfirm({
            title: '文件已外部修改',
            message: `${path}\n\n已被外部程序修改，是否重新加载最新内容？`,
          })
          if (confirmed) {
            externalSnapshots.current.delete(path)
            // openFile 对已缓存文件不重读磁盘，先清缓存强制走读盘路径；
            // 非 dirty 保证无未保存编辑丢失，编辑器经 base64/content prop 变化热更新
            useAppStore.setState((st) => {
              if (isBin) {
                const nb = { ...st.binaryContents }
                delete nb[path]
                return { binaryContents: nb }
              }
              const nc = { ...st.fileContents }
              delete nc[path]
              return { fileContents: nc }
            })
            await useAppStore.getState().openFile(path)
          }
        } catch {
          // 文件可能被外部删除/占用：静默（下次聚焦重试）
        } finally {
          externalChecking.current = false
        }
      })()
    }

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return
      checkExternalChange()
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)
    return () => {
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
    }
  }, [])

  // 未完成认证检查时显示加载
  if (!authChecked) {
    return (
      <div style={AUTH_SCREEN_THEME} className="flex items-center justify-center h-screen w-screen bg-zy-bg">
        <div className="w-8 h-8 rounded-full border-2 border-zy-accent border-t-transparent animate-spin" />
      </div>
    )
  }

  // 未登录时显示登录/注册页面
  if (!isAuthenticated) {
    return (
      <div style={AUTH_SCREEN_THEME} className="flex flex-col h-screen w-screen overflow-hidden bg-zy-bg text-zy-text">
        {/* authMode：登录态顶栏只显示 logo + 窗口控制——
            项目标签/模型/积分/头像为登录后会话内容，未登录渲染属语义错位（2026-10-28 修复） */}
        <TitleBar authMode />
        <AuthScreen />
        {/* 更新提示挂登录页：强推场景用户未登录也应看到版本提示 */}
        <UpdateModal />
      </div>
    )
  }

  const showOnboarding = !onboardingCompleted || onboardingOpen

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-zy-bg text-zy-text">
      <TitleBar />
      {/* 应用主布局：统一画板工作台（旧三模式 UI 已于批次 D 移除，能力代码已被画板吸收复用）
          不使用 key={mode} 强制重建——避免卸载/重挂导致高度闪烁和状态丢失
          ErrorBoundary：渲染期异常兜底（如编辑器 view 树崩溃），错误卡片替代整页白屏 */}
      <div className="flex-1 min-h-0">
        <ErrorBoundary label="工作台">
          <CanvasWorkbench />
        </ErrorBoundary>
      </div>
      {/* StatusBar 已移除（2026-10 demo v9 反馈#3：去除底栏——
          模型/积分/头像已在顶栏，Token 用量在 ChatDock 右下，git/光标信息密度过低） */}
      {showOnboarding && <Onboarding />}
      <SettingsModal />
      <AboutModal />
      <ProfileCenter />
      <CommandPalette />
      <ShortcutCheatsheet />
      <AnnouncementModal />
      <UpdateModal />
      <ConfirmDialog />
    </div>
  )
}
