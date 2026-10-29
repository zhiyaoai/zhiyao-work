import { create } from 'zustand'

/** 对话框选项（confirm/alert 共用） */
export interface DialogOptions {
  title: string
  message: string
  /** 危险操作：确定按钮渲染红色删除样式 */
  danger?: boolean
  /** 附加下载桌面版按钮（跳此地址；网页版受限功能提示用） */
  downloadUrl?: string
}

/** 当前对话框实例（null = 关闭） */
export interface DialogInstance {
  open: boolean
  kind: 'confirm' | 'alert'
  title: string
  message: string
  danger?: boolean
  /** 附加下载桌面版按钮（跳此地址；网页版受限功能提示用） */
  downloadUrl?: string
  resolve?: (v: boolean) => void
}

interface DialogState {
  dialog: DialogInstance | null
  /** 双按钮确认：确定 resolve(true) / 取消 resolve(false) */
  askConfirm: (options: DialogOptions) => Promise<boolean>
  /** 单按钮提示（alert 语义）：知道了 resolve(true) */
  askAlert: (options: Omit<DialogOptions, 'danger'>) => Promise<boolean>
  /** 关闭当前对话框并 resolve 结果 */
  closeDialog: (result: boolean) => void
}

/**
 * 全局对话框服务（P3-14）：promise-based 替代原生 confirm()/alert()，
 * 供组件事件 handler 与 zustand store action（非组件上下文）await 使用：
 *   const ok = await useDialogStore.getState().askConfirm({ title, message, danger })
 * UI 由根部挂载的 <ConfirmDialog />（src/components/common/ConfirmDialog.tsx）渲染。
 */
export const useDialogStore = create<DialogState>()((set, get) => ({
  dialog: null,

  askConfirm: (options) =>
    new Promise<boolean>((resolve) => {
      // 同一时刻只允许一个对话框：后来的顶掉先前的（先前的按取消/关闭 resolve，避免 promise 永久 pending）
      get().dialog?.resolve?.(false)
      set({ dialog: { open: true, kind: 'confirm', ...options, resolve } })
    }),

  askAlert: (options) =>
    new Promise<boolean>((resolve) => {
      get().dialog?.resolve?.(false)
      set({ dialog: { open: true, kind: 'alert', ...options, resolve } })
    }),

  closeDialog: (result) => {
    const d = get().dialog
    if (!d) return
    d.resolve?.(result)
    set({ dialog: null })
  },
}))
