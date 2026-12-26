import { useEffect, useRef, useState } from 'react'
import { EditorState, Compartment, StateField, RangeSet, RangeSetBuilder, type Extension } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, highlightActiveLine, rectangularSelection, crosshairCursor, Decoration } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { indentOnInput, bracketMatching, foldGutter, foldKeymap, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language'
import { closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { java } from '@codemirror/lang-java'
import { cpp } from '@codemirror/lang-cpp'
import { json } from '@codemirror/lang-json'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { markdown } from '@codemirror/lang-markdown'
import { createTheme } from 'thememirror'
import { tags as t } from '@lezer/highlight'
import { ChevronRight } from 'lucide-react'
import { showMinimap } from '@replit/codemirror-minimap'
import { useAppStore } from '@/store/useAppStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { getLanguage } from '@/lib/fs'
import { aiCompletion } from '@/lib/aiCompletion'
import { computeLineDiff } from '@/lib/diff'
import { InlineAIPanel } from './InlineAIPanel'
import type { ResolvedTheme } from '@/types'
import { useResolvedTheme } from '@/lib/theme'

/** 编辑器是否处于几何不安全态（不可见 / 被缩放变换包裹）：
 *  此状态下 CodeMirror 增量更新会损坏 view 树——外部 value 同步必须推迟到安全态。
 *  三种情形：
 *  - display:none / 脱离文档流：getClientRects 为空
 *  - visibility:hidden：rects 非空（仍占布局），需 checkVisibility 兜底（全屏纵深时画布实例）
 *  - React Flow 的 transform:scale ≠ 1（画板 zoom 25%–400%）：viewport 测量错乱，
 *    children/doc 长度错配 → 后续任何内部 update（focus 10ms 回调/measure）崩 findPos */
function isEditorHidden(el: HTMLElement): boolean {
  if (el.getClientRects().length === 0) return true
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return true
  if (getComputedStyle(el).visibility === 'hidden') return true
  let cur: HTMLElement | null = el
  while (cur && cur !== document.documentElement) {
    const transform = getComputedStyle(cur).transform
    if (transform && transform !== 'none' && !/^matrix\(1, 0, 0, 1, [^,]+, [^,]+\)$/.test(transform)) return true
    cur = cur.parentElement
  }
  return false
}

/** 根据文件路径获取语言扩展 */
function getLanguageExtension(path: string): Extension[] {
  const lang = getLanguage(path)
  switch (lang) {
    case 'typescript':
    case 'tsx':
      return [javascript({ typescript: true, jsx: lang === 'tsx' })]
    case 'javascript':
    case 'jsx':
      return [javascript({ jsx: lang === 'jsx' })]
    case 'python':
      return [python()]
    case 'rust':
      return [rust()]
    case 'java':
      return [java()]
    case 'c':
      return [cpp()]
    case 'cpp':
      return [cpp()]
    case 'json':
      return [json()]
    case 'html':
    case 'xml':
      return [html()]
    case 'css':
    case 'scss':
      return [css()]
    case 'markdown':
      return [markdown()]
    default:
      return []
  }
}

/** Zhiyao Work 自定义编辑器主题：颜色引用 CSS 变量，主题切换时自动跟随
 *  dark/light 两个实例仅 variant 不同（影响 caret/selection 默认行为），
 *  颜色完全走 CSS 变量，由 body[data-theme] 决定实际值 */
const editorSettings = {
  background: 'transparent',
  foreground: 'rgb(var(--zy-text))',
  caret: 'rgb(var(--zy-accent))',
  selection: 'rgb(var(--zy-accent) / 0.25)',
  gutterBackground: 'transparent',
  gutterForeground: 'rgb(var(--zy-text-dim))',
  lineHighlight: 'rgb(var(--zy-bg-elev) / 0.5)',
}
const syntaxStyles = [
  { tag: t.comment, color: 'rgb(var(--zy-text-dim))' },
  { tag: t.string, color: 'rgb(var(--zy-green))' },
  { tag: t.number, color: 'rgb(var(--zy-warning))' },
  { tag: t.bool, color: 'rgb(var(--zy-warning))' },
  { tag: t.keyword, color: 'rgb(var(--zy-accent-2))' },
  { tag: t.operator, color: 'rgb(var(--zy-accent-2))' },
  { tag: t.definitionKeyword, color: 'rgb(var(--zy-accent-2))' },
  { tag: t.typeName, color: 'rgb(var(--zy-cyan))' },
  { tag: t.variableName, color: 'rgb(var(--zy-text))' },
  { tag: t.function(t.variableName), color: 'rgb(var(--zy-blue))' },
  { tag: t.propertyName, color: 'rgb(var(--zy-text-soft))' },
  { tag: t.attributeName, color: 'rgb(var(--zy-warning))' },
  { tag: t.tagName, color: 'rgb(var(--zy-accent-2))' },
  { tag: t.special(t.brace), color: 'rgb(var(--zy-text-soft))' },
]
const zhiyaowDarkTheme = createTheme({ variant: 'dark', settings: editorSettings, styles: syntaxStyles })
const zhiyaowLightTheme = createTheme({ variant: 'light', settings: editorSettings, styles: syntaxStyles })

/** 根据解析后的主题选取编辑器主题实例 */
function getTheme(resolved: ResolvedTheme): Extension {
  return resolved === 'github-light' ? zhiyaowLightTheme : zhiyaowDarkTheme
}

/** minimap 容器工厂：返回承载缩略图的 div */
const createMinimap = () => {
  const dom = document.createElement('div')
  dom.style.height = '100%'
  return { dom }
}

/** 行内 git diff：以 oldContent 为基线，对当前文档逐行做 LCS diff，
 *  对新增行施加 cm-diff-add 行级装饰（绿色左边框 + 浅底）。
 *  行数超过阈值时跳过，避免大文件每次按键重算 LCS 拖慢输入。 */
function buildDiff(state: EditorState, oldContent: string): RangeSet<Decoration> {
  if (!oldContent) return RangeSet.empty
  // 行尾归一化（与 computeLineDiff 同口径）：oldContent 多来自磁盘读取（AI 覆盖前的
  // 原文件，Windows 下为 CRLF），当前 doc 为 AI 写入（LF）——不归一化则每行尾差 '\r'
  // 逐行不等，全文误判 add（满屏绿色空行的根因之一，仅编辑态触发、预览态无此路径）
  const oldNorm = oldContent.replace(/\r\n/g, '\n')
  const newContent = state.doc.toString()
  if (oldNorm === newContent) return RangeSet.empty
  const newLines = state.doc.lines
  const oldLineCount = oldNorm.split('\n').length
  if (Math.max(newLines, oldLineCount) > 5000) return RangeSet.empty
  const builder = new RangeSetBuilder<Decoration>()
  try {
    const { lines } = computeLineDiff(oldNorm, newContent)
    for (const l of lines) {
      if (l.type === 'add' && l.newNo != null && l.newNo <= newLines) {
        const line = state.doc.line(l.newNo)
        builder.add(line.from, line.to, Decoration.line({ class: 'cm-diff-add' }))
      }
    }
  } catch {
    return RangeSet.empty
  }
  return builder.finish()
}

/** 组装行内 diff 扩展：oldContent 为空则不启用 */
function makeDiffExtension(oldContent: string): Extension {
  if (!oldContent) return []
  return StateField.define<RangeSet<Decoration>>({
    create(state) { return buildDiff(state, oldContent) },
    update(markers, tr) { return tr.docChanged ? buildDiff(tr.state, oldContent) : markers },
    provide: (f) => EditorView.decorations.from(f),
  })
}

interface Props {
  path: string
  /** 调用方在缓存未就绪/重读瞬间可能传 undefined（files[path]?.content）——同步 effect 有空值守卫 */
  value?: string
  onChange: (value: string) => void
  /**
   * 嵌入态（画板节点内编辑）：禁用 minimap。
   * 根因：@replit/codemirror-minimap 的 getFontInfo 会往 contentDOM 插拔 mock div.cm-line
   * 量字体，该 childList 变化被 CodeMirror DOMObserver 误读为用户编辑（applyDOMChange）；
   * 在画板的 transform:scale 容器内位置计算失真 → bogus 变更写入文档（满屏绿色空行）
   * + view 树损坏（ChildCursor.findPos "reading 'length'" 崩溃）。库已停更（0.5.2，
   * 2023-12），无上游修复。且 220×120 的节点里 minimap 无实用价值。全屏/经典编辑区
   * 几何正常，bogus 变更解析为 no-op，保留不受影响。
   */
  embedded?: boolean
}

export function CodeEditor({ path, value, onChange, embedded = false }: Props) {
  const parentRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const theme = useSettingsStore((s) => s.theme)
  const resolved = useResolvedTheme(theme)
  const fontSize = useSettingsStore((s) => s.fontSize)
  const wordWrap = useSettingsStore((s) => s.wordWrap)
  const fileChange = useAppStore((s) => (path ? s.fileChanges[path] : undefined))

  // 行内 AI（w3-2）：Ctrl+K 触发，记录选区/目标行区间（文档绝对偏移）。
  // path 变化时 view 会重建，旧偏移对新文档无效——必须同步清空
  const [inlineAI, setInlineAI] = useState<{ from: number; to: number; originalText: string } | null>(null)
  useEffect(() => {
    setInlineAI(null)
  }, [path])
  /** view 崩溃自愈计数：增量同步 dispatch 崩溃时递增 → mount effect 依赖触发重建 */
  const [crashTick, setCrashTick] = useState(0)
  /** 最新 value（渲染期同步）：rAF 推迟窗口内 AI 连续写入时防止过期闭包值回写旧内容 */
  const latestValueRef = useRef(value)
  latestValueRef.current = value

  // Compartments 用于动态切换配置
  const langComp = useRef(new Compartment())
  const themeComp = useRef(new Compartment())
  const wrapComp = useRef(new Compartment())
  const fontComp = useRef(new Compartment())
  const diffComp = useRef(new Compartment())

  const fontTheme = (size: number) =>
    EditorView.theme({
      '&': { fontSize: `${size}px` },
      '.cm-content': { fontFamily: "'JetBrains Mono', Consolas, Menlo, monospace" },
      '.cm-gutters': { backgroundColor: 'transparent', border: 'none' },
      // 行内 git diff 装饰
      '.cm-diff-add': {
        backgroundColor: 'rgb(var(--zy-green) / 0.08)',
        boxShadow: 'inset 2px 0 0 rgb(var(--zy-green))',
      },
      // 搜索面板样式（颜色引用 CSS 变量，自动跟随主题）
      '.cm-panel.cm-search': {
        backgroundColor: 'rgb(var(--zy-bg-soft))',
        borderBottom: '1px solid rgb(var(--zy-border))',
        padding: '8px 10px',
        fontSize: '12px',
        color: 'rgb(var(--zy-text))',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
      },
      '.cm-panel.cm-search input': {
        backgroundColor: 'rgb(var(--zy-bg))',
        border: '1px solid rgb(var(--zy-border))',
        borderRadius: '4px',
        padding: '3px 8px',
        color: 'rgb(var(--zy-text))',
        fontSize: '12px',
        outline: 'none',
      },
      '.cm-panel.cm-search input:focus': {
        borderColor: 'rgb(var(--zy-accent))',
      },
      '.cm-panel.cm-search button': {
        backgroundColor: 'rgb(var(--zy-bg-elev))',
        border: '1px solid rgb(var(--zy-border))',
        borderRadius: '4px',
        padding: '2px 10px',
        color: 'rgb(var(--zy-text-soft))',
        fontSize: '12px',
        cursor: 'pointer',
        margin: '0 2px',
        transition: 'all 0.15s',
      },
      '.cm-panel.cm-search button:hover': {
        backgroundColor: 'rgb(var(--zy-border))',
        color: 'rgb(var(--zy-text))',
      },
      '.cm-panel.cm-search label': {
        fontSize: '12px',
        color: 'rgb(var(--zy-text-soft))',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '3px',
      },
      '.cm-panel.cm-search .cm-button': {
        backgroundColor: 'rgb(var(--zy-bg-elev))',
        border: '1px solid rgb(var(--zy-border))',
        borderRadius: '4px',
      },
      '.cm-searchMatch': { backgroundColor: 'rgb(var(--zy-warning) / 0.3)' },
      '.cm-searchMatch-selected': { backgroundColor: 'rgb(var(--zy-warning) / 0.6)' },
    })

  // 初始化编辑器
  useEffect(() => {
    if (!parentRef.current) return

    const updateListener = EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        onChange(u.state.doc.toString())
      }
      // 选区变化或文档变化时同步到 store（对标 Trae：AI 上下文自动注入选中代码）
      if (u.selectionSet || u.docChanged) {
        const { from, to } = u.state.selection.main
        if (from !== to) {
          const text = u.state.sliceDoc(from, to)
          const fromLine = u.state.doc.lineAt(from).number
          const toLine = u.state.doc.lineAt(to).number
          useAppStore.getState().setEditorSelection({ path, fromLine, toLine, text })
        } else {
          useAppStore.getState().setEditorSelection(null)
        }
        // 上报光标行:列到 store，StatusBar 展示用
        const head = u.state.selection.main.head
        const lineObj = u.state.doc.lineAt(head)
        useAppStore.getState().setCursorPosition({
          line: lineObj.number,
          col: head - lineObj.from + 1,
        })
      }
    })

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        bracketMatching(),
        closeBrackets(),
        // P0 修复（2026-10-28）：去掉无参 autocompletion()——与 aiCompletion() 内部的
        // autocompletion({ override }) 同挂两实例，CM6 行为未定义且单词补全意义不大。
        // AI 补全（跨文件 related 上下文版）全场景启用——画板节点内编辑是主路径
        // （用户在节点里敲 calculate 期待跨文件补全 calculateTax），幽灵文本为
        // 行内灰色渲染不弹菜单，小节点空间占用与普通文本一致
        ...aiCompletion(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
          // 行内 AI（w3-2）：编辑器聚焦时 Ctrl+K 唤起改写浮层（优先于全局命令面板，
          // CommandPalette 侧检测 .cm-editor 焦点让位）。空选区取光标所在整行，空行不触发
          {
            key: 'Mod-k',
            run: (view: EditorView) => {
              const { from, to } = view.state.selection.main
              let targetFrom = from
              let targetTo = to
              if (from === to) {
                const line = view.state.doc.lineAt(from)
                targetFrom = line.from
                targetTo = line.to
                if (!view.state.sliceDoc(targetFrom, targetTo).trim()) return false
              }
              setInlineAI({
                from: targetFrom,
                to: targetTo,
                originalText: view.state.sliceDoc(targetFrom, targetTo),
              })
              return true
            },
          },
        ]),
        langComp.current.of(getLanguageExtension(path)),
        themeComp.current.of(getTheme(resolved)),
        wrapComp.current.of(wordWrap ? EditorView.lineWrapping : []),
        fontComp.current.of(fontTheme(fontSize)),
        // minimap（右侧缩略图）：仅非嵌入态启用——见 Props.embedded 注释（画板 scale 容器内
        // getFontInfo 插拔 mock DOM 会引发 bogus 编辑 + view 树崩溃，库已停更无法上游修复）
        ...(embedded
          ? []
          : [
              showMinimap.compute(['doc'], () => ({
                create: createMinimap,
                displayText: 'blocks',
                showOverlay: 'always',
              })),
            ]),
        // 行内 git diff（仅当文件存在未查看的 AI 变更时启用；embedded 态禁用——
        // scale 容器内装饰测量同样不可靠，且 220×120 节点内行高亮无价值，
        // diff 审阅走 ChatDock 变更面板与全屏编辑器（几何正常，diff 正确呈现））
        ...(embedded ? [] : [diffComp.current.of(makeDiffExtension(fileChange?.oldContent ?? ''))]),
        updateListener,
      ],
    })

    const view = new EditorView({ state, parent: parentRef.current })
    viewRef.current = view

    // 实例级崩溃自愈（根治 findPos "reading 'length'" 连环崩）：
    // CodeMirror 内部有大量异步回调（focus/blur 的 10ms setTimeout、DOMObserver flush、
    // 字体加载 measure 等）会直接调 view.update/dispatch——React 层 try/catch 接不住，
    // 逐路径打补丁也追不完。在实例方法入口统一兜底：任何更新崩溃 → 立即 destroy
    // （断掉 observer/事件，杜绝坏树继续崩）→ 递增 crashTick 触发本 effect 重建自愈。
    // dead 标志兼作 destroy 幂等守卫（自愈路径已 destroy，cleanup 二次调用静默跳过）。
    {
      const rawDispatch = view.dispatch.bind(view)
      const rawUpdate = view.update.bind(view)
      const rawDestroy = view.destroy.bind(view)
      let dead = false
      const kill = (e: unknown) => {
        if (dead) return
        dead = true
        console.error('[CodeEditor] 编辑器更新崩溃，销毁重建（自愈）:', e)
        try { rawDestroy() } catch { /* 坏树 destroy 自身可能抛，尽力而为 */ }
        if (viewRef.current === view) viewRef.current = null
        setCrashTick((t) => t + 1)
      }
      view.dispatch = ((...input: unknown[]) => {
        if (dead) return
        try { rawDispatch(...(input as Parameters<EditorView['dispatch']>)) } catch (e) { kill(e) }
      }) as EditorView['dispatch']
      view.update = ((transactions: Parameters<EditorView['update']>[0]) => {
        if (dead) return
        try { rawUpdate(transactions) } catch (e) { kill(e) }
      }) as EditorView['update']
      view.destroy = (() => {
        if (dead) return
        dead = true
        try { rawDestroy() } catch { /* 已损坏 */ }
        if (viewRef.current === view) viewRef.current = null
      }) as EditorView['destroy']
    }

    return () => {
      view.destroy()
    }
    // path 变化或崩溃自愈（crashTick）时重建；value 等其余依赖通过各 effect 增量同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, crashTick])

  // 外部 value 变化时同步（如切换文件、AI 写入）
  // 两种策略（按 embedded 分流）：
  // - 经典/全屏态：增量同步（前后缀夹击定位最小变更区间，保撤销栈/视口/光标），
  //   不可见/被缩放时推迟到安全态（isEditorHidden 三重检测）
  // - embedded（画板节点内）：全量 setState 重建——增量 dispatch 在 React Flow 的
  //   transform:scale 容器内做 viewport 测量必错乱（children/doc 长度错配，后续
  //   focus/measure 内部 update 崩 findPos），setState 整树重画无增量测量，天然免疫；
  //   节点小屏场景撤销栈/光标保持本就无意义，value 变化仅 AI 覆盖/撤销两源，全量重建语义更正确
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    // 空值守卫：缓存未就绪时调用方传 undefined（AI 覆盖文件/切文件的瞬间窗口），
    // 跳过同步而非清空文档——绝不能把 undefined 当 '' 处理（会导致全文替换打空）
    if (value == null) return

    if (embedded) {
      const val = value
      if (view.state.doc.toString() === val) return
      // 全量重建走 crashTick 通道：卸载重挂（mount effect 以最新 value 建新 state），
      // 等价 setState 整树重画且复用既有崩溃防线；CodeMirror 未提供便捷的扩展保留式 setState
      if (viewRef.current === view) viewRef.current = null
      try { view.destroy() } catch { /* 尽力而为 */ }
      setCrashTick((t) => t + 1)
      return
    }

    const sync = () => {
      const v = viewRef.current
      // 从 ref 取最新 value：rAF 推迟窗口内 value 可能又变（AI 连续写入），
      // 过期闭包值会把文档同步回旧内容
      const val = latestValueRef.current
      if (!v || val == null) return
      const current = v.state.doc.toString()
      if (current === val) return
      const oldLen = current.length
      const newLen = val.length
      const minLen = Math.min(oldLen, newLen)
      let prefix = 0
      while (prefix < minLen && current.charCodeAt(prefix) === val.charCodeAt(prefix)) prefix++
      let suffix = 0
      while (suffix < minLen - prefix && current.charCodeAt(oldLen - 1 - suffix) === val.charCodeAt(newLen - 1 - suffix)) suffix++
      const from = prefix
      const to = oldLen - suffix
      const insert = val.slice(prefix, newLen - suffix)
      // 光标/选区恢复：在未变更区域（前缀或后缀）则保持原位，落在变更区间则钳到边界
      const sel = v.state.selection.main
      const clamp = (p: number) => {
        if (p < from) return p
        if (p > to) return Math.max(from, newLen - (oldLen - to) + (p - to))
        return to
      }
      try {
        v.dispatch({
          changes: { from, to, insert },
          selection: { anchor: clamp(sel.anchor), head: clamp(sel.head) },
        })
      } catch (e) {
        // view 树已损坏（增量更新打到不一致的内部状态）：
        // 必须【立即同步 destroy】——setCrashTick 的重建要走 React 调度，等待窗口期内
        // 坏 view 的 DOMObserver 仍活着，后续任何 DOM 变化触发 observer flush →
        // 内部 dispatch 再次崩（Uncaught，catch 不到）。destroy 断掉 observer 才能根除。
        console.error('[CodeEditor] 增量同步崩溃，销毁重建编辑器:', e)
        try { v.destroy() } catch { /* 二次 destroy 由 mount cleanup 的 try/catch 兜底 */ }
        if (viewRef.current === v) viewRef.current = null
        setCrashTick((t) => t + 1)
      }
    }
    // 不可见窗口（display:none / visibility:hidden / 脱离文档流）：推迟同步（每帧探测，可见即同步）
    if (isEditorHidden(view.contentDOM)) {
      const retry = () => {
        const v = viewRef.current
        if (!v) return
        if (!isEditorHidden(v.contentDOM)) sync()
        else requestAnimationFrame(retry)
      }
      requestAnimationFrame(retry)
      return
    }
    sync()
  }, [value, crashTick, embedded])

  // 主题变化（'auto' 模式下系统主题变化时 resolved 变化触发重新配置）
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: themeComp.current.reconfigure(getTheme(resolved)),
    })
  }, [resolved])

  // 换行变化
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapComp.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    })
  }, [wordWrap])

  // 字号变化
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: fontComp.current.reconfigure(fontTheme(fontSize)),
    })
  }, [fontSize])

  // 行内 diff 基线（AI 变更的 oldContent）变化时重新装配
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    try {
      view.dispatch({
        effects: diffComp.current.reconfigure(makeDiffExtension(fileChange?.oldContent ?? '')),
      })
    } catch {
      // 坏树上的 reconfigure 同样可能崩（value 同步尚未触发的间隙）：静默放弃本次装配
    }
  }, [fileChange?.oldContent])

  // 跨组件跳转：监听 AIPanel 派发的 'zhiyaow:scroll-to-line' 事件，居中并定位目标行
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { path: string; line: number } | undefined
      if (!detail || detail.path !== path) return
      const view = viewRef.current
      if (!view) return
      const lineNo = Math.max(1, Math.min(detail.line, view.state.doc.lines))
      const line = view.state.doc.line(lineNo)
      view.dispatch({
        effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
        selection: { anchor: line.from },
      })
      view.focus()
    }
    window.addEventListener('zhiyaow:scroll-to-line', handler)
    return () => window.removeEventListener('zhiyaow:scroll-to-line', handler)
  }, [path])

  // 行号定位请求（store 通道）：目标文件可能尚未打开（如全局搜索点击结果），
  // 此时 CodeEditor 尚未挂载、事件监听不存在，事件会被丢弃——故经 pendingRevealLine
  // 由本 effect 在挂载后或请求变化时消费，消费即清除
  const pendingRevealLine = useAppStore((s) => s.pendingRevealLine)
  const clearPendingRevealLine = useAppStore((s) => s.clearPendingRevealLine)
  useEffect(() => {
    if (!pendingRevealLine || pendingRevealLine.path !== path) return
    const view = viewRef.current
    if (!view) return
    const lineNo = Math.max(1, Math.min(pendingRevealLine.line, view.state.doc.lines))
    const line = view.state.doc.line(lineNo)
    view.dispatch({
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
      selection: { anchor: line.from },
    })
    view.focus()
    clearPendingRevealLine()
  }, [pendingRevealLine, path, clearPendingRevealLine])

  // 搜索面板中文化：监听 DOM 变化，替换搜索面板中的英文为中文
  useEffect(() => {
    const parent = parentRef.current
    if (!parent) return

    // 英文 → 中文 映射
    const textMap: Record<string, string> = {
      'Find': '查找',
      'Replace': '替换',
      'Previous': '上一个',
      'Next': '下一个',
      'All': '全部',
      'all': '全部',
      'match case': '区分大小写',
      'by word': '全字匹配',
      'regexp': '正则表达式',
      'Replace all': '全部替换',
    }
    const placeholderMap: Record<string, string> = {
      'Find': '查找',
      'Replace': '替换',
    }

    const translatePanel = (panel: Element) => {
      // 翻译按钮和标签文本
      const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT)
      const nodes: Text[] = []
      let node = walker.nextNode()
      while (node) {
        nodes.push(node as Text)
        node = walker.nextNode()
      }
      for (const textNode of nodes) {
        const raw = textNode.nodeValue?.trim()
        if (raw && textMap[raw]) {
          textNode.nodeValue = textMap[raw]
        }
      }
      // 翻译输入框 placeholder
      panel.querySelectorAll('input').forEach((input) => {
        const ph = input.getAttribute('placeholder')
        if (ph && placeholderMap[ph]) {
          input.setAttribute('placeholder', placeholderMap[ph])
        }
      })
    }

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const added of mutation.addedNodes) {
          if (added instanceof Element) {
            if (added.classList?.contains('cm-search')) {
              translatePanel(added)
            }
            added.querySelectorAll?.('.cm-panel.cm-search')?.forEach(translatePanel)
          }
        }
      }
    })

    observer.observe(parent, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])

  return (
    <div className="flex flex-col h-full w-full">
      {/* 面包屑：文件路径分段导航 */}
      <div className="flex items-center gap-0.5 px-2 h-6 border-b border-zy-border-soft text-[11px] text-zy-text-dim shrink-0 overflow-x-auto thin-scrollbar">
        {path.split('/').map((seg, i, arr) => (
          <span key={i} className="flex items-center gap-0.5 shrink-0">
            {i > 0 && <ChevronRight className="w-2.5 h-2.5" />}
            <span className={i === arr.length - 1 ? 'text-zy-text-soft font-medium' : ''}>{seg}</span>
          </span>
        ))}
      </div>
      {/* 行内 AI 浮层挂载层（w3-2）：relative 供浮层 absolute 定位；
          不加 overflow-hidden，避免浮层靠下/靠右溢出时被裁剪；
          min-h-0 必须：flex 子项默认 min-height:auto 会被 CodeMirror 文档内容撑开，
          .cm-scroller 视口=全文高度 → 永无溢出 → 内容滚不动 */}
      <div className="flex-1 relative flex min-h-0 flex-col">
        <div ref={parentRef} className="flex-1 min-h-0 overflow-hidden" data-file-path={path} />
        {inlineAI && viewRef.current && (
          <InlineAIPanel
            view={viewRef.current}
            path={path}
            from={inlineAI.from}
            to={inlineAI.to}
            originalText={inlineAI.originalText}
            onClose={() => setInlineAI(null)}
          />
        )}
      </div>
    </div>
  )
}
