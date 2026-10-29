import { useEffect, useMemo, useRef, useState } from 'react'
import { Command } from 'cmdk'
import {
  Search,
  FileText,
  Terminal,
  PanelLeft,
  Maximize2,
  Sparkles,
  Globe,
  Settings,
  Keyboard,
} from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useBoardStore } from '@/store/useBoardStore'

/** 面板模式：command = Ctrl+K 全量（命令+文件）；file = Ctrl+P 仅文件快速跳转 */
type PaletteMode = 'command' | 'file'

interface CommandEntry {
  id: string
  label: string
  group: '视图' | '右侧面板'
  icon: React.ReactNode
  /** 展示既有快捷键（实际注册在 App.tsx，此处仅提示） */
  shortcut?: string
  /** 匹配关键词（小写，含英文别名；label 本身也参与匹配） */
  keywords: string
  run: () => void
}

/* 命令清单：全部映射 store 既有 action。
 * run 内通过 getState() 取最新状态（静态数组定义在组件外，避免闭包过期） */
const COMMANDS: CommandEntry[] = [
  { id: 'view-terminal', label: '切换底部终端', group: '视图', icon: <Terminal className="w-4 h-4" />, shortcut: 'Ctrl+J', keywords: 'terminal 终端 shell 命令行', run: () => { const s = useAppStore.getState(); s.setBottomView(s.bottomView ? null : 'terminal') } },
  { id: 'view-sidebar', label: '显示/隐藏侧边栏', group: '视图', icon: <PanelLeft className="w-4 h-4" />, shortcut: 'Ctrl+B', keywords: 'sidebar 侧栏 侧边栏', run: () => { const bs = useBoardStore.getState(); bs.activateSideView(bs.sideView) } },
  { id: 'panel-search', label: '全局搜索', group: '右侧面板', icon: <Search className="w-4 h-4" />, keywords: 'search 搜索 查找 find grep', run: () => useAppStore.getState().openPanelTab('search') },
  { id: 'panel-terminal', label: '打开终端面板', group: '右侧面板', icon: <Terminal className="w-4 h-4" />, keywords: 'terminal 终端 面板 panel', run: () => useAppStore.getState().openPanelTab('terminal') },
  { id: 'panel-browser', label: '打开浏览器预览', group: '右侧面板', icon: <Globe className="w-4 h-4" />, keywords: 'browser 浏览器 预览 preview web', run: () => useAppStore.getState().openPanelTab('browser') },
  { id: 'panel-settings', label: '打开设置', group: '右侧面板', icon: <Settings className="w-4 h-4" />, keywords: 'settings 设置 偏好 配置', run: () => useAppStore.getState().setSettingsOpen(true) },
  { id: 'help-cheatsheet', label: '快捷键速查表', group: '视图', icon: <Keyboard className="w-4 h-4" />, shortcut: '?', keywords: 'shortcut 快捷键 键盘 keyboard cheatsheet help 帮助', run: () => window.dispatchEvent(new Event('zy:open-cheatsheet')) },
]

const GROUP_ORDER: CommandEntry['group'][] = ['视图', '右侧面板']

/** 文件路径拆 basename + 目录前缀（兼容 / 与 \ 分隔符） */
function splitPath(p: string): { name: string; dir: string } {
  const norm = p.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  return idx === -1 ? { name: norm, dir: '' } : { name: norm.slice(idx + 1), dir: norm.slice(0, idx) }
}

