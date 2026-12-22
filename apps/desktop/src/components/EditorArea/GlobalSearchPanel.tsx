/**
 * 全局搜索面板（gap-roadmap P1 · Ctrl+Shift+F）
 *
 * 用户侧自己的全局搜索（此前只有 AI 的 search_codebase，用户找代码要"问 AI"）：
 * - 单输入框双模式：纯文本 = 内容搜索；">" 前缀 = 文件名搜索
 * - 内容搜索走 searchService（与 AI search_codebase 同一内核：索内 BM25 + 索外扫描）
 * - 结果按文件分组折叠；点击行级结果跳转 openFile(path, line)（pendingRevealLine 机制）
 * - 正则 / 大小写开关；结果超 500 截断防大仓库卡 UI
 * - 防抖 300ms 输入即搜
 *
 * 挂载：SideViews 抽屉容器（380px）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Search, File, ChevronDown, ChevronRight, Regex, CaseSensitive, X, Loader2 } from 'lucide-react'
import { contentSearch, fileNameSearch, type ContentSearchResult } from '@/lib/searchService'
import { useAppStore } from '@/store/useAppStore'
import { useBoardStore, kindForFile } from '@/store/useBoardStore'
import { Tooltip } from '@/components/Tooltip'

const SEARCH_DEBOUNCE_MS = 300
const MAX_RENDER_HITS = 500

interface HitGroup {
  path: string
  hits: { line: number; text: string }[]
}

export function GlobalSearchPanel() {
  const [input, setInput] = useState('')
  const [regex, setRegex] = useState(false)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [loading, setLoading] = useState(false)
  const [contentResult, setContentResult] = useState<ContentSearchResult | null>(null)
  const [fileResults, setFileResults] = useState<string[]>([])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const openFile = useAppStore((s) => s.openFile)
  // 多项目隔离：项目切换时清空搜索结果（旧结果指向另一项目的文件，点击会错乱）
  const projectRoot = useAppStore((s) => s.project?.rootPath ?? '')
  useEffect(() => {
    setContentResult(null)
    setFileResults([])
  }, [projectRoot])
  const timerRef = useRef<number | null>(null)
  const searchIdRef = useRef(0)

  // 模式分流：">xxx" = 文件名搜索；其余 = 内容搜索
  const isFileMode = input.startsWith('>')
  const query = isFileMode ? input.slice(1).trim() : input.trim()

  const runSearch = useCallback(
    async (q: string, mode: 'content' | 'file', re: boolean, cs: boolean) => {
      if (!q) {
        setContentResult(null)
        setFileResults([])
        return
      }
      const searchId = ++searchIdRef.current
      setLoading(true)
      try {
        if (mode === 'file') {
          const files = fileNameSearch(q)
          if (searchIdRef.current === searchId) setFileResults(files)
          if (searchIdRef.current === searchId) setContentResult(null)
        } else {
          const result = await contentSearch(q, { regex: re, caseSensitive: cs })
          if (searchIdRef.current === searchId) {
            setContentResult(result)
            setFileResults([])
            setCollapsed(new Set())
          }
        }
      } finally {
        if (searchIdRef.current === searchId) setLoading(false)
      }
    },
    [],
  )

  // 防抖搜索
  useEffect(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current)
    if (!query) {
      setContentResult(null)
      setFileResults([])
      setLoading(false)
      return
    }
    timerRef.current = window.setTimeout(() => {
      void runSearch(query, isFileMode ? 'file' : 'content', regex, caseSensitive)
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current)
    }
  }, [query, isFileMode, regex, caseSensitive, runSearch])

  // 内容结果按文件分组
  const groups: HitGroup[] = useMemo(() => {
    if (!contentResult?.hits.length) return []
    const map = new Map<string, HitGroup>()
    let count = 0
    for (const h of contentResult.hits) {
      if (count >= MAX_RENDER_HITS) break
      let g = map.get(h.path)
      if (!g) {
        g = { path: h.path, hits: [] }
        map.set(h.path, g)
      }
      g.hits.push({ line: h.line, text: h.text })
      count++
    }
    return [...map.values()].sort((a, b) => b.hits.length - a.hits.length)
  }, [contentResult])

  const toggleGroup = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const gotoHit = (path: string, line?: number) => {
    // 画板模式（搜索面板挂 BoardSidebar）：在画板打开该文件节点并视口飞到节点位置——
    // openFileToNode：已开聚焦 / 已关重开 / 新建网格入位，与文件树点击同行为；
    // revealNode：fitView 视口定位（用户反馈：不挪视口看不到节点在哪，以为没打开）
    const board = useBoardStore.getState()
    const name = path.split(/[/\\]/).pop() ?? path
    const nodeId = board.openFileToNode(path, kindForFile(name), name)
    if (nodeId) board.revealNode(nodeId)
    // 行锚定走 openFile(path, undefined, line) 的 pendingRevealLine 机制——
    // 节点内嵌 CodeEditor（NodeEditorEmbed）挂载后消费并滚动定位到该行
    if (line !== undefined) void openFile(path, undefined, line)
  }

  // 高亮命中片段（非正则模式：query 子串；正则模式不高亮避免复杂度）
  const highlight = (text: string, q: string) => {
    if (regex) return text
    const idx = text.toLowerCase().indexOf(q.toLowerCase())
    if (idx < 0) return text
    return (
      <>
        {text.slice(0, idx)}
        <mark className="rounded-sm bg-zy-accent/25 px-0.5 text-zy-text">{text.slice(idx, idx + q.length)}</mark>
        {text.slice(idx + q.length)}
      </>
    )
  }

  const totalHits = contentResult?.hits.length ?? 0

  return (
    <div className="flex h-full flex-col">
      {/* 搜索框 + 模式开关 */}
      <div className="flex items-center gap-1.5 border-b border-zy-border-soft px-3 pb-2.5 pt-3">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zy-text-dim" />
          <input
            autoFocus
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={isFileMode ? '按文件名搜索（> 前缀）…' : '搜索项目内容；> 切换文件名搜索'}
            className="h-8 w-full rounded-lg border border-zy-border bg-zy-bg pl-8 pr-7 text-xs text-zy-text placeholder:text-zy-text-dim focus:border-zy-accent focus:outline-none"
          />
          {input && (
            <button
              onClick={() => setInput('')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-zy-text-dim hover:text-zy-text"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <Tooltip label={regex ? '正则模式：开' : '正则模式：关'} side="bottom">
          <button
            onClick={() => setRegex((v) => !v)}
            disabled={isFileMode}
            className={`flex h-7 w-7 items-center justify-center rounded-md border text-zy-text-soft transition-colors disabled:opacity-40 ${
              regex ? 'border-zy-accent bg-zy-accent/15 text-zy-text' : 'border-zy-border hover:border-zy-text-dim'
            }`}
          >
            <Regex className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip label={caseSensitive ? '区分大小写：开' : '区分大小写：关'} side="bottom">
          <button
            onClick={() => setCaseSensitive((v) => !v)}
            disabled={isFileMode}
            className={`flex h-7 w-7 items-center justify-center rounded-md border font-mono text-[11px] font-semibold text-zy-text-soft transition-colors disabled:opacity-40 ${
              caseSensitive ? 'border-zy-accent bg-zy-accent/15 text-zy-text' : 'border-zy-border hover:border-zy-text-dim'
            }`}
          >
            Aa
          </button>
        </Tooltip>
      </div>

      {/* 统计行 */}
      <div className="flex items-center gap-2 px-3 py-1.5 text-[11px] text-zy-text-dim">
        {loading && <Loader2 className="h-3 w-3 animate-spin" />}
        {!loading && query && !isFileMode && contentResult && (
          <span>
            {totalHits} 处匹配 · {groups.length} 个文件
            {totalHits >= MAX_RENDER_HITS && '（已截断）'}
            <span className="ml-1.5">
              （索引 {contentResult.stats.indexedFiles} 文件 / 项目 {contentResult.stats.projectFiles} 文件）
            </span>
          </span>
        )}
        {!loading && query && isFileMode && <span>{fileResults.length} 个文件匹配</span>}
        {!query && <span>输入即搜；&gt; 前缀按文件名搜索</span>}
      </div>

      {/* 结果区 */}
      <div className="flex-1 overflow-y-auto px-1.5 pb-3">
        {/* 文件名模式结果 */}
        {isFileMode &&
          fileResults.map((p) => (
            <button
              key={p}
              onClick={() => gotoHit(p)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-zy-elev-hover/10"
            >
              <File className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
              <span className="truncate text-xs text-zy-text">{p.split(/[/\\]/).pop()}</span>
              <span className="ml-auto shrink-0 truncate text-[10.5px] text-zy-text-dim" title={p}>
                {p}
              </span>
            </button>
          ))}

        {/* 内容模式结果：按文件分组 */}
        {!isFileMode &&
          groups.map((g) => {
            const isCollapsed = collapsed.has(g.path)
            return (
              <div key={g.path} className="mb-1">
                <button
                  onClick={() => toggleGroup(g.path)}
                  className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-zy-elev-hover/10"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
                  )}
                  <File className="h-3.5 w-3.5 shrink-0 text-zy-text-dim" />
                  <span className="shrink-0 text-xs font-medium text-zy-text">{g.path.split(/[/\\]/).pop()}</span>
                  <span className="truncate text-[10.5px] text-zy-text-dim" title={g.path}>
                    {g.path}
                  </span>
                  <span className="ml-auto shrink-0 rounded-full bg-zy-elev-hover/15 px-1.5 text-[10px] text-zy-text-soft">
                    {g.hits.length}
                  </span>
                </button>
                {!isCollapsed && (
                  <div className="ml-[26px] border-l border-zy-border-soft pl-2">
                    {g.hits.map((h) => (
                      <button
                        key={`${h.line}`}
                        onClick={() => gotoHit(g.path, h.line)}
                        className="block w-full truncate rounded px-1.5 py-1 text-left font-mono text-[11px] text-zy-text-soft transition-colors hover:bg-zy-elev-hover/10 hover:text-zy-text"
                        title={h.text}
                      >
                        <span className="mr-2 inline-block w-8 shrink-0 text-right text-zy-text-dim">{h.line}</span>
                        {highlight(h.text, query)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          })}

        {/* 空态 */}
        {!loading && query && !isFileMode && contentResult && totalHits === 0 && (
          <div className="px-3 py-8 text-center text-xs text-zy-text-dim">未找到匹配 "{query}" 的内容</div>
        )}
        {!loading && query && isFileMode && fileResults.length === 0 && (
          <div className="px-3 py-8 text-center text-xs text-zy-text-dim">未找到匹配 "{query}" 的文件</div>
        )}
      </div>
    </div>
  )
}
