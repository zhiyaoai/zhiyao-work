import { useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Square, SquareTerminal } from 'lucide-react'
import '@xterm/xterm/css/xterm.css'
import { useAppStore } from '@/store/useAppStore'
import { useBoardStore } from '@/store/useBoardStore'
import { useSessionStore } from '@/store/useSessionStore'
import { useCommandOutputStore } from '@/store/useCommandOutputStore'
import { useUpdateStore } from '@/lib/updateCheck'
import { AdoptedPtyView } from '@/components/Terminal/Terminal'

/**
 * 画板终端节点（PRD §5.2 terminal / §5.6 状态机 / C3 运行态一等公民）
 * - 物理色主题：bg #101014 / fg #D4D4DC / cursor #3FD68C，永远深色不随主题
 * - 会话复用：sessionId 已有 → ptyReplay 回放 scrollback + 续流（进程活着不新起 shell）
 * - 关闭节点 ≠ 杀进程：卸载仅 dispose XTerm，PTY 会话留在主进程注册表
 * - 输入/输出/resize 全链路：onData↔ptyWrite、onPtyData、ResizeObserver→fit+ptyResize
 * - sessionId 缺失（旧画板恢复/新建节点）：生成新 id 并写回节点 data（重启后同 id 重建会话）
 */

/** 终端物理色（PRD §11.1） */
const TERM_PHYS_THEME = {
  background: '#101014',
  foreground: '#D4D4DC',
  cursor: '#3FD68C',
  cursorAccent: '#101014',
  selectionBackground: '#3FD68C33',
  green: '#3FD68C',
  brightGreen: '#3FD68C',
}

interface DesktopApi {
  ptyCreate: (sid: string, cwd: string, opts?: { cols?: number; rows?: number; sandbox?: boolean }) => Promise<{ pid: number; cwd: string }>
  ptyWrite: (sid: string, data: string) => Promise<boolean>
  ptyResize: (sid: string, cols: number, rows: number) => Promise<boolean>
  ptyReplay: (sid: string) => Promise<{ scrollback: string; alive: boolean; exitCode: number | null; cwd: string; pid: number } | null>
  killCommandPty: (pid: number) => Promise<boolean>
  onPtyData: (cb: (data: { pid: number; chunk: string; source: 'ai' | 'user'; sessionId?: string }) => void) => () => void
  onPtyExit: (cb: (data: { pid: number; exitCode: number; sessionId?: string }) => void) => () => void
}

function desktopApi(): DesktopApi | null {
  if (typeof window === 'undefined' || !('desktopAPI' in window)) return null
  return (window as unknown as { desktopAPI: DesktopApi }).desktopAPI
}

export function TerminalNode({ nodeId, sessionId, aiPid, title }: { nodeId: string; sessionId?: string; aiPid?: number; title?: string }) {
  // 毕业出口：清除节点 aiPid → 落回 TerminalSessionView（首挂载生成持久交互会话）。
  // "AI 终端"与"手动终端"体验合一：命令结束后想继续敲命令，一键毕业；
  // onDead 兜底 adopt 失败（应用重启后 pid 不在）时自动毕业
  const clearNodeAiPid = useBoardStore((s) => s.clearNodeAiPid)
  if (aiPid !== undefined) {
    // AI 命令终端（run_command 可见化）：按 pid 接管 PTY——回放缓冲 + 实时流 + 交互写入，
    // 全套复用 Terminal 面板的 AdoptedPtyView（含回放/实时流 totalLen 对齐去重）。
    // 物理色主题 + 11px 字号与 TerminalSessionView 完全一致——修复"画板上两种终端长相不同"
    // （此前 AdoptedPtyView 跟随应用主题，日间=浅色，与永远深色的用户终端并排形成两套视觉）
    return (
      <div className="nowheel nodrag relative h-full w-full overflow-hidden rounded-b-[5px] bg-[#101014]">
        <AiCommandKillButton pid={aiPid} onGraduate={() => clearNodeAiPid(nodeId)} />
        <AdoptedPtyView pid={aiPid} name={title ?? 'AI 命令'} active theme={TERM_PHYS_THEME} fontSize={11} onDead={() => clearNodeAiPid(nodeId)} />
      </div>
    )
  }
  return <TerminalSessionView nodeId={nodeId} sessionId={sessionId} />
}

/** AI 命令右上角操作（双态）：
 *  运行中 = 结束按钮（kill → 主进程 pty:killAi → exit 事件 → buffers[pid].exited=true）
 *  已退出 = 转交互按钮（毕业：清 aiPid 落回 TerminalSessionView，死 PTY 不再挡住键盘）
 *  不自动毕业的原因：退出瞬间的报错/尾输出有查看价值，去留交给用户判断 */
function AiCommandKillButton({ pid, onGraduate }: { pid: number; onGraduate: () => void }) {
  const exited = useCommandOutputStore((s) => s.buffers[pid]?.exited === true)
  const [busy, setBusy] = useState(false)
  if (exited) {
    return (
      <button
        onClick={onGraduate}
        className="nodrag nowheel absolute right-1.5 top-1.5 z-10 flex h-5 items-center gap-1 rounded border border-white/10 bg-white/10 px-1.5 text-[10px] text-white/70 backdrop-blur transition-colors hover:bg-white/20 hover:text-white"
        title="命令已结束——转为可输入的交互终端（当前输出将被新会话替换）"
      >
        <SquareTerminal className="h-2.5 w-2.5" />
        转交互
      </button>
    )
  }
  return (
    <button
      onClick={() => {
        setBusy(true)
        void desktopApi()
          ?.killCommandPty(pid)
          .catch(() => {})
          .finally(() => setBusy(false))
      }}
      disabled={busy}
      className="nodrag nowheel absolute right-1.5 top-1.5 z-10 flex h-5 items-center gap-1 rounded border border-white/10 bg-white/10 px-1.5 text-[10px] text-white/70 backdrop-blur transition-colors hover:bg-zy-danger/80 hover:text-white disabled:opacity-50"
      title="结束此命令进程"
    >
      <Square className="h-2.5 w-2.5" />
      {busy ? '结束中…' : '结束'}
    </button>
  )
}

