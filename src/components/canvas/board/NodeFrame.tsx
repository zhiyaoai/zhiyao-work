import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { NodeResizer } from '@xyflow/react'
import { Minus, X, FileWarning, ArrowLeft, ArrowRight, RotateCw, Globe, ExternalLink, SquareTerminal, Eye } from 'lucide-react'
import { useBoardStore, type BoardNode, type BoardNodeKind } from '@/store/useBoardStore'
import { useAppStore } from '@/store/useAppStore'
import { useAIStore } from '@/store/useAIStore'
import { registerBrowserView, unregisterBrowserView, setBrowserNavigating } from '@/lib/browserRegistry'
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer'
import { Tooltip } from '@/components/Tooltip'
import { KIND_META } from '../kindMeta'
import { canvasToast } from '../toast'
import { SheetView } from './nodes/SheetView'
import { MindView } from './nodes/OfficeViews'
import { ChartView, UiView, CodeNodeView } from './nodes/AssetViews'
import { NodeEditorEmbed } from './NodeEditor'
import { TerminalNode } from './nodes/TerminalNode'
// Electron <webview> 标签：JSX 类型由 @types/react 内置（WebViewHTMLAttributes），
// webviewTag 已在 electron/main.ts 启用

/**
 * 画板通用节点框（P1a 骨架 + C1 流式/编辑 + C2 全类型渲染 + C6 全屏纵深）
 * - 展开态：标题栏（拖拽柄 .board-node-head，双击进全屏纵深）+ 内容区 + 最小化/关闭按钮
 * - 图标态：图标 + 名称，整体可拖，点击展开（BoardCanvas onNodeClick 统一处理）
 * - 选中态：accent 边框（React Flow selected）
 * - props 为最小接口：既作 React Flow 节点渲染，也被全屏遮罩层直接复用
 */
interface NodeFrameProps {
  id: string
  data: BoardNode['data']
  selected?: boolean
  /** canvas=画布节点（默认）/ fullscreen=全屏纵深层（C6）：全屏时画布原实例 visibility 隐藏，防双实例输入/编辑分裂 */
  variant?: 'canvas' | 'fullscreen'
}

