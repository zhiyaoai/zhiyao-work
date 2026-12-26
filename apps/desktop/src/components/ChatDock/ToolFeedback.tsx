/**
 * W4-2 拆分：AI 工具反馈卡片组（从 AIPanel.tsx 迁出）
 * - getToolIcon / getToolDisplayName / parseReference / parseToolStatusContent：工具元信息与状态解析
 * - ToolStepsBlock / ToolStepRow：工具步骤内嵌折叠块（对标 TraeWork）
 * - FileChangeSummary：文件变更摘要卡
 * - ToolFeedbackCard / DocumentCreatedCard / ResultData / DiffPreview：工具结果折叠卡片（P1-3 文档生成完成卡）
 */
import { useState, useEffect, useMemo, useRef } from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCheck,
  FileEdit,
  FilePlus,
  FileText,
  FileX,
  FolderOpen,
  FolderTree,
  GitCompare,
  Link as LinkIcon,
  Loader2,
  MapPin,
  Network,
  Presentation,
  ShieldCheck,
  Sparkles,
  Square,
  Table as TableIcon,
  Terminal,
  Wrench,
  X,
} from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useAIStore } from '@/store/useAIStore'
import { computeLineDiff } from '@/lib/diff'
import type { ChatMessage, ToolStep } from '@/types'

/** 工具图标映射 */
export function getToolIcon(toolName: string) {
  switch (toolName) {
    case 'create_file': return FilePlus
    case 'edit_file': return FileEdit
    case 'delete_file': return FileX
    case 'read_file': return FileText
    case 'list_directory': return FolderTree
    case 'run_command': return Terminal
    default: return Wrench
  }
}

/** 工具显示名 */
export function getToolDisplayName(toolName: string): string {
  const map: Record<string, string> = {
    create_file: '创建文件',
    edit_file: '编辑文件',
    delete_file: '删除文件',
    read_file: '读取文件',
    list_directory: '列出目录',
    run_command: '执行命令',
  }
  return map[toolName] ?? toolName
}

export function parseReference(ref: string): { path: string; linePart: string | null } {
  const m = ref.match(/^(.*):(\d+(?:-\d+)?)$/)
  if (m) return { path: m[1], linePart: m[2] }
  return { path: ref, linePart: null }
}

function parseStepPath(step: ToolStep): { path: string; line: number | null } {
  if (!step.arg) return { path: '', line: null }
  const { path, linePart } = parseReference(step.arg)
  if (!linePart) return { path, line: null }
  const first = parseInt(linePart.split('-')[0], 10)
  return { path, line: Number.isNaN(first) ? null : first }
}

/** 从工具状态消息内容中解析工具调用信息 */
export function parseToolStatusContent(content: string): Array<{ tool: string; path?: string; status: 'running' | 'done' | 'error'; message?: string }> {
  const lines = content.split('\n').filter((l) => l.trim())
  return lines.map((line) => {
    // 运行中：⏳ tool_name args
    const runningMatch = line.match(/⏳\s*(\w+)\s*(.*)/)
    if (runningMatch) {
      return { tool: runningMatch[1], path: runningMatch[2]?.trim() || undefined, status: 'running' }
    }
    // 成功：✅ tool_name args — message
    const successMatch = line.match(/✅\s*(\w+)\s*(.*?)\s*—\s*(.*)/)
    if (successMatch) {
      return { tool: successMatch[1], path: successMatch[2]?.trim() || undefined, status: 'done', message: successMatch[3] }
    }
    // 失败：❌ tool_name args — message
    const errorMatch = line.match(/❌\s*(\w+)\s*(.*?)\s*—\s*(.*)/)
    if (errorMatch) {
      return { tool: errorMatch[1], path: errorMatch[2]?.trim() || undefined, status: 'error', message: errorMatch[3] }
    }
    return { tool: 'unknown', status: 'done' as const }
  })
}

