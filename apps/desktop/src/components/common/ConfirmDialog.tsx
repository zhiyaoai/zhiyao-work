/**
 * 全局确认/提示对话框（P3-14）：渲染 useDialogStore 中的当前对话框，
 * 替代与深色 UI 割裂的原生 confirm()/alert()。
 * App 根部挂载一次；调用方式见 useDialogStore 注释。
 */
import { useEffect } from 'react'
import { useDialogStore } from '@/store/useDialogStore'

export function ConfirmDialog() {
  const dialog = useDialogStore((s) => s.dialog)
  const closeDialog = useDialogStore((s) => s.closeDialog)

  // 键盘可达：Escape = 取消（alert 语义无取消，resolve true）；Enter = 确定；
  // Tab = focus trap（P3-16，模态内循环，防逃逸到底层 UI）
  useEffect(() => {
    if (!dialog?.open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeDialog(dialog.kind === 'alert')
      } else if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        closeDialog(true)
      } else if (e.key === 'Tab') {
        e.preventDefault()
        const container = document.querySelector('[role="alertdialog"]')
        const focusables = container?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        )
        if (focusables && focusables.length > 0) {
          const idx = Array.prototype.indexOf.call(focusables, document.activeElement)
          const next = e.shiftKey
            ? (idx <= 0 ? focusables.length - 1 : idx - 1)
            : (idx === focusables.length - 1 ? 0 : idx + 1)
          focusables[next].focus()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [dialog, closeDialog])

  if (!dialog?.open) return null

  const confirmLabel = dialog.kind === 'alert' ? '知道了' : dialog.danger ? '删除' : '确定'

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm animate-overlay-fade-in">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={dialog.title}
        className="w-80 rounded-xl border border-zy-border-soft bg-zy-bg-elev p-4 shadow-xl animate-modal-pop"
      >
        <div className="text-sm font-semibold text-zy-text mb-1.5">{dialog.title}</div>
        <div className="text-xs text-zy-text-soft leading-relaxed whitespace-pre-wrap break-all mb-4">
          {dialog.message}
        </div>
        <div className="flex justify-end gap-2">
          {dialog.downloadUrl && (
            <a
              href={dialog.downloadUrl}
              target="_blank"
              rel="noreferrer"
              onClick={() => closeDialog(false)}
              className="btn-primary h-7 px-3 text-xs"
            >
              下载桌面版
            </a>
          )}
          {dialog.kind === 'confirm' && (
            <button
              autoFocus
              onClick={() => closeDialog(false)}
              className="btn-ghost h-7 px-3 text-xs border border-zy-border-soft rounded-md"
            >
              取消
            </button>
          )}
          <button
            onClick={() => closeDialog(true)}
            className={
              dialog.danger
                ? 'btn h-7 px-3 text-xs rounded-md bg-zy-danger hover:bg-zy-danger/90 text-white transition-colors'
                : 'btn-primary h-7 px-3 text-xs'
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