export const NodeFrame = memo(function NodeFrame({ id, data, selected, variant = 'canvas' }: NodeFrameProps) {
  const setNodeState = useBoardStore((s) => s.setNodeState)
  const closeNode = useBoardStore((s) => s.closeNode)
  /** 悬停态：resize 手柄显示依据（2026-09 起 hover 显示，替代 selected 显示） */
  const [isHovered, setIsHovered] = useState(false)
  /** 本节点正处于全屏纵深（画布实例隐藏，全屏层接管渲染） */
  const inFullscreen = variant === 'canvas' && useBoardStore((s) => s.fullscreenNodeId === id)
  const meta = KIND_META[data.kind]
  const Icon = meta.icon

  /* ── 图标态：最小化视图，点击展开 ── */
  if (data.state === 'icon') {
    return (
      <div
        className={`group/icon relative flex h-full w-full cursor-grab flex-col items-center justify-center gap-1.5 rounded-lg border bg-zy-bg-elev transition-colors ${
          selected ? 'border-zy-accent' : 'border-zy-border hover:border-zy-accent/60'
        }`}
        title={`${data.title} · 点击展开`}
      >
        <button
          className="nodrag absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded text-zy-text-dim opacity-0 transition-opacity hover:bg-zy-bg-soft hover:text-zy-text group-hover/icon:opacity-100"
          onClick={(e) => {
            e.stopPropagation()
            closeNode(id)
          }}
          title="关闭（可从左侧栏重新打开）"
        >
          <X className="h-2.5 w-2.5" />
        </button>
        <Icon className="h-[19px] w-[19px] text-zy-text-soft transition-colors group-hover/icon:text-zy-accent" />
        <span className="max-w-[60px] truncate text-center text-xs font-medium text-zy-text">
          {data.title}
        </span>
      </div>
    )
  }

  /* ── 展开态：标题栏 + 内容区 ── */
  return (
    <div
      style={inFullscreen ? { visibility: 'hidden' } : undefined}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={`flex h-full w-full flex-col overflow-hidden rounded-lg border transition-colors bg-zy-bg-elev ${
        data.generating
          ? 'border-zy-accent animate-board-generating shadow-accent'
          : selected
            ? 'border-zy-accent shadow-accent'
            : 'border-zy-border hover:border-zy-accent/50'
      }`}
    >
      {/* resize 手柄（PRD §590 决策13，2026-09 修订）：hover 显示（原 selected 显示——
          文件打开不再自动选中，若仍绑 selected 则 resize 手柄永不出现）；尺寸经
          onNodesChange 更新 style 并持久化进 .zyboard；仅画布实例（全屏层无 React Flow 上下文） */}
      {variant === 'canvas' && (
        <NodeResizer
          isVisible={isHovered}
          minWidth={300}
          minHeight={200}
          lineClassName="!border-zy-accent/50"
          handleClassName="!h-2 !w-2 !rounded-[3px] !border-zy-accent !bg-zy-bg-elev"
        />
      )}
      {/* 标题栏 = 拖拽柄（类名与 useBoardStore.NODE_DRAG_HANDLE 对应）· 双击进全屏纵深 */}
      <div
        title={`${data.title} · 拖拽移动 · 双击全屏编辑`}
        onDoubleClick={(e) => {
          e.stopPropagation()
          useBoardStore.getState().setFullscreenNode(id)
        }}
        className="board-node-head flex h-[26px] shrink-0 cursor-grab items-center gap-1.5 border-b border-zy-border/60 px-2 active:cursor-grabbing"
      >
        <Icon className="h-3.5 w-3.5 shrink-0 text-zy-accent" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-zy-text">{data.title}</span>
        {data.generating && (
          <span className="flex shrink-0 items-center gap-1 rounded-pill bg-zy-accent/10 px-1.5 py-px text-[10px] font-medium text-zy-accent">
            <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
            生成中
          </span>
        )}
        <div className="nodrag flex shrink-0 gap-0.5">
          {data.path && /\.(pptx?|docx?|xlsx?|xlsm|pdf|xmind|png|jpe?g|gif|svg|mp4|mp3|csv)$/i.test(data.path) && (
            <button
              className="flex h-[18px] w-[18px] items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
              title="用系统应用打开（PowerPoint/WPS/Excel…）· 外部编辑保存后关闭重开本节点即可看到最新"
              onClick={async (e) => {
                e.stopPropagation()
                const root = useAppStore.getState().project?.rootPath
                const desktopAPI = (window as unknown as {
                  desktopAPI?: { openInSystemApp: (root: string, rel: string) => Promise<{ ok: boolean; mode: 'opened' | 'revealed' | 'failed'; message: string }> }
                }).desktopAPI
                if (!root || !desktopAPI) {
                  canvasToast('系统应用打开仅在桌面端可用', 'warn')
                  return
                }
                const res = await desktopAPI.openInSystemApp(root, data.path!)
                if (res.ok) {
                  // 清内存缓存：外部编辑保存后，节点重开/全屏往返时重新读盘拿最新内容
                  useAppStore.setState((s) => {
                    const next = { ...s.binaryContents }
                    delete next[data.path!]
                    return { binaryContents: next }
                  })
                }
                canvasToast(res.message, 'error')
              }}
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          )}
          <button
            className="flex h-[18px] w-[18px] items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
            onClick={(e) => {
              e.stopPropagation()
              setNodeState(id, 'icon')
            }}
            title="最小化为图标"
          >
            <Minus className="h-3 w-3" />
          </button>
          <button
            className="flex h-[18px] w-[18px] items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
            onClick={(e) => {
              e.stopPropagation()
              closeNode(id)
            }}
            title="关闭（目录中点击文件可重新打开）"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>
      {/* 生成中流动进度线：标题栏下方，一眼可辨「AI 正在生成」 */}
      {data.generating && (
        <div className="relative h-[2px] shrink-0 overflow-hidden bg-zy-accent/10">
          <div className="board-generating-bar absolute inset-y-0 w-1/2 bg-zy-accent" />
        </div>
      )}
      <div
        className={`min-h-0 flex-1 ${
          data.kind === 'browser' ? 'p-1' : data.kind === 'terminal' ? 'p-0' : 'p-2.5'
        }`}
      >
        {data.kind === 'browser' ? (
          <BrowserContent nodeId={id} url={data.url} aiAction={data.aiAction} aiLock={data.aiLock} />
        ) : data.kind === 'terminal' ? (
          <TerminalNode nodeId={id} sessionId={data.sessionId} aiPid={data.aiPid} title={data.title} />
        ) : (
          <NodeContent
            kind={data.kind}
            path={data.path}
            generating={data.generating}
            streamText={data.streamText}
            suspended={inFullscreen}
          />
        )}
      </div>
    </div>
  )
})

