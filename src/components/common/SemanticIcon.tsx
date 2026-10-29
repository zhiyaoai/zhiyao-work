import {
  BarChart3,
  BookOpen,
  Bot,
  Brain,
  ClipboardList,
  Code2,
  Cpu,
  Eye,
  FileEdit,
  FileText,
  FlaskConical,
  Flame,
  GitCommitHorizontal,
  GitFork,
  GraduationCap,
  Languages,
  LayoutTemplate,
  Lightbulb,
  NotebookPen,
  Palette,
  Recycle,
  Rocket,
  Sparkles,
  Table,
  Target,
  Zap,
} from 'lucide-react'

/**
 * 语义图标（智能体 / 模板 / 斜杠命令等数据驱动场景）
 *
 * 统一使用 lucide-react 线性图标（与 FileIcon 同一风格规范），
 * 取代早期的 emoji 图标，视觉更接近 Trae Code / VS Code。
 *
 * key 设计：
 *  - 新标准：lucide 图标名（kebab-case，如 'bot'、'rocket'）
 *  - 存量兜底：旧数据（DB/localStorage）保存的 emoji 直接映射到对应 lucide 图标，
 *    避免存量记录显示破图；未识别的 key 回落到 fallback
 */

type LucideLike = React.ComponentType<{ className?: string }>

const ICON_MAP: Record<string, LucideLike> = {
  // ===== lucide 图标名（新标准） =====
  'bar-chart': BarChart3,
  'book-open': BookOpen,
  bot: Bot,
  brain: Brain,
  'clipboard-list': ClipboardList,
  code: Code2,
  cpu: Cpu,
  eye: Eye,
  'flask-conical': FlaskConical,
  flame: Flame,
  'git-commit': GitCommitHorizontal,
  'git-fork': GitFork,
  graduation: GraduationCap,
  'graduation-cap': GraduationCap,
  'layout-template': LayoutTemplate,
  'file-text': FileText,
  'file-edit': FileEdit,
  languages: Languages,
  lightbulb: Lightbulb,
  'notebook-pen': NotebookPen,
  palette: Palette,
  recycle: Recycle,
  rocket: Rocket,
  sparkles: Sparkles,
  table: Table,
  target: Target,
  zap: Zap,
  // ===== 存量 emoji 兼容（数据库/旧记录兜底，勿删） =====
  '📊': BarChart3,
  '📖': BookOpen,
  '🤖': Bot,
  '🧠': Brain,
  '📋': ClipboardList,
  '👨‍💻': Code2,
  '👩‍💻': Code2,
  '🦾': Cpu,
  '👁': Eye,
  '🧪': FlaskConical,
  '🔥': Flame,
  '🔖': GitCommitHorizontal,
  '🌐': Languages,
  '💡': Lightbulb,
  '📝': NotebookPen,
  '🎨': Palette,
  '♻️': Recycle,
  '🚀': Rocket,
  '✨': Sparkles,
  '📑': Table,
  '🎯': Target,
  '⚡': Zap,
}

/** 快捷选择的候选图标（lucide 名，供表单一键填入） */
export const ICON_CHOICES: string[] = [
  'bot', 'code', 'cpu', 'brain', 'target', 'rocket', 'zap', 'flame', 'lightbulb', 'sparkles',
]

export function SemanticIcon({
  name,
  className = 'w-3.5 h-3.5',
  fallback = 'bot',
}: {
  name?: string | null
  className?: string
  /** 未识别 name 时的兜底图标（lucide 名） */
  fallback?: string
}) {
  const Icon = ICON_MAP[name ?? ''] ?? ICON_MAP[fallback] ?? Bot
  return <Icon className={`${className} shrink-0`} />
}
