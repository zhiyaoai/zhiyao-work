import { create } from 'zustand'
import type { EditorTab, SidebarView, BottomView, FileNode, FileChange, AppMode, PanelTab, PanelTabInstance } from '@/types'
import type { ProjectHandle } from '@/lib/fs'
import { gitRepo } from '@/lib/git'
import { useSettingsStore } from './useSettingsStore'
import { useDialogStore } from './useDialogStore'
import { debugLog } from '@/lib/tools/shared'

/** 二进制办公文件扩展名（需 readFileBase64 读取、writeFileBase64 保存） */
const BINARY_OFFICE_EXTS = ['xlsx', 'xls', 'xlsm', 'docx', 'doc', 'pptx', 'ppt', 'xmind']

function getExt(path: string): string {
  return path.split('.').pop()?.toLowerCase() ?? ''
}

/** 是否为二进制办公文档（Excel/Word/PPT）—需二进制 I/O 通道处理。
 *  唯一判定源（2026-11-03 转圈 bug 修复）：读取通道（openFile/saveBinaryFile）与
 *  渲染分发（NodeEditorEmbed）必须共用同一份清单——此前渲染侧自带 isXlsx/isDocx
 *  正则副本，与读取侧覆盖不一致（.doc/.xmind 读取按二进制走 binaryContents，
 *  渲染却落文本分支等 fileContents——key 永远 miss → 节点永久转圈）。
 *  渲染层如需更细粒度（xlsx→Univer / docx→Univer / pptx→PptEditor），用下方
 *  extOfOfficeFile 取扩展名单行判定，禁再写正则副本。 */
export function isBinaryOfficeFile(path: string): boolean {
  return BINARY_OFFICE_EXTS.includes(getExt(path))
}

/** 二进制办公文档扩展名（配合 isBinaryOfficeFile 做渲染分发） */
export function extOfOfficeFile(path: string): string {
  return getExt(path)
}

/** 路径规范化（对标 Trae read 工具的 path normalization）
 * 处理 AI 可能传入的非规范路径：
 * - Windows 反斜杠 → 正斜杠
 * - 绝对路径（含项目根前缀）→ 剥离为相对项目根的路径
 * - 项目名前缀（如 "网店/src/..."）→ 剥离
 * - "./" 前缀 → 剥离
 * - 多余的 "/" → 折叠
 * 兜底防御：即使 AI 仍带前缀（从其他来源看到），也能正确读取
 */