/**
 * 节点内容区（C1：doc 真实流式 + 节点内编辑）
 * 优先级：doc 流式视图（streamText）→ 生成中进行态 → 读盘渲染
 * - doc 流式：逐字增量 + caret 闪烁（demo 形态：标题行加粗）
 * - doc 完成：Markdown 预览，点击进入源码编辑，失焦 800ms 自动落盘（PRD §5.2 节点编辑）
 * - edit_file / 二进制制品生成中：旧内容 + 「正在编辑」浮条，或进行态说明（禁止骨架条）
 */
/** 二进制制品类判定（NodeContent 缓存订阅用：二进制走专属渲染器，不订阅文本缓存） */
function isBinaryKind(kind: BoardNodeKind): boolean {
  return (
    kind === 'sheet' ||
    kind === 'ppt' ||
    kind === 'mind' ||
    kind === 'chart' ||
    kind === 'code'
  )
}

function NodeContent({ kind, path, generating, streamText, suspended }: { kind: BoardNodeKind; path?: string; generating?: boolean; streamText?: string; suspended?: boolean }) {
  const project = useAppStore((s) => s.project)
  /** 缓存优先（R70 修复：txt/md 节点内编辑失焦后内容"消失"回退旧文本）：
   *  旧实现磁盘直读 project.readFile 存本地 state——DocFileView.persist 落盘成功
   *  只更新 store 缓存（fileContents），本地快照不重读 → 视图永远显示编辑前旧内容
   *  （toast"已自动落盘"真写盘了，是视图没跟上）。改为订阅 store 缓存：
   *  缓存命中直接用（编辑/ AI 写入即时一致），miss 才磁盘读。 */
  const cachedContent = useAppStore((s) => (path && !isBinaryKind(kind) ? s.fileContents[path] : undefined))
  const [diskContent, setDiskContent] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  /** 最近一次已知内容（流式期间持续记录）——流结束→读盘完成之间兜底渲染，避免内容闪断 */
  const lastTextRef = useRef<string | null>(null)
  /** 二进制制品类：由专属渲染器自管 base64 读取，外层跳过文本读取 */
  const isBinary =
    kind === 'sheet' ||
    kind === 'ppt' ||
    kind === 'mind' ||
    kind === 'chart' ||
    kind === 'code' ||
    (kind === 'doc' && !!path && /\.docx$/i.test(path))

  useEffect(() => {
    if (!path || !project || generating || isBinary) return
    let alive = true
    project.readFile(path)
      .then((raw) => {
        if (!alive) return
        setDiskContent(raw)
        setFailed(false)
      })
      .catch(() => {
        if (!alive) return
        setDiskContent(null)
        setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [path, project, generating, isBinary])

  /** 显示内容：store 缓存（磁盘最新写入语义）> 磁盘快照 */
  const content = cachedContent !== undefined ? cachedContent : diskContent

  /* ① 流式态：逐字视图（artifact delta 驱动，最高优先级）
     doc/md 纯文本流 + 二进制制品（docx/excel/ppt/mindmap）的 markdown 预览流
     （artifactPreviewText 转换，落盘后 streamText 清空切真实渲染器） */
  if (streamText !== undefined) {
    lastTextRef.current = streamText
    return <DocStreamView text={streamText} />
  }

  /* ② 生成中（非流式：edit_file 编辑现有文档 / 二进制制品生成） */
  if (generating) {
    const known = content ?? (kind === 'doc' ? lastTextRef.current : null)
    if (kind === 'doc' && known !== null) {
      // 编辑现有文档：保留旧内容渲染 + 顶部进行条（不让内容突然消失）
      return (
        <div className="relative h-full">
          <div className="absolute inset-x-0 top-0 z-10 flex items-center gap-1.5 border-b border-zy-border bg-zy-bg-elev/95 px-2 py-1 text-[10px] font-medium text-zy-accent backdrop-blur">
            <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
            AI 正在编辑此文档…
          </div>
          <div className="pointer-events-none h-full overflow-hidden pt-1 text-left text-sm leading-relaxed text-zy-text-dim">
            <MarkdownRenderer content={known} />
          </div>
        </div>
      )
    }
    return <GeneratingHint kind={kind} />
  }

  /* ③ 制品类分发：节点即编辑器——xlsx/docx → Univer、pptx → PptEditor；
     code 走预览/编辑两态（CodeNodeView：画布默认静态高亮，显式点「编辑」才挂 CodeMirror，
     防 React Flow zoom 容器 + 隐藏态下增量更新损坏 view 树）；csv/mind/chart/ui 轻量只读，双击标题全屏编辑 */
  if (path) {
    const editableEmbed =
      kind === 'ppt' ||
      (kind === 'sheet' && /\.(xlsx|xls|xlsm)$/i.test(path)) ||
      (kind === 'doc' && /\.docx$/i.test(path))
    if (editableEmbed) return <NodeEditorEmbed path={path} suspended={suspended} />
    if (kind === 'code') return <CodeNodeView path={path} suspended={suspended} />
    if (kind === 'sheet') return <SheetView path={path} />
    if (kind === 'mind') return <MindView path={path} />
    if (kind === 'chart') return <ChartView path={path} />
    if (kind === 'ui' && /\.html?$/i.test(path)) return <UiView path={path} suspended={suspended} />
  }

  if (!path) return <KindPlaceholder kind={kind} />

  if (failed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 text-zy-text-dim">
        <FileWarning className="h-5 w-5" />
        <span className="text-[11px]">无法读取文件</span>
        <span className="w-full truncate px-2 text-center text-[10px] text-zy-text-dim/70">{path}</span>
      </div>
    )
  }

  /* ③ 读盘中：doc 用最近流内容兜底（流结束→读盘完成之间零闪断） */
  if (content === null) {
    if (kind === 'doc' && lastTextRef.current !== null) {
      return (
        <div className="nowheel h-full overflow-y-auto overscroll-contain pr-1 text-left text-sm leading-relaxed text-zy-text selectable">
          <MarkdownRenderer content={lastTextRef.current} />
        </div>
      )
    }
    return (
      <div className="space-y-2">
        <div className="h-2 w-2/5 animate-pulse rounded bg-zy-bg-soft" />
        <div className="h-2 w-full animate-pulse rounded bg-zy-bg-soft" />
        <div className="h-2 w-11/12 animate-pulse rounded bg-zy-bg-soft" />
      </div>
    )
  }

  if (kind === 'doc') {
    return <DocFileView path={path} content={content} suspended={suspended} />
  }

  /* ui 恒为 html/htm（kindForFile 已收窄，编辑器整理#2）：非 html 的 ui 已归 code，
     CodeView 只读兜底随之删除；此分支仅防旧 .zyboard 存量 kind='ui'+tsx 数据 */
  if (kind === 'ui') {
    return <UiView path={path} suspended={suspended} />
  }

  return <KindPlaceholder kind={kind} />
}

/**
 * doc 流式逐字视图（C1：artifact delta 增量渲染）
 * - 行级渲染：# 开头标题行加粗（demo 形态），其余正文行
 * - 末行 caret 闪烁（animate-cursor-blink，1s steps）
 * - 自动滚底跟随出稿
 */
function DocStreamView({ text }: { text: string }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => text.split('\n'), [text])
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [text])
  return (
    <div
      ref={scrollRef}
      className="nowheel h-full overflow-y-auto overscroll-contain pr-1 text-left"
      aria-label="文档流式生成中"
    >
      {lines.map((line, i) => {
        const isHead = /^#{1,6}\s/.test(line)
        const isLast = i === lines.length - 1
        return (
          <p
            key={i}
            className={`text-xs leading-relaxed ${
              isHead ? 'font-medium text-zy-text' : 'text-zy-text-soft'
            }`}
          >
            {isHead ? line.replace(/^#{1,6}\s*/, '') : line}
            {isLast && (
              <span className="ml-0.5 inline-block h-3 w-[7px] animate-cursor-blink bg-zy-accent align-text-bottom" />
            )}
          </p>
        )
      })}
    </div>
  )
}

/**
 * doc 完成视图：Markdown 预览 + 节点内直接编辑（PRD §5.2 节点编辑 / B.3 决策 12）
 * - 预览态：MarkdownRenderer，点击正文进入编辑
 * - 编辑态：NodeEditorEmbed（CodeEditor，编辑器整理#3——原裸 textarea 无高亮/
 *   无行号/无撤销栈/无补全；CodeEditor embedded 自带 1.5s 自动落盘 + 进 AI 上下文，
 *   失焦退出编辑回预览的链路由本组件管理）
 * - 落盘链路（编辑态）：updateFileContent → saveFile（磁盘）→ updateFileInContext（AI 上下文可感知）
 */
function DocFileView({ path, content, suspended }: { path: string; content: string; suspended?: boolean }) {
  const [editing, setEditing] = useState(false)

  const beginEdit = () => {
    if (editing) return
    setEditing(true)
  }

  /** 退出编辑回预览（Esc / 点击预览按钮）：NodeEditorEmbed 的 debounce 落盘
   *  已覆盖数据安全（含卸载时 flush），此处仅切回预览态——无需手动 saveFile */
  const exitEdit = () => setEditing(false)

  if (editing) {
    return (
      <div className="relative h-full">
        <Tooltip label="退出编辑，回预览（Esc）">
          <button
            onClick={exitEdit}
            className="nodrag absolute right-1 top-1 z-10 flex h-5 items-center gap-1 rounded border border-zy-border bg-zy-bg-elev/90 px-1.5 text-[10px] text-zy-text-dim backdrop-blur transition-colors hover:text-zy-text"
          >
            <Eye className="h-3 w-3" />
            预览
          </button>
        </Tooltip>
        {/* nowheel 拦截滚轮冒泡进画布缩放；NodeEditorEmbed 内含 openFile 读盘
            （content prop 已就绪时命中缓存零开销），Esc 冒泡到本层退出编辑 */}
        <div
          className="nowheel nodrag h-full"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              exitEdit()
            }
          }}
        >
          <NodeEditorEmbed path={path} suspended={suspended} />
        </div>
      </div>
    )
  }

  return (
    <div
      onClick={beginEdit}
      title="点击编辑 · 失焦自动落盘 · Esc 退出编辑"
      className="nowheel h-full cursor-text overflow-y-auto overscroll-contain pr-1 text-left text-sm leading-relaxed text-zy-text selectable"
    >
      <MarkdownRenderer content={content} />
    </div>
  )
}

