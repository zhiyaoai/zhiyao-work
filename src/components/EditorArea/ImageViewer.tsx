import { useMemo, useState, useCallback, useEffect } from 'react'
import { ZoomIn, ZoomOut, RotateCw, Maximize2, Minimize2, Download, AlertTriangle } from 'lucide-react'

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico']

interface Props {
  path: string
  url: string
}

export function isImageFile(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXTS.includes(ext)
}

const imageStates = new Map<string, { scale: number; rotation: number }>()

export function ImageViewer({ path, url }: Props) {
  const [scale, setScale] = useState(() => imageStates.get(path)?.scale ?? 1)
  const [rotation, setRotation] = useState(() => imageStates.get(path)?.rotation ?? 0)
  const [fullscreen, setFullscreen] = useState(false)
  const [error, setError] = useState(false)

  // 按路径持久化缩放/旋转，切回该图片时恢复
  useEffect(() => {
    imageStates.set(path, { scale, rotation })
  }, [path, scale, rotation])

  const handleDownload = useCallback(() => {
    const a = document.createElement('a')
    a.href = url
    a.download = path.split(/[\\/]/).pop() ?? path
    a.click()
  }, [url, path])

  const containerStyle = useMemo<React.CSSProperties>(() => ({
    transform: `scale(${scale}) rotate(${rotation}deg)`,
    transition: 'transform 0.15s ease-out',
  }), [scale, rotation])

  const reset = () => { setScale(1); setRotation(0) }

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-[repeating-conic-gradient(#2a2a2a_0%_25%,#333_0%_50%)_50%/20px_20px]">
      {/* 工具栏 */}
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-zy-border-soft bg-zy-bg-soft shrink-0">
        <button
          onClick={() => setScale((s) => Math.max(0.1, s - 0.2))}
          className="btn-ghost h-7 w-7 p-0"
          title="缩小"
        >
          <ZoomOut className="w-4 h-4" />
        </button>
        <span className="text-xs text-zy-text-dim w-12 text-center tabular-nums">
          {Math.round(scale * 100)}%
        </span>
        <button
          onClick={() => setScale((s) => Math.min(10, s + 0.2))}
          className="btn-ghost h-7 w-7 p-0"
          title="放大"
        >
          <ZoomIn className="w-4 h-4" />
        </button>
        <button
          onClick={() => setRotation((r) => r + 90)}
          className="btn-ghost h-7 w-7 p-0"
          title="旋转"
        >
          <RotateCw className="w-4 h-4" />
        </button>
        <button
          onClick={reset}
          className="btn-ghost h-7 px-2 text-xs"
          title="重置"
        >
          重置
        </button>
        <div className="flex-1" />
        <button
          onClick={handleDownload}
          className="btn-ghost h-7 w-7 p-0"
          title="下载"
        >
          <Download className="w-4 h-4" />
        </button>
        <button
          onClick={() => setFullscreen((f) => !f)}
          className="btn-ghost h-7 w-7 p-0"
          title={fullscreen ? '退出全屏' : '全屏'}
        >
          {fullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
        </button>
      </div>

      {/* 图片展示区 */}
      <div
        className={`flex-1 min-h-0 flex items-center justify-center overflow-auto ${fullscreen ? 'fixed inset-0 z-50 bg-black' : ''}`}
        onClick={() => fullscreen && setFullscreen(false)}
      >
        {error ? (
          <div className="flex flex-col items-center gap-2 text-zy-text-dim">
            <AlertTriangle className="w-8 h-8 text-zy-danger" />
            <p className="text-sm">无法加载图片</p>
            <p className="text-xs">{path}</p>
          </div>
        ) : (
          <img
            src={url}
            alt={path}
            style={containerStyle}
            className="max-w-none max-h-full object-contain select-none"
            onError={() => setError(true)}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={() => setFullscreen((f) => !f)}
          />
        )}
      </div>

      {/* 底部信息 */}
      <div className="flex items-center gap-3 px-3 h-5 bg-zy-bg-soft border-t border-zy-border-soft text-xs text-zy-text-dim shrink-0">
        <span>图片预览</span>
        <span>{path}</span>
        <span className="ml-auto">{Math.round(scale * 100)}%</span>
      </div>
    </div>
  )
}
