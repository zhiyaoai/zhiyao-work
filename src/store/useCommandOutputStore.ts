import { create } from 'zustand'

/**
 * 命令实时输出事件总线
 *
 * P0-2: Electron 主进程通过 IPC 事件推送 stdout/stderr，
 * 此 store 作为中转站，Terminal 组件订阅并显示到 xterm。
 * 同时记录最近一条命令的输出，供 AI 工具结果展示。
 */

interface CommandChunk {
  pid: number
  chunk: string
  stream: 'stdout' | 'stderr'
  timestamp: number
}

interface CommandOutputState {
  /** 当前活动的命令 PID（AI 触发的命令） */
  activeCommandPid: number | null
  /** 当前活动命令的命令文本（用于在终端显示提示符） */
  activeCommandText: string | null
  /** 输出缓冲（按 PID 分组；exited：进程已退出——终端池化复用的判断依据） */
  buffers: Record<number, { text: string; command: string; exited?: boolean }>
  /** 订阅回调列表（Terminal 组件注册） */
  listeners: Array<(chunk: CommandChunk) => void>

  /** 设置活动命令 */
  setActiveCommand: (pid: number | null, command: string | null) => void
  /** 推送一个输出块 */
  pushChunk: (chunk: CommandChunk) => void
  /** 标记命令进程已退出（全局 onPtyExit 订阅调用） */
  markExited: (pid: number) => void
  /** 注册输出监听器（Terminal 用） */
  subscribe: (fn: (chunk: CommandChunk) => void) => () => void
  /** 获取指定 PID 的完整输出 */
  getOutput: (pid: number) => string
  /** 清理指定 PID 的缓冲 */
  clearBuffer: (pid: number) => void
}

export const useCommandOutputStore = create<CommandOutputState>((set, get) => ({
  activeCommandPid: null,
  activeCommandText: null,
  buffers: {},
  listeners: [],

  setActiveCommand: (pid, command) =>
    set({ activeCommandPid: pid, activeCommandText: command }),

  pushChunk: (chunk) => {
    // 更新缓冲
    set((s) => {
      const existing = s.buffers[chunk.pid] ?? { text: '', command: '' }
      return {
        buffers: {
          ...s.buffers,
          [chunk.pid]: {
            ...existing,
            text: existing.text + chunk.chunk,
          },
        },
      }
    })
    // 通知监听器
    get().listeners.forEach((fn) => fn(chunk))
  },

  markExited: (pid) =>
    set((s) => {
      // 自动建条目：零输出短命令（mkdir 等）退出时 buffer 可能尚不存在，
      // 直接跳过会让 exited 永远不落——终端池化的空闲判定、kill 按钮、
      // 侧栏存活点全部失真。空条目只承载 exited 标记，代价可忽略。
      const existing = s.buffers[pid] ?? { text: '', command: '' }
      if (existing.exited) return s
      return { buffers: { ...s.buffers, [pid]: { ...existing, exited: true } } }
    }),

  subscribe: (fn) => {
    set((s) => ({ listeners: [...s.listeners, fn] }))
    return () => {
      set((s) => ({ listeners: s.listeners.filter((l) => l !== fn) }))
    }
  },

  getOutput: (pid) => get().buffers[pid]?.text ?? '',

  clearBuffer: (pid) =>
    set((s) => {
      const newBuffers = { ...s.buffers }
      delete newBuffers[pid]
      return { buffers: newBuffers }
    }),
}))
