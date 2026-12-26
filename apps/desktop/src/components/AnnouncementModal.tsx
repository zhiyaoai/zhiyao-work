import { useEffect, useState } from 'react'
import { Megaphone, Pin, X } from 'lucide-react'
import { fetchAnnouncements, type ClientAnnouncement } from '@/store/useAuthStore'

/** 系统公告弹窗（w3-4）：启动后拉取公告，仅展示未读过的；
 *  关闭时把已展示的公告 id 写入 localStorage 标记已读，下次启动不再打扰。
 *  已读记录容量控制：只保留最近 100 个 id，防止 localStorage 无限增长。 */

const READ_KEY = 'zhiyaow-announcements-read'
const MAX_READ_IDS = 100
/** 启动后延时拉取（毫秒）：避开启动期的 profile/models/conversations 请求风暴 */
const FETCH_DELAY_MS = 800

function getReadIds(): Set<number> {
  try {
    const raw = localStorage.getItem(READ_KEY)
    if (!raw) return new Set()
    return new Set(raw.split(',').filter(Boolean).map(Number))
  } catch {
    return new Set()
  }
}

function markRead(ids: number[]) {
  if (ids.length === 0) return
  const set = getReadIds()
  for (const id of ids) set.add(id)
  const arr = [...set].slice(-MAX_READ_IDS)
  try {
    localStorage.setItem(READ_KEY, arr.join(','))
  } catch {
    // localStorage 满或被禁用：静默（下次启动会重新提醒，可接受）
  }
}

function formatDate(iso: string | null): string {
  if (!iso) return ''
  return iso.replace('T', ' ').slice(0, 16)
}

/** 类型标签文案与配色（notice 通知 / update 更新 / activity 活动） */
function typeMeta(type: string): { label: string; cls: string } {
  if (type === 'update') return { label: '更新', cls: 'bg-emerald-500/10 text-emerald-500' }
  if (type === 'activity') return { label: '活动', cls: 'bg-amber-500/10 text-amber-500' }
  return { label: '通知', cls: 'bg-blue-500/10 text-blue-500' }
}

export function AnnouncementModal() {
  // null = 未拉取或无未读（不弹窗）；非空数组 = 有未读公告待展示
  const [unread, setUnread] = useState<ClientAnnouncement[] | null>(null)

  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      void fetchAnnouncements()
        .then((items) => {
          if (cancelled) return
          const read = getReadIds()
          const next = items.filter((a) => !read.has(a.id))
          if (next.length > 0) setUnread(next)
        })
        .catch(() => {
          // 公告拉取失败静默：不打扰主流程，下次启动重试
        })
    }, FETCH_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (!unread) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unread])

  function close() {
    if (unread) markRead(unread.map((a) => a.id))
    setUnread([])
  }

  if (!unread || unread.length === 0) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] bg-black/40 backdrop-blur-sm"
      onClick={close}
    >
      <div
        className="w-[560px] max-w-[92vw] rounded-xl bg-zy-bg-soft border border-zy-border-soft shadow-2xl ring-1 ring-black/5 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="flex items-center gap-2 px-4 py-3 border-b border-zy-border-soft">
          <Megaphone size={16} className="text-zy-accent shrink-0" />
          <span className="text-sm font-semibold text-zy-text">系统公告</span>
          {unread.length > 1 && (
            <span className="ml-1 text-xs text-zy-text-tertiary">{unread.length} 条新公告</span>
          )}
          <button
            className="ml-auto p-1 rounded-md text-zy-text-tertiary hover:text-zy-text hover:bg-zy-hover"
            onClick={close}
            title="关闭（Esc）"
          >
            <X size={15} />
          </button>
        </div>

        {/* 公告列表（多条时滚动） */}
        <div className="max-h-[52vh] overflow-y-auto divide-y divide-zy-border-soft">
          {unread.map((a) => {
            const meta = typeMeta(a.type)
            return (
              <div key={a.id} className="px-4 py-3.5">
                <div className="flex items-center gap-2 flex-wrap">
                  {a.pinned && (
                    <span title="置顶" className="shrink-0 inline-flex">
                      <Pin size={12} className="text-amber-500" />
                    </span>
                  )}
                  <span className={`px-1.5 py-0.5 rounded text-[11px] shrink-0 ${meta.cls}`}>
                    {meta.label}
                  </span>
                  <span className="text-sm font-medium text-zy-text">{a.title}</span>
                  {a.published_at && (
                    <span className="ml-auto text-[11px] text-zy-text-tertiary shrink-0">
                      {formatDate(a.published_at)}
                    </span>
                  )}
                </div>
                <p className="mt-2 text-[13px] leading-relaxed text-zy-text-secondary whitespace-pre-wrap break-words">
                  {a.content}
                </p>
              </div>
            )
          })}
        </div>

        {/* 底部 */}
        <div className="px-4 py-3 border-t border-zy-border-soft flex justify-end">
          <button
            className="px-4 py-1.5 rounded-lg text-xs font-medium bg-zy-accent text-white hover:opacity-90 transition-opacity"
            onClick={close}
          >
            我知道了
          </button>
        </div>
      </div>
    </div>
  )
}