function normalizeProjectPath(path: string, projectName?: string, rootPath?: string): string {
  if (!path) return path
  let p = path.replace(/\\/g, '/').replace(/\/+/g, '/')

  // 绝对路径：尝试剥离项目根前缀（大小写不敏感，Windows 路径不区分）
  if (rootPath) {
    const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (p.toLowerCase().startsWith(root.toLowerCase())) {
      return p.slice(root.length).replace(/^\/+/, '')
    }
  }

  // 剥离项目名前缀（如 AI 看到"网店/src/..."，传带项目名的路径）
  if (projectName && p.toLowerCase().startsWith(projectName.toLowerCase() + '/')) {
    p = p.slice(projectName.length + 1)
  }

  // 剥离 "./" 前缀
  p = p.replace(/^\.\//, '')

  return p
}

/** 模式持久化 key（localStorage） */
const MODE_STORAGE_KEY = 'zhiyaow:mode' // 历史遗留：三模式时期 localStorage 键，现仅用于启动时清理旧数据，不再写入

/**
 * 顶栏项目标签行持久化（localStorage）：标签行是"会话现场"而非"历史记录"——
 * 用户关闭的标签重启后不应回魂。此前标签行从主进程 recentProjects 重建
 * （P5 时期设计），而 closeProject 刻意保留 recent（供"最近项目"菜单），
 * 两语义冲突导致已关闭标签重启后复活。改为标签行独立持久化：
 * - 初始值：启动时读 localStorage；无记录（首次/清缓存）回退 recentProjects
 * - 写入时机：openProject 新增 / closeProject 摘除 / 关闭非激活标签摘除
 */
const PROJECT_TABS_KEY = 'zhiyaow:projectTabs'

function readPersistedProjectTabs(): string[] | null {
  try {
    const raw = localStorage.getItem(PROJECT_TABS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : null
  } catch {
    return null
  }
}

function persistProjectTabs(tabs: string[]): void {
  try {
    localStorage.setItem(PROJECT_TABS_KEY, JSON.stringify(tabs))
  } catch {
    /* 配额满/隐私模式：静默（仅丢持久化，内存态不受影响） */
  }
}

/** 顶栏项目标签行写入（TitleBar 关闭非激活标签等组件侧消费） */
export { persistProjectTabs }

/**
 * 本会话内用户已显式关闭过项目（closeProject 置位，openProject 重置）。
 * 语义：lastProject 恢复只对「启动时」生效；会话内关闭最后一个项目标签后，
 * 落点应是默认工作目录——attachFallbackProject 据此跳过 lastProject 恢复，
 * 否则刚关掉的项目会被立即重新打开（2026-10-28 实测）。
 */
let sessionClosedProject = false

/** 右侧面板标签页实例 id 自增序号（browser 多开时保证 id 唯一） */
let panelTabSeq = 0

/** 模式隔离的项目状态快照 */
interface ModeProjectState {
  project: ProjectHandle | null
  projectName: string
  tree: FileNode | null
  isGitRepo: boolean
  tabs: EditorTab[]
  activeTab: string | null
  fileContents: Record<string, string>
  /** 二进制办公文档缓存（path → base64，用于 Excel/Word/PPT 编辑） */
  binaryContents: Record<string, string>
  /** 二进制办公文档打开失败信息（path → 错误消息，供 OfficeViewer 显示错误占位而非空白） */
  binaryErrors: Record<string, string>
  dirtyPaths: Set<string>
  fileChanges: Record<string, FileChange>
  diffViewPath: string | null
  // UI 布局状态（对标 Trae Work 工作区）
  // sidebarView：当前侧边栏视图（explorer / search / git 等）
  sidebarView: SidebarView
  // bottomView：当前底部面板视图（terminal / problems 等，null = 关闭）
  bottomView: BottomView | null
  // aiPanelOpen：AI 助手面板是否展开
  aiPanelOpen: boolean
  // sidebarOpen：侧边栏是否展开
  sidebarOpen: boolean
}

const EMPTY_PROJECT_STATE: ModeProjectState = {
  project: null,
  projectName: '',
  tree: null,
  isGitRepo: false,
  tabs: [],
  activeTab: null,
  fileContents: {},
  binaryContents: {},
  binaryErrors: {},
  dirtyPaths: new Set(),
  fileChanges: {},
  diffViewPath: null,
  // UI 状态默认值（对标 Trae Work：新模式初始为完整工作区）
  sidebarView: 'explorer',
  bottomView: null,
  aiPanelOpen: true,
  sidebarOpen: true,
}

interface AppState {
  // 项目
  project: ProjectHandle | null
  projectName: string
  tree: FileNode | null
  isGitRepo: boolean
  /** 最近打开的项目根路径列表（主进程 recentProjects 同步，顶栏项目标签行消费；
   *  单项目激活模型——点标签 = 重新打开该项目（P5 反馈#5 多项目标签交互） */
  recentProjects: string[]
  /** 顶栏项目标签固定序（P5 反馈：切标签位置不能动）：
   *  顺序只由"首次打开时间"决定，切回旧项目不改变位置 */
  projectTabs: string[]

  /**
   * 项目状态缓存（结构为三模式时期遗留的 keyed map，现仅剩唯一 canvas 槽位，
   * 是顶层同源状态的镜像，供流式路由/工具层读取——勿按"多模式"理解）
   */
  modeProjects: { canvas: ModeProjectState }

  /**
   * 多项目桶（P5 反馈#2：项目间互相独立、不覆盖、可并发）。
   * key = 项目根路径；值 = 该项目完整状态桶（tabs/文件内容/git 变更等）。
   * - openProject 新项目：当前桶存入 buckets 后挂新桶（旧项目标签与状态保留）
   * - 切换标签：当前桶换出、目标桶换入（脏文件/打开标签原样恢复）
   * - 顶层 project/tree 等字段仍是"激活项目"的镜像（消费方零改动）
   * AI 会话并发由 useAIStore 既有 tasks/streamingTasks 承担：
   * 每个项目各自的对话独立流式，切走标签不中断。
   * ⚠ 已知限制（后续迭代）：gitRepo 快照与 codeIndex 为全局单例，
   * 后台任务在非激活项目上调 git_changes/search_codebase 会读到激活项目数据；
   * 编辑器读写走 handle（每桶独立句柄）不受影响。
   */
  projectBuckets: Record<string, ModeProjectState>

  // 外壳形态：统一画板工作台（唯一布局，AppMode 类型恒为 'canvas'——
  // 字段保留是历史遗留，勿理解为可切换的"模式"）
  mode: AppMode

  // 视图
  sidebarView: SidebarView
  sidebarOpen: boolean
  sidebarWidth: number
  bottomView: BottomView | null
  bottomHeight: number
  aiPanelOpen: boolean
  aiPanelWidth: number
  settingsOpen: boolean
  aboutOpen: boolean
  onboardingOpen: boolean
  profileOpen: boolean

  /**
   * 右侧面板（RightPanel）标签页实例列表（浏览器标签页模型）
   * - 任务摘要（task）固定存在、不可关闭
   * - browser/templates/skills/agents/mcp 按需打开、可关闭
   * - browser 支持多开（每个实例独立 webview 状态）
   */
  panelTabs: PanelTabInstance[]
  /** 当前激活的标签页实例 id */
  activePanelTabId: string
  /**
   * 打开（或切换到）指定类型的标签页
   * - browser：总是新建实例（多开）
   * - 其他类型：已存在则激活既有实例，否则新建
   * 同时自动展开右侧面板
   */
  openPanelTab: (kind: PanelTab) => string
  /** 关闭标签页实例（task 不可关闭；关闭激活页时自动切换到相邻页） */
  closePanelTab: (id: string) => void
  /** 激活指定标签页实例。options.byFollow=true 表示程序切换（实时跟随联动），不退出跟随模式 */
  setActivePanelTab: (id: string, options?: { byFollow?: boolean }) => void
  /** 实时跟随模式（对标 Trae 工具面板实时跟随）：AI 执行时自动切换面板展示，用户手动切换即退出 */
  followMode: boolean
  setFollowMode: (on: boolean) => void
  /** 右侧面板是否显示（默认隐藏；顶部栏图标/左侧导航点击展开） */
  rightPanelOpen: boolean
  setRightPanelOpen: (open: boolean) => void
  /** 右侧面板宽度（全局共享，避免模式切换时各持独立状态导致高度混乱） */
  rightPanelWidth: number
  setRightPanelWidth: (w: number) => void
  /** 左侧面板是否展开（对标 Trae：可折叠，折叠后宽度为 0） */
  leftPanelOpen: boolean
  setLeftPanelOpen: (open: boolean) => void
  /** 左侧面板宽度（全局共享，可拖拽调整） */
  leftPanelWidth: number
  setLeftPanelWidth: (w: number) => void

  // ActivityBar 角标数据（搜索结果数 / Git 变更数）
  searchResultsCount: number
  gitChangesCount: number
  setSearchResultsCount: (n: number) => void
  setGitChangesCount: (n: number) => void

  // 编辑器
  tabs: EditorTab[]
  activeTab: string | null
  /** 最近关闭的标签栈（用于 reopenClosedTab，对标 VS Code Ctrl+Shift+T） */
  recentlyClosedTabs: EditorTab[]
  fileContents: Record<string, string>
  /** 二进制办公文档缓存（path → base64，用于 Excel/Word/PPT 编辑） */
  binaryContents: Record<string, string>
  /** 二进制办公文档打开失败信息（path → 错误消息，供 OfficeViewer 显示错误占位而非空白） */
  binaryErrors: Record<string, string>
  dirtyPaths: Set<string>
  /** 编辑器当前选区（对标 Trae：自动注入 AI 上下文，null=无选区）。
   *  结构化对象含 path+行号，供 AIPanel 渲染为 @文件名:行号 chip（可见可控可删除） */
  editorSelection: { path: string; fromLine: number; toLine: number; text: string } | null
  setEditorSelection: (sel: { path: string; fromLine: number; toLine: number; text: string } | null) => void
  /** 编辑器光标位置（行:列），StatusBar 展示用 */
  cursorPosition: { line: number; col: number } | null
  setCursorPosition: (pos: { line: number; col: number } | null) => void

  // AI 文件变更追踪（编辑器 Diff 可视化用）
  /** path → 变更记录。AI 每次 create_file/edit_file/delete_file 成功后写入 */
  fileChanges: Record<string, FileChange>
  /** 当前正在查看 diff 的文件路径（null = 正常编辑器视图） */
  diffViewPath: string | null

  // 终端
  terminals: { id: string; name: string; type: 'user' | 'ai'; externalPid?: number }[]
  activeTerminal: string | null

  // 操作
  openProject: (handle: ProjectHandle) => void
  closeProject: () => void
  /** 无项目时把默认工作目录挂载为轻量项目（Work/Code 模式，Explorer 文件树兜底） */
  attachFallbackProject: () => Promise<void>
  setSidebarView: (v: SidebarView) => void
  toggleSidebar: () => void
  setSidebarWidth: (w: number) => void
  setBottomView: (v: BottomView | null) => void
  setBottomHeight: (h: number) => void
  toggleAIPanel: () => void
  setAIPanelOpen: (open: boolean) => void
  setAIPanelWidth: (w: number) => void
  setSettingsOpen: (open: boolean) => void
  setAboutOpen: (open: boolean) => void
  setOnboardingOpen: (open: boolean) => void
  setProfileOpen: (open: boolean) => void

  openFile: (path: string, content?: string, line?: number) => void
  /** 跨组件行号定位请求（如全局搜索点击结果）：CodeEditor 消费后自动清除。
   *  走 store 而非 window 事件，因目标文件可能未打开——CodeEditor 挂载时事件监听尚未注册，事件会丢失 */
  pendingRevealLine: { path: string; line: number } | null
  clearPendingRevealLine: () => void
  closeTab: (path: string) => Promise<void>
  /** 关闭除指定标签外的所有标签 */
  closeOtherTabs: (path: string) => Promise<void>
  /** 关闭指定标签右侧的所有标签 */
  closeRightTabs: (path: string) => Promise<void>
  /** 重新打开最近关闭的标签 */
  reopenClosedTab: () => void
  /** 拖拽重排标签：将 from 位置的标签移动到 to 位置 */
  moveTab: (from: number, to: number) => void
  setActiveTab: (path: string) => void
  updateFileContent: (path: string, content: string) => void
  /** 更新二进制办公文档内容（base64），并标记 dirty */
  updateBinaryContent: (path: string, base64: string) => void
  /** 保存文件；mode 指定发起模式时从该模式缓存取内容并写入该模式项目（后台 AI 执行路由用） */
  saveFile: (path: string, mode?: AppMode, preserveDirty?: boolean) => Promise<void>
  /** 保存二进制办公文档（base64 → writeFileBase64）；mode 指定发起模式时路由到该模式项目 */
  saveBinaryFile: (path: string, mode?: AppMode, preserveDirty?: boolean) => Promise<void>
  markDirty: (path: string, dirty: boolean) => void

  refreshTree: () => void
  /** 刷新指定模式的文件树（后台 AI 执行时磁盘变更路由到发起模式，避免污染前台模式） */
  refreshTreeForMode: (mode: AppMode) => void
  getProjectFiles: () => string[]
  /** 读取文件内容；mode 指定发起模式时从该模式的项目/缓存读取（后台 AI 执行路由用） */
  readFile: (path: string, mode?: AppMode) => Promise<string>

  /** 创建文件；mode 指定发起模式时写入该模式项目并刷新其文件树（后台 AI 执行路由用） */
  createFile: (path: string, content?: string, mode?: AppMode) => Promise<void>
  /** 创建二进制文件（base64）；用于 PPT/Excel/Word 等二进制办公文档的创建 */
  createBinaryFile: (path: string, base64: string, mode?: AppMode) => Promise<void>
  /** 删除文件；mode 指定发起模式时操作该模式项目并刷新其文件树 */
  deleteFile: (path: string, mode?: AppMode) => Promise<void>
  /** 创建目录 */
  createDir: (path: string) => Promise<void>
  /** 删除目录 */
  deleteDir: (path: string) => Promise<void>
  /** 重命名 */
  renameFile: (oldPath: string, newPath: string) => Promise<void>

  /** Work/Code/Canvas 模式无项目时降级使用的工作目录（每次启动新建，惰性创建并缓存） */
  getFallbackCwd: () => Promise<string | null>
  /** 当前生效的工作目录：project.rootPath 优先，Work/Code/Canvas 模式无项目时回退到 fallback，其余返回 null */
  getEffectiveCwd: () => Promise<string | null>

  addTerminal: () => void
  showAiTerminal: () => void
  /** 接管 AI 运行中命令：创建/复用绑定 pid 的终端实例并打开右侧面板终端标签（对标 Trae：AI 命令可在终端查看与交互） */
  openAiCommandTerminal: (pid: number, command: string) => void
  /** 激活/创建 AI 控制台终端实例（实时跟随 run_command 输出用） */
  showAiConsole: () => void
  removeTerminal: (id: string) => void
  setActiveTerminal: (id: string) => void

  // AI 文件变更追踪
  /** 记录一次 AI 文件变更（覆盖同路径旧记录） */
  recordFileChange: (change: FileChange) => void
  /** 记录 AI 文件变更到指定槽位（历史签名含 mode 参数，现恒为 canvas 唯一槽位） */
  recordFileChangeForMode: (change: FileChange, mode: AppMode) => void
  /** 清除指定文件的变更记录（用户接受变更后调用） */
  clearFileChange: (path: string) => void
  /** 撤销 AI 对文件的修改（恢复旧内容；create 删除文件，delete 重建写回删除前快照——第六十三轮 P1 起可恢复） */
  revertFileChange: (path: string) => Promise<void>

  /** 按 hunk 决策应用部分审阅结果：写回合成内容并清除该文件的变更记录 */
  applyFileReviewResult: (path: string, content: string) => Promise<void>
  /** 一键接受所有待审阅变更（清除全部变更记录） */
  clearAllFileChanges: () => void
  /** 一键撤销所有待审阅变更（逐个恢复：edit 恢复旧内容，create 删除文件，delete 重建写回快照） */
  revertAllFileChanges: () => Promise<void>
  /** 标记变更已查看 */
  markFileChangeViewed: (path: string) => void
  /** 进入/退出 diff 视图 */
  setDiffViewPath: (path: string | null) => void
}

let termSeq = 1

/** Work/Code/Canvas 模式无项目降级工作目录缓存（每次启动新建的时间戳目录，模块级避免进入响应式 state） */
let _fallbackCwd: string | null = null

/** 文件系统监听取消订阅函数（模块级，避免进入响应式 state） */
let _fsWatcherUnsubscribe: (() => void) | null = null
/** 文件树刷新防抖定时器（合并短时间内的多次 fs:change 事件） */
let _fsRefreshTimer: ReturnType<typeof setTimeout> | null = null
/** 防抖间隔：与主进程 FS_CHANGE_DEBOUNCE 对齐，进一步合并刷新请求 */
const FS_REFRESH_DEBOUNCE = 200

/** 启动文件系统监听（Electron 模式） */
function startFsWatcher(rootPath: string, onRefresh: () => void): void {
  // 清理旧监听
  stopFsWatcher()

  const desktopAPI = (window as Window & {
    desktopAPI?: {
      startWatch: (rootPath: string) => Promise<boolean>
      onFsChange: (cb: () => void) => () => void
    }
  }).desktopAPI
  if (!desktopAPI) return

  // 主进程启动 chokidar 监听
  desktopAPI.startWatch(rootPath).catch(() => { /* ignore */ })

  // 订阅变更事件：双层防抖（主进程 300ms + 渲染进程 200ms）
  _fsWatcherUnsubscribe = desktopAPI.onFsChange(() => {
    if (_fsRefreshTimer) clearTimeout(_fsRefreshTimer)
    _fsRefreshTimer = setTimeout(() => {
      onRefresh()
      _fsRefreshTimer = null
    }, FS_REFRESH_DEBOUNCE)
  })
}

/** 停止文件系统监听 */
function stopFsWatcher(): void {
  if (_fsRefreshTimer) {
    clearTimeout(_fsRefreshTimer)
    _fsRefreshTimer = null
  }
  if (_fsWatcherUnsubscribe) {
    _fsWatcherUnsubscribe()
    _fsWatcherUnsubscribe = null
  }
  const desktopAPI = (window as Window & {
    desktopAPI?: { stopWatch: () => Promise<boolean> }
  }).desktopAPI
  if (desktopAPI) {
    desktopAPI.stopWatch().catch(() => { /* ignore */ })
  }
}

export const useAppStore = create<AppState>((set, get) => ({
  project: null,
  projectName: '',
  tree: null,
  isGitRepo: false,
  recentProjects: [],
  // 标签行独立持久化（重启不回魂已关闭标签）；无记录时回退空——
  // 首次打开项目时 openProject 的 merge 会追加并落盘
  projectTabs: readPersistedProjectTabs() ?? [],

  // 项目状态缓存（历史遗留 keyed map，现仅 canvas 唯一槽位）
  modeProjects: {
    canvas: { ...EMPTY_PROJECT_STATE },
  },

  // 多项目桶（P5 反馈#2）：初始为空
  projectBuckets: {},

  // 应用模式：统一画板工作台（唯一布局，批次 D 起旧三模式 UI 移除）。
  // mode 字段保留（会话隔离/工具过滤仍消费），恒为 'canvas'。
  mode: 'canvas' as AppMode,

  sidebarView: 'explorer',
  sidebarOpen: true,
  sidebarWidth: 248,
  bottomView: null,
  bottomHeight: 260,
  aiPanelOpen: true,
  aiPanelWidth: 420,
  settingsOpen: false,
  aboutOpen: false,
  onboardingOpen: false,
  profileOpen: false,

  // 右侧面板标签页：任务摘要固定存在（不可关闭），初始仅此一页
  panelTabs: [{ id: 'task', kind: 'task' }],
  activePanelTabId: 'task',
  openPanelTab: (kind) => {
    const s = get()
    // browser 总是新建实例（多开）；其他类型复用既有实例
    let tab = kind === 'browser' ? undefined : s.panelTabs.find((t) => t.kind === kind)
    let id: string
    if (tab) {
      id = tab.id
    } else {
      id = `${kind}-${++panelTabSeq}`
      tab = { id, kind }
      set({ panelTabs: [...s.panelTabs, tab] })
    }
    set({ activePanelTabId: id, rightPanelOpen: true })
    return id
  },
  closePanelTab: (id) => {
    const s = get()
    if (id === 'task') return // 任务摘要固定，不可关闭
    const idx = s.panelTabs.findIndex((t) => t.id === id)
    if (idx === -1) return
    const next = s.panelTabs.filter((t) => t.id !== id)
    // 关闭的是激活页时：切换到前一个标签页（越界则后一个，兜底 task）
    const nextActive =
      s.activePanelTabId === id
        ? (next[Math.max(0, idx - 1)]?.id ?? 'task')
        : s.activePanelTabId
    set({ panelTabs: next, activePanelTabId: nextActive })
    // 全部关完（只剩 task）后保持面板开启并回到任务摘要
  },
  setActivePanelTab: (id, options) =>
    set((s) => ({
      activePanelTabId: id,
      // 实时跟随（对标 Trae 工具面板）：用户手动切换标签 = 接管视口，自动退出跟随。
      // 程序切换（跟随联动，byFollow: true）不退出。比 Trae「先关模式才能手动干预」更顺手
      followMode: options?.byFollow ? s.followMode : false,
    })),
  // 实时跟随模式：AI 工具执行阶段自动切换右侧面板展示对应工具（run_command→终端、文件类→任务摘要）
  followMode: false,
  setFollowMode: (on) => set({ followMode: on }),
  // 右侧面板默认隐藏：进入页面不显示，经顶部栏图标或左侧导航点击展开
  rightPanelOpen: false,
  setRightPanelOpen: (open) => set({ rightPanelOpen: open }),
  rightPanelWidth: 288,
  setRightPanelWidth: (w) => set({ rightPanelWidth: Math.max(240, Math.min(800, w)) }),
  // 左侧面板：默认展开，宽度 224px，可拖拽调整（范围 180~400），拖到小于 160 自动折叠
  leftPanelOpen: true,
  setLeftPanelOpen: (open) => set({ leftPanelOpen: open }),
  leftPanelWidth: 224,
  setLeftPanelWidth: (w) => set({ leftPanelWidth: Math.max(160, Math.min(600, w)) }),

  searchResultsCount: 0,
  gitChangesCount: 0,
  setSearchResultsCount: (n) => set({ searchResultsCount: n }),
  setGitChangesCount: (n) => set({ gitChangesCount: n }),

  tabs: [],
  activeTab: null,
  pendingRevealLine: null,
  clearPendingRevealLine: () => set({ pendingRevealLine: null }),
  recentlyClosedTabs: [],
  fileContents: {},
  binaryContents: {},
  binaryErrors: {},
  dirtyPaths: new Set(),
  // 对标 Trae：编辑器选区自动注入 AI 上下文（结构化：path+行号，供 AIPanel 渲染为 chip）
  editorSelection: null,
  setEditorSelection: (sel) => set({ editorSelection: sel }),
  cursorPosition: null,
  setCursorPosition: (pos) => set({ cursorPosition: pos }),

  fileChanges: {},
  diffViewPath: null,

  terminals: [],
  activeTerminal: null,

  openProject: (handle) => {
    // 用户重新打开项目：恢复语义重新生效（sessionClosedProject 只对
    // 「关闭后未再打开」的空窗期生效，防 attachFallbackProject 复活刚关的项目）
    sessionClosedProject = false
    // P6 修复：记录上次打开的项目（主进程 userData/app-state.json 持久化），
    // 重启后 App 启动流程按此路径恢复项目（对标 VS Code workspace restore）。
    // 仅磁盘项目（electron 模式）记录——浏览器沙箱/上传项目路径重启即失效无意义。
    if (handle.mode === 'electron' && handle.rootPath) {
      window.desktopAPI?.setLastProject(handle.rootPath)
        .then((st) => {
          // P5 反馈#5：主进程返回最新 recentProjects（置顶去重、上限 10）——
          // 同步进 store 供顶栏项目标签行消费
          if (st?.recentProjects) {
            const recents = st.recentProjects
            set((prev) => ({
              recentProjects: recents,
              // 标签行固定序（P5 反馈：切标签位置不能动）+ 独立持久化语义：
              // ① 已有标签保位保序（不因 recent 重排洗牌）
              // ② 仅追加本次打开的路径（若未在标签行）
              // ③ 不从 recents 回灌历史项目——关闭的标签不能在此复活
              //    （recentProjects 是历史记录语义，标签行是会话现场语义）
              projectTabs: (() => {
                const next = prev.projectTabs.includes(handle.rootPath as string)
                  ? prev.projectTabs
                  : [...prev.projectTabs, handle.rootPath as string]
                persistProjectTabs(next)
                return next
              })(),
            }))
          }
        })
        .catch(() => { /* 静默：恢复是尽力而为 */ })
    }

    // ── 性能分叉（P5 反馈：切标签卡顿）──
    // 桶已存在（=切回打开过的项目）：git 快照/代码索引/watcher 全部保留中，
    // 重跑 init 会无谓读写 700 个文件并重建索引——跳过；
    // 首次打开才做三件套（git init + 索引构建 + watcher）
    const perfBuckets = get().projectBuckets
    const perfPrevRoot = get().project?.rootPath ?? null
    const isSwitchBack = !!handle.rootPath && handle.rootPath in perfBuckets && handle.rootPath !== perfPrevRoot

    if (!isSwitchBack) {
      // 初始化 git 快照
      const files = new Map<string, string>()
      collectFiles(handle.tree, '', files)
      // 异步加载文件内容到 git 快照（仅顶层，避免大量读取）
      void (async () => {
        try {
          const allFiles = getAllFilePaths(handle.tree)
          for (const p of allFiles.slice(0, 200)) {
            try {
              const c = await handle.readFile(p)
              files.set(p, c)
            } catch {
              /* ignore */
            }
          }
          gitRepo.init(files, handle.isGit)
        } catch {
          /* ignore */
        }
      })()

      // #22: 项目打开时自动构建代码索引（对标 TraeWork 工作区代码索引）
      // 异步遍历项目文件，读取内容并建立 BM25 + 符号索引
      // 控制速率：每批 20 个文件，避免阻塞主线程
      // P2 修复：collectIndexablePaths 先过滤（代码/文本后缀 + ≤256KB + 排除
      // node_modules），避免把图片/字体/大二进制读进内存只为丢弃
      import('../lib/codeIndex').then(({ indexFile }) => {
        void (async () => {
          const paths = collectIndexablePaths(handle.tree)
          const batchSize = 20
          for (let i = 0; i < paths.length; i += batchSize) {
            const batch = paths.slice(i, i + batchSize)
            await Promise.all(batch.map(async (p) => {
              try {
                const content = await handle.readFile(p)
                indexFile(p, content)
              } catch {
                // 跳过无法读取的文件（二进制/权限等）
              }
            }))
          }
        })()
      })
    }

    // 启动文件系统监听（仅 Electron 模式：磁盘项目才需要监听外部变更）
    // 记录打开项目时的模式作为 watcher owner：磁盘变更只刷新该模式的树快照，
    // 避免后台 AI 执行（如 work 模式）写盘后，watcher 误刷新当前前台模式（如 code）的文件树。
    // 注：切换回来时也要重启 watcher（旧 watcher 在切走时被 stopFsWatcher 停了）
    if (handle.mode === 'electron' && handle.rootPath) {
      const ownerMode = get().mode
      startFsWatcher(handle.rootPath, () => get().refreshTreeForMode(ownerMode))
    }

    const firstTerminal =
      get().terminals.length > 0
        ? get().terminals
        : [{ id: `term-${Date.now()}`, name: 'bash', type: 'user' as const }]
    // ── 多项目桶切换（P5 反馈#2：项目互相独立、不覆盖、可并发）──
    // 1) 当前激活项目有 rootPath → 其状态桶换出存档（tabs/脏文件/git 变更原样保留）
    // 2) 目标项目桶存在 → 换入（切回标签时恢复现场，句柄复用不重扫磁盘）
    //    不存在 → 新建空桶（首次打开）
    // 3) 顶层 project/tree/tabs 等字段 = 激活桶的镜像（既有消费方零改动）
    const prevRoot = get().project?.rootPath ?? null
    const bucketKey = handle.rootPath ?? `__handle_${handle.name}`
    const prevBuckets = { ...get().projectBuckets }
    if (prevRoot) {
      // 归档以顶层为准（顶层是激活项目现场真相）：openFile/saveFile/clearFileChange/
      // applyFileReviewResult 等大多只写顶层——若归档引用 modeProjects.canvas 旧值，
      // 切回时会出现「已接受的审阅回魂 / 打开的文件丢失」。slot 仅兜底 UI 布局字段。
      const s0 = get()
      prevBuckets[prevRoot] = {
        ...s0.modeProjects.canvas,
        project: s0.project,
        projectName: s0.projectName,
        tree: s0.tree,
        isGitRepo: s0.isGitRepo,
        tabs: s0.tabs,
        activeTab: s0.activeTab,
        fileContents: s0.fileContents,
        binaryContents: s0.binaryContents,
        binaryErrors: s0.binaryErrors,
        dirtyPaths: s0.dirtyPaths,
        fileChanges: s0.fileChanges,
        diffViewPath: s0.diffViewPath,
      }
    }
    const existingBucket = prevBuckets[bucketKey]
    const nextBucket: ModeProjectState = existingBucket
      ? {
          // 已有桶：复用句柄与编辑器现场（切标签恢复现场；tree/isGit 用桶内快照，
          // 不重扫磁盘——watcher 若在跑会持续保鲜）
          ...existingBucket,
          project: existingBucket.project ?? handle,
        }
      : {
          // 新桶基底取 EMPTY_PROJECT_STATE 的 UI 字段 + 显式清空编辑器现场
          sidebarView: EMPTY_PROJECT_STATE.sidebarView,
          bottomView: null,
          aiPanelOpen: true,
          sidebarOpen: true,
          project: handle,
          projectName: handle.name,
          tree: handle.tree,
          isGitRepo: handle.isGit,
          tabs: [],
          activeTab: null,
          fileContents: {},
          binaryContents: {},
          binaryErrors: {},
          dirtyPaths: new Set(),
          fileChanges: {},
          diffViewPath: null,
        }
    const activeHandle = nextBucket.project ?? handle
    // 项目级模型记忆（多项目隔离）：归档旧项目模型选择，恢复目标项目的
    const prevRootForModel = get().project?.rootPath ?? null
    useSettingsStore.getState().switchProjectModel(prevRootForModel, activeHandle.rootPath ?? '')
    // 项目对话隔离：归档旧项目对话现场，恢复目标项目对话（动态 import 解环，
    // 同 closeProject 的 restoreContext 模式；openProject 为同步闭包，微任务延迟不影响语义）
    const prevRootForChat = get().project?.rootPath ?? null
    void import('./useAIStore').then((m) =>
      m.useAIStore.getState().switchProjectSession(prevRootForChat, activeHandle.rootPath ?? ''),
    )
    set((prev) => ({
      project: activeHandle,
      projectName: nextBucket.projectName,
      tree: nextBucket.tree,
      isGitRepo: nextBucket.isGitRepo,
      // 换入桶的编辑器现场（切回标签恢复打开文件与内容缓存）
      tabs: nextBucket.tabs,
      activeTab: nextBucket.activeTab,
      recentlyClosedTabs: [],
      fileContents: nextBucket.fileContents,
      binaryContents: nextBucket.binaryContents,
      binaryErrors: nextBucket.binaryErrors,
      dirtyPaths: nextBucket.dirtyPaths,
      terminals: firstTerminal,
      activeTerminal: firstTerminal[0].id,
      sidebarOpen: true,
      bottomView: 'terminal',
      // 模式缓存与桶表同步更新
      modeProjects: {
        ...prev.modeProjects,
        canvas: nextBucket,
      },
      projectBuckets: prevBuckets,
    }))
  },

  closeProject: () => {
    // 停止文件系统监听
    stopFsWatcher()
    const closedRoot = get().project?.rootPath ?? null
    // 本会话显式关闭标记：attachFallbackProject 据此跳过 lastProject 恢复——
    // 「关闭项目」的落点是默认工作目录，不是把刚关掉的项目开回来（2026-10-28
    // 实测复活链路：closeProject 置 null → CanvasWorkbench effect 感知 project=null
    // → attachFallbackProject 读 lastProject → openProject 复活）
    sessionClosedProject = true
    // P6 修复：清除 lastProject（用户显式关闭项目后，重启不再恢复到该项目；
    // recentProjects 列表在主进程保留，供"最近项目"入口使用）。
    // 主进程 state IPC 已串行化（读写单飞队列），此调用返回即已落盘
    void window.desktopAPI?.setLastProject(null).catch(() => { /* 静默 */ })
    set((prev) => ({
      project: null,
      projectName: '',
      tree: null,
      isGitRepo: false,
      tabs: [],
      activeTab: null,
      fileContents: {},
      binaryContents: {},
      binaryErrors: {},
      dirtyPaths: new Set(),
      // 同步清空模式缓存
      modeProjects: {
        ...prev.modeProjects,
        canvas: { ...EMPTY_PROJECT_STATE },
      },
      // 多项目桶：关闭的标签对应桶一并移除（其余项目桶不受影响，P5 反馈#2）
      projectBuckets: closedRoot
        ? Object.fromEntries(Object.entries(prev.projectBuckets).filter(([k]) => k !== closedRoot))
        : prev.projectBuckets,
      // 顶栏标签行同步移除该标签（并持久化——重启后不再回魂）
      recentProjects: closedRoot
        ? prev.recentProjects.filter((p) => p !== closedRoot)
        : prev.recentProjects,
      projectTabs: (() => {
        const next = closedRoot
          ? prev.projectTabs.filter((p) => p !== closedRoot)
          : prev.projectTabs
        persistProjectTabs(next)
        return next
      })(),
    }))
    // P1-8 修复：关闭项目时清理 AI 上下文中的旧项目文件引用
    // P2-10 解环：useAIStore 改经动态 import 获取，消除 useAppStore↔useAIStore 模块环
    //（closeProject 为同步闭包、全项目无外部调用方，微任务延迟执行不影响语义）
    void import('./useAIStore').then((m) => {
      m.useAIStore.getState().restoreContext(null)
      // 项目对话隔离：移除该项目的对话槽（其余项目的现场不受影响）；
      // 关闭项目 = 丢弃该标签的对话现场（浏览器关标签语义），顶层归零防串到默认目录
      if (closedRoot) m.useAIStore.getState().dropProjectSession(closedRoot)
      m.useAIStore.getState().clearMessages()
    })
    // 项目级模型记忆：移除该项目的记忆（其余项目不受影响）
    if (closedRoot) useSettingsStore.getState().dropProjectModel(closedRoot)
  },

  attachFallbackProject: async () => {
    const s = get()
    // 已有项目（含挂载过的默认目录）直接返回
    if (s.project) return

    // P6 修复：优先恢复上次打开的项目（主进程 userData/app-state.json 的
    // lastProject，openProject 时记录）。对标 VS Code 重启回上次工作区：
    // 关闭重开即回到上次项目（含文件树/git 状态/索引/watcher 全量挂载）。
    // 路径失效（项目被移动/删除/外接盘断开）时 buildProjectHandleForPath
    // 返回 null，自然回退默认工作目录，不报错打扰用户。
    // 会话内显式关闭过项目则跳过（sessionClosedProject）：关闭标签的落点是
    // 默认工作目录，不是复活刚关掉的项目——启动恢复语义仅限应用启动时
    if (!sessionClosedProject) {
      const lastProject = await window.desktopAPI
        ?.getAppState()
        .then((st) => st.lastProject)
        .catch(() => null)
      if (lastProject) {
        const { buildProjectHandleForPath } = await import('../lib/fs')
        const handle = await buildProjectHandleForPath(lastProject)
        // 竞态守卫：恢复期间用户可能已手动打开其他项目
        if (get().project) return
        if (handle) {
          get().openProject(handle)
          return
        }
        console.warn(`[P6] 上次项目恢复失败（路径不可读，回退默认工作目录）: ${lastProject}`)
      }
    }

    const { openFallbackProject } = await import('../lib/fs')
    const handle = await openFallbackProject()
    if (!handle) return
    // 竞态守卫：等待 readTree 期间用户可能已打开真实项目（或重复触发）
    if (get().project) return
    // 启动 fs watcher：默认目录内文件变更（AI 写入/外部修改）自动刷新树
    if (handle.mode === 'electron' && handle.rootPath) {
      startFsWatcher(handle.rootPath, () => get().refreshTreeForMode('canvas'))
    }
    // 轻量挂载：只设置 project/tree/projectName（不动 tabs/终端/UI 布局，
    // 也不做 git 快照与代码索引——默认目录是文档工作区而非代码工程）。
    // 2026-09：projectName 显示真实目录名（如 zhiyaow-workspace）而非
    // 硬编码「默认工作目录」——文件树根行与侧栏标题直接可读，切换目录后也一致
    const rootName =
      (typeof handle.rootPath === 'string'
        ? handle.rootPath.split(/[\\/]/).filter(Boolean).pop()
        : undefined) ?? '工作目录'
    set((prev) => ({
      project: handle,
      projectName: rootName,
      tree: handle.tree,
      isGitRepo: handle.isGit,
      modeProjects: {
        ...prev.modeProjects,
        canvas: {
          ...prev.modeProjects.canvas,
          project: handle,
          projectName: rootName,
          tree: handle.tree,
          isGitRepo: handle.isGit,
        },
      },
    }))
  },

  setSidebarView: (v) =>
    set((s) => ({
      sidebarView: v,
      sidebarOpen: s.sidebarView === v ? !s.sidebarOpen : true,
    })),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebarWidth: (w) => set({ sidebarWidth: Math.max(180, Math.min(w, 480)) }),
  setBottomView: (v) => set({ bottomView: v }),
  setBottomHeight: (h) => set({ bottomHeight: Math.max(120, Math.min(h, 800)) }),
  toggleAIPanel: () => set((s) => ({ aiPanelOpen: !s.aiPanelOpen })),
  setAIPanelOpen: (open) => set({ aiPanelOpen: open }),
  setAIPanelWidth: (w) => set({ aiPanelWidth: Math.max(320, Math.min(w, 720)) }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setAboutOpen: (open) => set({ aboutOpen: open }),
  setOnboardingOpen: (open) => set({ onboardingOpen: open }),
  setProfileOpen: (open) => set({ profileOpen: open }),

  openFile: async (path, content, line) => {
    // P1-2（20261102 二阶 PRD）：裸文件名解析——聊天链接（MarkdownRenderer PATH_RE
    // 匹配无目录路径）/工具步骤行传来的 path 可能是 basename（AI 正文习惯用裸
    // 文件名），项目根下找不到（实测"文件不存在: Home.tsx"）。入口处查项目树做
    // 唯一 basename 匹配，命中即整体重定向到完整相对路径（Tab/缓存/activeTab/
    // 行号跳转事件全用真实路径，不留双 key）。多命中/未命中/带目录路径不干预。
    if (!path.includes('/') && !useAppStore.getState().fileContents[path]) {
      const tree = useAppStore.getState().tree
      const matches: string[] = []
      const walk = (nodes: FileNode[] | undefined): void => {
        if (!nodes || matches.length > 1) return
        for (const n of nodes) {
          if (matches.length > 1) break
          if (n.kind === 'dir') walk(n.children)
          else if (n.name === path && n.path) matches.push(n.path)
        }
      }
      walk(tree?.children)
      if (matches.length === 1) {
        console.info(`[openFile] 裸文件名解析: ${path} → ${matches[0]}`)
        path = matches[0]
      }
    }
    const state = get()
    const name = path.split('/').pop() ?? path
    const exists = state.tabs.find((t) => t.path === path)

    // 二进制办公文档（Excel/Word/PPT）：通过 readFileBase64 读取，缓存到 binaryContents
    if (isBinaryOfficeFile(path)) {
      if (!exists) {
        set({ tabs: [...state.tabs, { path, name, dirty: false }] })
      }
      // 仅在未缓存时读取二进制内容
      if (state.binaryContents[path] === undefined) {
        try {
          let base64 = ''
          if (state.project) {
            base64 = (await state.project.readFileBase64(path)).base64
          } else {
            // 无项目降级：从 fallback cwd 读取（与 saveBinaryFile 对称），
            // 否则 Tab 打开但 base64 为空，Univer 渲染出空白文档
            const root = await get().getEffectiveCwd()
            const desktopAPI = (window as unknown as {
              desktopAPI?: { readFileBase64: (root: string, rel: string) => Promise<{ base64: string; mime: string; size: number }> }
            }).desktopAPI
            if (root && desktopAPI?.readFileBase64) {
              base64 = (await desktopAPI.readFileBase64(root, path)).base64
            }
          }
          if (base64) {
            // 成功读取：缓存内容并清除历史错误标记（空串=无错误，与读取端 ?? '' 配合）
            set((s) => ({
              binaryContents: { ...s.binaryContents, [path]: base64 },
              binaryErrors: { ...s.binaryErrors, [path]: '' },
            }))
          } else {
            // 读取流程走完但无内容：同样记录失败，避免 OfficeViewer 渲染空白文档误导用户
            set((s) => ({
              binaryErrors: { ...s.binaryErrors, [path]: '文件内容为空或读取通道不可用' },
            }))
          }
        } catch (e) {
          console.error('[openFile] readFileBase64 失败:', path, e)
          set((s) => ({
            binaryErrors: {
              ...s.binaryErrors,
              [path]: (e as Error)?.message ?? String(e),
            },
          }))
        }
      }
      set({ activeTab: path })
      return
    }

    // 以下为文本文件逻辑
    let text = content
    let readError = false
    if (text === undefined) {
      if (state.fileContents[path]) {
        text = state.fileContents[path]
      } else if (state.project) {
        try {
          text = await state.project.readFile(path)
        } catch (e) {
          console.error('[openFile] readFile 失败:', path, e)
          text = ''
          readError = true
        }
      } else {
        text = ''
      }
    }
    if (!exists) {
      // 读取失败时不缓存空内容，让后续 readFile 调用能重试
      const newContents = readError && !text
        ? state.fileContents
        : { ...state.fileContents, [path]: text }
      set({
        tabs: [...state.tabs, { path, name, dirty: false }],
        fileContents: newContents,
      })
    } else if (state.fileContents[path] !== text) {
      // Bug 修复（画板编辑空白，2026-10-28）：旧守卫 `=== undefined` 只在缓存
      // 缺失时写入——当缓存已固化为空串 ''（AI 流式生成文件早期/索引扫描读到
      // 0 字节壳，readFile 的「空字符串也缓存」语义落下的），此处读盘拿到全文
      // 却被守卫挡住，缓存永远是 '' → NodeEditorEmbed 拿空 value 渲染空白编辑器。
      // 预览走 project.readFile 直读磁盘不受影响——即「能预览，点编辑是空的」。
      // 改为「与刚读到的 text 不一致即刷新」：
      // - 空串固化自愈（磁盘读到全文 → 覆盖 ''）
      // - dirty 场景安全：L890 truthy 命中缓存时 text 即缓存值，比较相等不写，
      //   用户未保存编辑（缓存超前磁盘）不会被磁盘旧值覆盖
      if (!readError || text) {
        set({ fileContents: { ...state.fileContents, [path]: text } })
      }
    }
    // 行号定位请求：与 activeTab 同批写入，CodeEditor 挂载/更新后消费并清除
    set({ activeTab: path, ...(line != null ? { pendingRevealLine: { path, line } } : {}) })
  },

  closeTab: async (path) => {
    const state = get()
    // dirty 检查：有未保存修改时弹出确认对话框（对标 VS Code/TraeWork）
    // P3-14：原生 confirm 替换为全局 ConfirmDialog（promise-based）
    if (state.dirtyPaths.has(path)) {
      const confirmed = await useDialogStore.getState().askConfirm({
        title: '关闭标签',
        message: `${path} 有未保存的修改，关闭后将丢失。确定要关闭吗？`,
      })
      if (!confirmed) return
    }
    const idx = state.tabs.findIndex((t) => t.path === path)
    const newTabs = state.tabs.filter((t) => t.path !== path)
    const newActive =
      state.activeTab === path
        ? newTabs[Math.min(idx, newTabs.length - 1)]?.path ?? null
        : state.activeTab
    const newContents = { ...state.fileContents }
    delete newContents[path]
    // P0-4：同步清理二进制缓存与打开错误标记（大 base64 不清理会常驻内存；错误残留会挡住重开）
    const newBinary = { ...state.binaryContents }
    delete newBinary[path]
    const newBinaryErrors = { ...state.binaryErrors }
    delete newBinaryErrors[path]
    // 同时清除 dirty 标记
    const newDirty = new Set(state.dirtyPaths)
    newDirty.delete(path)
    // 记录到最近关闭栈（供 reopenClosedTab 恢复，去重后移至队首，上限 20）
    const closedTab = idx >= 0 ? state.tabs[idx] : undefined
    const newRecentlyClosed = closedTab
      ? [closedTab, ...state.recentlyClosedTabs.filter((t) => t.path !== path)].slice(0, 20)
      : state.recentlyClosedTabs
    set({ tabs: newTabs, activeTab: newActive, fileContents: newContents, binaryContents: newBinary, binaryErrors: newBinaryErrors, dirtyPaths: newDirty, recentlyClosedTabs: newRecentlyClosed })
  },

  setActiveTab: (path) => {
    // 切 tab 时清空编辑器选区（对标 Trae：选区随焦点文件切换而失效，避免旧选区跨文件驻留）
    set({ activeTab: path, editorSelection: null })
  },

  closeOtherTabs: async (path) => {
    const state = get()
    const dirtyClosing = state.tabs.filter((t) => t.path !== path && state.dirtyPaths.has(t.path))
    if (dirtyClosing.length > 0) {
      const confirmed = await useDialogStore.getState().askConfirm({
        title: '关闭其他标签',
        message: `${dirtyClosing.length} 个标签有未保存的修改，关闭后将丢失。确定要关闭吗？`,
      })
      if (!confirmed) return
    }
    const keepTab = state.tabs.find((t) => t.path === path)
    if (!keepTab) return
    const closed = state.tabs.filter((t) => t.path !== path)
    const newRecentlyClosed = [...closed, ...state.recentlyClosedTabs]
      .filter((t, i, arr) => i === arr.findIndex((x) => x.path === t.path))
      .slice(0, 20)
    const newContents: Record<string, string> = {}
    if (state.fileContents[path]) newContents[path] = state.fileContents[path]
    // P0-4：二进制缓存与错误标记同样只保留目标 tab
    const newBinary: Record<string, string> = {}
    if (state.binaryContents[path]) newBinary[path] = state.binaryContents[path]
    const newBinaryErrors: Record<string, string> = {}
    if (state.binaryErrors[path]) newBinaryErrors[path] = state.binaryErrors[path]
    const newDirty = new Set<string>()
    if (state.dirtyPaths.has(path)) newDirty.add(path)
    set({ tabs: [keepTab], fileContents: newContents, binaryContents: newBinary, binaryErrors: newBinaryErrors, dirtyPaths: newDirty, recentlyClosedTabs: newRecentlyClosed })
  },

  closeRightTabs: async (path) => {
    const state = get()
    const idx = state.tabs.findIndex((t) => t.path === path)
    if (idx < 0) return
    const closing = state.tabs.slice(idx + 1)
    const dirtyClosing = closing.filter((t) => state.dirtyPaths.has(t.path))
    if (dirtyClosing.length > 0) {
      const confirmed = await useDialogStore.getState().askConfirm({
        title: '关闭右侧标签',
        message: `${dirtyClosing.length} 个标签有未保存的修改，关闭后将丢失。确定要关闭吗？`,
      })
      if (!confirmed) return
    }
    const newTabs = state.tabs.slice(0, idx + 1)
    const newRecentlyClosed = [...closing, ...state.recentlyClosedTabs]
      .filter((t, i, arr) => i === arr.findIndex((x) => x.path === t.path))
      .slice(0, 20)
    const newContents = { ...state.fileContents }
    const closingPaths = new Set(closing.map((t) => t.path))
    Object.keys(newContents).forEach((p) => { if (closingPaths.has(p)) delete newContents[p] })
    // P0-4：右侧关闭的 tab 同步清理二进制缓存与错误标记
    const newBinary = { ...state.binaryContents }
    Object.keys(newBinary).forEach((p) => { if (closingPaths.has(p)) delete newBinary[p] })
    const newBinaryErrors = { ...state.binaryErrors }
    Object.keys(newBinaryErrors).forEach((p) => { if (closingPaths.has(p)) delete newBinaryErrors[p] })
    const newDirty = new Set(state.dirtyPaths)
    closingPaths.forEach((p) => newDirty.delete(p))
    set({ tabs: newTabs, fileContents: newContents, binaryContents: newBinary, binaryErrors: newBinaryErrors, dirtyPaths: newDirty, recentlyClosedTabs: newRecentlyClosed })
  },

  reopenClosedTab: () => {
    const state = get()
    if (state.recentlyClosedTabs.length === 0) return
    const [tab, ...rest] = state.recentlyClosedTabs
    set({ recentlyClosedTabs: rest })
    void get().openFile(tab.path)
  },

  moveTab: (from, to) => {
    const state = get()
    if (from === to || from < 0 || to < 0 || from >= state.tabs.length || to >= state.tabs.length) return
    const newTabs = [...state.tabs]
    const [moved] = newTabs.splice(from, 1)
    newTabs.splice(to, 0, moved)
    set({ tabs: newTabs })
  },

  updateFileContent: (path, content) =>
    set((s) => {
      const newDirty = new Set(s.dirtyPaths)
      newDirty.add(path)
      const newTabs = s.tabs.map((t) =>
        t.path === path ? { ...t, dirty: true } : t,
      )
      return {
        fileContents: { ...s.fileContents, [path]: content },
        dirtyPaths: newDirty,
        tabs: newTabs,
      }
    }),

  updateBinaryContent: (path, base64) =>
    set((s) => {
      const newDirty = new Set(s.dirtyPaths)
      newDirty.add(path)
      const newTabs = s.tabs.map((t) =>
        t.path === path ? { ...t, dirty: true } : t,
      )
      return {
        binaryContents: { ...s.binaryContents, [path]: base64 },
        dirtyPaths: newDirty,
        tabs: newTabs,
      }
    }),

  saveFile: async (path, _mode, preserveDirty) => {
    // 批次 D 收敛：mode 恒 canvas，唯一 slot——targetMode/isCurrent 分支拍平
    void _mode
    const state = get()
    const slot = state.modeProjects.canvas
    const project = slot?.project ?? null
    const fileContents = state.fileContents
    if (!project) {
      // 无项目降级：直接写 fallback cwd
      const cwd = await get().getFallbackCwd()
      if (cwd) {
        const content = fileContents[path] ?? ''
        const desktopAPI = (window as unknown as {
          desktopAPI?: { writeFile: (root: string, rel: string, c: string) => Promise<void> }
        }).desktopAPI
        if (desktopAPI) {
          await desktopAPI.writeFile(cwd, path, content)
          return
        }
      }
      return
    }
    const content = fileContents[path] ?? ''
    try {
      await project.writeFile(path, content)
      gitRepo.updateFile(path, content)
      // 清除 dirty 标记
      // preserveDirty=true 时（AI edit_file 调用）：不清除 dirty，让用户知道 AI 改了文件需确认
      // preserveDirty=false 时（用户手动保存）：正常清除 dirty
      if (!preserveDirty) {
        set((s) => {
          const targetSlot = s.modeProjects.canvas
          const newDirty = new Set(targetSlot.dirtyPaths)
          newDirty.delete(path)
          const newTabs = targetSlot.tabs.map((t) =>
            t.path === path ? { ...t, dirty: false } : t,
          )
          return {
            modeProjects: {
              ...s.modeProjects,
              canvas: { ...targetSlot, dirtyPaths: newDirty, tabs: newTabs },
            },
            dirtyPaths: newDirty,
            tabs: newTabs,
          }
        })
      }
    } catch (e) {
      throw e
    }
  },

  saveBinaryFile: async (path, _mode, preserveDirty) => {
    // 批次 D 收敛：mode 恒 canvas，唯一 slot——targetMode/isCurrent 分支拍平
    void _mode
    const state = get()
    const slot = state.modeProjects.canvas
    const project = slot?.project ?? null
    const base64 = state.binaryContents[path]
    // P0-3：无缓存显式抛错。之前静默 return 会让调用方误以为保存成功（实际丢写入），
    // 且掩盖「打开失败后仍触发保存」等上游异常流。调用点均有 catch/alert 兜底。
    if (!base64) {
      throw new Error(`保存失败：${path} 无已加载的二进制内容缓存（文件可能未成功打开）`)
    }
    if (!project) {
      // 无项目降级：直接写 fallback cwd（与 saveFile 对称）
      const cwd = await get().getFallbackCwd()
      if (cwd) {
        const desktopAPI = (window as unknown as {
          desktopAPI?: { writeFileBase64: (root: string, rel: string, b: string) => Promise<void> }
        }).desktopAPI
        if (desktopAPI) {
          await desktopAPI.writeFileBase64(cwd, path, base64)
          return
        }
      }
      // P0-3：降级通道全部不可用时同样显式抛错，不再静默吞掉
      throw new Error(`保存失败：无项目环境且桌面写入通道不可用（${path}）`)
    }
    try {
      await project.writeFileBase64(path, base64)
      if (!preserveDirty) {
        set((s) => {
          const targetSlot = s.modeProjects.canvas
          const newDirty = new Set(targetSlot.dirtyPaths)
          newDirty.delete(path)
          const newTabs = targetSlot.tabs.map((t) =>
            t.path === path ? { ...t, dirty: false } : t,
          )
          return {
            modeProjects: {
              ...s.modeProjects,
              canvas: { ...targetSlot, dirtyPaths: newDirty, tabs: newTabs },
            },
            dirtyPaths: newDirty,
            tabs: newTabs,
          }
        })
      }
    } catch (e) {
      throw e
    }
  },

  markDirty: (path, dirty) =>
    set((s) => {
      const newDirty = new Set(s.dirtyPaths)
      if (dirty) newDirty.add(path)
      else newDirty.delete(path)
      const newTabs = s.tabs.map((t) =>
        t.path === path ? { ...t, dirty } : t,
      )
      return { dirtyPaths: newDirty, tabs: newTabs }
    }),

  refreshTree: () => {
    const { project } = get()
    if (!project) return
    // 异步刷新文件树
    void (async () => {
      try {
        const newTree = await project.refresh()
        set({ tree: newTree })
      } catch {
        // 降级：使用内存中的 tree
        set({ tree: project.tree })
      }
    })()
  },

  refreshTreeForMode: (mode) => {
    // 后台 AI 执行期间磁盘变更：刷新发起模式（mode）的文件树快照，
    // 而非当前前台模式的树——避免 work 模式 AI 的文件改动出现在 code 模式文件树。
    const s = get()
    const slot = s.modeProjects[mode]
    const proj = slot?.project
    if (!proj) return
    const isCurrent = s.mode === mode
    void (async () => {
      try {
        const newTree = await proj.refresh()
        set((st) => ({
          // 同步更新发起模式的快照 tree；若发起模式恰为当前前台模式，同步 live tree
          modeProjects: {
            ...st.modeProjects,
            [mode]: { ...st.modeProjects[mode], tree: newTree },
          },
          ...(isCurrent ? { tree: newTree } : {}),
        }))

        // 外部文件变更后同步已打开标签页的内容（对标 TraeWork/VS Code 文件变更检测）
        // 仅对无未保存修改（非 dirty）的标签页重新读盘，dirty 标签页保留用户修改不覆盖
        const targetSlot = get().modeProjects[mode]
        const openTabs = targetSlot?.tabs ?? []
        const dirtyPaths = targetSlot?.dirtyPaths ?? new Set<string>()
        for (const tab of openTabs) {
          if (dirtyPaths.has(tab.path)) continue
          try {
            const freshContent = await proj.readFile(tab.path)
            set((st) => {
              const ts = st.modeProjects[mode]
              return {
                modeProjects: {
                  ...st.modeProjects,
                  [mode]: { ...ts, fileContents: { ...ts.fileContents, [tab.path]: freshContent } },
                },
                ...(st.mode === mode ? { fileContents: { ...st.fileContents, [tab.path]: freshContent } } : {}),
              }
            })
          } catch {
            // 文件已被外部删除：从标签页和缓存中移除
            set((st) => {
              const ts = st.modeProjects[mode]
              const filteredTabs = ts.tabs.filter((t) => t.path !== tab.path)
              const filteredContents = { ...ts.fileContents }
              delete filteredContents[tab.path]
              const newActive = st.activeTab === tab.path
                ? filteredTabs[Math.max(0, filteredTabs.length - 1)]?.path ?? null
                : st.activeTab
              return {
                modeProjects: {
                  ...st.modeProjects,
                  [mode]: { ...ts, tabs: filteredTabs, fileContents: filteredContents },
                },
                ...(st.mode === mode ? { tabs: filteredTabs, fileContents: filteredContents, activeTab: newActive } : {}),
              }
            })
          }
        }
      } catch {
        // 降级：使用内存中的 tree
        const fallback = proj.tree
        set((st) => ({
          modeProjects: {
            ...st.modeProjects,
            [mode]: { ...st.modeProjects[mode], tree: fallback },
          },
          ...(isCurrent ? { tree: fallback } : {}),
        }))
      }
    })()
  },

  getProjectFiles: () => {
    const { tree } = get()
    if (!tree) return []
    return getAllFilePaths(tree)
  },

  getFallbackCwd: async () => {
    // 缓存命中直接返回（含 null：非 Electron 环境，避免反复 IPC）
    if (_fallbackCwd !== null) return _fallbackCwd
    try {
      const desktopAPI = (window as unknown as {
        desktopAPI?: { ensureWorkDir: () => Promise<string> }
      }).desktopAPI
      if (desktopAPI?.ensureWorkDir) {
        _fallbackCwd = await desktopAPI.ensureWorkDir()
      }
    } catch {
      _fallbackCwd = null
    }
    return _fallbackCwd
  },

  getEffectiveCwd: async () => {
    const { project } = get()
    // 项目打开时优先用项目根目录
    if (project?.rootPath) return project.rootPath
    // 无项目：降级到默认工作目录（每次启动新建）
    return await get().getFallbackCwd()
  },

  readFile: async (path, _mode) => {
    // 批次 D 收敛：mode 恒 canvas，唯一 slot——targetMode/isCurrent 分支拍平
    void _mode
    const state = get()
    const slot = state.modeProjects.canvas
    const project = slot?.project ?? null
    const projectName = slot?.projectName ?? ''
    const fileContents = state.fileContents
    // 对标 Trae：路径规范化兜底，剥离项目名前缀/绝对路径前缀等
    const normalized = normalizeProjectPath(path, projectName, project?.rootPath)
    // 优先使用内存缓存（fileContents），但空缓存（''）不可信，需重读磁盘
    if (fileContents[normalized]) return fileContents[normalized]
    if (project) {
      try {
        const content = await project.readFile(normalized)
        // 缓存读取结果（空字符串也缓存，避免反复失败）
        set((s) => {
          const targetSlot = s.modeProjects.canvas
          return {
            modeProjects: {
              ...s.modeProjects,
              canvas: {
                ...targetSlot,
                fileContents: { ...targetSlot.fileContents, [normalized]: content },
              },
            },
            fileContents: { ...s.fileContents, [normalized]: content },
          }
        })
        return content
      } catch (e) {
        const errMsg = (e as Error)?.message ?? String(e)
        // 路径超界（E_PATHS_FORMAT）是 AI 可纠正的错误，不应吞掉返回空字符串——
        // 否则 tools 层把空字符串当"空文件"成功返回，AI 困惑重试形成循环。
        // 透传异常让 tools 层返回明确的 E_PATHS_FORMAT 错误提示，引导 AI 用相对路径重试。
        if (errMsg.includes('E_PATHS_FORMAT')) {
          throw e
        }
        // 探测性读取（buildContext 的 package.json 技术栈探测等）失败属预期路径，
        // error 级刷屏会误导排查（Python 项目无 package.json 每轮报错）；工具层
        // read_file 的失败由工具结果单独报告，不依赖此日志
        debugLog('[readFile] 失败:', normalized, errMsg)
        return ''
      }
    }
    // 无项目降级：用 fallback cwd + desktopAPI 直接读
    const cwd = await get().getFallbackCwd()
    if (cwd) {
      try {
        const desktopAPI = (window as unknown as {
          desktopAPI?: { readFile: (root: string, rel: string) => Promise<string> }
        }).desktopAPI
        if (desktopAPI) {
          return await desktopAPI.readFile(cwd, normalized)
        }
      } catch (e) {
        console.error('[readFile fallback] 失败:', normalized, e)
      }
    }
    return ''
  },

  createFile: async (path, content = '', _mode) => {
    // 批次 D 收敛：mode 恒 canvas，唯一 slot
    void _mode
    const s = get()
    const slot = s.modeProjects.canvas
    const project = slot?.project ?? null
    if (!project) {
      // 无项目降级：用 fallback cwd + desktopAPI 直接创建
      const cwd = await get().getFallbackCwd()
      if (cwd) {
        const desktopAPI = (window as unknown as {
          desktopAPI?: { createFile: (root: string, rel: string, c: string) => Promise<void> }
        }).desktopAPI
        if (desktopAPI) {
          await desktopAPI.createFile(cwd, path, content)
          get().refreshTreeForMode('canvas')
          return
        }
      }
      throw new Error('未打开项目，无法创建文件')
    }
    await project.createFile(path, content)
    // 刷新文件树（同步 live tree）
    const newTree = await project.refresh()
    set((st) => ({
      modeProjects: {
        ...st.modeProjects,
        canvas: { ...st.modeProjects.canvas, tree: newTree },
      },
      tree: newTree,
    }))
    {
      // 覆盖已打开的文件（画板节点/经典 tab 开着，缓存有旧值）时必须直接
      // 双写缓存（顶层 + slot）——openFile 的 exists 分支只在缓存为 undefined 时写入，
      // 覆盖场景会被跳过 → 磁盘新/缓存旧 → ①聚焦弹「已被外部修改」②编辑器与画板节点
      // 仍显示旧内容 ③后续 AI edit_file 以旧缓存为快照基线，会把磁盘新值覆盖回旧基线
      // （AI 声称的写入与磁盘实际内容不一致——"确认弹窗后文件仍然不对"的根因）。
      // tabs/activeTab 不动：文件已打开，无需重复注入 tab。
      const st = get()
      const alreadyOpen = st.fileContents[path] !== undefined || st.tabs.some((t) => t.path === path)
      if (alreadyOpen) {
        set((s2) => {
          const slot2 = s2.modeProjects.canvas
          // AI 覆盖后缓存与磁盘一致：dirty（"缓存超前磁盘"）语义失效，一并清除
          const newDirty = new Set(s2.dirtyPaths)
          newDirty.delete(path)
          const newTabs = s2.tabs.map((t) => (t.path === path ? { ...t, dirty: false } : t))
          return {
            fileContents: { ...s2.fileContents, [path]: content },
            tabs: newTabs,
            dirtyPaths: newDirty,
            modeProjects: {
              ...s2.modeProjects,
              canvas: { ...slot2, fileContents: { ...slot2.fileContents, [path]: content }, dirtyPaths: newDirty, tabs: newTabs },
            },
          }
        })
      } else {
        // 全新文件：自动打开（tab + 缓存注入）
        await get().openFile(path, content)
      }
    }
  },

  createBinaryFile: async (path, base64, _mode) => {
    // 批次 D 收敛：mode 恒 canvas，唯一 slot
    void _mode
    const s = get()
    const slot = s.modeProjects.canvas
    const project = slot?.project ?? null
    if (!project) {
      // 无项目降级：用 fallback cwd + desktopAPI.writeFileBase64 直接创建
      const cwd = await get().getFallbackCwd()
      if (cwd) {
        const desktopAPI = (window as unknown as {
          desktopAPI?: { writeFileBase64: (root: string, rel: string, b: string) => Promise<void> }
        }).desktopAPI
        if (desktopAPI) {
          await desktopAPI.writeFileBase64(cwd, path, base64)
          get().refreshTreeForMode('canvas')
          // P1-3/P2-1 修复：降级分支写盘后自动打开——否则 AI 生成文档/表格/PPT 后用户完全看不到
          set((st) => ({ binaryContents: { ...st.binaryContents, [path]: base64 } }))
          await get().openFile(path)
          return
        }
      }
      throw new Error('未打开项目，无法创建文件')
    }
    await project.writeFileBase64(path, base64)
    const newTree = await project.refresh()
    set((st) => ({
      modeProjects: {
        ...st.modeProjects,
        canvas: { ...st.modeProjects.canvas, tree: newTree },
      },
      tree: newTree,
    }))
    // 预缓存二进制内容，再自动打开（openFile 会跳过磁盘读取直接复用缓存）
    set((st) => ({ binaryContents: { ...st.binaryContents, [path]: base64 } }))
    await get().openFile(path)
  },

  deleteFile: async (path, _mode) => {
    // 批次 D 收敛：mode 恒 canvas，唯一 slot
    void _mode
    const s = get()
    const slot = s.modeProjects.canvas
    const project = slot?.project ?? null
    if (!project) {
      // 无项目降级
      const cwd = await get().getFallbackCwd()
      if (cwd) {
        const desktopAPI = (window as unknown as {
          desktopAPI?: { deleteFile: (root: string, rel: string) => Promise<void> }
        }).desktopAPI
        if (desktopAPI) {
          await desktopAPI.deleteFile(cwd, path)
          get().refreshTreeForMode('canvas')
          return
        }
      }
      throw new Error('未打开项目，无法删除文件')
    }
    await project.deleteFile(path)
    get().closeTab(path)
    // 刷新文件树
    const newTree = await project.refresh()
    set((st) => ({
      modeProjects: {
        ...st.modeProjects,
        canvas: { ...st.modeProjects.canvas, tree: newTree },
      },
      tree: newTree,
    }))
    // P1-8 修复：删除文件时联动清理 AI 上下文中的陈旧引用
    // P2-10 解环：useAIStore 改经动态 import 获取，消除 useAppStore↔useAIStore 模块环
    const { useAIStore } = await import('./useAIStore')
    useAIStore.getState().removeFileFromContext(path)
  },

  createDir: async (path) => {
    const { project } = get()
    if (!project) return
    await project.createDir(path)
    const newTree = await project.refresh()
    set({ tree: newTree })
  },

  deleteDir: async (path) => {
    const { project } = get()
    if (!project) return
    await project.deleteDir(path)
    const newTree = await project.refresh()
    set({ tree: newTree })
  },

  renameFile: async (oldPath, newPath) => {
    const { project, tabs, fileContents } = get()
    if (!project) return
    // 保存旧文件内容
    const oldContent = fileContents[oldPath]
    await project.rename(oldPath, newPath)
    // 关闭旧标签
    get().closeTab(oldPath)
    // 刷新文件树
    const newTree = await project.refresh()
    set({ tree: newTree })
    // 如果旧文件已打开，用新路径打开
    if (oldContent !== undefined) {
      await get().openFile(newPath, oldContent)
    }
    // 更新引用了旧路径的标签
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.path === oldPath) {
          return { ...t, path: newPath, name: newPath.split('/').pop() ?? newPath }
        }
        return t
      }),
    }))
  },

  addTerminal: () =>
    set((s) => {
      const id = `term-${Date.now()}-${termSeq++}`
      const name = `bash ${s.terminals.filter((t) => t.type === 'user').length + 1}`
      return {
        terminals: [...s.terminals, { id, name, type: 'user' as const }],
        activeTerminal: id,
        bottomView: 'terminal',
      }
    }),

  showAiTerminal: () => {
    // 修复死链：原来设置 bottomView:'terminal'，但底部终端组件已不再渲染（终端已迁到右侧面板）
    get().openPanelTab('terminal')
  },

  /** 接管 AI 运行中命令（对标 Trae：AI 命令可在终端查看与交互）。
   * 创建/复用绑定 pid 的终端实例（回放缓冲 + 实时流 + 交互写入），并打开右侧面板终端标签 */
  openAiCommandTerminal: (pid: number, command: string) => {
    const id = `ai-pty-${pid}`
    set((s) => {
      if (s.terminals.some((t) => t.id === id)) {
        return { activeTerminal: id }
      }
      const name = command.length > 16 ? command.slice(0, 16) + '…' : command
      return {
        terminals: [...s.terminals, { id, name, type: 'ai' as const, externalPid: pid }],
        activeTerminal: id,
      }
    })
    get().openPanelTab('terminal')
  },

  /** 实时跟随用：激活/创建「AI 控制台」终端实例（AiTerminalView，展示 run_command 实时输出流） */
  showAiConsole: () => {
    set((s) => {
      const console_ = s.terminals.find((t) => t.type === 'ai' && t.externalPid === undefined)
      if (console_) return { activeTerminal: console_.id }
      return {
        terminals: [...s.terminals, { id: 'ai-console', name: 'AI 控制台', type: 'ai' as const }],
        activeTerminal: 'ai-console',
      }
    })
    get().openPanelTab('terminal')
  },

  removeTerminal: (id) =>
    set((s) => {
      const newTerms = s.terminals.filter((t) => t.id !== id)
      const newActive =
        s.activeTerminal === id ? newTerms[0]?.id ?? null : s.activeTerminal
      return { terminals: newTerms, activeTerminal: newActive }
    }),

  setActiveTerminal: (id) => set({ activeTerminal: id }),

  // ============ AI 文件变更追踪 ============

  recordFileChange: (change) =>
    set((s) => ({
      fileChanges: { ...s.fileChanges, [change.path]: change },
    })),

  recordFileChangeForMode: (change, mode) =>
    set((s) => {
      const targetSlot = s.modeProjects[mode]
      const updatedSlot = {
        ...targetSlot,
        fileChanges: { ...targetSlot.fileChanges, [change.path]: change },
      }
      const isCurrent = s.mode === mode
      return {
        modeProjects: { ...s.modeProjects, [mode]: updatedSlot },
        ...(isCurrent
          ? { fileChanges: { ...s.fileChanges, [change.path]: change } }
          : {}),
      }
    }),

  clearFileChange: (path) =>
    set((s) => {
      const newChanges = { ...s.fileChanges }
      delete newChanges[path]
      // 如果正在查看该文件的 diff，关闭 diff 视图
      const newDiffView = s.diffViewPath === path ? null : s.diffViewPath
      return { fileChanges: newChanges, diffViewPath: newDiffView }
    }),

  markFileChangeViewed: (path) =>
    set((s) => {
      const existing = s.fileChanges[path]
      if (!existing || existing.viewed) return s
      return {
        fileChanges: {
          ...s.fileChanges,
          [path]: { ...existing, viewed: true },
        },
      }
    }),

  setDiffViewPath: (path) => {
    set({ diffViewPath: path })
    // 进入 diff 视图时标记为已查看
    if (path) {
      get().markFileChangeViewed(path)
    }
  },

  revertFileChange: async (path) => {
    const state = get()
    const change = state.fileChanges[path]
    if (!change) return
    const { project } = state

    try {
      if (change.type === 'create') {
        // AI 创建的文件 → 删除它（deleteFile 内部自带无项目 fallback，Canvas 场景同样生效）
        await get().deleteFile(path)
        get().clearFileChange(path)
      } else if (change.type === 'edit') {
        // AI 编辑的文件 → 恢复旧内容
        if (!project) return
        await project.writeFile(path, change.oldContent)
        gitRepo.updateFile(path, change.oldContent)
        set((s) => {
          const newDirty = new Set(s.dirtyPaths)
          newDirty.delete(path)
          return {
            fileContents: { ...s.fileContents, [path]: change.oldContent },
            dirtyPaths: newDirty,
            tabs: s.tabs.map((t) => (t.path === path ? { ...t, dirty: false } : t)),
            fileChanges: (() => {
              const nc = { ...s.fileChanges }
              delete nc[path]
              return nc
            })(),
            diffViewPath: s.diffViewPath === path ? null : s.diffViewPath,
          }
        })
      } else if (change.type === 'delete') {
        // P1（第六十三轮）：删除可恢复——delete_file 删除前已捕获快照
        //（文本 oldContent / 二进制 oldBase64），恢复 = 重建文件写回快照。
        // 二进制（docx/xlsx/图片）走 base64 通道；无项目时（Canvas fallback 场景）
        // 经 desktopAPI 兜底。画板节点不自动恢复（删除时已随 removeNodesByPath
        // 移除，位置等节点元数据未留存），需要时从文件树重新拖入。
        if (change.oldBase64 !== undefined) {
          if (project) {
            await project.writeFileBase64(path, change.oldBase64)
          } else {
            const cwd = await get().getFallbackCwd()
            const desktopAPI = (window as unknown as {
              desktopAPI?: { writeFileBase64: (root: string, rel: string, b: string) => Promise<void> }
            }).desktopAPI
            if (!cwd || !desktopAPI) return
            await desktopAPI.writeFileBase64(cwd, path, change.oldBase64)
          }
        } else {
          if (project) {
            await project.writeFile(path, change.oldContent)
          } else {
            const cwd = await get().getFallbackCwd()
            const desktopAPI = (window as unknown as {
              desktopAPI?: { writeFile: (root: string, rel: string, c: string) => Promise<void> }
            }).desktopAPI
            if (!cwd || !desktopAPI) return
            await desktopAPI.writeFile(cwd, path, change.oldContent)
          }
        }
        // 恢复文件树可见性（deleteFile 已把文件从树上移除）
        get().refreshTreeForMode(state.mode)
        // git 跟踪恢复（仅文本——二进制无文本内容可送 gitRepo）
        if (project && change.oldContent) gitRepo.updateFile(path, change.oldContent)
        set((s) => {
          const nc = { ...s.fileChanges }
          delete nc[path]
          return {
            // 文本文件恢复内容缓存；二进制不写 fileContents（openFile 时经
            // readFileBase64 重读进 binaryContents）
            ...(change.oldBase64 === undefined && change.oldContent
              ? { fileContents: { ...s.fileContents, [path]: change.oldContent } }
              : {}),
            fileChanges: nc,
            diffViewPath: s.diffViewPath === path ? null : s.diffViewPath,
          }
        })
      }
    } catch (e) {
      throw e
    }
  },

  /** 按 hunk 决策应用部分审阅结果：写回合成内容并清除该文件的变更记录 */
  applyFileReviewResult: async (path, content) => {
    const { project } = get()
    if (!project) return

    await project.writeFile(path, content)
    gitRepo.updateFile(path, content)
    set((s) => {
      const newDirty = new Set(s.dirtyPaths)
      newDirty.delete(path)
      return {
        fileContents: { ...s.fileContents, [path]: content },
        dirtyPaths: newDirty,
        tabs: s.tabs.map((t) => (t.path === path ? { ...t, dirty: false } : t)),
        fileChanges: (() => {
          const nc = { ...s.fileChanges }
          delete nc[path]
          return nc
        })(),
        diffViewPath: s.diffViewPath === path ? null : s.diffViewPath,
      }
    })
  },

  clearAllFileChanges: () =>
    set({ fileChanges: {}, diffViewPath: null }),

  revertAllFileChanges: async () => {
    const paths = Object.keys(get().fileChanges)
    // 逐个撤销（edit 恢复旧内容，create 删除文件，delete 跳过）
    for (const p of paths) {
      try {
        await get().revertFileChange(p)
      } catch {
        // 单个撤销失败不阻塞其余文件
      }
    }
    set({ fileChanges: {}, diffViewPath: null })
  },
}))

