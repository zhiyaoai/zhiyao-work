import { useState, useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { ChevronRight, Pencil, Trash2, FilePlus, FolderPlus, X as XIcon, Circle as CircleIcon } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useBoardStore, BOARD_FILE } from '@/store/useBoardStore'
import { useDialogStore } from '@/store/useDialogStore'
import { TREE_ACTION_EVENT } from './BoardSidebar'
import { getFileIcon } from '@/lib/fs'
import { FileIcon } from '@/components/common/FileIcon'
import { canvasToast } from './toast'
import { findOrphanAssets, moveOrphansToTrash } from '@/lib/canvas/assetCleanup'
import { kindForFile } from './kindMeta'
import { Tooltip } from '@/components/Tooltip'
import { NODE_TYPE_CN } from '@/lib/canvas/flowGrouping'
import type { FileNode } from '@/types'

/** 树中按相对路径找节点（'.' 返回根；找不到返回 null）。清理未引用产物用 */
function findTreeNode(node: FileNode | null, path: string): FileNode | null {
  if (!node) return null
  if (path === '.') return node
  const segs = path.split('/')
  let cur: FileNode = node
  for (const seg of segs) {
    const hit = (cur.children ?? []).find((c) => c.name === seg && c.kind === 'dir')
    if (!hit) return null
    cur = hit
  }
  return cur
}

/** 收集树中全部文件相对路径（新文件检测用） */
function collectFilePaths(node: FileNode, prefix: string, out: Set<string>): void {
  for (const child of node.children ?? []) {
    const p = prefix === '.' ? child.name : `${prefix}/${child.name}`
    if (child.kind === 'dir') collectFilePaths(child, p, out)
    else out.add(p)
  }
}

/**
 * 画板侧栏工作目录文件树（P1b + P1d 状态圆点 + C1 新文件 flash）
 * - 复用 useAppStore 的 project/tree（无项目时由 CanvasWorkbench 自动挂载默认工作目录）
 * - 点击文件：在画板打开对应类型节点（openFileToNode：已开聚焦 / 已关闭重开 / 新建居中）
 * - 文件行末尾状态圆点：● 已展开（brand 填充）/ ○ 已最小化（空心圈），不在画板不显示
 * - C1 完成四联动：AI 落盘新文件 → 条目 flash 高亮 1.2s（首次整树挂载不闪）
 * - 头部提供「打开目录」（手动选择工作目录）与刷新
 */
