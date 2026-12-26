/**
 * 终端组（后台「终端」分组，5 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * terminal_run / read_terminal / run_command / get_errors / git_changes
 *
 * run_command / terminal_run 走命令审批（classifyCommand 分级 + requestCommandApproval
 * 串行队列，实现在 lib/tools/commandApproval.ts）。
 */

import { useAppStore } from '@/store/useAppStore'
import { useAIStore } from '@/store/useAIStore'
import { classifyRunCommand } from '@/shared/commandPatterns'
import { classifyCommand, requestCommandApproval, translateLinuxToWindows } from '@/lib/tools/commandApproval'
import { argStr, debugLog, failResult, makeMetaLine, stripAnsiCodes, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'

export const TERMINAL_TOOLS = [
  'terminal_run',
  'read_terminal',
  'run_command',
  'run_tests',
  'get_errors',
  'git_changes',
] as const

/** 终端组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function terminalHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'terminal_run': {
        // AI 新建终端会话执行命令（PRD §6.2 扩展）：命令在画板终端节点实时流式可见
        // ——用户直观看到 AI 在跑什么；长驻进程（dev server 等）输出进 scrollback，
        // 后续 read_terminal 轮询读取。与 run_command 的区别：run_command 阻塞收集 stdout
        // 适合短命令；terminal_run 立即返回，交互/长驻进程走会话通道。
        const command = (argStr(args, 'command') ?? '').replace(/`/g, '').trim()
        if (!command) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 command 参数', summary,
        })
        const tSlot = resolveSlot()
        const tProject = tSlot.project
        if (!tProject) return failResult({
          tool, target: command, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，没有可执行命令的工作目录。', summary,
        })
        const tCwd = tProject?.rootPath || tProject?.name || (await useAppStore.getState().getEffectiveCwd()) || '.'

        const api = (window as unknown as {
          desktopAPI?: {
            ptyCreate: (sid: string, cwd: string, opts?: { cols?: number; rows?: number; sandbox?: boolean }) => Promise<{ pid: number; cwd: string }>
            ptyWrite: (sid: string, data: string) => Promise<boolean>
          }
        }).desktopAPI
        if (!api) return failResult({
          tool, target: command, category: 'not_supported', err_code: 'E_NO_ELECTRON',
          message: '终端会话需要知钥AI桌面环境。', summary,
        })

        // 安全分级：与 run_command 完全同规则，防止 terminal_run 成为绕过审批的通道
        const tApproval = useAIStore.getState().approvalMode
        const tOrigLevel = classifyCommand(command)
        const tLevel = classifyCommand(command, tApproval)
        if (tLevel === 'dangerous') {
          return failResult({
            tool, target: command, category: 'rejected', err_code: 'E_DANGEROUS_COMMAND',
            message: `危险命令已拒绝执行: ${command}`, summary,
            ext: { security_level: tOrigLevel },
          })
        }
        if (tLevel === 'modify') {
          const approved = await requestCommandApproval(command)
          if (!approved) {
            const result = failResult({
              tool, target: command, category: 'rejected', err_code: 'E_COMMAND_REJECTED',
              message: '用户拒绝执行该命令（modify 级，需人工审批）。', summary,
              ext: { security_level: tLevel },
            })
            result.command = command
            result.approvalStatus = 'rejected'
            return result
          }
        }
        // Windows 上 bash 风格命令翻译为 PowerShell（与 run_command 同规则）
        let tCommand = command
        if (navigator.platform.toLowerCase().includes('win')) {
          tCommand = translateLinuxToWindows(tCommand)
        }

        const sid = `term_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
        try {
          // sandbox: true——AI 发起的会话走沙箱环境（过滤敏感变量），用户手动终端不受影响
          await api.ptyCreate(sid, tCwd, { cols: 100, rows: 30, sandbox: true })
          await api.ptyWrite(sid, `${tCommand}\r`)
        } catch (e) {
          return failResult({
            tool, target: command, category: 'failed', err_code: 'E_PTY_FAIL',
            message: `终端会话创建失败: ${e instanceof Error ? e.message : String(e)}`, summary,
          })
        }
        // 注册会话 + 画板自动开终端节点（用户实时看到命令输出流）
        const { useSessionStore } = await import('@/store/useSessionStore')
        useSessionStore.getState().registerTerminal(sid, `AI · ${command.slice(0, 24)}`)
        const { useBoardStore } = await import('@/store/useBoardStore')
        useBoardStore.getState().openTerminalNode(sid)

        return {
          tool, success: true,
          message: `命令已在画板终端会话执行（sessionId=${sid}）。输出持续累积在会话缓冲区，用 read_terminal(session_id="${sid}") 读取输出；长驻进程等几秒再读。`,
          summary: `terminal_run ${command}`,
          data: makeMetaLine({ tool, success: true, target: command, category: 'ran', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }),
        }
      }

      case 'read_terminal': {
        // 读取终端会话 scrollback（PRD §6.2）：AI 读 terminal_run / 用户手动会话的输出
        let sid = typeof args.session_id === 'string' ? args.session_id : (typeof args.sessionId === 'string' ? args.sessionId : '')
        if (!sid) {
          // 兜底：读最近一个会话（AI 不必每次记 sessionId）
          const { useSessionStore: sessStore } = await import('@/store/useSessionStore')
          const last = sessStore.getState().terminals.at(-1)
          if (!last) return failResult({
            tool, target: '', category: 'not_found', err_code: 'E_NO_SESSION',
            message: '当前没有任何终端会话。先用 terminal_run 创建。', summary,
          })
          sid = last.sessionId
        }
        const tailLines = typeof args.tail === 'number' ? Math.min(Math.max(Math.floor(args.tail), 1), 500) : 80
        const api2 = (window as unknown as {
          desktopAPI?: { ptyReplay: (sid: string) => Promise<{ scrollback: string; alive: boolean; exitCode: number | null; cwd: string; pid: number } | null> }
        }).desktopAPI
        if (!api2) return failResult({
          tool, target: sid, category: 'not_supported', err_code: 'E_NO_ELECTRON',
          message: '终端会话需要知钥AI桌面环境。', summary,
        })
        const replay = await api2.ptyReplay(sid)
        if (!replay) return failResult({
          tool, target: sid, category: 'not_found', err_code: 'E_NO_SESSION',
          message: `终端会话 ${sid} 不存在。用 terminal_run 创建会话，或不传 session_id 读取最近的会话。`, summary,
        })
        // 去除 ANSI 转义序列，取尾部 N 行（CSI 参数含 ?——\x1b[?25h 等私有模式序列，同 stripAnsiCodes P3 修复）
        const plain = replay.scrollback.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
        const allLines = plain.split('\n')
        const tail = allLines.slice(-tailLines).join('\n')
        // P1 修复（2026-10，复盘-7）：进程存活状态此前只在 message 文字里，
        // meta.ext 无结构化字段——AI 判断"还在下载还是已失败"需要确定性结论。
        // 现把 ptyReplay 的 alive/pid/exit_code 提升为 meta.ext 结构化事实字段。
        const meta: ToolMeta = {
          tool, success: true, target: sid, category: 'read',
          shown_chars: tail.length, shown_lines: Math.min(tailLines, allLines.length), total: plain.length, has_more: allLines.length > tailLines, next_offset: null, err_code: null,
          ext: {
            alive: replay.alive,
            pid: replay.pid,
            exit_code: replay.exitCode,
            cwd: replay.cwd,
            // 进程态三分类（事实陈述，AI 据此直接决策，无需再猜）：
            // running=进程在跑输出可能继续增长，再读可获新内容；
            // exited_ok=进程正常退出输出定格；exited_err=进程异常退出，输出定格且含错误
            process_state: replay.alive ? 'running' : (replay.exitCode === 0 ? 'exited_ok' : 'exited_err'),
          },
        }
        return {
          tool, success: true,
          message: `已读取会话 ${sid} 尾部输出（进程${replay.alive ? '仍在运行' : `已退出，exit_code=${replay.exitCode ?? 0}`}，pid=${replay.pid}）`,
          summary: `read_terminal ${sid}`,
          data: makeMetaLine(meta) + '\n' + tail,
        }
      }

      case 'run_command': {
        let command = (argStr(args, 'command') ?? '').replace(/`/g, '').trim()
        command = command.replace(/[,.]$/, '')
        if (!command) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 command 参数', summary,
        })

        const cmdSlot = resolveSlot()
        const project = cmdSlot.project
        // 无项目降级：用 fallback cwd 执行命令（画板模式对齐 Work/Code 旧行为）
        if (!project) return failResult({
          tool, target: command, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，没有可执行命令的工作目录。', summary,
        })
        // project.rootPath 优先；Work/Code 模式无项目时回退到默认工作目录
        const cwd = project?.rootPath || project?.name || (await useAppStore.getState().getEffectiveCwd()) || '.'

        // 命令安全分级必须在 Windows 翻译之前执行：
        // SAFE_PATTERNS / DANGEROUS_PATTERNS 面向原始 Linux 语法设计，
        // && → ; if ($?) {} 翻译后产生的 if 块不匹配任何安全模式，
        // 会导致 `ls && cat file` 等全 safe 复合命令在 Windows 上被误判为 modify（需审批）。
        const isWin = navigator.platform.toLowerCase().includes('win')
        const approvalMode = useAIStore.getState().approvalMode
        const originalLevel = classifyCommand(command)
        const level = classifyCommand(command, approvalMode)
        const trustBypass = approvalMode !== 'manual' && originalLevel !== 'safe' && level === 'safe'

        if (level === 'dangerous') {
          const result = failResult({
            tool, target: command, category: 'rejected', err_code: 'E_DANGEROUS_COMMAND',
            message: `危险命令已拒绝执行: ${command}`,
            summary: `${tool} ${command}`,
            ext: { security_level: level },
          })
          result.command = command
          result.approvalStatus = 'rejected'
          return result
        }

        // modify 级需人工审批（auto/full 模式下 modify 已降级为 safe，不会进入此分支，
        // 即自动审批/全部自动审批模式下 modify 级命令跳过 confirm 弹窗直接执行）
        if (level === 'modify') {
          const approved = await requestCommandApproval(command)
          if (!approved) {
            const result = failResult({
              tool, target: command, category: 'rejected', err_code: 'E_COMMAND_REJECTED',
              message: '用户拒绝执行该命令（modify 级，需人工审批）。',
              summary: `${tool} ${command}`,
              ext: { security_level: level },
            })
            result.command = command
            result.approvalStatus = 'rejected'
            return result
          }
        }

        // Windows 翻译在分级与审批之后执行：翻译后的 PowerShell 命令用于实际 PTY 执行
        if (isWin) {
          command = translateLinuxToWindows(command)
        }

        const cmdSummary = `${tool} ${command}`

        if (typeof window !== 'undefined' && 'desktopAPI' in window) {
          const desktopAPI = (window as Window & {
            desktopAPI: {
              runCommandPty: (cmd: string, cwd: string, opts?: { cols?: number; rows?: number; timeout?: number }) => Promise<{ rawOutput: string; exitCode: number; processId: number; timedOut: boolean; stalled: boolean; stillRunning?: boolean }>
              killCommandPty: (pid: number) => Promise<boolean>
              onPtyAiStarted: (cb: (data: { pid: number; command: string }) => void) => () => void
            }
          }).desktopAPI
          debugLog(`[run_command] PTY 执行: ${command}, cwd: ${cwd}, level: ${level}`)

          // 命令分类策略来自共享单一来源（src/shared/commandPatterns.ts，与主进程共用）：
          // 词表 + 超时/停滞/保活策略只在一处维护，杜绝双份正则漂移导致 dev server 被误杀。
          // - long-run（dev server/watch）：15s 快速超时让 AI 尽早看到启动日志（永不退出的命令等不到结束）
          // - install/compile：300s（依赖解析/冷启动编译的静默期是常态，不因超时中断）
          // - normal：60s（对齐 Trae：不再因 5s 无输出 kill 秒退命令；60s 总超时兜底回收真正卡死的命令）
          const policy = classifyRunCommand(command)
          const timeout = policy.timeoutMs
          if (policy.kind === 'long-run') {
            debugLog(`[run_command] 检测到长期运行命令（${policy.kind}），设置 ${timeout / 1000}s 快速超时让 AI 快速看到启动日志`)
          } else if (policy.kind !== 'normal') {
            debugLog(`[run_command] 检测到${policy.kind === 'install' ? '安装' : '编译'}类命令，设置 ${timeout / 1000}s 超时（容忍静默期）`)
          }

          // 命令可见化：PTY 启动事件一到即在画板开「AI 命令」终端节点（实时回放+续流），
          // 用户全程看得到 AI 在跑什么——run_command 不再是无头执行
          const { useBoardStore } = await import('@/store/useBoardStore')
          const unsubStarted = desktopAPI.onPtyAiStarted(({ pid, command: startedCmd }) => {
            unsubStarted()
            try {
              useBoardStore.getState().openAiCommandNode(pid, startedCmd)
            } catch { /* 画板不可用时静默（纯浏览器模式） */ }
          })

          const raw = await desktopAPI.runCommandPty(command, cwd, { cols: 120, rows: 30, timeout })
          unsubStarted()
          // PTY 输出是 stdout+stderr 混合的，剥离 ANSI 后统一作为 output
          const output = stripAnsiCodes(raw.rawOutput)
          const exitCode = raw.exitCode
          const timedOut = raw.timedOut
          const stalled = raw.stalled
          // 保活命令超时后进程仍在运行（未被 kill），终端可接管查看/交互
          const stillRunning = raw.stillRunning ?? false
          // success 判定：
          // - stalled（交互卡住被杀）：failure，AI 应换用非交互参数重试
          // - timedOut && stillRunning（保活命令仍在跑）：success
          // - timedOut && !stillRunning（普通命令超时被 kill）：failure（命令未完成）
          // - 正常退出：exit_code === 0
          const success: boolean = stalled
            ? false
            : timedOut
              ? stillRunning
              : exitCode === 0

          // 输出截断（总限 12000）：
          // - 普通命令：head 4000 + tail 8000（错误信息常在头部，结果在尾部，均衡保留）
          // - stillRunning（dev server 15s 返回）：关键信息（Local: http://... / ready / listening）
          //   几乎都在尾部，头部是 npm warning 等噪音 → head 压到 800、tail 拉满 11200，
          //   并把 URL/端口行提取拼到最前，AI 无需翻日志即可读到服务地址
          const MAX_HEAD = stillRunning ? 800 : 4000
          const MAX_TAIL = stillRunning ? 11200 : 8000
          let shownOutput: string
          let outputTruncated = false
          // P0 修复（2026-10，复盘二-3）：截断即终结——12000 截断后 next_offset 恒 null、
          // 命令退出后 PTY buffer 不可再取，中段输出永久丢失（AI 曾想用 Get-Content 续读
          // 又被三级压缩"跳过 N 行"吞掉，无路可走）。对齐 .zyctx 用户消息存档模式：
          // 截断发生时把完整输出异步落盘 .zyctx/cmd-{pid}.log，AI 用 read_file offset/limit
          // 按需续读，长输出不再丢中段。异步不阻塞返回；写失败静默退化为旧截断行为。
          let fullOutputPath: string | null = null
          if (output.length > MAX_HEAD + MAX_TAIL) {
            shownOutput = output.slice(0, MAX_HEAD) + '\n... (中间部分省略) ...\n' + output.slice(-MAX_TAIL)
            outputTruncated = true
            try {
              const cmdSlot = resolveSlot()
              const cmdProject = cmdSlot.project
              if (cmdProject) {
                const rel = `.zyctx/cmd-${raw.processId}.log`
                await cmdProject.writeFile(rel, output)
                fullOutputPath = rel
              }
            } catch {
              /* 落盘失败（只读目录/无权限）：退化为纯截断，不阻塞命令结果返回 */
            }
          } else {
            shownOutput = output
          }
          // stillRunning 时提取服务地址/就绪行拼到最前（去重、限 5 行）
          if (stillRunning) {
            const KEY_LINE = /[^\n]*(?:https?:\/\/\S+|localhost:\d+|0\.0\.0\.0:\d+|127\.0\.0\.1:\d+|ready in \S+|[Ll]istening on \S+)[^\n]*/g
            const keyLines = [...new Set((output.match(KEY_LINE) ?? []).map((l) => l.trim()).filter((l) => l.length > 0 && l.length < 200))].slice(0, 5)
            if (keyLines.length > 0) {
              shownOutput = `〔关键信息〕\n${keyLines.join('\n')}\n\n${shownOutput}`
            }
          }
          // 端口占用结构化提示：EADDRINUSE 常见于 Zhiyao Work 崩溃重启后残留的 dev server（孙进程
          // 不随 PTY 级联终止）。不提示时 AI 常见误反应是换端口重起或反复重试，状态更混乱；
          // 给出端口 + 可执行处置命令，让 AI 一步处理
          const portMatch = output.match(/EADDRINUSE[^\d]{0,80}?(\d{3,5})/i) || output.match(/port (\d{3,5}) (?:is )?already in use/i)
          if (portMatch) {
            const port = portMatch[1]
            shownOutput += `\n〔系统提示〕端口 ${port} 已被占用（可能是残留 dev server 或系统终端手起的服务）。可先查占用：Get-NetTCPConnection -LocalPort ${port}；确认为残留后可结束：Stop-Process -Id (Get-NetTCPConnection -LocalPort ${port}).OwningProcess -Force`
          }

          const meta: ToolMeta = {
            tool,
            success,
            target: command,
            category: 'ran',
            shown_chars: shownOutput.length,
            shown_lines: shownOutput.split(/\r?\n/).length,
            total: output.length,
            has_more: outputTruncated,
            next_offset: null,
            err_code: stalled
              ? 'E_STALLED'
              : (success ? null : (exitCode === 127 || exitCode === 9009 ? 'E_COMMAND_NOT_SUPPORTED' : 'E_UNKNOWN')),
            ext: {
              command,
              cwd,
              exit_code: exitCode,
              pid: raw.processId,
              timed_out: timedOut,
              stalled,
              still_running: stillRunning,
              interactive: raw.interactive ?? false,
              security_level: level,
              approval_status: level === 'safe' ? 'auto' : 'approved',
              // 信任放行：原本 modify 级，因信任模式降级为 safe 自动执行
              trust_bypass: trustBypass,
              pty_mode: true,
              stream_mode: 'merged',
              output_truncated: outputTruncated
                ? { shown: shownOutput.length, total: output.length, full_output_path: fullOutputPath }
                : null,
              output_empty: !output.trim(),
              exit_code_signals: {
                is_generic_1: exitCode === 1,
                is_shell_misuse_2: exitCode === 2,
                is_command_not_found_127: exitCode === 127,
                is_win_cmd_not_found_9009: exitCode === 9009,
              },
              path_keywords_hit: /path|directory|file|folder/i.test(output + command),
            },
          }

          const lines: string[] = []
          lines.push(makeMetaLine(meta))
          lines.push(`# command`)
          lines.push('```')
          lines.push(command)
          lines.push('```')
          lines.push(`# cwd`)
          lines.push('```')
          lines.push(cwd)
          lines.push('```')
          lines.push(`# exit_code: ${exitCode}`)
          lines.push(`# pid: ${raw.processId}`)
          lines.push(`# timed_out: ${timedOut}`)
          lines.push(`# stalled: ${stalled}`)
          lines.push(`# pty_mode: true`)
          lines.push('')
          lines.push(`## output`)
          lines.push('```')
          lines.push(shownOutput || '(无输出)')
          if (outputTruncated) {
            // 截断提示带续读通道（P0，复盘二-3）：落盘成功给路径 + 续读指引；
            // 落盘失败诚实告知无续读通道，AI 不会对着不可恢复的中段空想
            if (fullOutputPath) {
              lines.push(`... (output 截断，共 ${output.length} 字符，头部 ${MAX_HEAD} + 尾部 ${MAX_TAIL} 已显示；完整输出已存档: ${fullOutputPath}，需要中段内容用 read_file 该路径 + offset/limit 续读，不要重跑命令)`)
            } else {
              lines.push(`... (output 截断，共 ${output.length} 字符，头部 ${MAX_HEAD} + 尾部 ${MAX_TAIL} 已显示；存档落盘失败无续读通道，如中段内容必需请用更精确的过滤命令重跑，如 Select-String 关键词)`)
            }
          }
          lines.push('```')
          const data = lines.join('\n')

          // 消息内容：根据命令终止原因给 AI 明确、诚实的反馈
          // - stalled：卡在交互提示被终止，引导换非交互参数
          // - timedOut && stillRunning：保活命令仍在跑（未被 kill），不阻塞后续步骤
          // - timedOut && !stillRunning：普通命令超时被 kill，未完成（诚实告知，勿当成功）
          // - 正常退出：exit_code 描述
          // P2 修复（2026-10，复盘-5）：探测类只读命令（Get-NetTCPConnection / netstat /
          // Test-Connection / Test-NetConnection / Get-Process / tasklist 等）在"无匹配结果"时
          // 返回非零是正常语义（PowerShell 的 cmdlet 无匹配抛错/CLI 探测失败），并非命令出错。
          // AI 曾把 Get-NetTCPConnection exit_code=1 当"出错"分析数轮（端口未监听即无匹配）。
          // 此类命令非零退出时附事实提示，标注"非错误性退出"，防误判。
          const PROBE_CMD_RE = /\b(Get-NetTCPConnection|Test-Connection|Test-NetConnection|Get-Process|Get-Service|tasklist|netstat|ping)\b/i
          const isProbeNoMatch = !success && !timedOut && !stalled && PROBE_CMD_RE.test(command)
          let message: string
          if (stalled) {
            // stall 触发：命令未退出且停滞超时无新输出，已被强制 kill
            // 输出末尾通常含交互提示原文（如 "Ok to proceed?" / 选择列表），AI 据此识别提示类型
            const tailSummary = output.trim().slice(-500)
            // 普通命令停滞：大概率卡在交互式提示（安装/构建类为保活命令不会走到这里）
            message = `命令卡在交互式提示（5s 无新输出），已被强制终止。这通常意味着命令在等待用户输入。请勿重试相同命令——换用非交互参数（如 --yes / --no-interactive / --template xxx），或改用 create_file 手动创建文件。命令末尾输出：\n${tailSummary}`
          } else if (timedOut && stillRunning) {
            // 提取输出末尾 500 字符作为摘要（通常包含关键启动信息，如 "Server running on http://..."）
            const tailSummary = output.trim().slice(-500)
            const isLongRunningCmd = policy.kind === 'long-run'
            message = isLongRunningCmd
              ? `命令已在后台启动（pid ${raw.processId}），仍在运行，未被终止。用户可在终端中查看/交互。最近输出：\n${tailSummary}`
              : `命令超时但仍在后台运行（pid ${raw.processId}，未被终止）。若在等待交互输入，用户可在终端中查看并输入。已收集输出：\n${tailSummary}`
          } else if (timedOut) {
            // 普通命令总超时被 kill：命令未完成，不是成功
            const tailSummary = output.trim().slice(-500)
            message = `命令超时被终止（未完成，exit_code 未知）。若该命令确需较长时间，可拆分为更小的步骤或检查是否在等待交互输入。已收集输出：\n${tailSummary}`
          } else if (success) {
            message = `命令执行完成；exit_code=0`
          } else if (isProbeNoMatch) {
            message = `命令执行完成；exit_code=${exitCode}（非 0）。〔事实〕这是只读探测命令，非零退出通常表示"无匹配结果"而非命令出错——如 Get-NetTCPConnection 无监听端口、Test-Connection 目标不可达、Get-Process 无同名进程。据此结论推进（如端口未被占用），不要当异常排查或反复重试。`
          } else {
            message = `命令执行完成；exit_code=${exitCode}（非 0）`
          }

          const result: ToolResult = {
            tool,
            success,
            message,
            summary: cmdSummary,
            data,
            processId: raw.processId,
            timedOut,
            stalled,
            stillRunning,
            command,
            approvalStatus: level === 'safe' ? 'auto' : 'approved',
            // 信任放行标记：供 UI 在命令展示处显示"信任放行"绿色徽章
            trustBypass,
            exitCode,
          }
          return result
        }

        // 非 Electron 环境
        const result = failResult({
          tool, target: command, category: 'not_supported', err_code: 'E_COMMAND_NOT_SUPPORTED',
          message: '当前环境不支持命令执行（需 Electron 桌面环境）。', summary,
        })
        return result
      }

      case 'run_tests': {
        // P6②（gap-roadmap）：结构化测试运行——detectTestFramework 识别框架，
        // buildTestCommand 三粒度组装，parseTestOutput 提取 pass/fail/skip 与失败清单。
        // 独立测试面板已于 2026-10-30 删除（用户决策：竞品形态=测试融进对话流）；
        // 本工具是 AI 自我验证的眼睛（修完代码自动跑测试、红了自己接着修），保留。
        const scope = (argStr(args, 'scope') ?? 'all').trim().toLowerCase()
        const file = (argStr(args, 'file') ?? '').trim()
        const pattern = (argStr(args, 'pattern') ?? '').trim()
        const testSlot = resolveSlot()
        if (!testSlot.project) return failResult({
          tool, target: scope, category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，无法运行测试。', summary,
        })
        const { detectTestFramework, buildTestCommand, runTestCommand } = await import('@/lib/testService')
        const info = await detectTestFramework()
        if (!info) return failResult({
          tool, target: scope, category: 'not_supported', err_code: 'E_NO_TEST_FRAMEWORK',
          message: '未识别到测试框架（支持 package.json 的 vitest/jest 与 pyproject.toml 的 pytest）。', summary,
        })
        let testCmd: string
        if (scope === 'file') {
          if (!file) return failResult({
            tool, target: scope, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'scope=file 需要 file 参数（测试文件相对路径）。', summary,
          })
          testCmd = buildTestCommand(info, { kind: 'file', path: file })
        } else if (scope === 'name') {
          if (!pattern) return failResult({
            tool, target: scope, category: 'missing_arg', err_code: 'E_MISSING_ARG',
            message: 'scope=name 需要 pattern 参数（用例名称匹配模式）。', summary,
          })
          testCmd = buildTestCommand(info, { kind: 'name', pattern, file: file || undefined })
        } else {
          testCmd = buildTestCommand(info, { kind: 'all' })
        }
        const r = await runTestCommand(testCmd)
        const parts: string[] = [
          `框架: ${info.framework}（${info.evidence}）`,
          `命令: ${testCmd}`,
          `exit_code: ${r.exitCode}`,
          `计数: ${r.pass} passed / ${r.fail} failed / ${r.skip} skipped`,
        ]
        if (r.failures.length > 0) {
          parts.push('失败用例:')
          for (const f of r.failures.slice(0, 20)) parts.push(`  ✕ ${f}`)
          if (r.failures.length > 20) parts.push(`  …共 ${r.failures.length} 条`)
        }
        parts.push('', '===== 输出尾段 =====', r.output || '(无输出)')
        return {
          tool,
          success: r.success,
          message: r.success
            ? `测试全部通过（${r.pass} passed${r.skip > 0 ? `，${r.skip} skipped` : ''}）`
            : `测试未通过：${r.fail} failed（失败用例清单见 data；据输出修 bug 后可再跑验证）`,
          summary: `run_tests ${scope}${scope === 'file' ? ` ${file}` : scope === 'name' ? ` ${pattern}` : ''}`,
          data: makeMetaLine({
            tool, success: r.success, target: testCmd, category: 'ran',
            shown_chars: r.output.length, shown_lines: 0, total: r.output.length,
            has_more: false, next_offset: null,
            err_code: r.success ? null : 'E_TESTS_FAILED',
            ext: { framework: info.framework, pass: r.pass, fail: r.fail, skip: r.skip, scope },
          }) + '\n' + parts.join('\n'),
        }
      }

      case 'get_errors': {
        // 对标 Trae Effective Feedback：AI 主动获取编译/Lint 错误（无需先 edit_file）
        // 不传 path：对整个项目运行 tsc --noEmit（TypeScript 项目）/ eslint（无 tsc 时）
        // 传 path：对单个文件运行 eslint（快得多，且不受其他文件错误干扰）
        const targetPath = (argStr(args, 'path') ?? '').trim()
        const errSlot = resolveSlot()
        const project = errSlot.project
        // 无项目降级：单文件 eslint 可在 fallback cwd 跑；整项目 tsc 需真实项目
        // 不传 path（整项目检查）+ 无项目 → 拒绝（无 tsconfig 可查）
        if (!project && !targetPath) return failResult({
          tool, target: targetPath || '(project)', category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，无法获取诊断信息。可指定 path 参数对单个文件做 Lint 检查。', summary,
        })

        const cwd = project?.rootPath || project?.name || (await useAppStore.getState().getEffectiveCwd()) || '.'
        // 根据是否有 path 参数选择检查策略
        // 单文件：ESLint（快，单文件）
        // 整项目：tsc --noEmit（TypeScript 全量类型检查，慢但全）
        let command: string
        if (targetPath) {
          command = `npx --no-install eslint --no-error-on-unmatched-pattern --format compact "${targetPath}" 2>$null`
        } else {
          // tsc --noEmit 优先；若项目无 tsconfig.json，回退到 eslint 全项目
          // --noEmit 不生成输出文件，仅做类型检查
          command = `npx --no-install tsc --noEmit 2>$null`
        }

        const desktopAPI = (window as unknown as {
          desktopAPI?: {
            runCommandPty: (cmd: string, cwd: string, opts?: { timeout?: number }) =>
              Promise<{ rawOutput: string; exitCode: number; processId: number; timedOut: boolean; stalled: boolean }>
          }
        }).desktopAPI
        if (!desktopAPI) return failResult({
          tool, target: targetPath || '(project)', category: 'not_supported', err_code: 'E_COMMAND_NOT_SUPPORTED',
          message: '当前环境不支持命令执行（需 Electron 桌面环境）。', summary,
        })

        // tsc --noEmit 全项目检查较慢，给 60s 超时；单文件 eslint 给 30s
        const timeout = targetPath ? 30000 : 60000
        const raw = await desktopAPI.runCommandPty(command, cwd, { timeout })
        const output = stripAnsiCodes(raw.rawOutput).trim()
        const exitCode = raw.exitCode

        // ESLint compact 格式：file: line: col: message (rule)
        // tsc 输出：file(line,col): error TSxxxx: message
        // 两者都带文件路径和行号，AI 可据此直接 edit_file 定位修复
        const hasErrors = exitCode !== 0 && output.length > 0
        const MAX_ERR_CHARS = 6000
        const shown = output.length > MAX_ERR_CHARS
          ? output.slice(0, MAX_ERR_CHARS) + `\n... (共 ${output.length} 字符，前 ${MAX_ERR_CHARS} 已显示)`
          : output

        const meta: ToolMeta = {
          tool,
          success: true,  // get_errors 本身执行成功即 success=true；有无错误看 exit_code
          target: targetPath || '(project)',
          category: 'ran',
          shown_chars: shown.length,
          shown_lines: shown ? shown.split(/\r?\n/).length : 0,
          total: output.length,
          has_more: output.length > MAX_ERR_CHARS,
          next_offset: null,
          err_code: null,
          ext: {
            command,
            cwd,
            exit_code: exitCode,
            has_errors: hasErrors,
            check_scope: targetPath ? 'single_file' : 'project',
            timed_out: raw.timedOut,
            stalled: raw.stalled,
          },
        }

        const body = hasErrors
          ? shown
          : (output
            ? `诊断命令退出码 ${exitCode}，但无错误输出（可能为警告或退出码非标准）:\n${shown}`
            : `无错误（exit_code=${exitCode}，${targetPath ? `文件 ${targetPath}` : '整个项目'} 通过类型检查）`)

        return {
          tool, success: true,
          message: hasErrors
            ? `${targetPath ? `文件 ${targetPath}` : '项目'} 检测到 ${shown.split(/\r?\n/).length} 行诊断信息（exit_code=${exitCode}）`
            : `${targetPath ? `文件 ${targetPath}` : '项目'} 无诊断错误（exit_code=${exitCode}）`,
          summary,
          data: makeMetaLine(meta) + '\n' + body,
        }
      }

      case 'git_changes': {
        // 对标 Trae：结构化 Git 工作区变更（status + diff stat）
        // 比让 AI 调 run_command 跑 git status 更高效：一次调用即返回结构化数据
        // 覆盖真实 git 仓库状态（含编辑器外修改的文件），不依赖内存中的 GitRepo 模拟
        const gitSlot = resolveSlot()
        const project = gitSlot.project
        if (!project) return failResult({
          tool, target: '(repo)', category: 'not_supported', err_code: 'E_NO_PROJECT',
          message: '未打开项目，无法获取 Git 状态。', summary,
        })
        if (!gitSlot.isGitRepo) return failResult({
          tool, target: '(repo)', category: 'not_supported', err_code: 'E_UNKNOWN',
          message: '当前项目不是 Git 仓库，无法获取变更。', summary,
        })

        const desktopAPI = (window as unknown as {
          desktopAPI?: {
            runCommandPty: (cmd: string, cwd: string, opts?: { timeout?: number }) =>
              Promise<{ rawOutput: string; exitCode: number; processId: number; timedOut: boolean; stalled: boolean }>
          }
        }).desktopAPI
        if (!desktopAPI) return failResult({
          tool, target: '(repo)', category: 'not_supported', err_code: 'E_COMMAND_NOT_SUPPORTED',
          message: '当前环境不支持命令执行（需 Electron 桌面环境）。', summary,
        })

        const cwd = project.rootPath || project.name || '.'
        // -b 显示分支名；--porcelain 稳定可解析格式
        // 用 ===MARKER=== 分隔三段输出，便于按段切分（diff --stat 本身无段标识）
        const MARK_UNSTAGED = '===ZHIYAOW_DIFF_UNSTAGED==='
        const MARK_STAGED = '===ZHIYAOW_DIFF_STAGED==='
        const cmd = `git status --porcelain=v1 -b && echo ${MARK_UNSTAGED} && git diff --stat && echo ${MARK_STAGED} && git diff --cached --stat`

        const raw = await desktopAPI.runCommandPty(cmd, cwd, { timeout: TIMEOUTS.PTY_COMMAND })
        const output = stripAnsiCodes(raw.rawOutput).trim()
        const exitCode = raw.exitCode

        // 解析 porcelain 输出（前缀含分支行 ## branch...，之后每行 XY path）
        // XY：第一字符=暂存区状态，第二字符=工作区状态
        // 详见 https://git-scm.com/docs/git-status#_porcelain_format
        // 三段由 marker 分隔：[status] MARK_UNSTAGED [diff --stat] MARK_STAGED [diff --cached --stat]
        // 先按 MARK_STAGED 切两段（前含 status+unstaged，后含 staged），前段再按 MARK_UNSTAGED 切
        const stageSplit = output.split(MARK_STAGED)
        const beforeStaged = stageSplit[0] ?? ''
        const stagedRaw = stageSplit[1] ?? ''
        const beforeSplit = beforeStaged.split(MARK_UNSTAGED)
        const statusRaw = beforeSplit[0] ?? ''
        const unstagedRaw = beforeSplit[1] ?? ''

        const statusLinesAll = statusRaw.split(/\r?\n/).filter(Boolean)
        let branchLine = ''
        const statusLines: string[] = []
        for (const ln of statusLinesAll) {
          if (ln.startsWith('## ')) {
            branchLine = ln.slice(3)
          } else {
            statusLines.push(ln)
          }
        }
        const diffUnstagedLines = unstagedRaw.split(/\r?\n/).filter((l) => l.trim())
        const diffStagedLines = stagedRaw.split(/\r?\n/).filter((l) => l.trim())

        const MAX_CHARS = 6000
        const buildSection = (title: string, items: string[]): string => {
          if (items.length === 0) return `${title}: (无)`
          const joined = items.join('\n')
          return `${title}:\n${joined}`
        }
        const body = [
          `分支: ${branchLine || '(未知)'}`,
          '',
          buildSection('工作区+暂存区状态 (XY=暂存/工作区)', statusLines),
          '',
          buildSection('未暂存 diff 统计', diffUnstagedLines),
          '',
          buildSection('已暂存 diff 统计', diffStagedLines),
        ].join('\n')
        const shown = body.length > MAX_CHARS
          ? body.slice(0, MAX_CHARS) + `\n... (共 ${body.length} 字符，前 ${MAX_CHARS} 已显示)`
          : body

        const meta: ToolMeta = {
          tool,
          success: exitCode === 0,
          target: '(repo)',
          category: 'ran',
          shown_chars: shown.length,
          shown_lines: shown.split(/\r?\n/).length,
          total: body.length,
          has_more: body.length > MAX_CHARS,
          next_offset: null,
          err_code: exitCode === 0 ? null : 'E_UNKNOWN',
          ext: {
            command: cmd,
            cwd,
            exit_code: exitCode,
            branch: branchLine,
            changed_files: statusLines.length,
            has_unstaged: diffUnstagedLines.length > 0,
            has_staged: diffStagedLines.length > 0,
            timed_out: raw.timedOut,
            stalled: raw.stalled,
          },
        }

        return {
          tool, success: exitCode === 0,
          message: exitCode === 0
            ? `Git 变更：${statusLines.length} 个文件变更（分支 ${branchLine || '未知'}）`
            : `Git 命令执行失败（exit_code=${exitCode}）`,
          summary,
          data: makeMetaLine(meta) + '\n' + shown,
        }
      }
default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
