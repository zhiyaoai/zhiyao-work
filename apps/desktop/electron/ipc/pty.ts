/**
 * PTY 域 IPC(P1-9 自 main.ts 机械拆分,零逻辑变更):
 * - AI 命令 PTY 池(aiPtySessions + 孤儿清理 cleanupOrphanPtys)
 * - 用户终端持久 PTY 池(userPtySessions,scrollback 环形缓冲)
 * - 通道 12 个:pty:* 8 个(killAi/create/write/resize/kill/dispose/replay/list)
 *   + shell:* 4 个(runCommandPty/adoptCommandPty/writeAiPty/resizeAiPty)
 */
import { ipcMain, app } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { exec } from 'node:child_process'
import { createRequire } from 'node:module'

// node-pty 是 CJS 模块，在 ESM 上下文中用 createRequire 加载
const require = createRequire(import.meta.url)
const pty = require('node-pty') as typeof import('node-pty')
// 类型修复辅助：node-pty 4.x 类型未收录 windowsHide（运行时已生效），
// spawn options 收窄到 IPtyForkOptions 后再叠加扩展项
type PtySpawnOptions = import('node-pty').IPtyForkOptions | import('node-pty').IWindowsPtyForkOptions

// 命令分类策略单一来源（与渲染进程 tools.ts 共用，防双份正则漂移导致 dev server 被误杀）
import { classifyRunCommand } from '../../src/shared/commandPatterns'
// 命令沙箱环境变量过滤：AI PTY 执行时移除敏感环境变量，防密钥泄露
import { buildSandboxEnv } from '../sandboxEnv'

// ============ IPC: PTY 命令执行 ============

/** AI 命令 PTY 执行结果 */
interface PtyResult {
  rawOutput: string
  exitCode: number
  processId: number
  timedOut: boolean
  /** 停滞超时（5s 无新输出，命令卡在交互式提示被强制终止）。
   * 与 timedOut 区分：timedOut 也可能是长期运行命令（如 dev server）的正常超时；
   * stalled=true 表示命令异常卡住，已被 kill，AI 应换用非交互参数重试。 */
  stalled: boolean
  /** 命令仍在运行未被 kill（安装/构建/dev server 类保活命令超时后进程保留）。
   * 终端可接管查看（adoptCommandPty），停止按钮仍可 kill。 */
  stillRunning?: boolean
  /** 命令因交互式提示停滞被 kill 时为 true（提示 AI 换用非交互参数重试）。
   * 仅在 stalled=true 且进程仍存活（确认卡在交互等待）时设置。 */
  interactive?: boolean
}

/** AI 临时 PTY 会话映射。
 * 命令执行完自动清理；保活命令（安装/构建/dev server）超时 resolve 后仍保留在映射中，
 * 供终端接管（adoptCommandPty 回放缓冲 + 实时流）、交互写入（writeAiPty）与手动 kill。
 * dead=true 表示进程已退出但会话保留（30s 延迟清理）：短命令（mkdir/echo）的生命周期
 * 常短于渲染端「开节点→挂载→adopt」往返，立即删 session 会让 adopt 落空、输出整体丢失。 */
const AI_DEAD_SESSION_TTL = 30_000
const aiPtySessions = new Map<number, { pty: import('node-pty').IPty; timer: NodeJS.Timeout; getBuffer: () => string; getTotal: () => number; command: string; dead?: boolean }>()

/** 用户终端持久 PTY 会话映射（C3 会话注册表：scrollback 环形缓冲 + 存活状态） */
const PTY_SCROLLBACK_MAX = 200 * 1024
const userPtySessions = new Map<string, { pty: import('node-pty').IPty, cwd: string, scrollback: string, alive: boolean, exitCode: number | null }>()

// ============ PTY 孤儿进程清理 ============
// 窗口崩溃或被强杀时 before-quit 不触发，PTY 子进程会残留为孤儿；
// 用 pid 文件记录所有活跃 PTY pid，下次启动时据此清理。