export function ProjectTree() {
  const tree = useAppStore((s) => s.tree)
  const projectName = useAppStore((s) => s.projectName)
  const project = useAppStore((s) => s.project)
  const openProject = useAppStore((s) => s.openProject)
  const refreshTree = useAppStore((s) => s.refreshTree)
  const createFile = useAppStore((s) => s.createFile)
  const createDir = useAppStore((s) => s.createDir)
  const migrateNodePath = useBoardStore((s) => s.migrateNodePath)
  const removeNodesByPath = useBoardStore((s) => s.removeNodesByPath)
  // P2：整树级单订阅（旧实现每行 2 个 selector 扫描，见 pathToState 派生注释）
  const boardNodes = useBoardStore((s) => s.nodes)
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['.']))
  /** 新落盘文件（flash 高亮中）；1.2s 后清除 */
  const [flashPaths, setFlashPaths] = useState<Set<string>>(new Set())
  /** 右键菜单：目标条目（文件/目录）与屏幕坐标 */
  const [ctxMenu, setCtxMenu] = useState<{ path: string; name: string; isDir: boolean; screenX: number; screenY: number } | null>(null)
  /** 行内重命名：目标条目（提交时与目录前缀拼接新名） */
  const [renaming, setRenaming] = useState<{ path: string; name: string; dir: string } | null>(null)
  /** Esc 取消标记：防止 blur 在取消后仍触发提交 */
  const renameCancelledRef = useRef(false)
  const seenPathsRef = useRef<Set<string> | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 树上现存文件全集（.zyflow 改名联动 effect 的映射基准，树 effect 写入） */
  const treeAllPathsRef = useRef<Set<string> | null>(null)

  // 新文件检测：与上次可见集合 diff，新增者 flash（首帧只记录基线不闪）
  useEffect(() => {
    if (!tree) return
    const all = new Set<string>()
    collectFilePaths(tree, '.', all)
    const seen = seenPathsRef.current
    seenPathsRef.current = all
    if (seen === null) return
    // 树上现存文件全集（.zyflow 改名联动用，见下方独立 effect）
    treeAllPathsRef.current = all
    const fresh = new Set([...all].filter((p) => !seen.has(p)))
    if (fresh.size === 0) return
    setFlashPaths(fresh)
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    flashTimerRef.current = setTimeout(() => setFlashPaths(new Set()), 1300)
    // 新文件所在目录保持展开，确保 flash 可见
    setExpanded((prev) => {
      const next = new Set(prev)
      fresh.forEach((p) => {
        const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.'
        if (dir) next.add(dir)
      })
      return next
    })
  }, [tree])

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    }
  }, [])

  const toggleDir = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  /** 条目右键：弹操作菜单（重命名/删除；Electron 项目限定） */
  const handleItemContextMenu = useCallback((e: React.MouseEvent, node: FileNode, path: string) => {
    if (!project || project.mode !== 'electron') return
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ path, name: node.name, isDir: node.kind === 'dir', screenX: e.clientX, screenY: e.clientY })
  }, [project])

  /** 新建文件/文件夹（R70：Electron 无 window.prompt，改行内输入——与重命名同交互）：
   *  在目标目录展开层首行插入行内输入框，Enter 提交 createFile/createDir → 刷新树后新条目
   *  自动 flash 高亮 + 父目录自动展开（复用新文件检测 effect）。
   *  目标目录未展开时自动展开（否则输入框无处渲染） */
  const [creating, setCreating] = useState<{ kind: 'file' | 'dir'; baseDir: string } | null>(null)
  const startCreate = useCallback((kind: 'file' | 'dir', baseDir: string) => {
    setExpanded((prev) => (prev.has(baseDir) ? prev : new Set(prev).add(baseDir)))
    setCreating({ kind, baseDir })
  }, [])

  /* 事件桥（2026-09）：BoardSidebar「目录」标题行四图标 → 本组件动作。
   *  creating/renaming 状态在树内，图标在侧栏标题行——跨组件用 window 事件解耦，
   *  避免把整棵树的状态提升撕裂行内输入逻辑（刷新/打开目录不涉树内状态，
   *  由 BoardSidebar 直连 useAppStore） */
  useEffect(() => {
    const onAction = (ev: Event) => {
      const kind = (ev as CustomEvent<{ kind: string }>).detail?.kind
      if (kind === 'create-file') startCreate('file', '.')
      else if (kind === 'create-dir') startCreate('dir', '.')
    }
    window.addEventListener(TREE_ACTION_EVENT, onAction as EventListener)
    return () => window.removeEventListener(TREE_ACTION_EVENT, onAction as EventListener)
  }, [startCreate])

  const commitCreate = useCallback(async (name: string) => {
    const target = creating
    setCreating(null)
    if (!target || !project || project.mode !== 'electron') return
    const clean = name.trim().replace(/^[\\/]+/, '').replace(/\\/g, '/')
    if (!clean || clean.includes('..') || /^[a-zA-Z]:/.test(clean)) {
      if (clean) canvasToast('名称无效：请使用项目内相对路径', 'warn')
      return
    }
    const path = target.baseDir === '.' ? clean : `${target.baseDir}/${clean}`
    try {
      if (target.kind === 'file') await createFile(path, '')
      else await createDir(path)
      await refreshTree()
      canvasToast(`已新建 ${path}`)
    } catch (err) {
      canvasToast(`新建失败：${(err as Error).message}`, 'error')
    }
  }, [creating, project, createFile, createDir, refreshTree])

  /** 重命名提交：磁盘 rename → 画板节点 path 迁移 → 刷新树 */
  const commitRename = useCallback(async (newName: string) => {
    const target = renaming
    setRenaming(null)
    if (!target || !project) return
    const name = newName.trim()
    if (!name || name === target.name || name.includes('/')) return
    const newPath = target.dir === '.' ? name : `${target.dir}/${name}`
    try {
      await project.rename(target.path, newPath)
      migrateNodePath(target.path, newPath)
      await refreshTree()
      canvasToast(`已重命名为 ${name} · 画板关联节点已同步`)
    } catch (err) {
      canvasToast(`重命名失败：${(err as Error).message}`, 'error')
    }
  }, [renaming, project, migrateNodePath, refreshTree])

  /** 删除确认：磁盘删除 → 移除画板关联节点与归档 → 刷新树 */
  const handleDelete = useCallback(async () => {
    const target = ctxMenu
    setCtxMenu(null)
    if (!target || !project) return
    const scope = target.isDir ? '目录及其全部内容' : '文件'
    // .zyflow = 工作流组化身：删除即整组下板（2026-11-04 定稿），弹窗明示
    const isZyflow = !target.isDir && target.name.toLowerCase().endsWith('.zyflow')
    const boardNote = isZyflow ? '画板上该组的全部节点与连线将一并删除。' : ''
    const confirmed = await useDialogStore.getState().askConfirm({
      title: '删除',
      message: `确定删除${scope}「${target.name}」？此操作不可恢复。${boardNote}`,
      danger: true,
    })
    if (!confirmed) return
    try {
      if (target.isDir) await project.deleteDir(target.path)
      else await project.deleteFile(target.path)
      removeNodesByPath(target.path)
      await refreshTree()
      canvasToast(isZyflow ? `已删除 ${target.name} · 工作流组已从画板移除` : `已删除 ${target.name} · 画板关联节点已移除`)
    } catch (err) {
      canvasToast(`删除失败：${(err as Error).message}`, 'error')
    }
  }, [ctxMenu, project, removeNodesByPath, refreshTree])

  /** 清理未引用产物（方案 §6.2，design/assets 目录右键菜单项）：
   *  差集扫描（画板引用 ∪ 全部 .zyflow 引用）→ 确认弹窗 → 移入 design/.trash/。
   *  粗粒度字符串扫描是特性不是缺陷——宁可漏清理不误删（产物是生成成本） */
  const handleCleanOrphans = useCallback(async () => {
    const target = ctxMenu
    setCtxMenu(null)
    if (!target || !project || project.mode !== 'electron') return
    try {
      // design/assets 文件列表（树中按路径定位；未展开目录 children 也在树数据内）
      const assetsDir = findTreeNode(tree, 'design/assets')
      const files = (assetsDir?.children ?? [])
        .filter((c) => c.kind === 'file')
        .map((c) => c.name)
      if (files.length === 0) {
        canvasToast('产物目录为空，无需清理')
        return
      }
      const orphans = await findOrphanAssets(files, project, {
        boardNodes: useBoardStore.getState().nodes,
        tree,
      })
      if (orphans.length === 0) {
        canvasToast('没有未引用的产物——全部文件正被画板或 .zyflow 引用')
        return
      }
      const preview = orphans.slice(0, 10).map((o) => `· ${o.name}`).join('\n')
      const confirmed = await useDialogStore.getState().askConfirm({
        title: '清理未引用产物',
        message: `发现 ${orphans.length} 个未被画板和任何 .zyflow 引用的产物文件，将移入 design/.trash/ 回收目录（可手动找回或清空）：\n${preview}${orphans.length > 10 ? `\n… 等共 ${orphans.length} 个` : ''}`,
      })
      if (!confirmed) return
      const moved = await moveOrphansToTrash(orphans, project)
      await refreshTree()
      canvasToast(moved > 0 ? `已移入回收目录 ${moved} 个文件（design/.trash/）` : '没有可移入的文件', moved > 0 ? 'ok' : 'warn')
    } catch (err) {
      canvasToast(`清理失败：${(err as Error).message}`, 'error')
    }
  }, [ctxMenu, project, tree, refreshTree])

  /* ── 拖拽移动（2026-09）：文件/目录拖到目录行或树根空白处 → rename 跨目录移动。
   *  底层复用重命名链路（project.rename + migrateNodePath 画板节点联动），
   *  防护：不能拖进自身/自身子目录（循环引用）、目标已存在同名时确认覆盖语义 */
  /** 拖拽中的源路径（tree 内高亮 drop 目标用） */
  const [dragSrc, setDragSrc] = useState<string | null>(null)
  /** 当前悬停的 drop 目标目录（'.' = 根） */
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  /* ── .zyflow 展开节点列表（2026-11-04 自动分组方案 §3.2）──
   *  展开箭头点开 → 读文件 JSON 列出组内节点（只读）；点击节点画板 fitView 定位；
   *  拖节点出组（drop 到组外目录/根）→ 二次确认断全部连线 → 独立成文件 */
  /** 已展开节点列表的 .zyflow 路径集 */
  const [flowExpanded, setFlowExpanded] = useState<Set<string>>(new Set())
  /** 展开的节点列表数据（展开时读一次；板上 srcFlow 变化由下方 effect 同步） */
  const [flowLists, setFlowLists] = useState<Map<string, Array<{ id: string; title: string; nodeType?: string }>>>(new Map())

  /* .zyflow 改名联动（2026-11-04 自检 Bug3）：引擎改名 = 删旧文件 + 写新文件，
   * 展开列表若挂在旧路径会指向不存在的文件（点击定位静默失败、箭头悬空）。
   * 树刷新时把旧路径的展开态迁移到新文件（同目录唯一候选 = 改名映射）或收起
   *（含纯删除场景：组被删后旧路径直接收起） */
  useEffect(() => {
    const all = treeAllPathsRef.current
    if (!all || flowExpanded.size === 0) return
    const changed: Array<[string, string]> = []
    const drop: string[] = []
    for (const p of flowExpanded) {
      if (all.has(p)) continue
      // 旧路径消失：同目录下找唯一的新 .zyflow 候选（改名后目录不变、基名变；
      // 多候选或零候选都收起——多候选无法确定映射关系）
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : ''
      const candidates = [...all].filter((q) => q !== p && q.startsWith(dir) && q.toLowerCase().endsWith('.zyflow'))
      if (candidates.length === 1) changed.push([p, candidates[0]])
      else drop.push(p)
    }
    if (changed.length === 0 && drop.length === 0) return
    setFlowExpanded(() => {
      const next = new Set(flowExpanded)
      for (const [oldP, newP] of changed) {
        next.delete(oldP)
        next.add(newP)
      }
      for (const d of drop) next.delete(d)
      return next
    })
    setFlowLists((lm) => {
      const ln = new Map(lm)
      for (const [oldP, newP] of changed) {
        const items = ln.get(oldP)
        if (items) {
          ln.delete(oldP)
          ln.set(newP, items)
        }
      }
      for (const d of drop) ln.delete(d)
      return ln
    })
  }, [tree, flowExpanded])

  const toggleFlowList = useCallback((path: string) => {
    // 收起：清列表数据
    if (flowExpanded.has(path)) {
      setFlowExpanded((prev) => {
        const next = new Set(prev)
        next.delete(path)
        return next
      })
      setFlowLists((m) => {
        const n = new Map(m)
        n.delete(path)
        return n
      })
      return
    }
    // 展开：板上正开着 → 直接用板上数据（更快且最新）；否则读文件 JSON
    setFlowExpanded((prev) => new Set(prev).add(path))
    const project = useAppStore.getState().project
    const st = useBoardStore.getState()
    const live = st.nodes.filter(
      (n) => n.type === 'wf' && (n.data as { srcFlow?: string }).srcFlow === path,
    )
    if (live.length > 0) {
      setFlowLists((m) => {
        const n = new Map(m)
        n.set(path, live.map((ln) => ({
          id: ln.id,
          title: String(ln.data.title ?? ''),
          nodeType: String(ln.data.nodeType ?? '') || undefined,
        })))
        return n
      })
      return
    }
    if (!project) return
    void (async () => {
      try {
        const raw = await project.readFile(path)
        const data = JSON.parse(raw) as { nodes?: Array<{ id: string; data?: { title?: string; nodeType?: string } }> }
        const list = (data.nodes ?? []).map((fn) => ({
          id: fn.id,
          title: String(fn.data?.title ?? ''),
          nodeType: fn.data?.nodeType || undefined,
        }))
        setFlowLists((m) => {
          const n = new Map(m)
          n.set(path, list)
          return n
        })
      } catch {
        canvasToast('读取工作流文件失败', 'error')
      }
    })()
  }, [flowExpanded])

  /** 板上打开态的 .zyflow 集合变化时同步刷新已展开的列表（srcFlow 已回写，
   *  连线/断线落盘后 srcFlow 变化 → live 数据即时反映新分组）。
   *  live 为空（组已下板/关闭）时不覆盖——保留文件里的节点列表，
   *  组关闭后目录树下拉仍能显示节点（2026-11-04 验收反馈 #1） */
  useEffect(() => {
    if (flowExpanded.size === 0) return
    const st = useBoardStore.getState()
    setFlowLists((prev) => {
      let changed = false
      const next = new Map(prev)
      for (const path of flowExpanded) {
        const live = st.nodes.filter(
          (n) => n.type === 'wf' && (n.data as { srcFlow?: string }).srcFlow === path,
        )
        if (live.length === 0) continue
        const list = live.map((n) => ({
          id: n.id,
          title: String(n.data.title ?? ''),
          nodeType: String(n.data.nodeType ?? '') || undefined,
        }))
        const old = prev.get(path)
        if (!old || old.length !== list.length || old.some((o, i) => o.id !== list[i].id)) {
          next.set(path, list)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [boardNodes, flowExpanded])

  /* ── 拖节点出组（§3.2 规则 5）：drop 到组外目录 → 确认断线 → 独立成文件 ──
   *  桥接检查：断掉 B 的线可能连带 A-C 分离（A-B-C 链），弹窗明示连带后果 */
  const [dragFlowNode, setDragFlowNode] = useState<{ nodeId: string; src: string } | null>(null)

  const commitFlowNodeOut = useCallback(async (nodeId: string, src: string) => {
    const st = useBoardStore.getState()
    const node = st.nodes.find((n) => n.id === nodeId && n.type === 'wf')
    if (!node) {
      canvasToast('该节点已不在画板上（可能已被关闭/删除）', 'warn')
      return
    }
    const title = String(node.data.title ?? nodeId)
    // 该节点的全部连线
    const relEdges = st.edges.filter((e) => e.source === nodeId || e.target === nodeId)
    if (relEdges.length === 0) {
      canvasToast('该节点没有连线，已是独立工作流', 'warn')
      return
    }
    // 桥接连带分析：断掉 nodeId 的线后，原组剩余节点会额外分裂出几个连通分量
    const wfNodes = st.nodes.filter((n) => n.type === 'wf')
    const others = wfNodes.filter((n) => n.id !== nodeId)
    const remainEdges = st.edges.filter((e) => e.source !== nodeId && e.target !== nodeId)
    const { computeFlowGroups } = await import('@/lib/canvas/flowGrouping')
    const beforeGroups = computeFlowGroups(others, st.edges).length
    const afterGroups = computeFlowGroups(others, remainEdges).length
    const splitNote = afterGroups > beforeGroups
      ? `\n⚠ 桥接后果：断开后原组剩余节点将额外分裂为 ${afterGroups} 组（${afterGroups - beforeGroups + 1} 部分）——如 A-B-C 链断 B 后 A 与 C 也分离，各自成为独立文件。`
      : ''
    const edgeLines = relEdges
      .slice(0, 8)
      .map((e) => {
        const other = e.source === nodeId ? e.target : e.source
        const otherNode = st.nodes.find((n) => n.id === other)
        const arrow = e.source === nodeId ? '→' : '←'
        const et = String((e.data as { edgeType?: string } | undefined)?.edgeType ?? 'context')
        return `· ${arrow}「${String(otherNode?.data.title ?? other)}」（${et}）`
      })
      .join('\n')
    const more = relEdges.length > 8 ? `\n… 等共 ${relEdges.length} 条` : ''
    const confirmed = await useDialogStore.getState().askConfirm({
      title: '拖出节点 · 断开全部连线',
      message: `把「${title}」拖出「${src.split('/').pop()}」将断开它的全部 ${relEdges.length} 条连线：\n${edgeLines}${more}${splitNote}\n确认后该节点独立成文件（重新连线可自动并回）。`,
      danger: true,
    })
    if (!confirmed) return
    st.removeEdges(relEdges.map((e) => e.id))
    canvasToast(`已断开「${title}」的 ${relEdges.length} 条连线 · 已拆分为独立文件`)
  }, [])

  /* ── 框选（2026-09，类 Windows 资源管理器）：空白处按住左键拖出选框，
   *  与行矩形相交的文件/目录进入选中集。选中集支持：
   *  - Ctrl+点击 增减单个
   *  - 批量拖拽移动（拖任一选中项 = 拖整个选中集）
   *  - 右键批量操作（菜单跟随选中集语义） */
  /** 选中路径集合 */
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  /** 选框绘制状态：起点/当前点的容器内坐标（null = 未在框选） */
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  /** 框选已激活标志（移动超阈值后置 true，mouseup 重置）：行 click 据此跳过——
   *  行上按下并拖动后松开，原生 click 仍会派发到行 button，需在此吞掉 */
  const marqueeActiveRef = useRef(false)
  const treeHostRef = useRef<HTMLDivElement>(null)
  /** 树根相对滚动容器（scope）的偏移：框选坐标以 scope 为基准，渲染层在树根——
   *  mousedown 时快照，选框渲染时相减对齐 */
  const scopeOffsetRef = useRef({ x: 0, y: 0 })
  /** 行 DOM 注册表：路径 → 元素（框选矩形相交判定用；TreeNode 挂 ref 写入） */
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map())

  /* 框选宿主范围（2026-09）：window 级原生监听 + 树矩形判定——树根 div 只覆盖
   * 内容区，侧栏 p-1.5 边距/滚动空隙在 div 外，React 合成事件收不到那里的
   * mousedown（用户实测：边距内无法框选）。原生监听以滚动容器矩形为准，
   * 边距、空白、行上全覆盖；矩形外（会话区/画布）忽略 */
  const marqueeMouseDownNative = useCallback((e: MouseEvent) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('input,[data-tree-menu]')) return
    const host = treeHostRef.current
    if (!host) return
    // 宿主 = 外层滚动容器（覆盖 p-1.5 边距），无则退回树根
    const scope = (host.parentElement as HTMLElement) ?? host
    const rect = scope.getBoundingClientRect()
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return
    // 快照树根相对 scope 的偏移（选框渲染坐标系转换用）
    const hostRect = host.getBoundingClientRect()
    scopeOffsetRef.current = { x: hostRect.left - rect.left, y: hostRect.top - rect.top }
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    // 无 Ctrl 时清空旧选中；Ctrl 框选保留（累加语义）
    if (!e.ctrlKey && !e.metaKey) setSelectedPaths(new Set())
    setMarquee({ x0: x, y0: y, x1: x, y1: y })
  }, [])
  const marqueeMouseMoveNative = useCallback((e: MouseEvent) => {
    setMarquee((m) => {
      if (!m) return m
      const host = treeHostRef.current
      if (!host) return m
      const scope = (host.parentElement as HTMLElement) ?? host
      const rect = scope.getBoundingClientRect()
      const x = e.clientX - rect.left
      const y = e.clientY - rect.top
      // 移动超阈值才激活框选（行上按下：按下不动 = 点击，拖动 = 框选）
      if (Math.abs(x - m.x0) <= 4 && Math.abs(y - m.y0) <= 4) return m
      marqueeActiveRef.current = true
      return { ...m, x1: x, y1: y }
    })
  }, [])
  const marqueeMouseUpNative = useCallback(() => {
    setMarquee((m) => {
      if (!m) return null
      const host = treeHostRef.current
      if (host && marqueeActiveRef.current) {
        const scope = (host.parentElement as HTMLElement) ?? host
        const scopeRect = scope.getBoundingClientRect()
        const box = {
          left: Math.min(m.x0, m.x1),
          right: Math.max(m.x0, m.x1),
          top: Math.min(m.y0, m.y1),
          bottom: Math.max(m.y0, m.y1),
        }
        const hit: string[] = []
        rowRefs.current.forEach((el, path) => {
          if (path === '.') return
          const r = el.getBoundingClientRect()
          const inner = {
            left: r.left - scopeRect.left,
            right: r.right - scopeRect.left,
            top: r.top - scopeRect.top,
            bottom: r.bottom - scopeRect.top,
          }
          if (inner.left < box.right && inner.right > box.left && inner.top < box.bottom && inner.bottom > box.top) {
            hit.push(path)
          }
        })
        if (hit.length > 0) {
          setSelectedPaths((prev) => {
            const next = new Set(prev)
            hit.forEach((p) => next.add(p))
            return next
          })
        }
      }
      // 重置延迟到下一宏任务：mouseup → click 序列中 click 先读到 true 才能被吞
      if (marqueeActiveRef.current) {
        setTimeout(() => {
          marqueeActiveRef.current = false
        }, 0)
      }
      return null
    })
  }, [])

  useEffect(() => {
    window.addEventListener('mousedown', marqueeMouseDownNative)
    window.addEventListener('mousemove', marqueeMouseMoveNative)
    window.addEventListener('mouseup', marqueeMouseUpNative)
    return () => {
      window.removeEventListener('mousedown', marqueeMouseDownNative)
      window.removeEventListener('mousemove', marqueeMouseMoveNative)
      window.removeEventListener('mouseup', marqueeMouseUpNative)
    }
  }, [marqueeMouseDownNative, marqueeMouseMoveNative, marqueeMouseUpNative])

  /** 行点击选中态切换（Ctrl+点击；普通点击 = 单选并打开——打开逻辑在行 onClick 里，
   *  此处只管选中集合） */
  const toggleSelect = (path: string, e: React.MouseEvent) => {
    if (!e.ctrlKey && !e.metaKey) {
      setSelectedPaths(new Set([path]))
      return
    }
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const commitMove = useCallback(async (src: string, destDir: string, isDir: boolean) => {
    if (!project) return
    const name = src.includes('/') ? src.slice(src.lastIndexOf('/') + 1) : src
    const newPath = destDir === '.' ? name : `${destDir}/${name}`
    if (src === newPath) return
    // 拖进自身或自身子目录：循环引用，拒绝
    if (isDir && (newPath === src || newPath.startsWith(`${src}/`))) {
      canvasToast('不能移动到自身或其子目录内', 'warn')
      return
    }
    // 拖到原目录父级 = 无操作
    const srcDir = src.includes('/') ? src.slice(0, src.lastIndexOf('/')) : '.'
    if (srcDir === destDir) return
    try {
      await project.rename(src, newPath)
      migrateNodePath(src, newPath)
      await refreshTree()
      canvasToast(`已移动 ${name} → ${destDir === '.' ? '工作目录根' : destDir} · 画板关联节点已同步`)
    } catch (err) {
      canvasToast(`移动失败：${(err as Error).message}`, 'error')
    }
  }, [project, migrateNodePath, refreshTree])

  /** 拖拽上传（2026-09）：系统资源管理器拖文件到树（目录行 = 传到该目录，根空白 = 传到根）。
   *  文本文件读原文 writeFile；二进制走 readFile→writeFileBase64（浏览器 FileReader
   *  统一转 base64，Electron 主进程落盘）。同名直接覆盖（上传语义） */
  const commitUpload = useCallback(async (files: FileList, destDir: string) => {
    if (!project || files.length === 0) return
    let ok = 0
    for (const f of Array.from(files)) {
      const rel = destDir === '.' ? f.name : `${destDir}/${f.name}`
      try {
        const isTexty = /\.(txt|md|json|ts|tsx|js|jsx|py|html|css|yml|yaml|toml|ini|csv|xml|svg|sh|ps1|log|env|gitignore)$/i.test(f.name)
        if (isTexty) {
          const text = await f.text()
          await project.writeFile(rel, text)
        } else {
          const buf = await f.arrayBuffer()
          const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)))
          await project.writeFileBase64(rel, b64)
        }
        ok++
      } catch (err) {
        canvasToast(`上传 ${f.name} 失败：${(err as Error).message}`, 'error')
      }
    }
    if (ok > 0) {
      // 目标目录保持展开，新文件 flash 走既有检测
      setExpanded((prev) => (prev.has(destDir) ? prev : new Set(prev).add(destDir)))
      await refreshTree()
      canvasToast(`已上传 ${ok} 个文件到 ${destDir === '.' ? '工作目录根' : destDir}`)
    }
  }, [project, refreshTree])

  /** 在画板中关闭（2026-09）：文件 → 关闭该文件节点（归档，可重开）；
   *  文件夹（含根'.'）→ 关闭其路径前缀下的全部节点 + wf 子图节点。
   *  只动画板不动磁盘；关闭即归档（closeNode），双击文件可原位重开 */
  const handleCloseOnBoard = useCallback(async () => {
    const target = ctxMenu
    if (!target) return
    const st = useBoardStore.getState()
    if (target.isDir) {
      const prefix = target.path === '.' ? '' : `${target.path}/`
      // 目录：匹配 path 前缀的文件节点 + srcFlow 指向目录内 .zyflow 的 wf 节点。
      // wf 节点按"整组文件"归档关闭（closeFlows current：内容已在 .zyflow 里，
      // 关闭=收进文件可重开）——活文件机制下不删除（2026-11-04 修正：原实现
      // deleteNode 真删除节点，目录一关工作流全没了）
      const hitFiles = st.nodes.filter(
        (n) => typeof n.data.path === 'string' && (prefix === '' || (n.data.path as string).startsWith(prefix)),
      )
      const dirZyflows = new Set(
        st.nodes
          .filter((n) => n.type === 'wf' && (n.data as { srcFlow?: string }).srcFlow?.startsWith(prefix))
          .map((n) => (n.data as { srcFlow?: string }).srcFlow as string),
      )
      if (hitFiles.length === 0 && dirZyflows.size === 0) {
        canvasToast('画板中没有该文件夹的节点', 'warn')
        return
      }
      let closedWf = 0
      for (const flowPath of dirZyflows) {
        const r = await st.closeFlows(flowPath)
        if (r) closedWf += r.count
      }
      hitFiles.forEach((n) => st.closeNode(n.id))
      canvasToast(
        closedWf > 0
          ? `已在画板中关闭 ${hitFiles.length} 个文件节点、${closedWf} 个工作流节点（文件保留，双击 .zyflow 重开）`
          : `已在画板中关闭 ${hitFiles.length} 个节点`,
      )
      if (dirZyflows.size > 0) void useAppStore.getState().refreshTree()
    } else {
      const hit = st.nodes.filter((n) => (n.data.path as string | undefined) === target.path)
      // .zyflow 文件行：板上该组节点按整组关闭（内容收进文件）
      if (target.name.toLowerCase().endsWith('.zyflow')) {
        const r = await st.closeFlows(target.path)
        if (r) {
          canvasToast(`已在画板中关闭 ${r.count} 个工作流节点（${target.name} 保留可重开）`)
          void useAppStore.getState().refreshTree()
          return
        }
      }
      if (hit.length === 0) {
        canvasToast('画板中没有该文件的节点', 'warn')
        return
      }
      hit.forEach((n) => st.closeNode(n.id))
      canvasToast(`已在画板中关闭「${target.name}」`)
    }
  }, [ctxMenu])

  // 右键菜单关闭：Esc + 点击菜单外任意位置（修复：此前点外面关不掉）
  useEffect(() => {
    if (!ctxMenu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null)
    }
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement
      if (el.closest('[data-tree-menu]')) return
      setCtxMenu(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [ctxMenu])

  if (!tree) {
    return (
      <div className="px-2 py-3 text-center text-xs text-zy-text-dim">
        正在挂载工作目录…
      </div>
    )
  }

  /* P2 修复（2026-10）：boardStore 的 nodes 每次变更（SSE 高频回写 node_progress/
   * 执行态）都会让旧实现里每行 TreeNode 的两个 selector 重新执行 find/some 扫描——
   * 1000 行树 = 2000 次全节点扫描/每帧。改为 ProjectTree 顶层一次派生：
   * pathToState（文件节点状态）与 zyflowOpened（.zyflow 铺开集合），
   * 行组件按 props 查 Map（O(1)），nodes 未变时 useMemo 引用稳定不触发子树渲染。 */
  const pathToState = useMemo(() => {
    const m = new Map<string, string | undefined>()
    for (const n of boardNodes) {
      if (n.data.path) m.set(n.data.path as string, n.data.state as string | undefined)
    }
    return m
  }, [boardNodes])
  const zyflowOpened = useMemo(() => {
    const s = new Set<string>()
    for (const n of boardNodes) {
      if (n.type === 'wf') {
        const src = (n.data as { srcFlow?: string }).srcFlow
        if (src) s.add(src)
      }
    }
    return s
  }, [boardNodes])

  return (
    <div
      ref={treeHostRef}
      className="relative flex min-h-full flex-col select-none"
      onContextMenu={(e) => {
        // 空白处右键（条目右键 handler 有 stopPropagation，冒泡到这说明是空白）：
        // 在根目录新建文件/文件夹（Win10 桌面风格：右键空白 → 新建）。
        // min-h-full 撑满外层滚动容器：内容下方的空白也属于本区
        if ((e.target as HTMLElement).closest('button,input')) return
        if (!project || project.mode !== 'electron') return
        e.preventDefault()
        setCtxMenu({ path: '.', name: '工作目录', isDir: true, screenX: e.clientX, screenY: e.clientY })
      }}
      onDragOver={(e) => {
        // 拖拽移动/上传统一接住（preventDefault 才会触发 drop）。
        // 树根 = 移动到根目录 / 外部文件上传到根；条目行上的 onDragOver 有
        // stopPropagation，不会冒泡到这里——互不干扰
        e.preventDefault()
        if (dropTarget !== '.') setDropTarget('.')
      }}
      onDragLeave={(e) => {
        // 离开整棵树才清根高亮（子元素间移动会触发 leave，需包含检查）
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDropTarget(null)
          setDragFlowNode(null)
        }
      }}
      onDrop={(e) => {
        e.preventDefault()
        const dest = '.'
        setDropTarget(null)
        // 外部文件上传优先（DataTransfer 带 files = 系统资源管理器拖入）
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          void commitUpload(e.dataTransfer.files, dest)
          return
        }
        // 拖节点出组（dataTransfer 专用类型标记，drop 在组外 = 出组断线）
        const flowPayload = e.dataTransfer.getData('application/x-zy-flownode')
        if (flowPayload) {
          const drag = dragFlowNode
          setDragFlowNode(null)
          if (drag) void commitFlowNodeOut(drag.nodeId, drag.src)
          return
        }
        // 树内移动：dragSrc 由 TreeNode 的 onDragStart 写入
        const src = dragSrc
        setDragSrc(null)
        if (src) void commitMove(src, dest, true)
      }}
    >
      {/* 头部（2026-09 移除）：四操作图标已上移至 BoardSidebar「目录」标题行
          （经 TREE_ACTION_EVENT 事件桥调用本组件的 startCreate/refreshTree），
          根行 TreeNode（path='.'）直接渲染项目名——目录树内容紧贴标题 */}

      <TreeNode
        node={tree}
        path="."
        rootLabel={projectName}
        expanded={expanded}
        onToggleDir={toggleDir}
        depth={0}
        flashPaths={flashPaths}
        onItemContextMenu={handleItemContextMenu}
        renaming={renaming}
        onCommitRename={(v) => void commitRename(v)}
        onCancelRename={() => setRenaming(null)}
        renameCancelledRef={renameCancelledRef}
        creating={creating}
        onCommitCreate={(v) => void commitCreate(v)}
        onCancelCreate={() => setCreating(null)}
        dragSrc={dragSrc}
        dropTarget={dropTarget}
        onDragStart={setDragSrc}
        onDropHover={setDropTarget}
        onDropMove={(src, dest, isDir) => void commitMove(src, dest, isDir)}
        onDropUpload={(files, dest) => void commitUpload(files, dest)}
        selectedPaths={selectedPaths}
        onSelect={toggleSelect}
        marqueeActiveRef={marqueeActiveRef}
        pathToState={pathToState}
        zyflowOpened={zyflowOpened}
        flowExpanded={flowExpanded}
        flowLists={flowLists}
        onToggleFlowList={toggleFlowList}
        flowNodeDrag={dragFlowNode}
        onFlowNodeDragStart={setDragFlowNode}
        onFlowNodeDrop={(nodeId, src) => void commitFlowNodeOut(nodeId, src)}
        registerRow={(p, el) => {
          if (el) rowRefs.current.set(p, el)
          else rowRefs.current.delete(p)
        }}
      />

      {/* 框选选框（2026-09）：半透明紫色矩形 + 描边，类 Windows 资源管理器。
          marquee 坐标基准 = 外层滚动容器（覆盖边距），本渲染层在树根 div（absolute
          定位基准=树根）——减去树根相对滚动容器的偏移，两套坐标系对齐 */}
      {marquee && (
        <div
          className="pointer-events-none absolute z-40 border border-zy-accent/70 bg-zy-accent/15"
          style={{
            left: Math.min(marquee.x0, marquee.x1) - scopeOffsetRef.current.x,
            top: Math.min(marquee.y0, marquee.y1) - scopeOffsetRef.current.y,
            width: Math.abs(marquee.x1 - marquee.x0),
            height: Math.abs(marquee.y1 - marquee.y0),
          }}
        />
      )}

      <p className="px-3 pb-1.5 pt-1 text-xs leading-relaxed text-zy-text-soft">
        ● 已展开　○ 已最小化<br />点击文件在画板打开 · 右键新建/重命名/删除<br />拖拽文件移动路径 · 拖入外部文件上传
      </p>

      {/* 右键菜单：新建（目录/空白根目录）/ 重命名 / 删除（磁盘真实操作，画板节点联动）。
          根目录（path='.'，空白右键触发）只提供新建，无重命名/删除 */}
      {ctxMenu && (
        <div
          data-tree-menu
          role="menu"
          aria-label="文件操作菜单"
          className="fixed z-50 min-w-32 rounded-md border border-zy-border bg-zy-bg-soft p-1 shadow-overlay"
          style={{
            left: Math.min(ctxMenu.screenX, window.innerWidth - 140),
            top: Math.min(ctxMenu.screenY, window.innerHeight - 90),
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {ctxMenu.isDir && (
            <>
              <button
                role="menuitem"
                onClick={() => {
                  startCreate('file', ctxMenu.path)
                  setCtxMenu(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                <FilePlus className="h-3.5 w-3.5 text-zy-text-dim" />
                在此新建文件
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  startCreate('dir', ctxMenu.path)
                  setCtxMenu(null)
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
              >
                <FolderPlus className="h-3.5 w-3.5 text-zy-text-dim" />
                在此新建文件夹
              </button>
              <div role="separator" className="my-1 h-px bg-zy-border-soft" />
            </>
          )}
          {/* 方案 §6.2（2026-11-04）：清理未引用产物——design/assets 目录专属菜单项。
              §4.3 呈现已回退为普通目录（语义化命名落地后平铺可读，一致性优先），
              清理能力保留在右键菜单 */}
          {ctxMenu.isDir && ctxMenu.path === 'design/assets' && (
            <button
              role="menuitem"
              onClick={() => void handleCleanOrphans()}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
            >
              <Trash2 className="h-3.5 w-3.5 text-zy-text-dim" />
              清理未引用产物（移入 .trash）
            </button>
          )}
          {ctxMenu.path !== '.' && (
            <button
              role="menuitem"
              onClick={() => {
                const dir = ctxMenu.path.includes('/') ? ctxMenu.path.slice(0, ctxMenu.path.lastIndexOf('/')) : '.'
                renameCancelledRef.current = false
                setRenaming({ path: ctxMenu.path, name: ctxMenu.name, dir })
                setCtxMenu(null)
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
            >
              <Pencil className="h-3.5 w-3.5 text-zy-text-dim" />
              重命名
            </button>
          )}
          {/* 在画板中关闭（2026-09）：文件 = 关该文件的节点；文件夹 = 关其下全部节点。
           *  与「删除」不同：只关画板节点（归档可重开），磁盘文件不动 */}
          <button
            role="menuitem"
            onClick={() => {
              void handleCloseOnBoard()
              setCtxMenu(null)
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-text transition-colors hover:bg-zy-accent/10 hover:text-zy-accent"
          >
            <XIcon className="h-3.5 w-3.5 text-zy-text-dim" />
            {ctxMenu.isDir ? '在画板中全部关闭' : '在画板中关闭'}
          </button>
          {ctxMenu.path !== '.' && (
            <button
              role="menuitem"
              onClick={() => void handleDelete()}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-zy-danger transition-colors hover:bg-zy-danger/10"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** TreeNode 透传集：右键菜单与行内重命名/新建（由 ProjectTree 持有状态，避免每行订阅） */
interface TreeNodeExtraProps {
  /** 条目右键（文件/目录） */
  onItemContextMenu: (e: React.MouseEvent, node: FileNode, path: string) => void
  /** 当前行内重命名目标 */
  renaming: { path: string; name: string; dir: string } | null
  onCommitRename: (newName: string) => void
  onCancelRename: () => void
  /** Esc 取消标记（防 blur 重复提交） */
  renameCancelledRef: React.RefObject<boolean>
  /** 行内新建目标（null = 关闭）：输入框渲染在目标目录展开层首行 */
  creating: { kind: 'file' | 'dir'; baseDir: string } | null
  onCommitCreate: (name: string) => void
  onCancelCreate: () => void
  /* ── 拖拽（2026-09）：移动（树内）与上传（外部文件）── */
  /** 拖拽中的源路径（null = 无拖拽；drop 高亮与自身禁投用） */
  dragSrc: string | null
  /** 当前悬停目标目录（'.' = 根） */
  dropTarget: string | null
  onDragStart: (path: string | null) => void
  onDropHover: (path: string | null) => void
  /** 树内移动提交：src → destDir（destDir 为目录路径，'.' = 根） */
  onDropMove: (src: string, destDir: string, isDir: boolean) => void
  /** 外部文件上传提交：files → destDir */
  onDropUpload: (files: FileList, destDir: string) => void
  /* ── 框选（2026-09）── */
  /** 选中路径集合（Ctrl+点击/框选结果） */
  selectedPaths: Set<string>
  /** 行点击选中切换（Ctrl 增减） */
  onSelect: (path: string, e: React.MouseEvent) => void
  /** 行 DOM 注册（框选矩形相交判定） */
  registerRow: (path: string, el: HTMLElement | null) => void
  /** 框选激活标志（行 click 吞掉框选结束的误触；ref 引用不触发重渲染） */
  marqueeActiveRef: React.RefObject<boolean>
  /** 根行显示名（path='.' 的行用项目名代替目录名；根不可重命名——它是工作目录本身） */
  rootLabel?: string
  /* ── P2 派生数据（ProjectTree 顶层一次计算，行组件 O(1) 查询）── */
  /** 文件路径 → 画板节点状态（expanded/icon）；不在画板则无条目 */
  pathToState: Map<string, string | undefined>
  /** 已铺开的 .zyflow 文件路径集合 */
  zyflowOpened: Set<string>
  /* ── .zyflow 展开节点列表（2026-11-04 自动分组方案 §3.2）── */
  /** 已展开节点列表的 .zyflow 路径集 */
  flowExpanded: Set<string>
  /** .zyflow → 节点列表数据（展开层渲染用） */
  flowLists: Map<string, Array<{ id: string; title: string; nodeType?: string }>>
  /** 展开/收起节点列表 */
  onToggleFlowList: (path: string) => void
  /** 拖拽中的组内节点（null = 无；drop 组外触发断线确认） */
  flowNodeDrag: { nodeId: string; src: string } | null
  /** 节点列表行拖拽状态写入（onDragStart/onDragEnd 双向） */
  onFlowNodeDragStart: (v: { nodeId: string; src: string } | null) => void
  /** 节点 drop 到组外目录：确认断线（ProjectTree 持有实现） */
  onFlowNodeDrop: (nodeId: string, src: string) => void
}

/** 重命名行内输入框：Enter 提交 / Esc 取消 / blur 提交 */
function RenameInput({
  initial,
  onCommit,
  onCancel,
  cancelledRef,
}: {
  initial: string
  onCommit: (v: string) => void
  onCancel: () => void
  cancelledRef: React.RefObject<boolean>
}) {
  return (
    <input
      autoFocus
      defaultValue={initial}
      className="min-w-0 flex-1 rounded border border-zy-accent/60 bg-zy-bg px-1 text-xs text-zy-text focus:outline-none"
      title="Enter 确认 · Esc 取消"
      aria-label="重命名"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          onCommit((e.target as HTMLInputElement).value)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancelledRef.current = true
          onCancel()
        }
      }}
      onBlur={(e) => {
        if (cancelledRef.current) {
          cancelledRef.current = false
          return
        }
        onCommit(e.target.value)
      }}
    />
  )
}

function TreeNode({
  node,
  path,
  expanded,
  onToggleDir,
  depth,
  flashPaths,
  onItemContextMenu,
  renaming,
  onCommitRename,
  onCancelRename,
  renameCancelledRef,
  creating,
  onCommitCreate,
  onCancelCreate,
  dragSrc,
  dropTarget,
  onDragStart,
  onDropHover,
  onDropMove,
  onDropUpload,
  selectedPaths,
  onSelect,
  registerRow,
  marqueeActiveRef,
  rootLabel,
  pathToState,
  zyflowOpened,
  flowExpanded,
  flowLists,
  onToggleFlowList,
  flowNodeDrag,
  onFlowNodeDragStart,
  onFlowNodeDrop,
}: {
  node: FileNode
  path: string
  expanded: Set<string>
  onToggleDir: (path: string) => void
  depth: number
  flashPaths: Set<string>
} & TreeNodeExtraProps) {
  const openFileToNode = useBoardStore((s) => s.openFileToNode)
  const revealNode = useBoardStore((s) => s.revealNode)
  // P2：改查顶层派生 Map/Set（旧实现每行 2 个 store selector 全节点扫描）
  const boardState = pathToState.get(path)
  const isDir = node.kind === 'dir'
  // 第三阶段-11 补充：.zyflow 打开状态——画板存在来源为该文件的 wf 节点（data.srcFlow）
  // 即视为"已打开"（高亮 + 状态圆点），与普通文件节点的 boardState 同款视觉语义
  const isZyflow = !isDir && node.name.toLowerCase().endsWith('.zyflow')
  const flowOpened = !isDir && zyflowOpened.has(path)
  const effectiveBoardState = boardState ?? (flowOpened ? 'expanded' : undefined)
  const isOpen = expanded.has(path)
  const isFlash = !isDir && flashPaths.has(path)
  const isRenaming = renaming?.path === path
  // §3.2：.zyflow 节点列表展开态
  const flowListOpen = isZyflow && flowExpanded.has(path)
  const flowListItems = isZyflow ? flowLists.get(path) : undefined

  const handleClick = (e?: React.MouseEvent) => {
    if (isRenaming) return
    // Ctrl/Cmd+点击 = 纯选中切换，不触发展开/打开（类资源管理器）
    if (e && (e.ctrlKey || e.metaKey)) return
    if (isDir) {
      onToggleDir(path)
    } else if (node.name.toLowerCase().endsWith('.zyflow')) {
      // 第三阶段-11：.zyflow 工作流文件——铺开 wf 子图（与双击同逻辑，单击即铺）
      void handleOpenFlow()
    } else {
      // 点击文件：画板打开对应类型节点
      openFileToNode(path, kindForFile(node.name), node.name)
    }
  }

  /** .zyflow 铺开：读取文件 → wf 节点+连线追加到画板（不清空现有内容）。
   *  幂等语义：已在画板打开（存在 srcFlow 匹配节点）则不重复铺开（返回节点数 0
   *  会误报"失败"，故用状态区分）；双击=已打开时视口聚焦首个节点（与其他文件一致） */
  const handleOpenFlow = useCallback(async (opts?: { focus?: boolean }) => {
    const st = useBoardStore.getState()
    // 幂等：已打开则聚焦（双击）或静默（单击），不重复铺开
    const alreadyOpen = st.nodes.some((n) => n.type === 'wf' && (n.data as { srcFlow?: string }).srcFlow === path)
    if (alreadyOpen) {
      if (opts?.focus) {
        const first = st.nodes.find((n) => n.type === 'wf' && (n.data as { srcFlow?: string }).srcFlow === path)
        if (first) revealNode(first.id)
      }
      return
    }
    const count = await st.openFlowFile(path)
    if (count > 0) {
      canvasToast(`已铺开工作流（${count} 个节点）`)
    } else {
      canvasToast('工作流文件打开失败（损坏或不支持的版本）', 'error')
    }
  }, [path, revealNode])

  // 双击文件：打开并锚定——视口平滑飞到节点位置（单击只打开不动镜头）
  const handleDoubleClick = () => {
    if (isRenaming || isDir) return
    if (node.name.toLowerCase().endsWith('.zyflow')) {
      void handleOpenFlow({ focus: true })
      return
    }
    const id = openFileToNode(path, kindForFile(node.name), node.name)
    if (id) revealNode(id)
  }

  // ── 拖拽（2026-09）──
  // 根节点（path='.'）不作为拖拽源；重命名/新建输入期间禁拖
  const isDragSource = dragSrc === path
  const isDropHovered = dropTarget === path
  // 目录才可作 drop 目标（文件行接收 = 无效，不 preventDefault 即系统默认拒绝）
  const canDrop = isDir && path !== '.'
  // 选中态（框选/Ctrl+点击）；拖拽源命中选中集时整集参与
  const isSelected = selectedPaths.has(path)
  const isMultiDrag = isDragSource && isSelected && selectedPaths.size > 1

  const handleDragStartRow = (e: React.DragEvent) => {
    if (path === '.' || isRenaming) {
      e.preventDefault()
      return
    }
    // 批量拖拽：拖的是选中集成员且集合 >1 → dataTransfer 携带全集，
    // drop 侧从 selectedPaths 批量移动（单拖走原逻辑）
    if (isSelected && selectedPaths.size > 1) {
      const all = [...selectedPaths].join('\n')
      e.dataTransfer.setData('text/plain', all)
      e.dataTransfer.setData('application/x-zy-multi', all)
    } else {
      e.dataTransfer.setData('text/plain', path)
    }
    onDragStart(path)
    e.dataTransfer.effectAllowed = 'move'
  }

  const handleDragOverRow = (e: React.DragEvent) => {
    if (!canDrop) return
    // 目录自身/自身子目录不可作为目标（commitMove 有二道防线，这里只管视觉）
    if (dragSrc && (dragSrc === path || path.startsWith(`${dragSrc}/`))) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    if (dropTarget !== path) onDropHover(path)
  }

  const handleDropRow = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    onDropHover(null)
    const src = dragSrc
    onDragStart(null)
    // 外部文件上传优先（系统拖入带 files）
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onDropUpload(e.dataTransfer.files, path)
      return
    }
    // 拖节点出组（专用 dataTransfer 类型）：drop 到目录 = 出组断线（组外语义）。
    // 节点不是文件，无移动语义——任何组外 drop 一律走断线确认（方案规则 5）
    const flowPayload = e.dataTransfer.getData('application/x-zy-flownode')
    if (flowPayload && flowNodeDrag) {
      const drag = flowNodeDrag
      onFlowNodeDragStart(null)
      onFlowNodeDrop(drag.nodeId, drag.src)
      return
    }
    // 批量移动：拖拽源在选中集且集合 >1 → 移动整个选中集（跳过目录自身，如拖父文件夹本身）
    if (src && selectedPaths.has(src) && selectedPaths.size > 1) {
      selectedPaths.forEach((p) => {
        if (p !== path && !path.startsWith(`${p}/`)) onDropMove(p, path, true)
      })
      return
    }
    if (src && src !== path) onDropMove(src, path, true)
  }

  return (
    <>
      <Tooltip
        label={isMultiDrag ? `[${selectedPaths.size} 项批量] ${path}` : path}
        className="block w-full"
      >
        <button
          ref={(el) => {
            if (path !== '.') registerRow(path, el)
          }}
          onClick={(e) => {
            // 框选刚结束（按下+拖动+松开）：吞掉这次 click，防误触行动作
            if (marqueeActiveRef.current) {
              e.preventDefault()
              e.stopPropagation()
              return
            }
            onSelect(path, e)
            handleClick(e)
          }}
          onDoubleClick={handleDoubleClick}
          onContextMenu={(e) => onItemContextMenu(e, node, path)}
          draggable={path !== '.' && !isRenaming}
          onDragStart={handleDragStartRow}
          onDragEnd={() => onDragStart(null)}
          onDragOver={handleDragOverRow}
          onDragLeave={(e) => {
            // 离开目录行清悬停（移到子行/树空白会重新设置）
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onDropHover(null)
          }}
          onDrop={handleDropRow}
          className={`group/tree relative flex w-full items-center gap-1 rounded px-1 py-[3px] text-xs transition-colors hover:bg-zy-bg ${
            // 2026-10 UI 项 4：选中态去强调色（对标 VS Code/Cursor/ChatGPT 惯例——
            // 选中=中性底，强调色只用于小面积标识）。已打开文件改为中性加粗 + 右侧小圆点标识
            isDir ? 'text-zy-text' : effectiveBoardState ? 'font-medium text-zy-text' : 'text-zy-text'
          } ${isFlash ? 'animate-file-flash' : ''} ${
            // 拖拽视觉：拖拽源半透明；悬停目标目录高亮描边
            isDragSource ? 'opacity-40' : isDropHovered && canDrop ? 'ring-1 ring-zy-accent bg-zy-accent/10' : ''
          } ${isSelected && !isDragSource ? 'bg-zy-bg-elev font-medium' : ''}`}
          style={{ paddingLeft: depth * 14 + 8 }}
        >
        {isDir ? (
          <ChevronRight
            className={`h-3 w-3 shrink-0 text-zy-text-dim transition-transform ${isOpen ? 'rotate-90' : ''}`}
          />
        ) : isZyflow ? (
          // §3.2：.zyflow 可展开节点列表（与目录同款箭头；点击箭头不触发铺开）
          <span
            role="button"
            aria-label={flowListOpen ? '收起节点列表' : '展开节点列表'}
            className="flex h-3.5 w-3 shrink-0 items-center justify-center"
            onClick={(e) => {
              e.stopPropagation()
              onToggleFlowList(path)
            }}
          >
            <ChevronRight
              className={`h-3 w-3 text-zy-text-dim transition-transform ${flowListOpen ? 'rotate-90' : ''}`}
            />
          </span>
        ) : (
          <span className="w-3 shrink-0" />
        )}
        {isRenaming ? (
          <RenameInput
            initial={node.name}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
            cancelledRef={renameCancelledRef}
          />
        ) : isDir ? (
          <span className="min-w-0 flex-1 truncate text-left font-medium">
            {path === '.' ? rootLabel : node.name}
          </span>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1 text-left">
            <FileIcon type={getFileIcon(node.name)} className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{node.name}</span>
          </span>
        )}
        {!isDir && effectiveBoardState && (
          <Tooltip label={effectiveBoardState === 'expanded' ? '已在画板展开' : '已在画板最小化'}>
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                effectiveBoardState === 'expanded' ? 'bg-zy-text-dim' : 'border-[1.5px] border-zy-text-dim'
              }`}
            />
          </Tooltip>
        )}
        </button>
      </Tooltip>
      {/* §3.2：.zyflow 展开的节点列表（只读）——点击定位画板、拖出行断线。
          *  列表不可拖删改（编辑去画板）；flowListItems 为 undefined = 读取中 */}
      {isZyflow && flowListOpen && (
        <div className="w-full py-0.5">
          {flowListItems === undefined ? (
            <div
              className="px-1 py-[3px] text-[11px] text-zy-text-dim"
              style={{ paddingLeft: (depth + 1) * 14 + 8 }}
            >
              读取节点列表…
            </div>
          ) : flowListItems.length === 0 ? (
            <div
              className="px-1 py-[3px] text-[11px] text-zy-text-dim"
              style={{ paddingLeft: (depth + 1) * 14 + 8 }}
            >
              （该组暂无节点）
            </div>
          ) : (
            flowListItems.map((item) => (
              <div
                key={item.id}
                draggable
                onDragStart={(e) => {
                  // 节点出组拖拽：专用类型 + 板上 id 标记（drop 组外 → 确认断线）
                  e.dataTransfer.setData('application/x-zy-flownode', item.id)
                  e.dataTransfer.setData('text/plain', item.title)
                  e.dataTransfer.effectAllowed = 'move'
                  onFlowNodeDragStart({ nodeId: item.id, src: path })
                }}
                onDragEnd={() => onFlowNodeDragStart(null)}
                onClick={() => {
                  // 点击节点：板上存在 → fitView 定位；不在板上（文件已关）→ 铺开后定位
                  const st = useBoardStore.getState()
                  const hit = st.nodes.find((n) => n.id === item.id && n.type === 'wf')
                  if (hit) {
                    revealNode(hit.id)
                    return
                  }
                  void (async () => {
                    const count = await st.openFlowFile(path)
                    if (count > 0) {
                      const after = useBoardStore.getState().nodes.find(
                        (n) => n.id === item.id && n.type === 'wf',
                      )
                      if (after) revealNode(after.id)
                    }
                  })()
                }}
                className="group/flownode flex w-full cursor-grab items-center gap-1 rounded px-1 py-[3px] text-[11px] text-zy-text-soft transition-colors hover:bg-zy-bg hover:text-zy-text"
                style={{ paddingLeft: (depth + 1) * 14 + 10 }}
                title={`${item.title} · 点击定位到画板 · 拖出组 = 断开全部连线`}
              >
                <CircleIcon className="h-2 w-2 shrink-0 text-zy-text-dim" />
                <span className="min-w-0 flex-1 truncate text-left">
                  {item.title}
                  {item.nodeType && (
                    <span className="ml-1 shrink-0 text-zy-text-dim">[{NODE_TYPE_CN[item.nodeType] ?? item.nodeType}]</span>
                  )}
                </span>
                <span
                  className="shrink-0 text-[10px] text-zy-text-dim opacity-0 transition-opacity group-hover/flownode:opacity-100"
                  title="拖出组"
                >
                  拖出
                </span>
              </div>
            ))
          )}
        </div>
      )}
      {isDir && isOpen && (
        <>
          {/* 行内新建输入：目标目录展开层首行（R70：在当前目录下，不再浮在树顶部） */}
          {creating?.baseDir === path && (
            <div
              className="group/tree flex w-full items-center gap-1 rounded px-1 py-[3px] text-xs"
              style={{ paddingLeft: (depth + 1) * 14 + 8 }}
            >
              {creating.kind === 'file'
                ? <FilePlus className="h-3.5 w-3.5 shrink-0 text-zy-accent" />
                : <FolderPlus className="h-3.5 w-3.5 shrink-0 text-zy-accent" />}
              <RenameInput
                initial=""
                onCommit={onCommitCreate}
                onCancel={onCancelCreate}
                cancelledRef={renameCancelledRef}
              />
            </div>
          )}
          <Children
            node={node}
            path={path}
            expanded={expanded}
            onToggleDir={onToggleDir}
            depth={depth}
            flashPaths={flashPaths}
            onItemContextMenu={onItemContextMenu}
            renaming={renaming}
            onCommitRename={onCommitRename}
            onCancelRename={onCancelRename}
            renameCancelledRef={renameCancelledRef}
            creating={creating}
            onCommitCreate={onCommitCreate}
            onCancelCreate={onCancelCreate}
            dragSrc={dragSrc}
            dropTarget={dropTarget}
            onDragStart={onDragStart}
            onDropHover={onDropHover}
            onDropMove={onDropMove}
            onDropUpload={onDropUpload}
            selectedPaths={selectedPaths}
            onSelect={onSelect}
            registerRow={registerRow}
            marqueeActiveRef={marqueeActiveRef}
            pathToState={pathToState}
            zyflowOpened={zyflowOpened}
            flowExpanded={flowExpanded}
            flowLists={flowLists}
            onToggleFlowList={onToggleFlowList}
            flowNodeDrag={flowNodeDrag}
            onFlowNodeDragStart={onFlowNodeDragStart}
            onFlowNodeDrop={onFlowNodeDrop}
          />
        </>
      )}
    </>
  )
}

/** 目录子级渲染（过滤 .zyboard 画板元数据文件） */
function Children({
  node,
  path,
  expanded,
  onToggleDir,
  depth,
  flashPaths,
  onItemContextMenu,
  renaming,
  onCommitRename,
  onCancelRename,
  renameCancelledRef,
  creating,
  onCommitCreate,
  onCancelCreate,
  dragSrc,
  dropTarget,
  onDragStart,
  onDropHover,
  onDropMove,
  onDropUpload,
  selectedPaths,
  onSelect,
  registerRow,
  marqueeActiveRef,
  pathToState,
  zyflowOpened,
  flowExpanded,
  flowLists,
  onToggleFlowList,
  flowNodeDrag,
  onFlowNodeDragStart,
  onFlowNodeDrop,
}: {
  node: FileNode
  path: string
  expanded: Set<string>
  onToggleDir: (path: string) => void
  depth: number
  flashPaths: Set<string>
} & TreeNodeExtraProps): ReactNode {
  const children = (node.children ?? []).filter((c) => !(depth === 0 && c.name === BOARD_FILE))
  return (
    <>
      {children.map((child) => {
        const childPath = path === '.' ? child.name : `${path}/${child.name}`
        return (
          <TreeNode
            key={childPath}
            node={child}
            path={childPath}
            expanded={expanded}
            onToggleDir={onToggleDir}
            depth={depth + 1}
            flashPaths={flashPaths}
            onItemContextMenu={onItemContextMenu}
            renaming={renaming}
            onCommitRename={onCommitRename}
            onCancelRename={onCancelRename}
            renameCancelledRef={renameCancelledRef}
            creating={creating}
            onCommitCreate={onCommitCreate}
            onCancelCreate={onCancelCreate}
            dragSrc={dragSrc}
            dropTarget={dropTarget}
            onDragStart={onDragStart}
            onDropHover={onDropHover}
            onDropMove={onDropMove}
            onDropUpload={onDropUpload}
            selectedPaths={selectedPaths}
            onSelect={onSelect}
            registerRow={registerRow}
            marqueeActiveRef={marqueeActiveRef}
            pathToState={pathToState}
            zyflowOpened={zyflowOpened}
            flowExpanded={flowExpanded}
            flowLists={flowLists}
            onToggleFlowList={onToggleFlowList}
            flowNodeDrag={flowNodeDrag}
            onFlowNodeDragStart={onFlowNodeDragStart}
            onFlowNodeDrop={onFlowNodeDrop}
          />
        )
      })}
    </>
  )
}
