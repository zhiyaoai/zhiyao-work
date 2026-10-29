/**
 * 网页版能力层（2026-10 网页版与桌面应用区分）
 *
 * 网页版功能不全（终端/本地文件写入依赖 Electron 主进程），受限入口
 * 统一经 requireDesktop() 提示「需桌面版」+ 内嵌下载按钮（后台可配地址）。
 * 桌面端调用 requireDesktop() 直接放行（返回 true）。
 */
import { useDialogStore } from '@/store/useDialogStore'
import { useUpdateStore, isDesktopApp } from '@/lib/updateCheck'

/** 桌面独占能力清单（受限提示文案用） */
export type DesktopCapability =
  | 'terminal'
  | 'localfs'
  | 'command'

const CAP_LABELS: Record<DesktopCapability, string> = {
  terminal: '交互式终端',
  localfs: '本地文件系统',
  command: 'AI 命令执行',
}

/**
 * 网页版受限功能统一提示（桌面端直接放行）。
 * 用法：`if (!(await requireDesktop('terminal'))) return`
 * @param cap 受限能力（决定提示文案）
 * @returns 桌面端 true（继续）；网页版 false（调用方中断操作）
 */
export async function requireDesktop(cap: DesktopCapability): Promise<boolean> {
  if (isDesktopApp()) return true
  const downloadUrl = useUpdateStore.getState().downloadUrl
  await useDialogStore.getState().askAlert({
    title: `${CAP_LABELS[cap]}需要桌面版`,
    message: `网页版受浏览器沙箱限制，${CAP_LABELS[cap]}仅在桌面应用中可用。\n下载安装桌面版即可使用完整功能（本地项目、终端、AI 命令执行）。`,
    downloadUrl: downloadUrl || undefined,
  })
  return false
}
