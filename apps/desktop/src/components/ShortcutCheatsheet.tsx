import { useEffect, useState } from 'react'
import { Keyboard } from 'lucide-react'

/** 快捷键速查表（w3-1）：? 键呼出 / 命令面板触发 / Esc 关闭。
 *  数据源为代码中实际注册的全局快捷键（App.tsx + CommandPalette.tsx），
 *  新增全局快捷键时需同步维护此清单。 */

/** 触发打开速查表（命令面板等外部入口用） */
export const OPEN_CHEATSHEET_EVENT = 'zy:open-cheatsheet'

interface ShortcutItem {
  keys: string
  desc: string
}

interface ShortcutGroup {
  title: string
  items: ShortcutItem[]
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '通用',
    items: [
      { keys: 'Ctrl+K', desc: '命令面板（命令 / 面板切换）' },
      { keys: 'Ctrl+P', desc: '文件快速跳转' },
      { keys: 'Ctrl+S', desc: '保存当前文件' },
      { keys: '?', desc: '快捷键速查表（本面板）' },
    ],
  },
  {
    title: '视图',
    items: [
      { keys: 'Ctrl+B', desc: '显示 / 隐藏侧边栏' },
      { keys: 'Ctrl+J', desc: '切换底部终端' },
    ],
  },
  {
    title: 'AI',
    items: [
      { keys: 'Ctrl+K', desc: '编辑器内：选中代码 AI 改写（无选区时改写光标所在行）' },
    ],
  },
  {
    title: '面板内操作',
    items: [
      { keys: '↑ ↓', desc: '命令面板中上下选择' },
      { keys: 'Enter', desc: '确认执行选中项' },
      { keys: 'Esc', desc: '关闭浮层 / 菜单' },
    ],
  },
]

/** 判断当前焦点是否在文本输入区——? 在输入框里是普通字符，不应拦截 */
function isTypingTarget(el: EventTarget | null): boolean {
  const node = el as HTMLElement | null
  if (!node) return false
  const tag = node.tagName?.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || node.isContentEditable
}

export function ShortcutCheatsheet() {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (open && e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        return
      }
      // ? 键（Shift+/）呼出：仅在非输入焦点时触发，避免拦截正常文字输入
      if (!open && e.key === '?' && !isTypingTarget(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        setOpen(true)
      }
    }
    const onOpenEvent = () => setOpen(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_CHEATSHEET_EVENT, onOpenEvent)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_CHEATSHEET_EVENT, onOpenEvent)
    }
  }, [open])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] bg-black/40 backdrop-blur-sm"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-[520px] max-w-[92vw] rounded-xl bg-zy-bg-soft border border-zy-border-soft shadow-2xl ring-1 ring-black/5 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-3.5 border-b border-zy-border-soft">
          <Keyboard className="w-4 h-4 text-zy-text-dim shrink-0" />
          <span className="text-sm py-3 text-zy-text font-medium">快捷键速查表</span>
          <kbd className="ml-auto shrink-0 text-[10px] font-mono text-zy-text-dim border border-zy-border-soft rounded px-1.5 py-0.5">
            Esc
          </kbd>
        </div>

        <div className="max-h-[60vh] overflow-y-auto thin-scrollbar p-2">
          {SHORTCUT_GROUPS.map((g) => (
            <div key={g.title} className="mb-1.5">
              <div className="px-2.5 pt-2 pb-1 text-[10px] uppercase tracking-wide text-zy-text-dim font-medium">
                {g.title}
              </div>
              {g.items.map((item) => (
                <div
                  key={item.keys}
                  className="flex items-center gap-3 px-2.5 py-1.5 rounded-md text-sm text-zy-text-soft"
                >
                  <kbd className="shrink-0 min-w-[64px] text-center text-[10px] font-mono text-zy-text-dim border border-zy-border-soft rounded px-1.5 py-1 bg-zy-bg">
                    {item.keys}
                  </kbd>
                  <span className="truncate">{item.desc}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
