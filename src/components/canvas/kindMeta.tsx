import type { LucideIcon } from 'lucide-react'
import {
  FileText,
  Table,
  Presentation,
  Network,
  BarChart3,
  LayoutTemplate,
  Workflow,
  Code2,
  Globe,
  SquareTerminal,
  FileType,
} from 'lucide-react'
import type { BoardNodeKind } from '@/store/useBoardStore'

export { kindForFile } from '@/store/useBoardStore'

/** 画板节点类型的展示元数据（图标 + 中文名） */
export interface KindMeta {
  icon: LucideIcon
  label: string
}

export const KIND_META: Record<BoardNodeKind, KindMeta> = {
  doc: { icon: FileText, label: '文档' },
  sheet: { icon: Table, label: '表格' },
  ppt: { icon: Presentation, label: 'PPT' },
  mind: { icon: Network, label: '思维导图' },
  chart: { icon: BarChart3, label: '图表' },
  ui: { icon: LayoutTemplate, label: 'UI 界面' },
  wf: { icon: Workflow, label: '工作流节点' },
  code: { icon: Code2, label: '代码' },
  browser: { icon: Globe, label: '浏览器' },
  terminal: { icon: SquareTerminal, label: '终端' },
}

/** 新建文件清单（Win10 桌面右键「新建」心智：真实落盘空白文件，非空壳节点）。
 *  右键菜单与顶部「添加节点」菜单共用；mind/chart/ui/code/browser/terminal 不在此列——
 *  它们由「打开已有文件 / AI 工具 / 侧栏」触发，手动新建无意义（无 path 即空壳占位） */
export interface NewFileItem {
  kind: BoardNodeKind
  label: string
  icon: LucideIcon
  /** code + txtBlank：落盘 .txt 纯文本（而非 py 等代码后缀；kind 为 code，编辑器整理#4） */
  txt?: boolean
}

export const NEW_FILE_ITEMS: NewFileItem[] = [
  { kind: 'doc', label: 'Word 文档', icon: FileText },
  { kind: 'sheet', label: 'Excel 表格', icon: Table },
  { kind: 'ppt', label: 'PPT 演示文稿', icon: Presentation },
  { kind: 'code', label: '文本文档', icon: FileType, txt: true },
]