function collectFiles(node: FileNode, prefix: string, out: Map<string, string>): void {
  if (!node.children) return
  for (const child of node.children) {
    const p = prefix ? `${prefix}/${child.name}` : child.path
    if (child.kind === 'file') {
      // 内容稍后异步加载，先占位路径（空内容），异步块再回填前 200 个
      out.set(p, '')
    } else {
      collectFiles(child, p, out)
    }
  }
}

export function getAllFilePaths(node: FileNode): string[] {
  const out: string[] = []
  const walk = (n: FileNode) => {
    if (n.kind === 'file') out.push(n.path)
    if (n.children) n.children.forEach(walk)
  }
  if (node.children) node.children.forEach(walk)
  return out
}

/**
 * P2 修复：openProject 预读索引的文件过滤——只读"索引有意义"的代码/文本文件。
 * 旧实现对树中前 500 个文件无差别 readFile：图片/字体/pdf/视频等二进制读成
 * 乱码字符串再丢弃（BM25 分词无产出），纯浪费 IPC 与主进程 IO；node_modules
 * 深层依赖同样无预读价值（按需 read_file 时才索引）。
 * 树的 FileNode 带 size（buildTree stat），≤256KB 的代码/文本后缀才预读。
 */
const CODE_INDEXABLE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs',
  'php', 'dart', 'scala', 'sh', 'bash', 'ps1', 'sql',
  'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'scss', 'less',
  'md', 'txt', 'csv', 'env', 'gitignore', 'dockerfile', 'prisma',
])
const CODE_INDEX_MAX_SIZE = 256 * 1024

export function isIndexableForPreload(node: FileNode): boolean {
  if (node.kind !== 'file') return false
  if (node.path.includes('node_modules/')) return false
  if ((node.size ?? 0) > CODE_INDEX_MAX_SIZE) return false
  const ext = node.name.split('.').pop()?.toLowerCase() ?? ''
  // 无后缀文件（Makefile/Dockerfile/LICENSE 等）：小文件放行（多为文本）
  return ext === '' ? (node.size ?? 0) > 0 : CODE_INDEXABLE_EXTS.has(ext)
}

/** 收集预读索引目标（深度优先，与 getAllFilePaths 同序；上限 500） */
export function collectIndexablePaths(node: FileNode, max = 500): string[] {
  const out: string[] = []
  const walk = (n: FileNode) => {
    if (out.length >= max) return
    if (n.kind === 'file' && isIndexableForPreload(n)) out.push(n.path)
    if (n.children) n.children.forEach(walk)
  }
  if (node.children) node.children.forEach(walk)
  return out
}