/** PTY pid 文件路径（存于 userData 目录，跨会话持久） */
function ptyPidFile(): string {
  return path.join(app.getPath('userData'), 'pty-pids.json')
}

/** 记录 pid 到 pid 文件（同步写入；PTY spawn 非热路径，可接受同步 I/O） */
function recordPtyPid(pid: number): void {
  try {
    const file = ptyPidFile()
    let pids: number[] = []
    try { pids = JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { /* 首次启动或文件损坏，按空列表处理 */ }
    if (!pids.includes(pid)) {
      pids.push(pid)
      fs.writeFileSync(file, JSON.stringify(pids), 'utf-8')
    }
  } catch { /* pid 文件写入失败不影响主流程 */ }
}

/** 从 pid 文件移除已退出的 pid */
function unrecordPtyPid(pid: number): void {
  try {
    const file = ptyPidFile()
    let pids: number[] = []
    try { pids = JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { return }
    const filtered = pids.filter(p => p !== pid)
    if (filtered.length !== pids.length) {
      fs.writeFileSync(file, JSON.stringify(filtered), 'utf-8')
    }
  } catch { /* ignore */ }
}

/** 启动时清理上次残留的 PTY 孤儿进程（窗口崩溃/强杀时不触发 before-quit） */
export function cleanupOrphanPtys(): void {
  let pids: number[] = []
  try {
    pids = JSON.parse(fs.readFileSync(ptyPidFile(), 'utf-8'))
  } catch { return } // 无 pid 文件，首次启动
  for (const pid of pids) {
    if (process.platform === 'win32') {
      // Windows：taskkill /T /F 强杀进程树（PTY 子进程可能再 spawn 子进程）
      try { exec(`taskkill /PID ${pid} /T /F`, () => { /* ignore */ }) } catch { /* ignore */ }
    } else {
      // Unix：发 SIGTERM，给子进程清理机会
      try { process.kill(pid, 'SIGTERM') } catch { /* 进程已退出，忽略 */ }
    }
  }
  // 清空 pid 文件，本次启动会由 recordPtyPid 重新记录
  try { fs.writeFileSync(ptyPidFile(), '[]', 'utf-8') } catch { /* ignore */ }
}

// ============ IPC 注册 ============

/** 注册 PTY 域 IPC（pty:* 8 个 + shell:* 4 个，共 12 个通道） */
export function registerPtyIpc(): void {
  /**
   * AI 工具调用：临时 PTY 会话
   * 命令执行完即销毁，输出收集后返回给 AI（剥离 ANSI），同时实时推送带颜色的原始流给终端
   */
  ipcMain.handle('shell:runCommandPty', async (
    event,
    command: string,
    cwd: string,
    options?: { cols?: number; rows?: number; timeout?: number }
  ): Promise<PtyResult> => {
    return new Promise((resolve) => {
      const isWin = process.platform === 'win32'
      const shell = isWin ? 'powershell.exe' : (process.env.SHELL || '/bin/bash')
      const shellArgs = isWin
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-c', command]

      // 工作目录安全校验：拒绝在系统敏感目录执行命令，避免 AI 误操作破坏系统
      // 命中即返回错误，不启动 PTY 进程
      const SYSTEM_DIRS = isWin
        ? /^[A-Za-z]:\\(Windows|System32|Program Files|Program Files \(86\)|ProgramData)?\\?$/i
        : /^\/(etc|usr|var|bin|sbin|root|boot|proc|sys|dev)?\/?$/
      if (cwd && SYSTEM_DIRS.test(cwd)) {
        resolve({
          rawOutput: `[拒绝执行] 工作目录指向系统敏感位置: ${cwd}`,
          exitCode: -1, processId: -1, timedOut: false, stalled: false,
        })
        return
      }

      let ptyProcess
      try {
        // 沙箱环境变量：移除 API Key/密钥等敏感变量，防止 AI 通过 printenv 读取
        const sandboxEnv = buildSandboxEnv(
          { ...process.env } as Record<string, string>,
          cwd || undefined,
        )
        ptyProcess = pty.spawn(shell, shellArgs, {
          name: 'xterm-256color',
          cols: options?.cols ?? 120,
          rows: options?.rows ?? 30,
          cwd: cwd || undefined,
          env: sandboxEnv,
          // Windows：隐藏 conhost 控制台窗口（不设默认弹出，桌面出现外部终端窗口的根因）
          ...(process.platform === 'win32' ? { windowsHide: true } : {}),
        } as PtySpawnOptions)
      } catch (e) {
        resolve({
          rawOutput: `[启动失败] 无法创建 PTY 进程: ${(e as Error).message}`,
          exitCode: -1, processId: -1, timedOut: false, stalled: false,
        })
        return
      }

      const pid = ptyProcess.pid
      // 记录 pid 到 pid 文件，供下次启动清理孤儿进程（窗口崩溃时不触发 before-quit）
      recordPtyPid(pid)
      // 环形缓冲：dev server 长跑时输出无上限累积会导致主进程内存膨胀、
      // adopt 全量回放冻结 UI。只保留最新 1MB；totalChars 是单调累计计数器（不随裁剪回退），
      // 渲染端用 baseOffset = totalChars - rawBuffer.length 换算回放/实时流的重叠区间。
      let rawBuffer = ''
      let totalChars = 0
      const RAW_BUFFER_MAX = 1024 * 1024
      let resolved = false
      /** 最后收到输出的时间戳，用于停滞检测 */
      let lastOutputTime = Date.now()
      /** 输出停滞检测定时器：无新输出且命令未退出 → 快速返回，避免交互式提示卡满 120s */
      let stallTimer: ReturnType<typeof setTimeout> | null = null
      // 停滞超时与保活策略来自共享单一来源（src/shared/commandPatterns.ts）：
      // - install/compile：60s 停滞窗口（依赖解析/冷启动静默是常态）+ 保活
      // - long-run（dev server/watch）：30s 停滞窗口 + 保活
      // - normal：30s 停滞 + 保活（对齐 Trae：不因无输出 kill 秒退命令；总超时 60s 兜底回收）
      const policy = classifyRunCommand(command)
      const STALL_TIMEOUT = policy.stallMs
      const KEEP_ALIVE = policy.keepAlive

      /** 重置停滞检测定时器：每次收到新输出时调用 */
      const resetStallTimer = () => {
        // 已 resolve（保活超时返回）后进程仍在输出：输出继续推给前端，但不再需要停滞判定，
        // 避免重启的定时器在进程退出后仍持有 rawBuffer 闭包引用（延迟 GC）
        if (resolved) return
        lastOutputTime = Date.now()
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => {
          // 停滞检测触发：命令未退出且超时无新输出
          if (!resolved) {
            // 检查是否真的停滞：从最后输出到现在已过 STALL_TIMEOUT
            const elapsed = Date.now() - lastOutputTime
            if (elapsed >= STALL_TIMEOUT) {
              // Windows conpty 已知问题：onExit 可能延迟数秒甚至不触发，
              // 进程实际已退出却被误判为停滞。先做一次存活重检 + 短宽限等待，
              // 给 conpty 的退出信号留出传递窗口，避免秒退命令被当交互卡死 kill。
              const recheckExit = (graceMs: number, onStillAlive: () => void) => {
                let alive = false
                try { process.kill(pid, 0); alive = true } catch { /* 已退出 */ }
                if (!alive) {
                  // 进程已退出但 onExit 未触发 — 视为正常完成
                  if (!resolved) {
                    resolved = true
                    if (stallTimer) clearTimeout(stallTimer)
                    console.log(`[PTY] 输出停滞 ${elapsed}ms，但进程已退出（onExit 未触发），视为正常完成 pid=${pid}`)
                    aiPtySessions.delete(pid)
                    unrecordPtyPid(pid)
                    resolve({ rawOutput: rawBuffer, exitCode: 0, processId: pid, timedOut: false, stalled: false })
                  }
                  return
                }
                // 仍存活：若还有宽限时间，短暂等待后重检（覆盖 conpty 退出信号延迟窗口）
                if (graceMs > 0) {
                  setTimeout(() => recheckExit(graceMs - 500, onStillAlive), 500)
                } else {
                  onStillAlive()
                }
              }

              if (KEEP_ALIVE) {
                // 保活：不 kill，进程继续跑（输出继续推送，终端可接管交互）
                console.log(`[PTY] 输出停滞 ${elapsed}ms（保活命令），进程保留运行 pid=${pid}`)
                resolved = true
                if (stallTimer) clearTimeout(stallTimer)
                if (timer) clearTimeout(timer)
                resolve({ rawOutput: rawBuffer, exitCode: -999, processId: pid, timedOut: true, stalled: false, stillRunning: true })
              } else {
                // 非保活命令：先经宽限重检确认进程确实存活再 kill（防 conpty 退出延迟误杀）
                recheckExit(2000, () => {
                  if (!resolved) {
                    resolved = true
                    if (stallTimer) clearTimeout(stallTimer)
                    console.log(`[PTY] 输出停滞 ${elapsed}ms（进程确仍存活，疑似交互提示），kill pid=${pid}`)
                    try { ptyProcess.kill() } catch { /* 已退出 */ }
                    aiPtySessions.delete(pid)
                    unrecordPtyPid(pid)
                    resolve({ rawOutput: rawBuffer, exitCode: -999, processId: pid, timedOut: true, stalled: true, interactive: true })
                  }
                })
              }
            }
          }
        }, STALL_TIMEOUT)
      }

      // 收集输出 + 实时推送给前端（Terminal 可同步显示带颜色的输出）
      // 不做交互式提示自动响应：把输出原样返回给 AI，AI 看到交互提示后自己决策
      // （换非交互参数重试 / 用管道喂入输入 / 改用 create_file 手动创建）
      ptyProcess.onData((chunk: string) => {
        // 单调累计计数（即使缓冲裁剪也不回退），供渲染端对齐回放/实时流
        totalChars += chunk.length
        rawBuffer += chunk
        // 环形裁剪：只保留最新 1MB（full buffer 回放 1MB 对 xterm 也是安全的量级）
        if (rawBuffer.length > RAW_BUFFER_MAX) {
          rawBuffer = rawBuffer.slice(-RAW_BUFFER_MAX)
        }
        // 重置停滞检测定时器：有新输出说明命令仍在活跃执行
        resetStallTimer()
        try {
          if (!event.sender.isDestroyed()) {
            // 推送前剥离 OSC 8 超链接注入：恶意输出可注入 ESC ] 8 ;; URI BEL
            // 让点击终端中的"链接"触发 shell 命令。WebLinksAddon 已做白名单，
            // 但深度防御：在源头过滤 OSC 8，仅保留 xterm 自动检测的纯文本 URL。
            // OSC 8 格式：ESC ] 8 ;params;URI BEL 或 ESC ] 8 ;params;URI ESC \
            const sanitizedChunk = chunk.replace(
              /\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g, '',
            )
            // totalLen = 本次推送后的单调累计字符数（非 buffer 长度）：AdoptedPtyView 用它
            // 与 baseOffset（adopt 返回）换算重叠区间，消除回放/实时流重复输出
            event.sender.send('pty:data', { pid, chunk: sanitizedChunk, source: 'ai' as const, totalLen: totalChars })
          }
        } catch { /* sender 已销毁 */ }
      })

      ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
        // 标记 dead 并延迟清理（30s）：保留 buffer 供终端 adopt 回放（短命令输出不丢）；
        // writeAiPty/resizeAiPty 对 dead 会话拒绝写入，killAi 幂等清理
        const session = aiPtySessions.get(pid)
        if (session) {
          clearTimeout(session.timer)
          session.dead = true
          setTimeout(() => aiPtySessions.delete(pid), AI_DEAD_SESSION_TTL).unref?.()
        }
        unrecordPtyPid(pid)
        // 无条件通知渲染端：终端池化的 exited 标记（空闲复用判定）、画板「结束/转交互」
        // 按钮态、侧栏存活点全依赖此事件。此前仅保活超时路径（resolved=true 分支）发送，
        // 正常命令退出渲染端永远收不到 → exited 全员失真 → 每条新命令都判"无空闲终端"另开节点。
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('pty:exit', { pid, exitCode })
          }
        } catch { /* sender 已销毁 */ }
        if (!resolved) {
          resolved = true
          // 清理停滞检测定时器
          if (stallTimer) clearTimeout(stallTimer)
          resolve({ rawOutput: rawBuffer, exitCode, processId: pid, timedOut: false, stalled: false })
        } else {
          // 已 resolve（保活命令先超时返回、进程随后自然退出）：退出通知已由上方统一发送
          if (stallTimer) clearTimeout(stallTimer)
        }
      })

      // 总超时处理：timeout 由调用方按 policy.timeoutMs 传入（normal=60s / install·compile=300s / long-run=15s）
      const timeout = options?.timeout ?? 120000
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true
          // 清理停滞检测定时器
          if (stallTimer) clearTimeout(stallTimer)
          if (KEEP_ALIVE) {
            // 保活：总超时也不 kill（安装/normal 都可能因 conpty 退出延迟或长静默需保留），进程保留
            console.log(`[PTY] 总超时 ${timeout}ms（保活命令），进程保留运行 pid=${pid}`)
            resolve({ rawOutput: rawBuffer, exitCode: -999, processId: pid, timedOut: true, stalled: false, stillRunning: true })
          } else {
            try { ptyProcess.kill() } catch { /* 已退出 */ }
            aiPtySessions.delete(pid)
            unrecordPtyPid(pid)
            resolve({ rawOutput: rawBuffer, exitCode: -999, processId: pid, timedOut: true, stalled: false })
          }
        }
      }, timeout)
      // 会话带 buffer/计数器访问器与命令文本：保活超时后终端可接管（回放缓冲 + 实时流 + 交互写入）
      aiPtySessions.set(pid, { pty: ptyProcess, timer, getBuffer: () => rawBuffer, getTotal: () => totalChars, command })

      // 命令启动即通知渲染进程（前端据此自动在画板开「AI 命令」终端节点，
      // 实时可见 AI 在跑什么——run_command 不再是无头执行；见 tools.ts run_command case）
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('pty:aiStarted', { pid, command })
        }
      } catch { /* sender 已销毁 */ }

      // 启动停滞检测：命令启动后开始监控输出活跃度
      resetStallTimer()
    })
  })

  /** 终止 AI 命令 PTY（含保活命令：用户点击"停止"时调用）。dead 会话幂等清理。 */
  ipcMain.handle('pty:killAi', async (_event, pid: number): Promise<boolean> => {
    const session = aiPtySessions.get(pid)
    if (!session) return false
    clearTimeout(session.timer)
    if (session.dead) {
      // 进程已退出（延迟清理窗口内）：直接清会话，幂等返回成功
      aiPtySessions.delete(pid)
      unrecordPtyPid(pid)
      return true
    }
    try {
      session.pty.kill()
      aiPtySessions.delete(pid)
      unrecordPtyPid(pid)
      return true
    } catch { return false }
  })

  /** 接管 AI 命令 PTY（对标 Trae：AI 命令可在终端中查看与交互）。
   * 返回已积累的完整输出缓冲（终端从头回放）。exited=true 表示进程已退出（dead 会话
   * 保留 30s 供回放）——渲染端据此显示退出提示而非触发"毕业"（毕业会丢掉本次输出）。 */
  ipcMain.handle('shell:adoptCommandPty', async (_event, pid: number): Promise<{ ok: boolean; buffer: string; command: string; totalLen: number; exited: boolean }> => {
    const session = aiPtySessions.get(pid)
    if (!session) return { ok: false, buffer: '', command: '', totalLen: 0, exited: true }
    // buffer 与 totalLen 在同一同步块内捕获（主进程单线程 → 原子）：
    // 渲染端 baseOffset = totalLen - buffer.length，用于回放/实时流重叠换算
    return { ok: true, buffer: session.getBuffer(), command: session.command, totalLen: session.getTotal(), exited: session.dead === true }
  })

  /** 向接管中的 AI 命令 PTY 写入数据（终端交互，如回答安装提示）。dead 会话拒绝写入。 */
  ipcMain.handle('shell:writeAiPty', async (_event, pid: number, data: string): Promise<boolean> => {
    const session = aiPtySessions.get(pid)
    if (!session || session.dead) return false
    try { session.pty.write(data); return true } catch { return false }
  })

  /** 调整接管中的 AI 命令 PTY 尺寸（终端 resize 时同步，保证输出换行正确）。dead 会话拒绝。 */
  ipcMain.handle('shell:resizeAiPty', async (_event, pid: number, cols: number, rows: number): Promise<boolean> => {
    const session = aiPtySessions.get(pid)
    if (!session || session.dead) return false
    try { session.pty.resize(cols, rows); return true } catch { return false }
  })

  // ============ PTY: 用户终端持久会话 ============

  /** 创建持久 PTY 会话（用户终端；sandbox=true 时为 AI 长驻会话——过滤敏感环境变量） */
  ipcMain.handle('pty:create', async (
    event,
    sessionId: string,
    cwd: string,
    options?: { cols?: number; rows?: number; sandbox?: boolean }
  ): Promise<{ pid: number; cwd: string }> => {
    const isWin = process.platform === 'win32'
    const shell = isWin ? 'powershell.exe' : (process.env.SHELL || '/bin/bash')
    const shellArgs = isWin ? ['-NoLogo'] : []

    // 环境策略：用户终端完整继承主进程环境（与桌面终端同权——过滤会造成 PATHEXT/
    // PSModulePath/PROCESSOR_* 等大量系统变量缺失，python 等命令行为与系统不一致）；
    // 仅 AI 发起的会话（terminal_run，sandbox=true）走沙箱过滤防密钥泄露
    const env = options?.sandbox
      ? buildSandboxEnv({ ...process.env } as Record<string, string>, cwd || undefined)
      : ({ ...process.env } as Record<string, string>)
    const ptyProcess = pty.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols: options?.cols ?? 120,
      rows: options?.rows ?? 30,
      cwd: cwd || undefined,
      env,
      // Windows：隐藏 conhost 控制台窗口（同 AI 命令 PTY，防桌面弹外部终端）
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    } as PtySpawnOptions)

    const pid = ptyProcess.pid
    // 记录 pid 到 pid 文件，供下次启动清理孤儿进程
    recordPtyPid(pid)

    // PTY 输出 → 前端 xterm.js（带颜色）+ scrollback 环形缓冲（重开回放，PRD §6.2）
    ptyProcess.onData((chunk: string) => {
      const entry = userPtySessions.get(sessionId)
      if (entry) {
        entry.scrollback = (entry.scrollback + chunk).slice(-PTY_SCROLLBACK_MAX)
      }
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('pty:data', { pid, chunk, source: 'user' as const, sessionId })
        }
      } catch { /* */ }
    })

    // 退出：标记存活状态并保留 entry（会话注册表语义——已退出仍可查询/回放），
    // 不再 delete：侧栏显示「已退出」，重开节点可看到历史输出
    ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('pty:exit', { pid, exitCode, sessionId })
        }
      } catch { /* */ }
      const entry = userPtySessions.get(sessionId)
      if (entry) {
        entry.alive = false
        entry.exitCode = exitCode
      }
      unrecordPtyPid(pid)
    })

    userPtySessions.set(sessionId, { pty: ptyProcess, cwd, scrollback: '', alive: true, exitCode: null })
    return { pid, cwd }
  })

  /** 用户终端：写入数据（键盘输入）——死会话拒绝写入 */
  ipcMain.handle('pty:write', async (_event, sessionId: string, data: string): Promise<boolean> => {
    const session = userPtySessions.get(sessionId)
    if (!session || !session.alive) return false
    try {
      session.pty.write(data)
      return true
    } catch { return false }
  })

  /** 用户终端：调整大小 */
  ipcMain.handle('pty:resize', async (_event, sessionId: string, cols: number, rows: number): Promise<boolean> => {
    const session = userPtySessions.get(sessionId)
    if (!session) return false
    try {
      session.pty.resize(cols, rows)
      return true
    } catch { return false }
  })

  /** 用户终端：销毁会话（保留注册表条目，onExit 回调标记 alive=false） */
  ipcMain.handle('pty:kill', async (_event, sessionId: string): Promise<boolean> => {
    const session = userPtySessions.get(sessionId)
    if (!session || !session.alive) return false
    try {
      session.pty.kill()
      return true
    } catch { return false }
  })

  /** 用户终端：结束进程并从注册表删除条目（用户显式删除会话；onExit 已挂在 pty 上，删除条目后回调安全 no-op） */
  ipcMain.handle('pty:dispose', async (_event, sessionId: string): Promise<boolean> => {
    const session = userPtySessions.get(sessionId)
    if (!session) return false
    userPtySessions.delete(sessionId)
    if (session.alive) {
      try { session.pty.kill() } catch { /* 进程已退出 */ }
    }
    return true
  })

  /** 用户终端：重开回放——返回 scrollback 与存活状态（关闭节点 ≠ 杀进程，PRD §5.6） */
  ipcMain.handle('pty:replay', async (_event, sessionId: string): Promise<{ scrollback: string; alive: boolean; exitCode: number | null; cwd: string; pid: number } | null> => {
    const s = userPtySessions.get(sessionId)
    if (!s) return null
    return { scrollback: s.scrollback, alive: s.alive, exitCode: s.exitCode, cwd: s.cwd, pid: s.pty.pid }
  })

  /** 用户终端：会话注册表镜像（侧栏会话区数据源，PRD §6.2） */
  ipcMain.handle('pty:list', async (): Promise<Array<{ sessionId: string; pid: number; alive: boolean; exitCode: number | null; cwd: string }>> => {
    return Array.from(userPtySessions.entries()).map(([sessionId, s]) => ({
      sessionId,
      pid: s.pty.pid,
      alive: s.alive,
      exitCode: s.exitCode,
      cwd: s.cwd,
    }))
  })
}

/** 应用退出前终止所有 PTY 会话并清空 pid 文件（main.ts before-quit 调用） */
export function disposeAllPtySessions(): void {
  // 清理 AI 临时 PTY 会话
  for (const [pid, session] of aiPtySessions) {
    try {
      clearTimeout(session.timer)
      session.pty.kill()
    } catch { /* ignore */ }
    aiPtySessions.delete(pid)
  }
  // 清理用户终端持久 PTY 会话
  for (const [sessionId, session] of userPtySessions) {
    try {
      session.pty.kill()
    } catch { /* ignore */ }
    userPtySessions.delete(sessionId)
  }
  // 正常退出时清空 pid 文件，避免下次启动误杀已正常退出的进程
  try { fs.writeFileSync(ptyPidFile(), '[]', 'utf-8') } catch { /* ignore */ }
}
