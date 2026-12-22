import { useEffect, useRef, useState, useCallback } from 'react'
import { Markmap } from 'markmap-view'
import type { IPureNode } from 'markmap-common'
import { Network, AlertTriangle, Loader2, Maximize2, ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { parseXmindBase64, toMarkmapNode, countTree, type MindNode } from '@/lib/xmind'

interface MindmapViewerProps {
  path: string
  base64: string
}

/** 克隆渲染树并设置折叠状态：all=全展开；collapse=仅保留根与一级展开 */
function cloneWithFold(node: IPureNode, depth: number, mode: 'all' | 'collapse'): IPureNode {
  const next: IPureNode = { ...node, children: [] }
  if (node.children?.length) {
    const fold = mode === 'all' ? 0 : depth >= 1 ? 1 : 0
    next.payload = { ...next.payload, fold }
    next.children = node.children.map((c) => cloneWithFold(c, depth + 1, mode))
  }
  return next
}

/** xmind 思维导图视图（markmap 渲染，只读；滚轮缩放/拖拽平移/点击节点折叠） */
export function MindmapViewer({ path, base64 }: MindmapViewerProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const mmRef = useRef<Markmap | null>(null)
  const [tree, setTree] = useState<MindNode | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    setTree(null)
    if (!base64) {
      setLoading(false)
      setError('文件内容未加载')
      return
    }
    parseXmindBase64(base64)
      .then(({ root }) => {
        if (!cancelled) setTree(root)
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [base64])

  useEffect(() => {
    if (!tree || !svgRef.current) return
    const mm = Markmap.create(svgRef.current, {
      autoFit: false,
      initialExpandLevel: 2,
      maxWidth: 260,
      spacingHorizontal: 90,
      spacingVertical: 10,
      paddingX: 24,
      duration: 300,
    }, toMarkmapNode(tree))
    mmRef.current = mm
    const t = setTimeout(() => void mm.fit(), 80)
    return () => {
      clearTimeout(t)
      mm.destroy()
      mmRef.current = null
    }
  }, [tree])

  const stats = tree ? countTree(tree) : null

  const handleFit = useCallback(() => {
    void mmRef.current?.fit()
  }, [])

  const handleExpandAll = useCallback(() => {
    if (!mmRef.current || !tree) return
    void mmRef.current.setData(cloneWithFold(toMarkmapNode(tree), 0, 'all'))
    setTimeout(() => void mmRef.current?.fit(), 60)
  }, [tree])

  const handleCollapse = useCallback(() => {
    if (!mmRef.current || !tree) return
    void mmRef.current.setData(cloneWithFold(toMarkmapNode(tree), 0, 'collapse'))
    setTimeout(() => void mmRef.current?.fit(), 60)
  }, [tree])

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2">
        <Loader2 className="w-5 h-5 text-zy-accent animate-spin" />
        <p className="text-xs text-zy-text-dim">正在解析思维导图…</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 text-center px-8">
        <AlertTriangle className="w-8 h-8 text-zy-danger" />
        <p className="text-sm text-zy-text-soft font-medium">无法打开思维导图</p>
        <p className="text-xs text-zy-text-dim max-w-md break-all">{error}</p>
        <p className="text-xs text-zy-text-dim break-all">{path}</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-zy-bg-soft text-zy-text-soft">
      {/* 工具栏 */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-zy-border-soft shrink-0">
        <Network className="w-4 h-4 text-zy-accent" />
        <span className="text-xs text-zy-text-soft">
          {stats ? `${stats.count} 节点 · ${stats.depth} 层` : ''}
        </span>
        <span className="text-xs text-zy-text-dim hidden md:inline">滚轮缩放 · 拖拽平移 · 点击节点折叠</span>
        <div className="flex-1" />
        <button onClick={handleCollapse} className="btn-ghost h-6 px-2 text-xs flex items-center gap-1" title="收起到一级分支">
          <ChevronsUpDown className="w-3.5 h-3.5" />
          收起
        </button>
        <button onClick={handleExpandAll} className="btn-ghost h-6 px-2 text-xs flex items-center gap-1" title="展开全部节点">
          <ChevronsDownUp className="w-3.5 h-3.5" />
          展开
        </button>
        <button onClick={handleFit} className="btn-ghost h-6 px-2 text-xs flex items-center gap-1" title="适应画布">
          <Maximize2 className="w-3.5 h-3.5" />
          适应
        </button>
      </div>

      {/* 导图画布 */}
      <div className="flex-1 min-h-0 overflow-hidden">
        <style>{'.mindmap-svg text { fill: currentColor; }'}</style>
        <svg ref={svgRef} className="mindmap-svg w-full h-full block" />
      </div>
    </div>
  )
}
