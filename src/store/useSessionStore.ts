import { create } from 'zustand'
import { useCommandOutputStore } from './useCommandOutputStore'
import { useAppStore } from './useAppStore'

/**
 * 运行会话注册表镜像（PRD §6.2 / C3 运行态一等公民）
 *
 * 主进程 userPtySessions 是真相源；本 store 是渲染层镜像：
 * - CanvasWorkbench 挂载时 syncFromMain() + 订阅 onPtyExit
 * - 终端节点创建时 createTerminalSession() 注册（乐观标记，退出事件校正）
 * - 侧栏「运行会话」区与终端节点徽标共同消费
 * 浏览器会话无进程（PRD §5.6），由画板 browser 节点直接充当，不经此 store。
 */

export interface TermSessionEntry {
  sessionId: string
  /** 展示标题（终端 — shop-admin 等） */
  title: string
  alive: boolean
  exitCode: number | null
  /** 会话工作目录（项目根；空串 = 未记录）：SessionsView 据此按项目过滤（多项目隔离） */
  cwd: string
}

interface DesktopPtyApi {
  ptyCreate: (sessionId: string, cwd: string, options?: { cols?: number; rows?: number; sandbox?: boolean }) => Promise<{ pid: number; cwd: string }>
  ptyList: () => Promise<Array<{ sessionId: string; pid: number; alive: boolean; exitCode: number | null; cwd: string }>>
  ptyKill: (sessionId: string) => Promise<boolean>
  ptyDispose: (sessionId: string) => Promise<boolean>
  onPtyExit: (cb: (data: { pid: number; exitCode: number; sessionId?: string }) => void) => () => void
}

function ptyApi(): DesktopPtyApi | null {
  if (typeof window === 'undefined' || !('desktopAPI' in window)) return null
  return (window as unknown as { desktopAPI: DesktopPtyApi }).desktopAPI
}

function genSessionId(): string {
  return `term_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

interface SessionState {
  terminals: TermSessionEntry[]

  /** 从主进程同步会话注册表（合并：保留本地标题，补齐主进程新增，校正存活态） */
  syncFromMain: () => Promise<void>
  /** PTY 退出事件 → 标记会话已退出 */
  markExited: (sessionId: string, exitCode: number) => void
  /** 注册新终端会话（渲染层生成 id，节点侧据此 ptyCreate） */
  registerTerminal: (sessionId: string, title: string) => void
  /** 生成新会话 id 并注册 */
  createTerminalSession: (title?: string) => string
  /** 停止终端会话（■ 按钮；杀进程，注册表条目保留显示已退出） */
  stopTerminal: (sessionId: string) => Promise<void>
  /** 删除终端会话（右键删除；结束进程并从注册表与本地镜像移除） */
  disposeTerminal: (sessionId: string) => Promise<void>
  /** 重启已退出的会话：同 id ptyCreate 覆盖主进程死条目（cwd 沿用原会话） */
  restartTerminal: (sessionId: string) => Promise<void>
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  terminals: [],

  syncFromMain: async () => {
    const api = ptyApi()
    if (!api) return
    try {
      const list = await api.ptyList()
      set((s) => {
        const local = new Map(s.terminals.map((t) => [t.sessionId, t]))
        const merged = list.map((m) => {
          const prev = local.get(m.sessionId)
          return {
            sessionId: m.sessionId,
            title: prev?.title ?? '终端会话',
            alive: m.alive,
            exitCode: m.exitCode,
            cwd: prev?.cwd ?? m.cwd ?? '',
          }
        })
        // 本地注册但主进程尚无（create 进行中的竞态窗口）：保留乐观条目
        const mainIds = new Set(list.map((m) => m.sessionId))
        for (const t of s.terminals) {
          if (!mainIds.has(t.sessionId)) merged.push(t)
        }
        return { terminals: merged }
      })
    } catch {
      // 主进程未就绪等：保持现状
    }
  },

  markExited: (sessionId, exitCode) => {
    set((s) => ({
      terminals: s.terminals.map((t) =>
        t.sessionId === sessionId ? { ...t, alive: false, exitCode } : t,
      ),
    }))
  },

  registerTerminal: (sessionId, title) => {
    if (get().terminals.some((t) => t.sessionId === sessionId)) return
    // cwd 记录当前项目根（多项目隔离：SessionsView 按项目过滤会话）
    const cwd = useAppStore.getState().project?.rootPath ?? ''
    set((s) => ({
      terminals: [...s.terminals, { sessionId, title, alive: true, exitCode: null, cwd }],
    }))
  },

  createTerminalSession: (title = '终端会话') => {
    const sessionId = genSessionId()
    get().registerTerminal(sessionId, title)
    return sessionId
  },

  stopTerminal: async (sessionId) => {
    const api = ptyApi()
    if (api) {
      try {
        await api.ptyKill(sessionId)
      } catch {
        // onExit 事件未达（纯浏览器/已退出）：本地直接标记
      }
    }
    // 主进程 onExit → markExited 校正；这里兜底立即标记（kill 后事件可能延迟）
    const entry = get().terminals.find((t) => t.sessionId === sessionId)
    if (entry?.alive) {
      set((s) => ({
        terminals: s.terminals.map((t) =>
          t.sessionId === sessionId ? { ...t, alive: false, exitCode: t.exitCode ?? 0 } : t,
        ),
      }))
    }
  },

  /** 用户显式删除会话：结束进程（如在运行）并从注册表与本地镜像移除 */
  disposeTerminal: async (sessionId) => {
    const api = ptyApi()
    if (api) {
      try {
        await api.ptyDispose(sessionId)
      } catch {
        // 主进程已无此条目：仅本地移除
      }
    }
    set((s) => ({ terminals: s.terminals.filter((t) => t.sessionId !== sessionId) }))
  },

  restartTerminal: async (sessionId) => {
    const api = ptyApi()
    if (!api) return
    // cwd 沿用主进程注册表中该会话的原工作目录
    let cwd = '.'
    try {
      const list = await api.ptyList()
      cwd = list.find((m) => m.sessionId === sessionId)?.cwd ?? cwd
    } catch { /* 查询失败时退回默认 */ }
    try {
      // 同 id 覆盖：主进程 ptyCreate 无条件 set()，死条目被新进程替换；
      // 已挂载节点的 onPtyData 订阅按 sessionId 匹配，输出无缝续接同一 XTerm
      await api.ptyCreate(sessionId, cwd)
      set((s) => ({
        terminals: s.terminals.map((t) =>
          t.sessionId === sessionId ? { ...t, alive: true, exitCode: null } : t,
        ),
      }))
    } catch { /* 创建失败：保持已退出态 */ }
  },
}))

/**
 * 会话事件同步（CanvasWorkbench 挂载时调用一次）
 * - onPtyExit → markExited（带 sessionId 的用户会话）
 * - 首次 + 定期 syncFromMain（捕获画板恢复的旧 sessionId、其他窗口新建的会话）
 * 返回清理函数（组件卸载时退订）
 */
export function initSessionSync(): () => void {
  const api = ptyApi()
  if (!api) return () => {}
  void useSessionStore.getState().syncFromMain()
  const unsubExit = api.onPtyExit((d) => {
    if (d.sessionId) useSessionStore.getState().markExited(d.sessionId, d.exitCode)
    else if (d.pid) useCommandOutputStore.getState().markExited(d.pid)
  })
  const timer = window.setInterval(() => {
    void useSessionStore.getState().syncFromMain()
  }, 15000)
  return () => {
    unsubExit()
    window.clearInterval(timer)
  }
}