/** 文件候选渲染上限：项目可能上千文件，全量渲染 cmdk 打分会卡顿 */
const MAX_FILE_RESULTS = 50

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [paletteMode, setPaletteMode] = useState<PaletteMode>('command')
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  // 全局快捷键：Ctrl+K 命令面板 / Ctrl+P 文件跳转（须拦截浏览器打印）；Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (open && e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        return
      }
      const mod = e.ctrlKey || e.metaKey
      if (!mod || e.shiftKey || e.altKey) return
      const k = e.key.toLowerCase()
      if (k === 'k') {
        // w3-2：焦点在编辑器（或行内 AI 浮层）时 Ctrl+K 让位给行内改写，
        // 由 CodeMirror keymap 优先处理；避免抢键弹出命令面板
        const el = e.target as HTMLElement | null
        if (el?.closest?.('.cm-editor, [data-inline-ai]')) return
        e.preventDefault()
        setQuery('')
        setPaletteMode('command')
        setOpen((o) => !o)
      } else if (k === 'p') {
        e.preventDefault()
        setQuery('')
        setPaletteMode('file')
        setOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  // 打开时聚焦输入框（cmdk Input 透传 ref）
  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  // tree 引用变化（打开项目/文件增删）时重算文件候选集
  const tree = useAppStore((s) => s.tree)
  const files = useMemo(() => useAppStore.getState().getProjectFiles(), [tree])

  // 自管过滤（Command shouldFilter=false）：命令按 label/keywords 子串匹配，文件按路径子串匹配
  const q = query.trim().toLowerCase()
  const matchedCommands = useMemo(
    () =>
      paletteMode === 'file'
        ? []
        : COMMANDS.filter((c) => !q || c.label.toLowerCase().includes(q) || c.keywords.includes(q)),
    [q, paletteMode],
  )
  const matchedFiles = useMemo(
    () => files.filter((f) => !q || f.toLowerCase().includes(q)).slice(0, MAX_FILE_RESULTS),
    [files, q],
  )
  const noResults = matchedCommands.length === 0 && matchedFiles.length === 0

  if (!open) return null

  const close = () => setOpen(false)
  const openPath = (path: string) => {
    close()
    void useAppStore.getState().openFile(path)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] bg-black/40 backdrop-blur-sm animate-overlay-fade-in"
      onClick={close}
    >
      <div
        className="w-[560px] max-w-[92vw] rounded-xl bg-zy-bg-soft border border-zy-border-soft shadow-2xl ring-1 ring-black/5 overflow-hidden animate-modal-pop"
        onClick={(e) => e.stopPropagation()}
      >
        <Command shouldFilter={false} label="命令面板" className="flex flex-col">
          <div className="flex items-center gap-2 px-3.5 border-b border-zy-border-soft">
            <Search className="w-4 h-4 text-zy-text-dim shrink-0" />
            <Command.Input
              ref={inputRef}
              value={query}
              onValueChange={setQuery}
              placeholder={paletteMode === 'file' ? '按文件名快速跳转…' : '输入命令或文件名…'}
              className="w-full bg-transparent outline-none border-none text-sm py-3 text-zy-text placeholder:text-zy-text-dim"
            />
            <kbd className="shrink-0 text-[10px] font-mono text-zy-text-dim border border-zy-border-soft rounded px-1.5 py-0.5">
              Esc
            </kbd>
          </div>

          <Command.List className="max-h-[380px] overflow-y-auto thin-scrollbar p-1.5">
            {noResults && <div className="py-10 text-center text-xs text-zy-text-dim">无匹配结果</div>}

            {GROUP_ORDER.map((g) => {
              const items = matchedCommands.filter((c) => c.group === g)
              if (items.length === 0) return null
              return (
                <div key={g} className="mb-1">
                  <div className="px-2.5 pt-2 pb-1 text-[10px] uppercase tracking-wide text-zy-text-dim font-medium">
                    {g}
                  </div>
                  {items.map((c) => (
                    <Command.Item
                      key={c.id}
                      value={c.id}
                      onSelect={() => {
                        close()
                        c.run()
                      }}
                      className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm text-zy-text-soft cursor-pointer data-[selected=true]:bg-zy-accent/15 data-[selected=true]:text-zy-text"
                    >
                      <span className="text-zy-text-dim shrink-0">{c.icon}</span>
                      <span className="truncate">{c.label}</span>
                      {c.shortcut && (
                        <kbd className="ml-auto shrink-0 text-[10px] font-mono text-zy-text-dim border border-zy-border-soft rounded px-1.5 py-0.5">
                          {c.shortcut}
                        </kbd>
                      )}
                    </Command.Item>
                  ))}
                </div>
              )
            })}

            {matchedFiles.length > 0 && (
              <div>
                <div className="px-2.5 pt-2 pb-1 text-[10px] uppercase tracking-wide text-zy-text-dim font-medium">
                  文件
                </div>
                {matchedFiles.map((f) => {
                  const { name, dir } = splitPath(f)
                  return (
                    <Command.Item
                      key={f}
                      value={f}
                      onSelect={() => openPath(f)}
                      className="flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm text-zy-text-soft cursor-pointer data-[selected=true]:bg-zy-accent/15 data-[selected=true]:text-zy-text"
                    >
                      <FileText className="w-4 h-4 text-zy-text-dim shrink-0" />
                      <span className="truncate">{name}</span>
                      {dir && (
                        <span className="ml-auto max-w-[45%] truncate text-[11px] font-mono text-zy-text-dim">
                          {dir}
                        </span>
                      )}
                    </Command.Item>
                  )
                })}
              </div>
            )}
          </Command.List>

          <div className="flex items-center gap-3 px-3.5 py-2 border-t border-zy-border-soft text-[10px] text-zy-text-dim">
            <span>↑↓ 选择</span>
            <span>Enter 确认</span>
            <span>Esc 关闭</span>
            <span className="ml-auto">{paletteMode === 'file' ? 'Ctrl+P 文件跳转' : 'Ctrl+K 命令面板'}</span>
          </div>
        </Command>
      </div>
    </div>
  )
}
