import { useEffect, useState } from 'react'
import type { ThemeName, ResolvedTheme, AccentName } from '@/types'

interface AccentVariant {
  accent: string
  soft: string
  accent2: string
}

/** 主题元信息（用于设置面板展示）
 *  夜间 Zhiyao Work Dark / 日间 GitHub Light / 跟随系统 auto */
export const THEMES: {
  id: ThemeName
  name: string
  preview: string
  icon: 'sun' | 'moon' | 'monitor'
}[] = [
  { id: 'zhiyaow-dark', name: '夜间', preview: '#0d1117', icon: 'moon' },
  { id: 'github-light', name: '日间', preview: '#ffffff', icon: 'sun' },
  { id: 'auto', name: '跟随系统', preview: 'linear-gradient(135deg, #ffffff 50%, #0d1117 50%)', icon: 'monitor' },
]

/** 强调色预设（唯一紫色系）：dark/light 两套 RGB，applyAccent 按解析主题选取
 *  dark 偏亮（深底高亮可见）；light 取 demo 紫系：--brand #4B3FE3 / hover 深紫 #3D33C9 / 渐变伴色 #7C5CF0 */
export const ACCENT_PRESETS: Record<
  AccentName,
  { name: string; swatch: string; dark: AccentVariant; light: AccentVariant }
> = {
  purple: {
    name: '紫色',
    swatch: '#4B3FE3',
    dark: { accent: '139 92 246', soft: '124 76 224', accent2: '167 139 250' },
    light: { accent: '75 63 227', soft: '61 51 201', accent2: '124 92 240' },
  },
}

/** 归一化主题（'auto' / 'github-light' 保留；历史遗留值统一回落夜间） */
export function normalizeTheme(theme: string | undefined | null): ThemeName {
  if (theme === 'github-light' || theme === 'auto') return theme
  return 'zhiyaow-dark'
}

/** 归一化强调色（仅紫色系；历史遗留 mono/blue/cyan/orange 统一回落紫色） */
export function normalizeAccent(accent: string | undefined | null): AccentName {
  if (accent === 'purple') return accent
  return 'purple'
}

/** 解析 'auto' 主题为实际日间/夜间（基于系统 prefers-color-scheme） */
export function resolveTheme(theme: ThemeName): ResolvedTheme {
  if (theme !== 'auto') return theme
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'zhiyaow-dark' : 'github-light'
}

/** 应用强调色到 body inline 样式（覆盖 CSS 变量默认值）
 *  按解析后的主题选取 dark/light 变体，保证对比度。
 *  mono 黑白灰：分别使用中灰（dark）/ 近黑（light）作为主色 */
export function applyAccent(accent: AccentName, resolved: ResolvedTheme): void {
  const preset = ACCENT_PRESETS[accent]
  const variant = resolved === 'github-light' ? preset.light : preset.dark
  const root = document.body
  root.style.setProperty('--zy-accent', variant.accent)
  root.style.setProperty('--zy-accent-soft', variant.soft)
  root.style.setProperty('--zy-accent-2', variant.accent2)
}

/** 应用主题到 body（解析 auto → 实际主题），返回解析后的主题 */
export function applyTheme(theme: ThemeName): ResolvedTheme {
  const resolved = resolveTheme(theme)
  document.body.dataset['theme'] = resolved
  if (resolved === 'github-light') {
    document.documentElement.classList.remove('dark')
  } else {
    document.documentElement.classList.add('dark')
  }
  return resolved
}

/** React Hook：订阅系统主题变化（'auto' 模式下跟随系统切换）
 *  返回当前解析后的实际主题，系统主题变化时触发重渲染。
 *  App.tsx 依赖此返回值，系统主题变化时重新执行 applyTheme + applyAccent */
export function useResolvedTheme(theme: ThemeName): ResolvedTheme {
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(theme))
  useEffect(() => {
    setResolved(resolveTheme(theme))
    if (theme !== 'auto') return
    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => setResolved(resolveTheme('auto'))
    mql.addEventListener('change', handler)
    return () => mql.removeEventListener('change', handler)
  }, [theme])
  return resolved
}
