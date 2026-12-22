import { useEffect, useState } from 'react'
import { Image as ImageIcon, Workflow, Braces, Code2, Eye } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { NodeEditorEmbed } from '../NodeEditor'
import { Tooltip } from '@/components/Tooltip'

/**
 * 轻量资产渲染器（PRD §5.2 / C2）
 * - ChartView：png/jpg/svg 等 → data URL <img>（图片即图表制品）
 * - UiView：html → 默认 sandbox iframe 渲染态，一键切源码态直接编辑（节点即真实文件）
 * - FlowView：json 工作流 → 横向节点链（状态点 + 名称 + 箭头，demo 形态）
 * - CodeNodeView：代码 → NodeEditorEmbed 直接编辑（mini 高亮预览态已砍，编辑器整理#1）
 */

/* ───────────────────────── 图表（图片） ───────────────────────── */

export function ChartView({ path }: { path: string }) {
  const project = useAppStore((s) => s.project)
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!project) return
    let alive = true
    setUrl(null)
    setFailed(false)
    ;(async () => {
      const { base64, mime } = await project.readFileBase64(path)
      if (alive) setUrl(`data:${mime || 'image/png'};base64,${base64}`)
    })().catch(() => {
      if (alive) setFailed(true)
    })
    return () => {
      alive = false
    }
  }, [path, project])

  if (failed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 text-zy-text-dim">
        <ImageIcon className="h-4 w-4" />
        <span className="text-[11px]">图片读取失败</span>
      </div>
    )
  }
  if (!url) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-zy-text-dim">
        <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
        正在读取图表…
      </div>
    )
  }
  return (
    <div className="nowheel flex h-full items-center justify-center overflow-hidden" aria-label="图表">
      <img src={url} alt={path} className="max-h-full max-w-full rounded object-contain" draggable={false} />
    </div>
  )
}

/* ───────────────────────── UI 界面（渲染态） ───────────────────────── */

/** 渲染/源码切换按钮（两态共用，悬浮右上角） */
function UiModeToggle({ mode, onToggle }: { mode: 'preview' | 'code'; onToggle: () => void }) {
  return (
    <Tooltip label={mode === 'preview' ? '切换到源码编辑' : '切换到界面预览'}>
      <button
        onClick={onToggle}
        className="nodrag absolute right-1 top-1 z-10 flex h-5 items-center gap-1 rounded border border-zy-border bg-zy-bg-elev/90 px-1.5 text-[10px] text-zy-text-dim backdrop-blur transition-colors hover:text-zy-text"
      >
        {mode === 'preview' ? <Code2 className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
        {mode === 'preview' ? '源码' : '预览'}
      </button>
    </Tooltip>
  )
}

/** UI 节点：html 默认渲染态（sandbox 无脚本防注入），一键切源码态直接编辑+自动保存 */
export function UiView({ path, suspended }: { path: string; suspended?: boolean }) {
  const project = useAppStore((s) => s.project)
  const fileContents = useAppStore((s) => s.fileContents)
  const [mode, setMode] = useState<'preview' | 'code'>('preview')
  const [html, setHtml] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  // 预览源：缓存优先（切回预览即时反映编辑/AI 修改），无缓存读盘
  useEffect(() => {
    if (mode !== 'preview') return
    const cached = fileContents[path]
    if (cached !== undefined) {
      setHtml(cached)
      setFailed(false)
      return
    }
    if (!project) return
    let alive = true
    setHtml(null)
    setFailed(false)
    project
      .readFile(path)
      .then((raw) => {
        if (alive) setHtml(raw)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [path, project, mode, fileContents])

  // 源码态：NodeEditorEmbed（CodeEditor 可直接编辑，1.5s 自动保存落盘；
  // suspended 时卸载引擎，防与全屏 BoardNodeEditor 双实例互踩）
  if (mode === 'code') {
    return (
      <div className="relative h-full">
        <UiModeToggle mode={mode} onToggle={() => setMode('preview')} />
        <NodeEditorEmbed path={path} suspended={suspended} />
      </div>
    )
  }

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center text-[11px] text-zy-text-dim">界面源码读取失败</div>
    )
  }
  if (html === null) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-zy-text-dim">
        <span className="h-1 w-1 animate-pulse rounded-full bg-zy-accent" />
        正在渲染界面…
      </div>
    )
  }
  return (
    <div className="relative h-full">
      <UiModeToggle mode={mode} onToggle={() => setMode('code')} />
      <iframe
        title={path}
        srcDoc={html}
        sandbox=""
        className="nowheel nodrag h-full w-full rounded-md border border-zy-border-soft bg-white"
        aria-label="UI 界面渲染"
      />
    </div>
  )
}