/** 运行中实时计时（startedAt 为真值源，组件 remount 不归零）——治"转圈不知道卡没卡"的盲区 */
function RunningTimer({ startedAt }: { startedAt?: number }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [])
  if (!startedAt) return null
  const sec = (now - startedAt) / 1000
  if (sec < 1) return null
  return (
    <span className="text-[10px] text-zy-accent/80 font-mono shrink-0 animate-pulse">
      {sec < 60 ? `${sec.toFixed(0)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`}
    </span>
  )
}

/** 单个工具步骤行（对标 TraeWork）：一行文字 + 可展开详情 */
function ToolStepRow({ step }: { step: ToolStep }) {
  const [showDetail, setShowDetail] = useState(false)
  const [showDiff, setShowDiff] = useState(false)
  const isCmd = step.tool === 'run_command'
  const isFileEdit = step.tool === 'create_file' || step.tool === 'edit_file'
  const hasDetail = !!(step.detail || step.summary)
  const { path, line } = parseStepPath(step)
  const change = useAppStore((s) => path ? s.fileChanges[path] : undefined)
  const diff = useMemo(() => {
    if (!showDiff || !change) return null
    return computeLineDiff(change.oldContent, change.newContent)
  }, [showDiff, change])
  const handleJump = () => {
    if (!path) return
    const st = useAppStore.getState()
    const content = st.fileChanges[path]?.newContent
    void st.openFile(path, content)
    const targetLine = line ?? 1
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('zhiyaow:scroll-to-line', { detail: { path, line: targetLine } }))
    }, 60)
  }
  return (
    <div>
      <div
        className={`flex items-center gap-1.5 py-0.5 text-xs text-zy-text-soft ${hasDetail ? 'cursor-pointer hover:text-zy-text' : ''}`}
        onClick={() => hasDetail && setShowDetail((v) => !v)}
      >
        <span className={`shrink-0 ${step.status === 'running' ? 'text-zy-accent' : step.status === 'error' ? 'text-zy-danger' : step.status === 'interrupted' ? 'text-zy-text-dim' : 'text-zy-green'}`}>
          {step.status === 'running'
            ? <Loader2 className="w-3 h-3 animate-spin" />
            : step.status === 'error' ? <X className="w-3 h-3" />
            : step.status === 'interrupted' ? <Square className="w-2.5 h-2.5" /> : <Check className="w-3 h-3" />}
        </span>
        <span className="shrink-0">{getToolDisplayName(step.tool)}</span>
        {step.arg && (
          <code className={`px-1 py-0.5 rounded text-[11px] font-mono truncate max-w-[50%] ${
            isCmd ? 'text-zy-green bg-zy-bg-soft' : 'text-zy-accent bg-zy-bg-soft'
          }`}>
            {isCmd ? `$ ${step.arg}` : step.arg}
          </code>
        )}
        {step.status === 'running' && <RunningTimer startedAt={step.startedAt} />}
        {step.durationMs !== undefined && step.durationMs >= 1000 && (
          <span className="text-[10px] text-zy-text-dim font-mono shrink-0">{(step.durationMs / 1000).toFixed(1)}s</span>
        )}
        {step.trustBypass && (
          <span className="inline-flex items-center gap-0.5 text-[10px] text-zy-green shrink-0" title="当前审批模式下该命令已自动放行，未弹审批框">
            <ShieldCheck className="w-2.5 h-2.5" />
            自动放行
          </span>
        )}
        {((isFileEdit && path) || hasDetail) && (
          <span className="ml-auto flex items-center gap-1 shrink-0">
            {isFileEdit && path && (
              <button
                onClick={(e) => { e.stopPropagation(); setShowDiff((v) => !v) }}
                className="btn-ghost h-7 px-2 text-xs flex items-center gap-1"
                title="查看本次变更内容"
              >
                <GitCompare className="w-3 h-3" />
                {showDiff ? '收起 diff' : '查看 diff'}
              </button>
            )}
            {isFileEdit && path && (
              <button
                onClick={(e) => { e.stopPropagation(); handleJump() }}
                className="btn-ghost h-7 px-2 text-xs flex items-center gap-1"
                title="在编辑器中打开并跳转到位置"
              >
                <MapPin className="w-3 h-3" />
                跳到位置
              </button>
            )}
            {hasDetail && (
              <span className="text-zy-text-dim">
                {showDetail ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
              </span>
            )}
          </span>
        )}
      </div>
      {showDiff && (
        <div className="mt-1 ml-5 rounded-zy-sm border border-zy-border-soft overflow-hidden">
          {diff ? (
            <>
              <div className="flex items-center gap-2 px-2 py-1 bg-zy-bg-elev border-b border-zy-border-soft text-[10px]">
                <span className="text-zy-green font-medium">+{diff.stats.additions}</span>
                <span className="text-zy-danger font-medium">-{diff.stats.deletions}</span>
              </div>
              <div className="font-mono text-[11px] leading-[1.5] max-h-64 overflow-auto bg-zy-bg">
                {diff.lines.map((l, i) => (
                  <div key={i} className={`flex ${l.type === 'add' ? 'bg-zy-green/10' : l.type === 'del' ? 'bg-zy-danger/10' : ''}`}>
                    <span className={`w-4 shrink-0 text-center select-none ${l.type === 'add' ? 'text-zy-green' : l.type === 'del' ? 'text-zy-danger' : 'text-zy-text-dim'}`}>
                      {l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}
                    </span>
                    <span className={`flex-1 pr-2 whitespace-pre ${l.type === 'add' ? 'text-zy-green' : l.type === 'del' ? 'text-zy-danger' : 'text-zy-text-soft'}`}>
                      {l.text || ' '}
                    </span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="px-2 py-1.5 text-[11px] text-zy-text-dim">暂无可查看的变更记录</div>
          )}
        </div>
      )}
      {showDetail && hasDetail && (
        <div className="pl-5 pb-1 text-[11px] text-zy-text-dim">
          {step.summary && <div className="py-0.5">{step.summary}</div>}
          {step.detail && (
            <pre className="mt-0.5 px-1.5 py-1 bg-zy-bg-soft rounded text-[11px] font-mono whitespace-pre-wrap break-words max-h-48 overflow-y-auto">{step.detail}</pre>
          )}
        </div>
      )}
    </div>
  )
}

/** 工具步骤内嵌折叠块（对标 TraeWork）：简约内联行，每步一行文字 + 可展开详情 */
export function ToolStepsBlock({ steps, runningHint }: {
  steps: ToolStep[]
  runningHint?: { command: string; pid: number }[]
}) {
  const [expanded, setExpanded] = useState(false)
  const userToggled = useRef(false)
  const prevRunningCount = useRef(0)
  useEffect(() => {
    const runningCount = steps.filter((s) => s.status === 'running').length
    if (userToggled.current) return
    if (runningCount > 0 && prevRunningCount.current === 0) setExpanded(true)
    if (runningCount === 0 && prevRunningCount.current > 0) setExpanded(false)
    prevRunningCount.current = runningCount
  }, [steps])
  const runningCount = steps.filter((s) => s.status === 'running').length
  const errorCount = steps.filter((s) => s.status === 'error').length
  const doneCount = steps.filter((s) => s.status === 'done').length
  const allDone = runningCount === 0
  const hasError = errorCount > 0
  const hasRunningHint = runningHint && runningHint.length > 0

  return (
    <div className="mt-1">
      <button
        onClick={() => { userToggled.current = true; setExpanded((v) => !v) }}
        className="w-full flex items-center gap-1.5 py-0.5 text-xs text-zy-text-dim hover:text-zy-text-soft transition-colors"
      >
        {expanded
          ? <ChevronDown className="w-3 h-3 shrink-0 opacity-50" />
          : <ChevronRight className="w-3 h-3 shrink-0 opacity-50" />}
        <span className={`shrink-0 ${!allDone ? 'text-zy-accent' : hasError ? 'text-zy-danger' : 'text-zy-green'}`}>
          {!allDone
            ? <Loader2 className="w-3 h-3 animate-spin" />
            : hasError ? <AlertCircle className="w-3 h-3" /> : <Check className="w-3 h-3" />}
        </span>
        <span className="font-medium text-zy-text-soft">
          {!allDone ? '正在执行' : hasError ? `${doneCount}/${steps.length} 完成，${errorCount} 失败` : '执行完成'}
        </span>
        {!expanded && (
          <span className="flex items-center gap-1.5 flex-wrap min-w-0 text-zy-text-dim">
            {(() => {
              const counts = new Map<string, number>()
              for (const s of steps) {
                const name = getToolDisplayName(s.tool)
                counts.set(name, (counts.get(name) ?? 0) + 1)
              }
              return [...counts.entries()].slice(0, 4).map(([name, n]) => (
                <span key={name}>{name}{n > 1 ? ` ×${n}` : ''}</span>
              ))
            })()}
          </span>
        )}
      </button>
      {expanded && (
        <div className="pl-4 mt-0.5 space-y-0.5">
          {steps.map((s, i) => (
            <ToolStepRow key={s.id ?? i} step={s} />
          ))}
          {hasRunningHint && (
            <div className="mt-1 px-2 py-1.5 rounded-md bg-zy-accent/5 border border-zy-accent/20 text-xs text-zy-text-soft">
              <span className="text-zy-accent font-medium">⏻ 后台运行中：</span>
              {runningHint!.map((h, i) => (
                <button
                  key={i}
                  onClick={() => useAppStore.getState().openAiCommandTerminal(h.pid, h.command)}
                  className="block w-full text-left mt-0.5 font-mono text-zy-green hover:text-zy-cyan break-all transition-colors cursor-pointer"
                  title="点击在终端中查看/交互"
                >
                  {'$ ' + h.command}
                </button>
              ))}
              <div className="text-zy-text-dim mt-1">命令仍在终端运行（点击命令可查看/交互），不阻塞后续对话。需要结果时告诉我。</div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 文件变更摘要卡（对标 TraeWork）：文档图标 + N 个文件已更改 + +/-行数 + 外链 */
export function FileChangeSummary() {
  const fileChanges = useAppStore((s) => s.fileChanges)
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen)
  const changes = Object.values(fileChanges)
  if (changes.length === 0) return null
  let additions = 0, deletions = 0
  for (const c of changes) {
    if (c.type === 'create') {
      additions += c.newContent.split('\n').length
    } else if (c.type === 'delete') {
      deletions += c.oldContent.split('\n').length
    } else {
      const oldLines = c.oldContent.split('\n')
      const newLines = c.newContent.split('\n')
      const oldMap = new Map<string, number>()
      for (const l of oldLines) oldMap.set(l, (oldMap.get(l) ?? 0) + 1)
      for (const l of newLines) {
        const cnt = oldMap.get(l) ?? 0
        if (cnt > 0) oldMap.set(l, cnt - 1)
        else additions++
      }
      for (const cnt of oldMap.values()) deletions += cnt
    }
  }
  return (
    <button
      onClick={() => setRightPanelOpen(true)}
      className="mt-1 flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-zy-bg-soft hover:bg-zy-bg-elev transition-colors text-xs w-full"
    >
      <FileCheck className="w-3.5 h-3.5 text-zy-accent shrink-0" />
      <span className="text-zy-text-soft font-medium">{changes.length} 个文件已更改</span>
      <span className="text-zy-green font-mono">+{additions}</span>
      <span className="text-zy-danger font-mono">-{deletions}</span>
      <LinkIcon className="w-3 h-3 text-zy-text-dim ml-auto" />
    </button>
  )
}

/** 工具反馈卡片（发给 AI 的结果，折叠式展示） */
/** P1-3: 办公文档生成完成卡片——感知闭环的关键一环。
 *  AI 生成 docx/pptx/xlsx/mindmap 后，除了折叠的工具结果行，渲染醒目卡片：
 *  文件名 + 类型徽标 + 「在编辑器打开」+「让 AI 继续修改」。
 *  验收问题：用户不知道文件生成到哪、怎么打开、能不能继续改 */
const DOC_CREATE_TOOLS = ['create_docx', 'create_ppt', 'create_excel', 'create_mindmap']

function DocumentCreatedCard({ tool, path }: { tool: string; path: string }) {
  const openFile = useAppStore((s) => s.openFile)
  const send = useAIStore((s) => s.send)
  const fileName = path.split('/').pop() ?? path
  const meta = (() => {
    if (tool === 'create_docx') return { label: 'Word 文档', icon: FileText, tone: 'text-blue-400 bg-blue-500/10' }
    if (tool === 'create_ppt') return { label: 'PPT 演示文稿', icon: Presentation, tone: 'text-orange-400 bg-orange-500/10' }
    if (tool === 'create_excel') return { label: 'Excel 表格', icon: TableIcon, tone: 'text-green-400 bg-green-500/10' }
    return { label: '思维导图', icon: Network, tone: 'text-purple-400 bg-purple-500/10' }
  })()
  const Icon = meta.icon
  return (
    <div className="mt-1.5 mb-1 rounded-lg border border-zy-border-soft bg-zy-bg-elev p-2.5 flex items-center gap-2.5">
      <span className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${meta.tone}`}>
        <Icon className="w-4 h-4" />
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-xs font-medium text-zy-text truncate">{fileName}</div>
        <div className="text-[11px] text-zy-text-dim">{meta.label}已生成</div>
      </div>
      <button
        onClick={() => void openFile(path)}
        className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-zy-accent/15 text-zy-accent text-xs hover:bg-zy-accent/25 transition-colors"
        title="在编辑器中打开此文件"
      >
        <FolderOpen className="w-3.5 h-3.5" />
        打开
      </button>
      <button
        onClick={() => void send(`请继续修改 ${fileName}：`)}
        className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-zy-border-soft text-zy-text-soft text-xs hover:text-zy-text hover:bg-zy-bg-soft transition-colors"
        title="让 AI 在此文件上继续修改"
      >
        <Sparkles className="w-3.5 h-3.5" />
        继续修改
      </button>
    </div>
  )
}

export function ToolFeedbackCard({ message }: { message: ChatMessage }) {
  // 解析工具结果，保留 result_data 和 diff 内容
  const results = useMemo(() => {
    // 匹配每个 <tool_result tool="xxx">...</tool_result> 块
    const blockRegex = /<tool_result[^>]*>([\s\S]*?)<\/tool_result>/g
    const blocks: Array<{
      success: boolean
      tool: string
      arg: string
      message: string
      data: string
      diff: string
    }> = []

    let blockMatch: RegExpExecArray | null
    while ((blockMatch = blockRegex.exec(message.content)) !== null) {
      const blockContent = blockMatch[1]
      // 提取 result_data
      const dataMatch = blockContent.match(/<result_data>([\s\S]*?)<\/result_data>/)
      const data = dataMatch ? dataMatch[1].trim() : ''

      // P3-1: 提取 diff
      const diffMatch = blockContent.match(/<diff>([\s\S]*?)<\/diff>/)
      const diff = diffMatch ? diffMatch[1].trim() : ''

      // 移除 result_data 和 diff 后的内容
      const cleanBlock = blockContent
        .replace(/<result_data>[\s\S]*?<\/result_data>/g, '')
        .replace(/<diff>[\s\S]*?<\/diff>/g, '')
        .trim()

      // 解析 ✅/❌ tool arg — message
      const resultMatch = cleanBlock.match(/^([✅❌])\s*(\w+)\s*(.*?)\s*—\s*(.*)$/)
      if (resultMatch) {
        blocks.push({
          success: resultMatch[1] === '✅',
          tool: resultMatch[2],
          arg: resultMatch[3]?.trim() || '',
          message: resultMatch[4]?.trim() || '',
          data,
          diff,
        })
      }
    }

    // 如果没有匹配到 block，尝试旧格式
    if (blocks.length === 0) {
      const cleanContent = message.content
        .replace(/<tool_results?>|<\/tool_results?>/g, '')
        .replace(/<result_data>|<\/result_data>/g, '')
        .replace(/<diff>|<\/diff>/g, '')
        .replace(/<tool_result[^>]*>|<\/tool_result>/g, '')
        .trim()
      const matches = [...cleanContent.matchAll(/[✅❌]\s*(\w+)\s*(.*?)\s*—\s*([^\n]*)/g)]
      return matches.map((m) => ({
        success: m[0].startsWith('✅'),
        tool: m[1],
        arg: m[2]?.trim() || '',
        message: m[3]?.trim() || '',
        data: '',
        diff: '',
      }))
    }

    return blocks
  }, [message.content])

  const hasError = results.some((r) => !r.success)
  const [expanded, setExpanded] = useState(hasError)
  const allSuccess = results.length > 0 && !hasError

  // 无工具结果标签时，显示为系统提示（如"自动引导 AI 继续操作"的提示消息）
  if (results.length === 0) {
    return (
      <div className="pl-8">
        <div className="px-3 py-2 rounded-md bg-zy-bg-elev/50 text-xs text-zy-text-dim italic">
          {message.content}
        </div>
      </div>
    )
  }

  const firstResult = results[0]
  const FirstIcon = firstResult ? getToolIcon(firstResult.tool) : null
  // P1-3：提取办公文档生成成功项，渲染醒目的生成完成卡片（含打开/继续修改）
  const docCreated = results.filter((r) => r.success && DOC_CREATE_TOOLS.includes(r.tool) && r.arg)

  return (
    <div className="pl-8">
      {docCreated.map((r, i) => (
        <DocumentCreatedCard key={`doc-${i}`} tool={r.tool} path={r.arg} />
      ))}
      <button
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-zy-bg-elev hover:bg-zy-bg-elev/80 text-xs text-zy-text-soft transition-colors"
      >
        {expanded ? <ChevronDown className="w-3 h-3 shrink-0 opacity-60" /> : <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />}
        <div className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 ${
          hasError ? 'bg-zy-danger/15 text-zy-danger' : 'bg-zy-green/15 text-zy-green'
        }`}>
          {hasError ? <AlertCircle className="w-3 h-3" /> : <Check className="w-3 h-3" />}
        </div>
        <span className="font-medium text-zy-text">工具结果</span>
        {firstResult && FirstIcon && (
          <>
            <FirstIcon className="w-3 h-3 text-zy-text-dim shrink-0" />
            <span className="text-zy-text-soft truncate">{getToolDisplayName(firstResult.tool)}</span>
            {firstResult.arg && <code className="text-zy-cyan text-xs bg-zy-bg-soft px-1 py-0.5 rounded-md truncate">{firstResult.arg}</code>}
            {results.length > 1 && <span className="text-zy-text-dim shrink-0">+{results.length - 1}…</span>}
          </>
        )}
      </button>
      {expanded && (
        <div className="mt-1 pl-2 border-l border-zy-bg-elev ml-3 space-y-2">
          {results.map((r, i) => {
            const Icon = getToolIcon(r.tool)
            return (
              <div key={i} className="py-1 text-xs">
                <div className="flex items-start gap-2">
                  <span className={`w-4 h-4 rounded-md flex items-center justify-center shrink-0 mt-0.5 ${
                    r.success ? 'bg-zy-green/15 text-zy-green' : 'bg-zy-danger/15 text-zy-danger'
                  }`}>
                    {r.success ? <Check className="w-2.5 h-2.5" /> : <X className="w-2.5 h-2.5" />}
                  </span>
                  <Icon className="w-3 h-3 mt-1 text-zy-text-dim shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-zy-text-soft font-medium">{getToolDisplayName(r.tool)}</span>
                      {r.arg && <code className="text-zy-cyan text-xs bg-zy-bg-soft px-1 py-0.5 rounded-md">{r.arg}</code>}
                    </div>
                    <div className="text-xs text-zy-text-dim mt-0.5">{r.message}</div>
                  </div>
                </div>
                {/* 命令输出/文件内容 */}
                {r.data && <ResultData data={r.data} tool={r.tool} />}
                {/* P3-1: Diff 预览 */}
                {r.diff && <DiffPreview diff={r.diff} />}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** 命令输出/文件内容展示（可折叠） */
function ResultData({ data, tool }: { data: string; tool: string }) {
  const isCommand = tool === 'run_command'
  const [showData, setShowData] = useState(false)
  const preview = data.slice(0, 300)
  const truncated = data.length > 300

  return (
    <div className="mt-1 ml-6">
      <button
        onClick={() => setShowData((v) => !v)}
        className="flex items-center gap-1 text-xs text-zy-text-dim hover:text-zy-text-soft"
      >
        {showData ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
        {isCommand ? '命令输出' : '详细内容'}
        <span className="text-zy-text-dim">({isCommand ? `${data.length} 字符` : `${data.split('\n').length} 行`})</span>
      </button>
      {showData && (
        <pre className={`mt-1 px-2 py-1.5 bg-zy-bg-soft rounded-md text-xs font-mono whitespace-pre-wrap break-all max-h-64 overflow-auto selectable ${
          isCommand ? 'text-zy-green/80' : 'text-zy-text-soft'
        }`}>
          {data}
        </pre>
      )}
      {!showData && truncated && (
        <pre className="mt-1 px-2 py-1.5 bg-zy-bg-soft/50 rounded-md text-xs font-mono whitespace-pre-wrap break-all text-zy-text-dim max-h-16 overflow-hidden">
          {preview}...
        </pre>
      )}
    </div>
  )
}

/** P3-1: Diff 预览组件（带语法高亮） */
function DiffPreview({ diff }: { diff: string }) {
  const [showDiff, setShowDiff] = useState(false)
  const lines = diff.split('\n')
  const additions = lines.filter((l) => l.startsWith('+ ')).length
  const deletions = lines.filter((l) => l.startsWith('- ')).length

  return (
    <div className="mt-1 ml-6">
      <button
        onClick={() => setShowDiff((v) => !v)}
        className="flex items-center gap-1 text-xs text-zy-text-dim hover:text-zy-text-soft"
      >
        {showDiff ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
        变更预览
        <span className="text-zy-green">+{additions}</span>
        <span className="text-zy-danger">-{deletions}</span>
      </button>
      {showDiff && (
        <pre className="mt-1 px-2 py-1.5 bg-zy-bg-soft rounded-md text-xs font-mono whitespace-pre-wrap break-all max-h-64 overflow-auto selectable">
          {lines.map((line, i) => {
            if (line.startsWith('---') || line.startsWith('+++')) {
              return <div key={i} className="text-zy-cyan">{line}</div>
            }
            if (line.startsWith('+ ')) {
              return <div key={i} className="text-zy-green bg-zy-green/5">{line}</div>
            }
            if (line.startsWith('- ')) {
              return <div key={i} className="text-zy-danger bg-zy-danger/5">{line}</div>
            }
            return <div key={i} className="text-zy-text-dim">{line}</div>
          })}
        </pre>
      )}
    </div>
  )
}