function TerminalSessionView({ nodeId, sessionId }: { nodeId: string; sessionId?: string }) {
  const containerRef = useRef<HTMLDivElement>(null)
  /** 锁定的会话 id：首挂载锁定（prop 优先），生成写回不再触发 effect 重跑。
   *  旧实现 deps 含 sessionId：setNodeSessionId 写回 data → prop 变化 → effect 重跑
   *  → 旧 term 在 open 后立即 dispose，xterm 内部排队的 Viewport.syncScrollArea
   *  读已释放的 _renderService.dimensions 抛 TypeError（新建终端必现，R70 修复） */
  const effSidRef = useRef<string | null>(sessionId ?? null)

  useEffect(() => {
    if (!containerRef.current) return
    const api = desktopApi()

    const term = new XTerm({
      theme: TERM_PHYS_THEME,
      fontSize: 11,
      fontFamily: 'JetBrains Mono, Consolas, Menlo, monospace',
      cursorBlink: true,
      scrollback: 4000,
      convertEol: false,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)

    // 卸载守卫：resolve 后写入已销毁的 xterm 会触发内部渲染服务读取已释放的 dimensions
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
      try { fit.fit() } catch { /* 首帧布局未稳，忽略 */ }

      if (!api) {
        // 纯浏览器 dev：画板终端不可用（PRD §10：AI/终端能力仅 Electron 端）
        // 2026-10：附后台配置的下载地址（无配置则仅文案）
        const dl = useUpdateStore.getState().downloadUrl
        term.writeln('\x1b[1;34m知钥AI Terminal\x1b[0m')
        term.writeln('\x1b[2m交互式终端需要知钥AI桌面版（浏览器沙箱限制）。\x1b[0m')
        term.writeln(dl ? `\x1b[4;34m${dl}\x1b[0m` : '\x1b[2m请联系管理员获取桌面版下载地址\x1b[0m')
        return
      }

      // 会话 id：锁定值优先（节点 data 或首挂载生成，见 effSidRef 注释）；
      // 写回 data 后本 effect 不重跑（deps 仅 nodeId），term 实例稳定复用
      const sid = effSidRef.current ?? (() => {
        const s = `term_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
        effSidRef.current = s
        return s
      })()
      if (!sessionId) {
        useBoardStore.getState().setNodeSessionId(nodeId, sid)
        if (!useSessionStore.getState().terminals.some((t) => t.sessionId === sid)) {
          useSessionStore.getState().registerTerminal(sid, '终端会话')
        }
      }

      const cwd = useAppStore.getState().project?.rootPath || '.'

      // 会话复用：已存在（关闭重开/应用重启）→ 回放 scrollback + 续流；不存在 → 新建
      api.ptyReplay(sid)
        .then((replay) => {
          if (disposed) return
          if (replay) {
            if (replay.scrollback) term.write(replay.scrollback)
            if (!replay.alive) {
              term.writeln(`\x1b[2m[进程已退出，exit_code=${replay.exitCode ?? 0} · 可在侧栏会话区重启]\x1b[0m`)
            } else {
              try { void api.ptyResize(sid, term.cols, term.rows) } catch { /* */ }
            }
          } else {
            api.ptyCreate(sid, cwd, { cols: term.cols, rows: term.rows }).catch((e: Error) => {
              if (disposed) return
              term.writeln(`\x1b[31mPTY 创建失败: ${e.message}\x1b[0m`)
            })
          }
        })
        .catch(() => {
          if (disposed) return
          term.writeln('\x1b[31m终端会话查询失败\x1b[0m')
        })

      // PTY 输出 → xterm（带颜色，source=user 限本会话）
      const unsubData = api.onPtyData((d) => {
        if (d.source === 'user' && d.sessionId === sid) term.write(d.chunk)
      })
      // 退出 → 尾行提示 + 会话注册表标记
      const unsubExit = api.onPtyExit((d) => {
        if (d.sessionId === sid) {
          term.writeln(`\x1b[2m[进程已退出，exit_code=${d.exitCode}]\x1b[0m`)
          useSessionStore.getState().markExited(sid, d.exitCode)
        }
      })
      // 键盘输入 → PTY
      const input = term.onData((data) => {
        void api.ptyWrite(sid, data)
      })
      // 节点 resize → 终端尺寸同步
      const ro = new ResizeObserver(() => {
        try {
          fit.fit()
          void api.ptyResize(sid, term.cols, term.rows)
        } catch { /* */ }
      })
      ro.observe(containerRef.current)

      cleanupFn = () => {
        input.dispose()
        unsubData()
        unsubExit()
        ro.disconnect()
        // 关闭节点 ≠ 杀进程：不 ptyKill，会话留在主进程注册表（侧栏绿点仍在）
      }
    }

    rafId = requestAnimationFrame(init)
    return () => {
      disposed = true
      cancelAnimationFrame(rafId)
      cleanupFn?.()
      term.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeId])

  return (
    <div
      ref={containerRef}
      className="nowheel nodrag h-full w-full overflow-hidden rounded-b-[5px] bg-[#101014]"
      aria-label="终端会话"
    />
  )
}