/* ───────────────────────── 工作流（节点链） ───────────────────────── */

interface FlowStep {
  title: string
  status: 'done' | 'doing' | 'pending'
}

/** 归一化节点状态 → 三态 */
function normStatus(v: unknown): FlowStep['status'] {
  const s = String(v ?? '').toLowerCase()
  if (['done', 'completed', 'success', 'finished'].includes(s)) return 'done'
  if (['doing', 'running', 'active', 'streaming', 'in_progress'].includes(s)) return 'doing'
  return 'pending'
}

/** 从 json 提取节点链（兼容 WorkflowCanvas 的 {nodes,edges} 与纯数组） */
function extractFlowSteps(parsed: unknown): FlowStep[] | null {
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { nodes?: unknown }).nodes)
      ? (parsed as { nodes: unknown[] }).nodes
      : null
  if (!arr) return null
  const steps: FlowStep[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const title = (o.title ?? o.name ?? o.label ?? o.id) as string | undefined
    if (!title) continue
    steps.push({ title: String(title), status: normStatus(o.status) })
  }
  return steps.length > 0 ? steps : null
}

const FLOW_MAX_STEPS = 6

export function FlowView({ path }: { path: string }) {
  const project = useAppStore((s) => s.project)
  const [steps, setSteps] = useState<FlowStep[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!project) return
    let alive = true
    setSteps(null)
    setFailed(false)
    project
      .readFile(path)
      .then((raw) => {
        if (!alive) return
        try {
          const parsed = JSON.parse(raw) as unknown
          setSteps(extractFlowSteps(parsed))
        } catch {
          setSteps(null)
        }
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [path, project])

  if (failed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 text-zy-text-dim">
        <Workflow className="h-4 w-4" />
        <span className="text-[11px]">工作流读取失败</span>
      </div>
    )
  }
  if (steps === null) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-zy-text-dim">
        <Braces className="h-3.5 w-3.5" />
        等待 AI 编排（json 节点链）
      </div>
    )
  }

  const shown = steps.slice(0, FLOW_MAX_STEPS)
  const hidden = steps.length - shown.length

  return (
    <div className="flex h-full flex-col justify-center gap-1.5 overflow-hidden text-left" aria-label="工作流节点链">
      {shown.map((s, i) => (
        <div key={i} className="flex items-center gap-1.5">
          {/* 状态点：done 绿 / doing brand 呼吸 / pending 灰 */}
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              s.status === 'done'
                ? 'bg-zy-green'
                : s.status === 'doing'
                  ? 'animate-pulse bg-zy-accent'
                  : 'bg-zy-border'
            }`}
          />
          <span className="truncate text-[11px] text-zy-text-soft">{s.title}</span>
          {i < shown.length - 1 && <span className="shrink-0 text-[10px] text-zy-text-dim">→</span>}
        </div>
      ))}
      <div className="truncate pt-0.5 text-[10px] text-zy-text-dim">
        {steps.length} 个节点 · 由 AI 编排{hidden > 0 ? ` · 已显示前 ${FLOW_MAX_STEPS} 个` : ''}
      </div>
    </div>
  )
}

/* ───────────────────────── 代码节点（编辑器） ───────────────────────── */

/**
 * 代码节点视图：永远直接可编辑（CodeMirror，节点即编辑器）。
 *
 * 原轻量预览态（CodeView 自写 tokenizer + 16 行截断）已砍（编辑器整理#1）：
 * 高亮与 CodeMirror 不一致、只读截断无实用价值；省 measure 开销由节点
 * 收起 icon 态（卸载编辑器）承担。全屏纵深走 BoardNodeEditor。
 *
 * 防崩体系（CodeEditor 内建，画布环境必备）：
 * - 不可见（全屏纵深/隐藏）推迟 value 同步，可见后再增量更新
 * - dispatch 崩溃立即 destroy 坏 view（断 DOMObserver）+ crashTick 重建自愈
 * - 行内 diff 基线行尾归一化（CRLF/LF 错配曾是满屏绿行 + 树损坏诱因之一）
 */
export function CodeNodeView({ path, suspended }: { path: string; suspended?: boolean }) {
  return <NodeEditorEmbed path={path} suspended={suspended} />
}
