/**
 * 客户端版本与更新检查（提示型更新推送，2026-10）
 *
 * 链路：桌面端启动 + 每 24h 轮询 /api/client/version/latest?current=x.y.z
 * → 后台「系统设置 · 更新推送」配置（enabled/latest_version/download_url/notes/force）
 * → 后端 semver 比较 → has_update 时弹窗引导跳转下载页手动安装（不做应用内自动更新）
 *
 * 免登录：后端接口 public（客户端可能在登录前检查）。
 * 网页版不检查更新（无版本概念），但复用 download_url 做「下载桌面版」入口。
 */
import { create } from 'zustand'
import { API_BASE_URL } from '@/config/app'

/** 更新检查结果（后端 /api/client/version/latest 响应 data） */
export interface UpdateInfo {
  has_update: boolean
  latest_version: string
  download_url: string
  notes: string
  force: boolean
}

/** 当前客户端版本：桌面端读 preload 注入的 package.json version；网页版无版本 */
export function getClientVersion(): string {
  return window.desktopAPI?.appVersion ?? ''
}

/** 是否桌面端（Electron 环境） */
export function isDesktopApp(): boolean {
  return !!window.desktopAPI
}

/** semver 主三元组比较：latest > current 返回 true；任一非法返回 false */
export function isNewerVersion(latest: string, current: string): boolean {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const l = parse(latest)
  const c = parse(current)
  if (!l || !c) return false
  return l[0] > c[0] || (l[0] === c[0] && l[1] > c[1]) || (l[0] === c[0] && l[1] === c[1] && l[2] > c[2])
}

interface UpdateState {
  /** 更新检查结果（null=未检查/检查失败） */
  updateInfo: UpdateInfo | null
  /** 更新弹窗显隐 */
  updateModalOpen: boolean
  /** 本次会话用户已跳过该版本（非强推时不再弹） */
  skippedVersion: string | null
  /** 下载页地址（网页版「下载桌面版」入口也用；无配置为空串） */
  downloadUrl: string
  /** 检查更新（桌面端专用；网页版调用只拉取 downloadUrl 供下载入口使用） */
  checkUpdate: () => Promise<void>
  openUpdateModal: () => void
  closeUpdateModal: () => void
  /** 跳过此版本（非强推弹窗的「暂不更新」） */
  skipVersion: () => void
}

export const useUpdateStore = create<UpdateState>((set, get) => ({
  updateInfo: null,
  updateModalOpen: false,
  skippedVersion: null,
  downloadUrl: '',

  checkUpdate: async () => {
    try {
      const current = getClientVersion()
      // 版本号不规范（dev 构建为空）：桌面端不比较，仅拉取 downloadUrl 供下载入口
      const url = `${API_BASE_URL}/api/client/version/latest${current ? `?current=${encodeURIComponent(current)}` : ''}`
      const res = await fetch(url)
      if (!res.ok) return
      const json = (await res.json()) as { code: number; data?: UpdateInfo }
      if (json.code !== 200 || !json.data) return
      const info = json.data
      set({ updateInfo: info, downloadUrl: info.download_url || get().downloadUrl })

      // 桌面端有更新且未被跳过 → 弹窗（网页版不弹更新窗，只记录 downloadUrl）
      if (isDesktopApp() && info.has_update && get().skippedVersion !== info.latest_version) {
        set({ updateModalOpen: true })
      }
    } catch {
      // 网络异常静默：更新检查失败不干扰使用
    }
  },

  openUpdateModal: () => set({ updateModalOpen: true }),
  closeUpdateModal: () => set({ updateModalOpen: false }),
  skipVersion: () => {
    const v = get().updateInfo?.latest_version
    if (v) set({ skippedVersion: v, updateModalOpen: false })
  },
}))

/** 更新检查调度：启动后 3s 首查 + 每 24h 复查（窗口长开场景） */
export function startUpdatePolling(): void {
  void useUpdateStore.getState().checkUpdate()
  window.setInterval(() => {
    void useUpdateStore.getState().checkUpdate()
  }, 24 * 60 * 60 * 1000)
}