/** 二进制制品生成中进行态（非骨架条：明确说明 + 类型图标，C2 各类型渲染器就位前） */
function GeneratingHint({ kind }: { kind: BoardNodeKind }) {
  const meta = KIND_META[kind]
  const Icon = meta.icon
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-zy-text-dim">
      <Icon className="h-5 w-5 animate-pulse text-zy-accent" />
      <span className="text-[11px]">AI 正在生成{meta.label}…</span>
    </div>
  )
}

/** Electron webview 元素（方法由 Electron 注入，标准 DOM 类型不含） */
interface WebviewElement extends HTMLElement {
  goBack(): void
  goForward(): void
  reload(): void
  getURL(): string
  canGoBack(): boolean
  canGoForward(): boolean
  loadURL(url: string): void
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  getWebContentsId(): number
}

/** 地址栏输入归一化：带协议直达 / localhost 与 IP 补 http / 域名补 https / 其余按关键词搜索 */
function normalizeUrlInput(raw: string): string {
  const v = raw.replace(/[`\u201c\u201d\u2018\u2019"']/g, '').trim()
  if (!v) return ''
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(v)) return v
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(v)) return `http://${v}`
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(v)) return `https://${v}`
  return `https://www.bing.com/search?q=${encodeURIComponent(v)}`
}

/**
 * 持久化 url 的防御性清洗：剥掉可能被模型参数/粘贴污染的反引号与引号，
 * 并修复由此产生的双协议拼接（"https://https://example.com" → 取后段）
 * （曾出现毒 URL 落盘 .zyboard，应用每次重水合挂载都 ERR_FAILED）
 */
function sanitizePersistedUrl(raw?: string): string | undefined {
  if (!raw) return undefined
  const v = raw.replace(/[`\u201c\u201d\u2018\u2019"']/g, '').trim()
  const m = v.match(/^[a-z][a-z\d+.-]*:\/\/(.*)$/i)
  if (m && /^https?:\/\//i.test(m[1])) return m[1]
  return v || undefined
}

/**
 * 浏览器节点内容（P1e）：Electron <webview> 真实网页渲染
 * - 无 url：起始页（居中输入框，回车导航）
 * - 有 url：工具栏（后退/前进/刷新 + 地址栏）+ webview
 * - did-navigate 同步地址栏并持久化 url/标题（hostname）到 .zyboard
 * - src 仅取 webview 首次挂载时的值，后续导航全走 loadURL——
 *   防止受控 src 回写 attribute 触发页面重复加载
 */
function BrowserContent({ nodeId, url, aiAction, aiLock }: { nodeId: string; url?: string; aiAction?: string; aiLock?: boolean }) {
  const setNodeUrl = useBoardStore((s) => s.setNodeUrl)
  const [input, setInput] = useState(url ?? '')
  const [canBack, setCanBack] = useState(false)
  const [canFwd, setCanFwd] = useState(false)
  const wvRef = useRef<HTMLWebViewElement | null>(null)
  /** 记忆 webview 首次挂载用的 src（渲染期幂等赋值，之后恒定；清洗防毒 URL 落盘后反复 ERR_FAILED） */
  const initialUrlRef = useRef<string | null>(null)
  if (url && initialUrlRef.current === null) initialUrlRef.current = sanitizePersistedUrl(url) ?? null
  // 纯浏览器 dev（vite 无 Electron 壳）下 webview 标签不存在
  const isElectron = navigator.userAgent.includes('Electron')
  const hasUrl = url !== undefined

  useEffect(() => {
    setInput(url ?? '')
  }, [url])

  useEffect(() => {
    const wv = wvRef.current as WebviewElement | null
    if (!wv) return
    // AI 感知通道（PRD §6.3）：注册 webview 到全局注册表
    // （read_browser 工具经此读页面文本与控制台输出，实现看页面→修 bug 闭环）
    registerBrowserView(nodeId, wv, () => {})
    const onNav = () => {
      setNodeUrl(nodeId, wv.getURL())
      setCanBack(wv.canGoBack())
      setCanFwd(wv.canGoForward())
      // 第五十八轮：导航结束，解除导航守卫（waitStable/probeAfter 恢复发脚本）
      setBrowserNavigating(wv, false)
    }
    wv.addEventListener('did-navigate', onNav)
    wv.addEventListener('did-navigate-in-page', onNav)
    // 第五十八轮导航守卫置位：did-start-navigation → did-navigate 窗口内文档销毁重建，
    // 采样/探针脚本注定被拒且每次拒绝都打一条 GUEST VIEW MANAGER CALL 噪音日志，
    // 置位后 waitStable/probeAfter 在此窗口不发脚本。只管主框架导航（iframe 导航
    // 不销毁主文档）；事件 params 缺失时保守视为主框架
    const onNavStart = (e: Event) => {
      const params = (e as Event & { params?: { isMainFrame?: boolean } }).params
      if (!params || params.isMainFrame !== false) setBrowserNavigating(wv, true)
    }
    wv.addEventListener('did-start-navigation', onNavStart)
    // 加载失败降噪：ERR_ABORTED(-3) 是导航被打断的正常信号（连续输入/重定向/手动 reload），
    // 并非错误；其余错误码静默——webview 内部 reject 无消费方会变 Uncaught (in promise)
    wv.addEventListener('did-fail-load', () => {
      setBrowserNavigating(wv, false) // 导航以失败告终——守卫同样要解除，避免永久挂起
    })
    // 可观测性（第三十六轮；R70 修正）：allowpopups 门票兜底补设在挂载时（不可见的
    // 前置保障），日志移到 dom-ready——挂载瞬间 webview 尚未 attach，
    // getWebContentsId 必然 "(未attach)"（误导排查），attach 后打印真实 contentsId
    if (!wv.hasAttribute('allowpopups')) wv.setAttribute('allowpopups', '')
    wv.addEventListener('dom-ready', () => {
      let cid = '(未attach)'
      try { cid = String(wv.getWebContentsId()) } catch { /* 仍未 attach（理论上 dom-ready 后必可用） */ }
      console.log('[zy-webview-popup] 画板webview挂载 allowpopups =', JSON.stringify(wv.getAttribute('allowpopups')), ', contentsId =', cid)
    }, { once: true })
    // target="_blank" 链接拦截回传：主进程 deny 掉独立窗口，匹配本 webview 后当前页导航
    // （did-navigate 监听自动同步地址栏与 .zyboard 持久化）；getWebContentsId 在
    // webview attach 前会 throw，须 try 捕获后忽略（此时不可能有开窗事件）
    const offNewWindow = window.desktopAPI?.onWebviewNewWindow?.((data) => {
      let mine = false
      try { mine = wv.getWebContentsId() === data.webContentsId } catch { /* 尚未 attach */ }
      console.log('[zy-webview-popup] 收到开窗IPC:', data.url.slice(0, 70), ', 本节点匹配 =', mine)
      if (!mine) return
      Promise.resolve(wv.loadURL(data.url)).catch(() => {})
    })
    return () => {
      offNewWindow?.()
      unregisterBrowserView(nodeId)
      setBrowserNavigating(wv, false)
      wv.removeEventListener('did-navigate', onNav)
      wv.removeEventListener('did-navigate-in-page', onNav)
      wv.removeEventListener('did-start-navigation', onNavStart)
    }
  }, [nodeId, setNodeUrl, hasUrl])

  const submit = () => {
    const target = normalizeUrlInput(input)
    if (!target) return
    setInput(target)
    const wv = wvRef.current as WebviewElement | null
    if (wv) {
      // ERR_ABORTED(-3)：前一个加载被本次导航打断时 loadURL reject——正常信号，静默
      try { Promise.resolve(wv.loadURL(target)).catch(() => {}) } catch { /* 同步阶段异常 */ }
    } else {
      setNodeUrl(nodeId, target)
    }
  }

  if (!isElectron) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 rounded-md border border-dashed border-zy-border-soft bg-zy-bg-soft/50 text-zy-text-dim">
        <Globe className="h-5 w-5" />
        <span className="text-[11px]">浏览器节点需在知钥AI桌面端中使用</span>
      </div>
    )
  }

  if (!url) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 rounded-md border border-dashed border-zy-border-soft bg-zy-bg-soft/40">
        <Globe className="h-6 w-6 text-zy-text-dim" />
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit()
          }}
          placeholder="输入网址或关键词，回车访问"
          className="nodrag nowheel w-[85%] rounded-full border border-zy-border bg-zy-bg px-3 py-1.5 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
          autoFocus
        />
      </div>
    )
  }

  const go = (fn: (wv: WebviewElement) => unknown) => {
    const wv = wvRef.current as WebviewElement | null
    // goBack/goForward/reload 均为异步 IPC（GUEST_VIEW_MANAGER_CALL）：
    // 加载被新导航打断时 reject（ERR_ABORTED -3）——静默，防 Uncaught (in promise)
    if (wv) {
      try { Promise.resolve(fn(wv)).catch(() => {}) } catch { /* 同步阶段异常 */ }
    }
  }

  // webview 开发者控制台（第四十八轮）：<webview devtools> 布尔属性已废弃，走 IPC
  // 由主进程按 webContentsId 定位目标 dock 在 webview 内右侧（排查 AI 浏览器操作时看
  // 页面真实 console/network；webview 的 console 另被 browserRegistry 捕获供 read_browser）
  const toggleDevtools = () => {
    const wv = wvRef.current as WebviewElement | null
    if (!wv) return
    try {
      void window.desktopAPI?.webviewToggleDevtools?.(wv.getWebContentsId())
    } catch { /* 尚未 attach（getWebContentsId throw），此时无页面可调试 */ }
  }

  return (
    <div className="flex h-full flex-col gap-1">
      <div className="flex shrink-0 items-center gap-1">
        <button
          onClick={() => go((wv) => wv.goBack())}
          disabled={!canBack}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text disabled:opacity-30 disabled:hover:bg-transparent"
          title="后退"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={() => go((wv) => wv.goForward())}
          disabled={!canFwd}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text disabled:opacity-30 disabled:hover:bg-transparent"
          title="前进"
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={() => go((wv) => wv.reload())}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
          title="刷新"
        >
          <RotateCw className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={toggleDevtools}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zy-text-dim transition-colors hover:bg-zy-bg-soft hover:text-zy-text"
          title="开发者控制台（页面 console/network 调试）"
        >
          <SquareTerminal className="h-3.5 w-3.5" />
        </button>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit()
          }}
          spellCheck={false}
          placeholder="输入网址或关键词，回车访问"
          className="nodrag nowheel min-w-0 flex-1 rounded-full border border-zy-border bg-zy-bg px-2.5 py-1 text-[11px] text-zy-text placeholder:text-zy-text-dim focus:border-zy-accent/60 focus:outline-none"
        />
      </div>
      {aiAction && (
        <div className="flex shrink-0 items-center gap-1.5 rounded bg-zy-accent/10 px-2 py-0.5 text-[10px] text-zy-accent">
          <span className="board-ai-pulse inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-zy-accent" />
          <span className="truncate">{aiAction}</span>
        </div>
      )}
      {/* allowpopups 是开窗请求"进入决策流程"的门票（无此属性 target="_blank" 被 Chromium
          guest 层静默丢弃，main.ts 的 setWindowOpenHandler 不触发——曾误判时序返工）；
          实际窗口全被 handler deny + IPC 转发为当前页导航，不会真弹窗。
          注：Electron BooleanAttribute 只查 hasAttribute（值无关），空串最标准 */}
      {/* 人机锁遮罩（第四十七轮）：AI 动作执行期间拦截用户输入（webview 是共享 DOM，
          同时操作会导致元素编号作废/内容交错）。遮罩 absolute 覆盖 webview 捕获全部
          指针事件；防抖解锁 1.5s 后自动消失，ask_user 登录接力等等待场景不锁 */}
      <div className="relative min-h-0 flex-1">
        <webview
          ref={wvRef}
          src={initialUrlRef.current ?? sanitizePersistedUrl(url)}
          partition="persist:zy-web"
          allowpopups={'true' as unknown as boolean}
          className="h-full w-full rounded-md border border-zy-border-soft bg-white"
        />
        {aiLock && (
          <div className="absolute inset-0 z-10 cursor-not-allowed bg-zy-accent/5 backdrop-blur-[0.3px]">
            <div className="sticky top-2 mx-auto flex w-fit items-center gap-1.5 rounded-full bg-black/70 px-3 py-1 text-[10px] text-white shadow-lg">
              <span className="board-ai-pulse inline-block h-1.5 w-1.5 rounded-full bg-zy-accent" />
              AI 正在操作，输入已暂时锁定
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** 类型占位：sheet/ppt/mind/chart 等待 P2 接真实渲染 */
function KindPlaceholder({ kind }: { kind: BoardNodeKind }) {
  const meta = KIND_META[kind]
  const Icon = meta.icon
  return (
    <div className="flex h-full items-center justify-center rounded-md border border-dashed border-zy-border-soft bg-zy-bg-soft/50">
      <div className="flex flex-col items-center gap-1.5 text-zy-text-dim">
        <Icon className="h-5 w-5" />
        <span className="text-[11px]">{meta.label}</span>
      </div>
    </div>
  )
}
