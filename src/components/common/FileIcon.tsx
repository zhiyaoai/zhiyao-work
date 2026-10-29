import {
  FileCode2,
  FileJson2,
  FileText,
  Image as ImageIcon,
  Package,
  File,
  Workflow,
} from 'lucide-react'

/**
 * 文件类型图标（纯图标 + 颜色区分）
 *
 * 取代早期的「文字缩写徽章」（TS / JS / PY …），统一使用 lucide 图标，
 * 通过图标形状与语义色区分文件类型，视觉更接近 Trae Code / VS Code。
 *
 * 与 `getFileIcon()`（@/lib/fs）返回的 type 字符串一一对应。
 */

interface IconMeta {
  Icon: React.ComponentType<{ className?: string }>
  color: string
}

const ICON_MAP: Record<string, IconMeta> = {
  ts: { Icon: FileCode2, color: 'text-zy-accent' },
  js: { Icon: FileCode2, color: 'text-zy-warning' },
  json: { Icon: FileJson2, color: 'text-zy-warning' },
  py: { Icon: FileCode2, color: 'text-zy-green' },
  rs: { Icon: FileCode2, color: 'text-zy-danger' },
  md: { Icon: FileText, color: 'text-zy-text-soft' },
  html: { Icon: FileCode2, color: 'text-zy-warning' },
  css: { Icon: FileCode2, color: 'text-zy-cyan' },
  img: { Icon: ImageIcon, color: 'text-zy-accent' },
  pkg: { Icon: Package, color: 'text-zy-danger' },
  dot: { Icon: File, color: 'text-zy-text-dim' },
  file: { Icon: File, color: 'text-zy-text-soft' },
  // 第三阶段-11：.zyflow 工作流文件（青色，与画板 wf 节点 KIND_META 同图标）
  flow: { Icon: Workflow, color: 'text-zy-cyan' },
}

const DEFAULT = ICON_MAP.file

export function FileIcon({
  type,
  className = 'w-3.5 h-3.5',
}: {
  type: string
  className?: string
}) {
  const { Icon, color } = ICON_MAP[type] ?? DEFAULT
  return <Icon className={`${className} ${color} shrink-0`} />
}
