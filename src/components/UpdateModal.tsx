/**
 * 更新提示弹窗（提示型更新推送，2026-10）
 *
 * - 数据源 useUpdateStore（启动 + 24h 轮询 /api/client/version/latest）
 * - 非强推：可关闭，「暂不更新」记住本次会话不再弹
 * - 强推：无关闭按钮、遮罩不可点击关闭、Esc 无效
 * - 双更新路径（P5③ gap-roadmap）：
 *   ① 应用内更新：桌面端配置了更新源（preload updater API 可用）时主按钮变为
 *      「立即更新」——下载进度条 → 下载完成「重启安装」（electron-updater 差量 blockmap）
 *   ② 跳转下载页：未配置更新源的兜底——「前往下载」跳后台配置的 download_url
 *      （Electron 主进程已拦截 target=_blank → shell.openExternal 系统浏览器打开）
 */
import { useEffect, useState } from 'react'
import { X, Download, Sparkles, Loader2, RotateCw, CheckCircle2 } from 'lucide-react'
import { useUpdateStore, getClientVersion } from '@/lib/updateCheck'

/** 应用内更新状态（electron-updater 事件桥） */
type InAppStatus = 'idle' | 'downloading' | 'downloaded' | 'error'

export function UpdateModal() {
  const info = useUpdateStore((s) => s.updateInfo)
  const open = useUpdateStore((s) => s.updateModalOpen)
  const close = useUpdateStore((s) => s.closeUpdateModal)
  const skip = useUpdateStore((s) => s.skipVersion)
  if (!open || !info?.has_update) return null

  const current = getClientVersion()
  const inApp = !!window.desktopAPI?.updaterCheck

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm animate-overlay-fade-in"
      onClick={() => {
        if (!info.force) close()
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="发现新版本"
        className="w-96 rounded-xl border border-zy-border-soft bg-zy-bg-elev p-4 shadow-xl animate-modal-pop"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-zy-accent" />
            <span className="text-sm font-semibold text-zy-text">发现新版本</span>
            <span className="rounded bg-zy-bg-soft px-1.5 py-px text-[10px] font-medium text-zy-accent">
              v{info.latest_version}
            </span>
          </div>
          {!info.force && (
            <button onClick={close} className="btn-ghost w-6 h-6 p-0" aria-label="关闭">
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {current && (
          <div className="mt-1.5 text-[11px] text-zy-text-dim">
            当前 v{current} → 最新 v{info.latest_version}
          </div>
        )}

        {info.notes && (
          <div className="mt-3 max-h-52 overflow-y-auto thin-scrollbar rounded-lg bg-zy-bg-soft/60 p-2.5 text-xs leading-relaxed text-zy-text-soft whitespace-pre-wrap">
            {info.notes}
          </div>
        )}

        {info.force && (
          <div className="mt-3 rounded-lg border border-zy-danger/40 bg-zy-danger/10 px-2.5 py-1.5 text-[11px] text-zy-danger">
            此版本为重要更新，需下载最新版后继续使用
          </div>
        )}

        {inApp ? (
          <InAppUpdateSection force={info.force} onDismiss={close} />
        ) : (
          <div className="mt-4 flex items-center justify-end gap-2">
            {!info.force && (
              <button onClick={skip} className="btn-ghost h-7 px-3 text-xs">
                暂不更新
              </button>
            )}
            {info.download_url ? (
              <a
                href={info.download_url}
                target="_blank"
                rel="noreferrer"
                onClick={() => {
                  if (!info.force) close()
                }}
                className="btn-primary h-7 px-3 text-xs"
              >
                <Download className="w-3.5 h-3.5" />
                前往下载
              </a>
            ) : (
              <span className="text-[11px] text-zy-text-dim">请联系管理员获取下载地址</span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** 应用内更新区块：立即更新 → 进度条 → 重启安装 */
function InAppUpdateSection({ force, onDismiss }: { force: boolean; onDismiss: () => void }) {
  const [status, setStatus] = useState<InAppStatus>('idle')
  const [percent, setPercent] = useState(0)
  const [errorMsg, setErrorMsg] = useState('')

  // 订阅 updater 事件（进度/完成/错误）
  useEffect(() => {
    const api = window.desktopAPI
    if (!api?.onUpdaterEvent) return
    const off = api.onUpdaterEvent((ev) => {
      if (ev.status === 'downloading') {
        setStatus('downloading')
        setPercent(ev.percent ?? 0)
      } else if (ev.status === 'downloaded') {
        setStatus('downloaded')
      } else if (ev.status === 'error') {
        setStatus('error')
        setErrorMsg(ev.message ?? '更新失败')
      }
    })
    return off
  }, [])

  const handleUpdate = async () => {
    const api = window.desktopAPI
    if (!api?.updaterCheck || !api.updaterDownload) return
    setStatus('downloading')
    setPercent(0)
    const res = await api.updaterDownload()
    if (!res.ok) {
      setStatus('error')
      setErrorMsg(res.detail ?? '下载启动失败')
    }
  }

  const handleInstall = async () => {
    const api = window.desktopAPI
    if (!api?.updaterInstall) return
    const res = await api.updaterInstall({ isSilent: false, isForceRunAfter: true })
    if (!res.ok) {
      setStatus('error')
      setErrorMsg(res.detail ?? '安装启动失败')
    }
  }

  return (
    <div className="mt-4 space-y-2">
      {status === 'downloading' && (
        <div>
          <div className="flex items-center justify-between text-[11px] text-zy-text-dim mb-1">
            <span className="flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> 正在下载更新（差量）...</span>
            <span>{percent}%</span>
          </div>
          <div className="h-1.5 rounded-full bg-zy-bg-soft overflow-hidden">
            <div className="h-full rounded-full bg-zy-accent transition-all" style={{ width: `${Math.max(2, percent)}%` }} />
          </div>
        </div>
      )}
      {status === 'downloaded' && (
        <div className="flex items-center gap-1.5 text-xs text-zy-green">
          <CheckCircle2 className="w-3.5 h-3.5" /> 更新包已就绪
        </div>
      )}
      {status === 'error' && (
        <div className="text-[11px] text-zy-danger bg-zy-danger/10 rounded px-2 py-1.5 break-all">
          {errorMsg}——可改用「前往下载」手动安装
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        {!force && status !== 'downloading' && (
          <button onClick={onDismiss} className="btn-ghost h-7 px-3 text-xs">
            暂不更新
          </button>
        )}
        {status === 'downloaded' ? (
          <button onClick={handleInstall} className="btn-primary h-7 px-3 text-xs">
            <RotateCw className="w-3.5 h-3.5" />
            重启并安装
          </button>
        ) : status === 'downloading' ? (
          <button disabled className="btn-primary h-7 px-3 text-xs opacity-60">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            更新中...
          </button>
        ) : (
          <button onClick={handleUpdate} className="btn-primary h-7 px-3 text-xs">
            <Download className="w-3.5 h-3.5" />
            立即更新
          </button>
        )}
      </div>
    </div>
  )
}
