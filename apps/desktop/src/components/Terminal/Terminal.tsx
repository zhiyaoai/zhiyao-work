/**
 * AdoptedPtyView — 接管 AI 运行中命令的 PTY（对标 Trae：AI 命令可在终端查看与交互）
 * 打开时回放已积累输出，订阅实时流，键盘输入直写进程（可回答安装提示等交互）
 * （批次 D 清理：旧 TerminalPanel/Terminal/AiTerminalView 底部面板组件随三模式 UI 移除，
 *  本文件现为画板终端节点 TerminalNode 的唯一依赖）
 */
import { useEffect, useRef } from 'react'
import { Terminal as XTerm, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { useSettingsStore } from '@/store/useSettingsStore'
import '@xterm/xterm/css/xterm.css'

/**
 * xterm 终端配色：跟随应用主题（日间亮底 / 夜间暗底）
 * 修复日间（github-light）主题下终端保持暗色底与周围白底突兀、
 * 且彩色命令输出在浅色环境下难以辨认的问题。
 */
function getXTermTheme() {
  const isLight = useSettingsStore.getState().theme === 'github-light'
  if (isLight) {
    // 日间：GitHub Light 风格亮色终端（深色文字，彩色为深色版本保证对比度）
    return {
      background: '#f6f8fa',
      foreground: '#1f2328',
      cursor: '#0969da',
      selectionBackground: '#0969da33',
      black: '#24292f', red: '#cf222e', green: '#116329',
      yellow: '#4d2d00', blue: '#0550ae', magenta: '#8250df',
      cyan: '#1b7c83', white: '#59636e',
      brightBlack: '#59636e', brightRed: '#a40e26', brightGreen: '#1a7f37',
      brightYellow: '#633c01', brightBlue: '#0969da', brightMagenta: '#8250df',
      brightCyan: '#3192aa', brightWhite: '#818b98',
    }
  }
  // 夜间：Zhiyao Work Dark 暗色终端
  return {
    background: '#0d1117',
    foreground: '#e6edf3',
    cursor: '#2f81f7',
    selectionBackground: '#264f78',
    black: '#484f58', red: '#f85149', green: '#3fb950',
    yellow: '#d29922', blue: '#2f81f7', magenta: '#a371f7',
    cyan: '#39c5cf', white: '#e6edf3',
    brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364',
    brightYellow: '#e3b341', brightBlue: '#58a6ff', brightMagenta: '#bc8cff',
    brightCyan: '#56d4d0', brightWhite: '#f0f6fc',
  }
}

export function AdoptedPtyView({
  pid,
  name,
  active,
  theme,
  fontSize,
  onDead,
}: {
  pid: number
  name: string
  active: boolean
  /** 可选物理色主题：画板终端节点传入（永远深色不随应用主题），面板缺省跟随主题 */
  theme?: ITheme
  /** 可选字号：画板节点 11（与 TerminalSessionView 一致），面板缺省 13 */
  fontSize?: number
  /** 进程已死回调（adopt 返回 ok:false——如应用重启后 pid 不在）：
   *  画板 AI 终端用它"毕业"转交互终端，死 PTY 不再挡住用户输入 */
  onDead?: () => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef<{ term: XTerm; fit: FitAddon } | null>(null)

  useEffect(() => {
    if (!containerRef.current) return

    const term = new XTerm({
      fontFamily: "'JetBrains Mono', Consolas, Menlo, monospace",
      fontSize: fontSize ?? 13,
      theme: theme ?? getXTermTheme(),
      cursorBlink: true,
      allowProposedApi: true,
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())
    stateRef.current = { term, fit }

    // Ctrl+C 复制选中文本 / Ctrl+V 粘贴
    term.attachCustomKeyEventHandler((event) => {
      if (event.ctrlKey && event.key === 'c' && event.type === 'keydown') {
        const sel = term.getSelection()
        if (sel) { navigator.clipboard.writeText(sel).catch(() => {}); return false }
        return true
      }
      if (event.ctrlKey && event.key === 'v' && event.type === 'keydown') {
        navigator.clipboard.readText().then((text) => { if (!disposed) term.paste(text) }).catch(() => {})
        return false
      }
      return true
    })

    const isElectron = typeof window !== 'undefined' && 'desktopAPI' in window

    // 卸载守卫：异步 IPC 回调（adopt 的 then）在 dispose 后不得再写 xterm
    let disposed = false
    let rafId = 0
    let cleanupFn: (() => void) | null = null

    const init = () => {
      if (!containerRef.current) return
      const rect = containerRef.current.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        rafId = requestAnimationFrame(init)
        return
      }
      term.open(containerRef.current)
      try { fit.fit() } catch { /* */ }

      if (!isElectron) {
        term.writeln('\x1b[2m需要 Electron 桌面环境。\x1b[0m')
        return
      }

      const desktopAPI = (window as Window & {
        desktopAPI: {
          adoptCommandPty: (pid: number) => Promise<{ ok: boolean; buffer: string; command: string; totalLen: number; exited: boolean }>
          writeAiPty: (pid: number, data: string) => Promise<boolean>
          resizeAiPty: (pid: number, cols: number, rows: number) => Promise<boolean>
          onPtyData: (cb: (data: { pid: number; chunk: string; source: 'ai' | 'user'; sessionId?: string; totalLen?: number }) => void) => () => void
          onPtyExit: (cb: (data: { pid: number; exitCode: number; sessionId?: string }) => void) => () => void
        }
      }).desktopAPI

      term.writeln(`\x1b[1;34mAI 命令\x1b[0m · ${name} · pid ${pid}`)

      // 回放/实时流对齐：writtenLen = 已写入终端的累计字节数。
      // 实时 chunk 带 totalLen（推送后累计），只有 totalLen > writtenLen 才写入，
      // 并跳过与已回放 buffer 重叠的前缀——消除"adopt 往返期间 chunk 先到、buffer 又包含一遍"的重复。
      let writtenLen = 0
      const handleChunk = (chunk: string, totalLen?: number) => {
        if (totalLen === undefined || totalLen > writtenLen) {
          if (totalLen !== undefined && totalLen - chunk.length < writtenLen) {
            // 部分重叠：只写未回放过的尾部
            const overlap = writtenLen - (totalLen - chunk.length)
            if (overlap < chunk.length) term.write(chunk.slice(overlap))
          } else {
            term.write(chunk)
          }
          if (totalLen !== undefined) writtenLen = totalLen
        }
      }

      // 接管：回放已积累的输出（含颜色），进程保持运行。
      // 主进程为环形缓冲（保留最新 1MB）+ 单调计数器 totalChars：
      // writtenLen 与 adopt 返回的 totalLen 同处计数空间，baseOffset = totalLen - buffer.length
      // 是快照中已丢弃的字符数，用它换算"实时流已写入部分"在 buffer 内的位置。
      // OSC 8 剥离与主进程推送路径一致（深度防御，见 main.ts pty:data）。
      const OSC8_RE = /\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g
      desktopAPI.adoptCommandPty(pid).then(({ ok, buffer, totalLen, exited }) => {
        if (ok) {
          if (buffer) {
            const baseOffset = totalLen - buffer.length
            if (writtenLen <= baseOffset) {
              // 订阅后无新 chunk，或实时写入早已被环形裁剪：全量回放
              term.write(buffer.replace(OSC8_RE, ''))
            } else if (writtenLen < totalLen) {
              // adopt IPC 往返期间实时 chunk 已写入部分：只回放未写过的尾部
              term.write(buffer.slice(writtenLen - baseOffset).replace(OSC8_RE, ''))
            }
            // writtenLen === totalLen：实时流已覆盖快照全部，无需回放
            writtenLen = totalLen
          } else {
            term.writeln('\x1b[2m(暂无输出)\x1b[0m')
          }
          // adopt 时进程已退出（短命令生命周期 < 挂载+adopt 往返；exit 事件先于本订阅送达）：
          // 回放输出后直接标注退出——不触发毕业（毕业换新 shell 会丢掉本次命令输出）
          if (exited) {
            term.writeln('\x1b[2m[进程已退出]\x1b[0m')
          }
          term.writeln('')
        } else {
          // 会话真不存在（30s 延迟清理后/应用重启）：毕业转交互终端
          term.writeln(`\x1b[33m进程已结束或不存在（pid ${pid}）\x1b[0m`)
          onDead?.()
        }
      }).catch((e) => {
        if (disposed) return
        term.writeln(`\x1b[31m接管失败: ${(e as Error).message}\x1b[0m`)
      })

      // 实时流：仅订阅该 pid 的 AI 输出（totalLen 对齐，避免与回放 buffer 重复）
      const unsubData = desktopAPI.onPtyData((data) => {
        if (data.source === 'ai' && data.pid === pid) {
          handleChunk(data.chunk, data.totalLen)
        }
      })

      // 进程退出标记（保活命令先超时返回、随后自然退出时由主进程推送）
      const unsubExit = desktopAPI.onPtyExit((data) => {
        if (data.pid === pid) {
          term.writeln(`\x1b[2m[进程已退出，exit_code=${data.exitCode}]\x1b[0m`)
        }
      })

      // 键盘输入 → 直写进程（可回答安装/创建向导等交互提示）
      const disposable = term.onData((data) => {
        desktopAPI.writeAiPty(pid, data).catch(() => {})
      })

      // resize 同步 PTY 尺寸（保证换行正确）
      const resizeObserver = new ResizeObserver(() => {
        try { fit.fit(); desktopAPI.resizeAiPty(pid, term.cols, term.rows).catch(() => {}) } catch { /* */ }
      })
      resizeObserver.observe(containerRef.current)

      cleanupFn = () => {
        disposable.dispose()
        unsubData()
        unsubExit()
        resizeObserver.disconnect()
        // 注意：不 kill 进程——关闭终端实例只是断开查看，AI 命令继续跑（由停止按钮/退出清理负责）
      }
    }

    rafId = requestAnimationFrame(init)

    return () => {
      disposed = true
      cancelAnimationFrame(rafId)
      cleanupFn?.()
      term.dispose()
      stateRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid])

  useEffect(() => {
    if (!active) return
    const s = stateRef.current
    if (!s) return
    const t = setTimeout(() => { try { s.fit.fit(); s.term.focus() } catch { /* */ } }, 50)
    return () => clearTimeout(t)
  }, [active])

  return (
    <div
      ref={containerRef}
      className="absolute inset-0"
      style={{ display: active ? 'block' : 'none' }}
      data-adopted-pid={pid}
    />
  )
}
