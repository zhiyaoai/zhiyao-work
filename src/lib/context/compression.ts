/**
 * 上下文压缩纯函数群（P2-1 store 提纯，PRD §8.1：从 useAIStore.ts 搬移，
 * getState() 读取改为显式参数注入，行为零变更）。
 *
 * 纯度约定：本文件**不 import useAIStore**（单测入口独立），跨 store 状态
 * 通过以下途径进入：
 *  - contextGuard（压缩缓存/摘要缓存/抢救槽位）：直接读写 zustand
 *    useContextGuardStore（它是 P2-1 拆出的独立 store，非 useAIStore——不构成
 *    useAIStore 依赖，且 compression 单测可预置其状态）
 *  - 会话状态（chatMode/currentConversationId/agentTemplates/isPathPinned/
 *    fileChanges/currentPlan）：调用方经 buildLLMMessages 的 opts/env 注入
 */

import type { ChatMessage, ChatRole, PlanItem } from '@/types'
import { estimateTokens } from '@/lib/llm'
import { debugLog } from '@/lib/tools'
import { contextGuard } from '@/store/useContextGuardStore'

/** 发送给 LLM 的消息格式（支持原生 function calling）
 *  role 使用联合类型收紧（替代 string），避免拼装时传入非法角色
 * （P2-1：从 useAIStore 搬移——callLLM/快照等 useAIStore 内部消费方改从此处 import） */
export interface LLMMessage {
  role: ChatRole
  content: string | null
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  tool_call_id?: string
  name?: string
  /** w3-3 多模态：user 消息携带的图片 dataUrl（后端 ChatMessage.images 旁路字段） */
  images?: string[]
  /** 用户长输入存档路径（透传自 ChatMessage.archivedPath，压缩标记引用） */
  archivedPath?: string
}

/** 轻量 LLM 调用签名（useAIStore.callLLMLightweight 的注入形态——
 *  网络请求与鉴权依赖留在 useAIStore，本模块经参数接收） */
export type LightweightLLM = (
  prompt: string,
  systemPrompt: string,
  maxTokens?: number,
) => Promise<{ text: string; usage: { prompt_tokens: number; completion_tokens: number } | null }>

/** buildLLMMessages 的会话环境注入（P2-1：原 getState() 读取全部改为显式参数）
 *  - chatMode：TAIL_KEEP 窗口（lossless 20 / normal 12）
 *  - convId：pendingDrop/摘要缓存归属的会话
 *  - isPathPinned：工作集钉住判定（ageSingleToolResult 跳过 read_file 老化）
 *  - expandTemplate：{{tpl:id}} 模板展开（useAgentStore.agentTemplates 注入）
 *  - compacted：压缩通知回调（原 useAIStore.setState({contextCompacted}) 注入）
 *  - reinject：压缩后重注入包构造器（原 buildCompactReinjection 注入）
 *  - readIntervalsOf（20261102 B1）：path → 已读行区间查询（conversationContext.files
 *    数据经注入显式传入；区间数据源是 P2-1a 的 segments）。null=无记录（旧会话兼容回退） */
export interface CompressionEnv {
  chatMode: 'normal' | 'lossless'
  convId: number | null
  isPathPinned: (path: string) => boolean
  expandTemplate?: (content: string) => string
  onCompacted?: (droppedCount: number) => void
  buildReinjection?: () => string
  readIntervalsOf?: (path: string) => { start: number; end: number }[] | null
}

/** 估算单条 LLM 消息 token（含 content + tool_calls）
 * 对标 Trae：客户端统计每轮净 token，含工具调用 arguments 开销
 * 修复原 buildLLMMessages 只算 content 漏算 tool_calls 导致 budget 永不超阈的问题
 */
export function estimateMessageTokens(msg: LLMMessage): number {
  let tokens = estimateTokens(msg.content ?? '')
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      // OpenAI 协议固定开销（id/type/name）≈ 10 token + arguments 字符串
      tokens += 10 + estimateTokens(tc.function.arguments ?? '')
    }
  }
  // w3-3 多模态：图片按张估算（与后端 _IMAGE_TOKENS_EACH 对齐，上下文用量统计对图片有感知）
  if (msg.images) {
    tokens += msg.images.length * 800
  }
  return tokens
}

/** 老化单个 tool_call：保留 id+name 维持 OpenAI 配对，arguments 摘要化
 * 对标 Trae：tool_calls arguments 视为可老化内容（破解数据显示客户端统计被压缩，
 *  92.8% 缓存命中率不可能在不老化 arguments 的情况下达成）
 */
function ageToolCall(
  tc: { id: string; type: string; function: { name: string; arguments: string } },
  veryOld: boolean
) {
  const argsStr = tc.function.arguments ?? ''

  if (veryOld) {
    // 非常旧：仅保留关键标识字段，丢弃 content/old_string/new_string 等大字段
    // edit_file/create_file 的 arguments 可达 5000+ token，此处压缩到 ~30 token
    let summary = '{}'
    try {
      const args = JSON.parse(argsStr || '{}')
      const keys = ['path', 'command', 'query', 'file', 'url', 'pattern', 'cwd', 'node_id', 'tool']
      const kept: Record<string, string> = {}
      for (const k of keys) {
        if (typeof args[k] === 'string') {
          const v = args[k] as string
          kept[k] = v.length > 80 ? v.slice(0, 80) + '...' : v
        }
      }
      summary = JSON.stringify(kept)
    } catch {
      // P0-B（2026-09）：非法 JSON（invalid_json 失败回传的场景）——旧逻辑直接
      // summary='{}' 丢弃全部信息，且 3000 字坏参数原文原样躺在上下文每轮重发
      // （150 万事故中失败-重试循环的隐性放大器：失败次数 × 坏参数长度）。折半
      // 保留头部（通常含 node_id/工具名等自纠所需标识），字符级截断
      summary = JSON.stringify({ __unparseable: true, raw_head: argsStr.slice(0, 200) })
    }
    return { ...tc, function: { name: tc.function.name, arguments: summary } }
  }

  // 中等旧：arguments 截断到前 300 字符（保留可读性，限制体积）
  if (argsStr.length > 300) {
    // P0-B：非法 JSON（parse 失败）不适用 300 字可读性截断——失败重试期需要的是
    // "哪错了"而非原文（原文模型自己会重写）。200 字头部 + 标记
    let isBadJson = false
    try { JSON.parse(argsStr || '{}') } catch { isBadJson = true }
    const cut = isBadJson ? 200 : 300
    return {
      ...tc,
      function: { name: tc.function.name, arguments: argsStr.slice(0, cut) + (isBadJson ? '...[非法JSON已老化截断，重写完整参数]' : '...[已老化截断]') }
    }
  }
  return tc
}

/** 按工具类型截断工具结果内容（20261102 B1：readIntervalsOf 透传给 read_file 区间锚） */
function ageToolResultContent(
  content: string,
  veryOld: boolean,
  isPathPinned: (path: string) => boolean,
  readIntervalsOf?: (path: string) => { start: number; end: number }[] | null,
): string {
  // 文本模式：<tool_results><tool_result tool="xxx">...</tool_result></tool_results>
  // FC 模式：可能是纯文本或包含 <tool_result> 标签
  const toolResultMatch = content.match(/<tool_result\s+tool="(\w+)">([\s\S]*?)<\/tool_result>/)

  if (toolResultMatch) {
    const [, toolName, inner] = toolResultMatch
    const agedInner = ageSingleToolResult(toolName, inner, veryOld, isPathPinned, readIntervalsOf)
    return content.replace(toolResultMatch[0], `<tool_result tool="${toolName}">${agedInner}</tool_result>`)
  }

  // FC 模式纯文本：尝试从内容推断工具类型
  if (veryOld) {
    // 大量代码行 → 可能是 read_file 结果
    const lines = content.split('\n')
    if (lines.length > 50) {
      // 内容已缓存在 conversationContext（见「已读取文件清单」），老化文本不诱导重读
      return `[已读取文件, ${lines.length} 行]\n（已老化；符号概览见系统上下文「已读文件符号概览」，需实现细节用 read_file + offset/limit 续读）`
    }
    // 命令输出 → 保留最后 3 行
    if (lines.length > 20) {
      return lines.slice(-3).join('\n') + `\n...(已老化截断，保留最后 3 行)`
    }
  }
  return content
}

/** 单个工具结果的老化策略（对标 Trae per-tool-type eviction）
 *  P2-1：isPathPinned 由 env 注入（原 useAIStore.getState().isPathPinned）
 *  20261102 B1：readIntervalsOf 注入——veryOld read_file 摘要带已读区间锚（把
 *  "重读"变"续读"），对齐竞品"老化的产物带结构"（行号锚/结论记忆） */
function ageSingleToolResult(
  toolName: string,
  inner: string,
  veryOld: boolean,
  isPathPinned: (path: string) => boolean,
  readIntervalsOf?: (path: string) => { start: number; end: number }[] | null,
): string {
  // 提取 meta
  const metaMatch = inner.match(/<meta>(\{.*?\})<\/meta>/)
  let meta: Record<string, unknown> = {}
  if (metaMatch) {
    try { meta = JSON.parse(metaMatch[1]) } catch { /* ignore */ }
  }
  const metaStr = metaMatch ? metaMatch[0] : ''

  // 工作集钉住（PICHAY 式 pinning，复盘三修复）：重复读取过的文件 = 热页，
  // 其 read_file 结果跳过一切老化（中等旧删除与 veryOld 摘要都跳过）——
  // "回灌→老化→再读"拉锯的机制级断路器。
  if (toolName === 'read_file' && typeof meta.target === 'string' && isPathPinned(meta.target)) {
    return inner
  }

  // 提取状态行（✅/❌）
  const statusLine = inner.split('\n').find((l: string) => /^\s*[✅❌]/.test(l)) ?? ''

  // 提取 result_data
  const dataMatch = inner.match(/<result_data>\n?([\s\S]*?)<\/result_data>/)
  const dataContent = dataMatch ? dataMatch[1] : ''
  const dataLines = dataContent.split('\n').filter((l) => l && !l.startsWith('<meta>'))

  if (!veryOld) {
    // 中等旧：保留 meta + 前 8 行（可追溯但体积可控）。
    // canvas_get_snapshot 特化（2026-09）：快照结果是 JSON.stringify(body, null, 2)，
    // 前 8 行 ≈ 1 个节点——AI 眼里节点列表「消失」就会反复重刷快照（实测 6 连拍）。
    // 对齐 veryOld 分支策略：保留全部节点的 id/type/title/status 摘要行，截掉
    // prompt/edges 大字段
    if (toolName === 'canvas_get_snapshot') {
      const nodeLines = dataLines.filter((l: string) =>
        /"id"|"type"|"title"|"status"/.test(l) && !/node_count|edge_count|"edges"/.test(l),
      )
      const kept = nodeLines.slice(0, 40).join('\n')
      const dropped = dataLines.length - kept.split('\n').filter(Boolean).length
      return `${statusLine}${metaStr ? '\n' + metaStr : ''}\n${kept ? '<result_data>\n' + kept + (dropped > 0 ? `\n...(已老化，其余 ${dropped} 行截断；节点摘要已保留 id/type/title/status，已查详情的节点清单见系统上下文「画板节点已查索引」——已查过的节点重拍快照无新信息，仅未查过的节点才需 include_details)` : '') + '\n</result_data>' : ''}`
    }
    // 删除+占位（2026-10 改造点 4，对标 Claude Code context editing）：
    // 中等旧工具结果原本保留"前 8 行"半残预览——半残内容有两大害处：
    // ① 诱导误读（AI 把 8 行片段当全貌，复盘一/二的核心事故源）；
    // ② 占 token 却信息量极低。改为诚实占位声明：删了什么、为什么删、怎么取回。
    // 复盘三修正（阈值口径）：判定单位从"行数>8"改为"字符数>3000"——
    // 335 行/2.6K 字符的章节类短文件曾因行数口径被误删（省 2K token 杀死工作对象）；
    // 行数多≠体积大（诗歌/剧本/JSON/日志全是多行小文件）。≤3000 字符保留全文：
    // 最近 6-12 条窗口内小结果 ×3K ≈ 上限 30K 字符，成本有界；万字符级大结果照删。
    // （PICHAY 论文同款思路：驱逐候选 = 超过 τ 轮 AND 超过 s_min 字节——尺寸用字节口径）
    if (dataContent.length > 3000) {
      const target = (meta.target as string) ?? ''
      return `${statusLine}${metaStr ? '\n' + metaStr : ''}\n〔系统提示：此工具结果共 ${dataLines.length} 行（${dataContent.length} 字符），已从上下文删除以释放空间。这不是错误——重新调用 ${toolName} 可随时取回完整内容（read_file 重读命中缓存回灌不耗 I/O；带 offset/limit 续读更省）。已读文件符号概览见系统上下文${target ? `（目标: ${target}）` : ''}〕`
    }
    const preview = dataLines.slice(0, 8).join('\n')
    return `${statusLine}${metaStr ? '\n' + metaStr : ''}\n${preview ? '<result_data>\n' + preview + '\n</result_data>' : ''}`
  }

  // 非常旧：按工具类型差异化截断
  switch (toolName) {
    case 'canvas_get_snapshot': {
      // 画板快照是"画板当前状态的唯一读取通道"——default 的"保留前 3 行"会把
      // 节点列表截到只剩表头，AI 看不到节点 id/类型/duration 就会反复重调快照
      // （实测死循环：连续 3 次相同 snapshot 调用被兜底截停）。
      // 老化策略：保留状态行 + 完整节点摘要行（每节点一行：id|类型|标题|状态），
      // 截掉 prompt 正文等大字段。重调 snapshot 即可取回详情（幂等、不耗生成配额）。
      const nodeLines = dataLines.filter((l) =>
        /^[-•*\d]/.test(l) || /→/.test(l) || /id/i.test(l.slice(0, 30)),
      )
      const kept = nodeLines.slice(0, 30).join('\n')
      const dropped = dataLines.length - Math.min(nodeLines.length, 30)
      return `${statusLine}${metaStr ? '\n' + metaStr : ''}\n${kept ? '<result_data>\n' + kept + (dropped > 0 ? `\n...(已老化，其余 ${dropped} 行截断)` : '') + '\n</result_data>' : ''}\n（已老化；节点摘要已保留（id/类型/标题/状态），prompt 等大字段截断——已查详情的节点见系统上下文「画板节点已查索引」（重拍快照无新信息），仅未查过的节点才需 canvas_get_snapshot include_details 查询）`
    }
    case 'read_file': {
      const target = (meta.target as string) ?? '未知文件'
      const lineCount = dataLines.length
      // 20261102 B1 区间锚（把"重读"变"续读"）：从注入的 readIntervalsOf 取已读行区间
      // （数据源 conversationContext.files[target].segments，P2-1a 区间合并纯函数维护）。
      // 区间超 4 段时显示前 4 段 + "等 M 段"（防摘要膨胀）；无记录回退旧文案（旧会话兼容）。
      // B3：文案即行为指引——"续读指令 + 禁止重读"写死在摘要里，模型看到摘要的当下
      // 就看到指令（对齐 Claude Code 老化占位文本带指引模式，注意力零距离）。
      const intervals = readIntervalsOf?.(target) ?? null
      const fmtIntervals = (segs: { start: number; end: number }[]): string => {
        const shown = segs.slice(0, 4).map((s) => `L${s.start + 1}-L${s.end}`).join('/')
        return segs.length > 4 ? `${shown}/等 ${segs.length} 段` : shown
      }
      const intervalAnchor = intervals && intervals.length > 0
        ? `；已看区间 ${fmtIntervals(intervals)}`
        : ''
      const continueHint = intervals && intervals.length > 0
        ? `；需要未读部分用 read_file ${target} offset=${intervals[intervals.length - 1].end} 续读（命中缓存零 I/O），禁止全量重读已看区间`
        : ''
      // 对标 Trae：文件内容靠 tool_result 历史 + 上下文压缩维持；系统上下文只提供符号概览。
      // 完整读不诱导重读：完整内容已存于 conversationContext 缓存（不老化），read_file 重读会命中缓存
      // 回灌完整内容（不耗 I/O）。
      // 方案 D：部分读（line_range/auto_truncated）不再谎称"完整内容已存缓存"——partial 缓存
      // 只有行段，谎言会让 AI 依赖不存在的完整缓存规划任务；如实指向行段清单与续读方式。
      const readMode = (meta.ext as { read_mode?: string } | undefined)?.read_mode
      if (readMode === 'line_range' || readMode === 'auto_truncated' || readMode === 'cached_range') {
        // 2026-10-30 内容锚点（对标 Claude Code 压缩后重读/摘要保留要点）：行段读老化
        // 原来只留区间号（"本段 28 行"），AI 只能赌「直接覆盖有丢失风险」。现保留
        // 首行 + 结构签名行（函数/选择器/类定义）作内容锚点——AI 知道"9-36 行是
        // .btn-primary 样式块"就不用赌。锚点行从 dataLines 提取（meta 的行号信息 + 内容首行）。
        const anchorLines = dataLines
          .filter((l: string) => l && !l.startsWith('<') && !/^\s*$/.test(l))
          .filter((l: string, i: number) =>
            i === 0 || /^(export\s+)?(function|class|const|def|async)|^[.#@a-zA-Z\[].*[{:]\s*$|^\s*(\/\*\*|\/\/|#\s)/.test(l.trim()),
          )
          .slice(0, 3)
          .map((l: string) => l.trim().slice(0, 100))
        const anchors = anchorLines.length > 0 ? `，内容锚点：${anchorLines.join(' | ')}` : ''
        return `${statusLine}\n[已读取 ${target}, 本段 ${lineCount} 行${anchors}${intervalAnchor}]\n（已老化；已读行段清单见系统上下文「已读取文件清单」，重读已读行段命中缓存回灌不耗 I/O，未读行段用 read_file offset/limit 续读${continueHint}。⚠️ 覆盖写该文件前必须先重读目标行段确认现有内容，禁止凭锚点推断全段）`
      }
      // 落盘文件（B0-1 disk_archived）：摘要指向落盘路径——read_file {落盘路径} offset=N 零 I/O 续读
      const diskArchived = (meta.ext as { disk_archived?: { path: string } } | undefined)?.disk_archived
      if (diskArchived?.path) {
        return `${statusLine}\n[已读取 ${target}, ${lineCount} 行${intervalAnchor}]\n（已老化；完整结果已落盘 ${diskArchived.path}，需细节用 read_file ${diskArchived.path} offset=N 续读（命中缓存零 I/O），禁止对源文件全量重读）`
      }
      return `${statusLine}\n[已读取 ${target}, ${lineCount} 行${intervalAnchor}]\n（已老化；完整内容已存于上下文缓存，read_file 重读命中缓存回灌完整内容，不耗 I/O${continueHint}）`
    }
    case 'list_directory': {
      // 闭环C修复：list_directory 无去重缓存（不像 read_file 有 conversationContext），
      // 旧逻辑落入 default 分支只保留 3 行 → AI 看到历史"目录只有 3 行" → 误判信息缺失 →
      // 反复 list_directory 死循环。修复：老化时明确指向系统上下文「文件清单」，
      // 打破"老化→信息真空→重读→又老化"循环（与 read_file 老化分支同构）。
      const target = (meta.target as string) ?? '项目根'
      return `${statusLine}\n[已列出 ${target} 目录结构]\n（已老化；完整项目结构见系统上下文「文件清单」，无需重新 list_directory）`
    }
    case 'get_errors': {
      const hasErrors = (meta.has_errors as boolean) ?? false
      const exitCode = (meta.exit_code as number)
      if (hasErrors || (exitCode && exitCode > 0)) {
        return `${statusLine}\n[检查: 发现错误, exit_code=${exitCode ?? '?'}]\n（已老化，如需详情请重新 get_errors）`
      }
      return `${statusLine}\n[检查通过, 无错误]\n（已老化）`
    }
    case 'run_command': {
      const exitCode = (meta.exit_code as number)
      const tail = dataLines.slice(-3).join('\n')
      return `${statusLine}\n[命令完成, exit_code=${exitCode ?? '?'}]\n${tail ? '<result_data>\n' + tail + '\n</result_data>' : ''}\n（已老化，保留最后 3 行）`
    }
    case 'search_codebase':
    case 'search_files': {
      // 只保留文件路径（去掉代码片段）
      const paths = dataLines.filter((l: string) => l.trim().startsWith('- ') || l.trim().startsWith('•'))
        .slice(0, 20).join('\n')
      return `${statusLine}\n[搜索结果, ${paths ? paths.split('\n').length + ' 个匹配' : '无匹配'}]\n${paths ? '<result_data>\n' + paths + '\n</result_data>' : ''}\n（已老化，仅保留路径）`
    }
    case 'read_browser': {
      // P3-4（20261102 二阶 PRD 补丁，SparkIcon 白屏事故机制根源）：read_browser 的
      // data 结构是「页面文本（≤6000 字）在前 + 控制台错误在后」——此前落 default
      // 分支（前 3 行），保留的全是页面文本头部，控制台错误 100% 被切；mediumOld
      // >3000 字符更直接删除+占位。实测后果：AI 读到 20 条错误（含两遍
      // SyntaxError: SparkIcon），老化后凭印象断言"只有 CSP/Router 警告"，
      // 白屏根因在上下文里存活了不到一轮就被机制删除。
      // 老化策略对齐 get_errors（诊断信息不可丢）：控制台错误/警告段全保留，
      // 页面文本只留前 2 行 + 指引（可重读，零成本）。
      const errStart = dataLines.findIndex((l: string) => l.includes('控制台错误'))
      const warnStart = dataLines.findIndex((l: string) => l.includes('控制台警告'))
      const diagLines = errStart >= 0 ? dataLines.slice(errStart, warnStart > errStart ? warnStart : undefined) : []
      const warnLines = warnStart >= 0 ? dataLines.slice(warnStart) : []
      const textHead = dataLines
        .slice(dataLines.findIndex((l: string) => l.includes('页面文本')) + 1, errStart > 0 ? errStart : undefined)
        .filter(Boolean).slice(0, 2).join(' | ')
      const diag = [...diagLines, ...warnLines].join('\n')
      return `${statusLine}\n[已读取浏览器页面${diagLines.length > 1 ? `，${diagLines.length - 1} 条控制台错误（已保留）` : ''}]\n${diag ? '<result_data>\n' + diag + '\n</result_data>\n' : ''}（已老化；页面文本只留锚点「${textHead.slice(0, 120)}」，read_browser 重读可取回；⚠️ 保留的控制台错误是当时的快照——验证修复后必须重读确认错误消失，不能凭此段判断当前状态）`
    }
    case 'browser_snapshot': {
      // P3-4：快照的决策字段是页面 URL/标题/元素计数与弹窗警告——元素清单可重拍
      // 取回（幂等）。保留头 4 行（页面/标题/弹窗/计数）+ 弹窗警告行。
      const head = dataLines.slice(0, 4).join('\n')
      const modalLine = dataLines.find((l: string) => l.includes('弹窗'))
      return `${statusLine}\n${head ? '<result_data>\n' + head + (modalLine && !head.includes('弹窗') ? `\n${modalLine}` : '') + '\n</result_data>\n' : ''}（已老化；元素清单已截断，browser_snapshot 重拍可取回——编号随重拍刷新，勿引用旧编号操作）`
    }
    case 'edit_file':
    case 'create_file': {
      // P1-3（20261102 二阶 PRD，对标 aider 编辑后不发 diff + Cline 旧内容占位符）：
      // veryOld 编辑/创建回执压成一行变更统计——此前 `return inner` 永不老化，
      // diff 原文是 29 轮 UI 任务实测的确认性膨胀源（15+ 处编辑全量常驻）。
      // 最新文件状态在磁盘/git_changes，历史 diff 细节对后续决策无增量价值。
      // mediumOld 无需特化：通用分支（>3000 字符删除+占位 / 小 diff 保留前 8 行）
      // 已正确覆盖；最近 2 条消息由 fullKeep 完整保留（AI 正在改的文件不受影响）。
      const plusCount = dataLines.filter((l: string) => l.startsWith('+') && !l.startsWith('+++')).length
      const minusCount = dataLines.filter((l: string) => l.startsWith('-') && !l.startsWith('---')).length
      const target = (meta.target as string) ?? '未知文件'
      return `${statusLine}\n[已${toolName === 'create_file' ? '创建' : '编辑'} ${target}: +${plusCount}/-${minusCount} 行]\n（已老化；最新内容在磁盘，需当前内容用 read_file 读取，需全量变更清单用 git_changes）`
    }
    default: {
      // 其他工具：保留 meta + 前 3 行
      const preview = dataLines.slice(0, 3).join('\n')
      return `${statusLine}${metaStr ? '\n' + metaStr : ''}\n${preview ? '<result_data>\n' + preview + '\n</result_data>' : ''}\n（已老化，保留前 3 行）`
    }
  }
}

/** 对标 Trae：工具结果生命周期管理（主动淘汰）
 * 在 budget 检查之前，对旧工具结果按类型截断：
 * - 最近 2 条消息（1 个工具调用）：完整保留（AI 正在用的上下文）
 * - 第 2-3 个工具调用（2-6 条消息前）：保留 meta + 前 8 行（可追溯）
 * - 更早：只保留 meta 摘要（一行，对标 Trae eviction）
 *
 * 按工具类型差异化截断：
 * - read_file: 非常旧时 → "[已读取 {path}, {N} 行]"（一行，16000→20 token）
 * - get_errors: 非常旧时 → "[检查: {N} 个错误]" 或 "[检查通过]"（一行）
 * - run_command: 非常旧时 → 保留 exit_code + 最后 3 行
 * - read_browser: 控制台错误/警告全保留（诊断信息），页面文本留锚点（P3-4）
 * - edit_file: veryOld 压一行 +N/-N 统计（P1-3）
 * - search_*: 非常旧时 → 只保留文件路径列表
 *
 * P2-1：isPathPinned 由参数注入（原 useAIStore.getState().isPathPinned）
 * 20261102 B1：readIntervalsOf 注入（path → 已读行区间）——veryOld read_file 摘要带区间锚
 *
 * 【2026-11-03 P1 用途重定位】原为**每轮**发送前投影（逐轮老化）；现已从每轮路径
 * 摘除（历史原样保留），唯一调用方为 buildLLMMessages 超预算压缩分支——对中间段
 * 以 keepRecent=0 全量 veryOld 语义做类型化压缩（调研报告 20261103_调研-上下文机制
 * 三重闸与竞品对标：Cline 90%/Roo 100% 阈值一次压缩，历史不逐轮触碰）。 */
export function ageToolResults(
  messages: LLMMessage[],
  keepRecent: number,
  isPathPinned: (path: string) => boolean,
  readIntervalsOf?: (path: string) => { start: number; end: number }[] | null,
): LLMMessage[] {
  if (messages.length <= 2) return messages
  const result: LLMMessage[] = [...messages]
  // 最近 2 条消息完整保留（1 个工具调用 = AI 当前在用的上下文）
  const fullKeep = 2
  // 第 2-3 个工具调用（中等旧）：meta + 8 行
  const mediumOldStart = Math.max(0, result.length - keepRecent)
  // 更早（非常旧）：只保留摘要
  const veryOldStart = Math.max(0, result.length - keepRecent * 2)

  for (let i = 0; i < result.length - fullKeep; i++) {
    const msg = result[i]

    // 对标 Trae：assistant 带 tool_calls 的老化（修复原逻辑漏处理导致 tool_calls 永不老化的根因）
    // 保留 tool_calls[].id 和 function.name 维持 OpenAI 配对，arguments 摘要化
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const veryOld = i < veryOldStart
      const mediumOld = i < mediumOldStart
      if (veryOld || mediumOld) {
        const agedToolCalls = msg.tool_calls.map(tc => ageToolCall(tc, veryOld))
        const contentStr = msg.content ?? ''
        const maxLen = veryOld ? 80 : 200
        const agedContent = contentStr.length > maxLen
          ? contentStr.slice(0, maxLen) + '...[已老化]'
          : contentStr
        result[i] = {
          ...msg,
          content: agedContent || null,
          tool_calls: agedToolCalls,
        }
      }
      // tool_calls 消息已处理，跳过下面的 content-only 老化
      continue
    }

    if (!msg.content) continue
    const isToolResult = msg.role === 'tool' || (msg.role === 'user' && msg.content.includes('<tool_results>'))
    if (!isToolResult) continue

    // 最近 fullKeep 条消息跳过（完整保留），其余全部老化
    // veryOld = 非常旧（keepRecent*2 之前）→ 激进截断
    // !veryOld = 中等旧（keepRecent 范围内但不是最近 2 条）→ meta + 8 行
    const veryOld = i < veryOldStart
    const aged = ageToolResultContent(msg.content, veryOld, isPathPinned, readIntervalsOf)
    if (aged !== msg.content) {
      result[i] = { ...msg, content: aged }
    }
  }
  return result
}

export function compressMessage(msg: LLMMessage, exemptArchived = false): LLMMessage {
  // P1（2026-10，复盘二-1）：最近一条存档长消息豁免——调用方把该消息标为
  // exempt 后原样返回，不做任何截断（保全文优先于保预算）
  if (exemptArchived) return msg
  // 对标 Trae：带 tool_calls 的 assistant 也参与压缩（三级压缩触发后）
  // 原逻辑 return msg 导致 budget 超阈后的三级压缩对 tool_calls 完全无效，是 token 累积的根因之一
  // 保留 tool_calls[].id 和 function.name 维持 OpenAI 配对，arguments 摘要化
  // 注意：必须放在 !content 检查之前，因为 FC 模式下 tool_calls 消息 content 通常为 null
  if (msg.tool_calls && msg.tool_calls.length > 0) {
    const agedToolCalls = msg.tool_calls.map(tc => ageToolCall(tc, true))
    const contentStr = msg.content ?? ''
    const agedContent = contentStr.length > 80
      ? contentStr.slice(0, 80) + '...[已压缩]'
      : contentStr
    return { ...msg, content: agedContent || null, tool_calls: agedToolCalls }
  }

  if (!msg.content) return msg
  const content = msg.content

  // 工具结果消息（role: 'tool' 或 role: 'user' 且含 <tool_results>）
  if (msg.role === 'tool' || (msg.role === 'user' && content.includes('<tool_results>'))) {
    // 不再对工具结果做激进压缩（丢弃 result_data 会导致 AI 反复重读文件形成死循环）
    // normal 和 lossless 都保留 meta + 前 3 行内容，让 AI 能看到工具返回的关键信息
    const compressed = compressToolResults(content)
    if (compressed.length < content.length) {
      return { ...msg, content: compressed }
    }
    return msg
  }

  // P1-1（2026-11-01，对标 Claude Code Context Edit / Cursor 全量消息保留）：
  // user/assistant 对话文本**原样保留，永不截断**。
  // 旧逻辑中间段 user 截 300/500 字、assistant 截 400 字——早期方案/结论被截成
  // 碎片直接损害产出（实测 24 集剧本 4748 字被截 300 字，storyboard 传参失去
  // 原文依据）。长输入已有三层保护不再需要截断兜底：
  //   ① send 时 >800 字自动落盘 .zyctx/（archivedPath 可 read_file 恢复）
  //   ② ageToolResults 已硬化旧工具结果
  //   ③ 预算压力由"渐进丢弃 + LLM 结构化摘要"整条承担（整条移除+摘要替代
  //      语义远优于碎片化截断——截断是语义谋杀，丢弃+摘要是语义转存）
  return msg
}

/** 压缩 <tool_results> 块：每个工具结果只保留 <meta> JSON 头 + 前 3 行可视化内容 */
function compressToolResults(content: string): string {
  // 匹配每个 <tool_result tool="xxx">...</tool_result> 块
  return content.replace(/<tool_result\s+tool="(\w+)">([\s\S]*?)<\/tool_result>/g, (match, toolName, inner) => {
    // 提取 <meta> JSON
    const metaMatch = inner.match(/<meta>(\{.*?\})<\/meta>/)
    let metaSummary = ''
    if (metaMatch) {
      try {
        const m = JSON.parse(metaMatch[1])
        metaSummary = ` [${m.tool}: success=${m.success} target=${m.target} category=${m.category}` +
          (m.err_code ? ` err=${m.err_code}` : '') +
          (m.has_more ? ` has_more` : '') + ']'
      } catch {
        metaSummary = ''
      }
    }

    // 提取状态行（✅/❌ 消息）
    const statusLine = inner.split('\n').find((l: string) => /^\s*[✅❌]/.test(l)) ?? ''

    // 提取 result_data 前 8 行（跳过 meta 头行）— 对标 Trae：保留更多有效信息
    const dataMatch = inner.match(/<result_data>\n([\s\S]*?)<\/result_data>/)
    let preview = ''
    if (dataMatch) {
      const lines = dataMatch[1].split('\n').filter((l: string) => l && !l.startsWith('<meta>'))
      preview = lines.slice(0, 8).join('\n')
      if (lines.length > 8) {
        preview += `\n...(已压缩，跳过 ${lines.length - 8} 行)`
      }
    }

    return `<tool_result tool="${toolName}">${statusLine}${metaSummary}\n${preview ? '<result_data>\n' + preview + '\n</result_data>\n' : ''}</tool_result>`
  })
}

/** 配对完整性校验：丢弃孤立的 tool 结果消息（无对应 assistant.tool_calls）
 * 对标后端 _serialize_openai_messages 的配对修复逻辑：
 * OpenAI API 要求每条 role=tool 消息必须紧跟一条带对应 tool_call_id 的 assistant.tool_calls，
 * 否则会报错。压缩/丢弃后可能产生孤立 tool 结果，此处统一兜底清理。 */
export function dropOrphanToolResults(messages: LLMMessage[]): LLMMessage[] {
  const validCallIds = new Set<string>()
  for (const m of messages) {
    if (m.tool_calls) {
      for (const tc of m.tool_calls) validCallIds.add(tc.id)
    }
  }
  return messages.filter((m) => {
    if (m.role === 'tool' && m.tool_call_id) {
      return validCallIds.has(m.tool_call_id)
    }
    return true
  })
}

/** P0：对将被丢弃的中间消息生成/滚动合并结构化摘要。
 *  增量合并：若 cache 已有摘要且覆盖部分消息，把旧摘要 + 新丢弃内容一起交给 LLM 滚动更新（避免重复摘要前缀）。
 *  返回摘要文本；失败返回 null（调用方降级用机械占位符）。
 *  P2-1：callLLM（轻量摘要）与 convId 由参数注入（原 getState() 读取） */
export async function summarizeDroppedMessages(
  dropped: LLMMessage[],
  convId: number | null,
  callLLM: LightweightLLM,
): Promise<string | null> {
  if (dropped.length === 0) return null
  const prev = contextGuard.compactSummaryCache && contextGuard.compactSummaryCache.convId === convId ? contextGuard.compactSummaryCache : null
  // 序列化丢弃消息（截断单条防超长）：content 保留前 1500 字符 + tool_calls 只留工具名
  const parts = dropped.map((m) => {
    const content = (m.content ?? '').slice(0, 1500)
    const calls = m.tool_calls?.map((tc) => tc.function?.name ?? '').filter(Boolean).join(',') ?? ''
    return `[${m.role}${calls ? `:${calls}` : ''}] ${content}`
  })
  const prevSummary = prev ? `\n\n【已有旧摘要（请滚动合并，保留仍有效的内容）】\n${prev.summary}` : ''
  try {
    // P1-2：摘要调用 usage 计入任务预算（此前游离在预算外）
    const { text: summary, usage } = await callLLM(
      `【将被压缩丢弃的对话历史】\n${parts.join('\n\n')}${prevSummary}`,
      COMPACT_SUMMARY_SYSTEM,
    )
    if (usage) {
      contextGuard.lastSummaryUsage = usage.prompt_tokens + usage.completion_tokens
      debugLog(`[P1-2] 摘要调用计入预算：+${contextGuard.lastSummaryUsage} tokens`)
    }
    return summary || null
  } catch {
    return null
  }
}

// P2-2（20261102 二阶 PRD）：摘要包七段模板——对标 gemini-cli memoryCompressionPrompt。
// 旧四段（目标/决策/文件清单/待办）缺三块关键记忆：用户偏好与约束（改样式被否决
// 的方向会在压缩后丢失，AI 重蹈覆辙）、文件系统影响（compact 后已读清单全标 stale，
// 但"哪些文件刚被改过"的事实只在被压掉的 diff 里）、任务状态机（todo 进度）。
// 七段：goal/constraints/knowledge/artifacts/fs/actions/task_state。
// 保留 P1-1 自适应长度语义（300-2000 字引导，非硬截断）。
const COMPACT_SUMMARY_SYSTEM = '你是 AI 编程助手的上下文压缩器。把输入的对话历史压缩为结构化摘要，供助手继续任务时参考。只输出摘要本身，格式（七段，空段写"无"）：\n## 任务目标\n用户要完成什么（一句话，含验收标准若有）\n## 用户约束与偏好\n用户的明确要求、否决过的方向、风格/技术偏好——这是最易丢失且最贵的记忆，宁多勿少\n## 关键发现与决策\n技术结论、踩坑、方案取舍（代码位置用 file:line）\n## 已产出物\n已创建/生成的重要产物（文件、节点、资产）及其位置\n## 文件系统影响\n每个被创建/修改/删除的文件一行（路径 + 变更性质），已读取过的关键文件清单\n## 已完成动作\n按时间序的关键动作流水（一行一动作，工具调用压缩为动词+对象）\n## 任务状态\ntodo 进度（done/running/pending 各步）、下一步、未决问题\n按信息量自适应长度，内容多就写长（剧情/设定/参数等关键事实宁多勿少），通常 300-2000 字。保留全部事实（文件路径、行号、参数值、名称设定、剧情结论），不要复述原文措辞。'

/** P1：对大工具结果消息后台生成摘要（主循环工具执行后调用，不 await）
 *  P2-1：callLLM 由参数注入（原直接调 useAIStore.callLLMLightweight） */
export function scheduleToolResultSummary(msg: ChatMessage, callLLM: LightweightLLM): void {
  if (contextGuard.toolResultSummaries.has(msg.id)) return
  const content = msg.content ?? ''
  if (content.length < 2000) return
  // 内存上限保护：超 300 条删最早插入项（Map 迭代序 = 插入序）
  if (contextGuard.toolResultSummaries.size > 300) {
    const firstKey = contextGuard.toolResultSummaries.keys().next().value
    if (firstKey !== undefined) contextGuard.toolResultSummaries.delete(firstKey)
  }
  // 保护名单：代码读取（<L 前缀）与编辑 diff 保持原文精确性
  if (content.includes('<L ') || content.includes('<diff>')) return
  contextGuard.toolResultSummaries.set(msg.id, '') // 先占位防重复调度
  callLLM(
    `【工具结果原文（前 4000 字符）】\n${content.slice(0, 4000)}`,
    '你是工具输出压缩器。把输入的工具结果压缩为 2-3 行事实摘要：保留了什么信息、关键数据（路径/行号/数量/结论）。只输出摘要，不超过 150 字，末尾附"（原文已压缩）"。',
    300,
  ).then(({ text: summary }) => {
    if (summary) {
      contextGuard.toolResultSummaries.set(msg.id, summary)
    } else {
      contextGuard.toolResultSummaries.delete(msg.id) // 失败移除占位，下轮可重试
    }
  }).catch(() => {
    contextGuard.toolResultSummaries.delete(msg.id)
  })
}

/**
 * 构建发给 LLM 的消息数组（带三级上下文压缩）。
 *
 * 关键处理：
 * 1. 过滤掉工具状态消息（role: 'assistant' + isToolResult），它们是 UI 专用，不应发给 LLM
 * 2. 跳过空内容的 assistant 消息（stripToolCalls 后可能为空）
 * 3. 合并连续同角色消息（如 user 消息后紧跟工具结果消息，都是 user 角色），避免 OpenAI API 报错
 * 4. 阶段4-2: 三级上下文压缩 — 超阈值时自动摘要历史消息
 *    - 头部：第一条用户消息（任务目标）始终保留原文
 *    - 尾部：最近 6 条消息始终保留原文（当前工作上下文）
 *    - 中间：超阈值时按消息类型压缩（工具结果只保留 meta 头 + 前 3 行；长文本截断到 300 字符）
 *
 * P2-1：会话状态读取改为 env 注入（原 useAIStore.getState()），行为零变更。
 */
export function buildLLMMessages(
  allMessages: ChatMessage[],
  systemContent: string,
  maxTokens: number = 30000,
  dynamicContext?: string,
  /** P0 auto-compact 扩展：
   *  collector：收集本轮被三级压缩丢弃的中间消息（主循环 dry-run 用，供 LLM 摘要）
   *  silent：静默模式（dry-run 时跳过 contextCompacted toast，防止 UI 重复提示）
   *  P0-1 扩展（2026-11-01）：
   *  stableContext：跨轮不变的稳定上下文（buildStableContext 产物），作为第二条
   *    system 注入（缓存前缀的一部分）；dynamicContext 语义改为易变上下文，
   *    组装进消息流尾部（最后一条 user 消息前置 <volatile_context> 块）而非 system */
  opts?: { collector?: { dropped: LLMMessage[] }; silent?: boolean; stableContext?: string },
  /** P2-1：会话环境注入（chatMode/convId/isPathPinned/模板展开/压缩通知/重注入包） */
  env?: CompressionEnv,
): LLMMessage[] {
  // 根据对话模式调整压缩策略
  // P3.1 修复：TAIL_KEEP 6→12（normal）。旧值 6 意味着 AI 工作记忆仅约 1.5 个 ReAct 轮
  // （一轮=assistant+tool 结果 2-4 条消息），出窗即老化占位——"AI 失忆重读"的机制来源。
  // 窗口自适应（P10.1）后预算充足，12 条（约 3-4 轮）显著降低重读率；lossless 同步 12→20。
  const chatMode = env?.chatMode ?? 'normal'
  const TAIL_KEEP = chatMode === 'lossless' ? 20 : 12

  const filtered: LLMMessage[] = []

  for (const m of allMessages) {
    // 跳过错误消息
    if (m.status === 'error') continue
    // 跳过工具状态消息（UI 专用，发给 LLM 会造成困惑）
    if (m.isToolResult && m.role === 'assistant') continue
    // 跳过空内容的 assistant 消息（但有 fcToolCalls 的保留）
    if (m.role === 'assistant' && !m.content.trim() && !m.fcToolCalls) continue

    // 过滤一次性 transient 执行指令消息（direction B 旧协议）。
    // P0 修复（2026-09）：原条件 `m.internal && !content.includes('<tool_results>')` 会误杀
    // 全部守卫事实注入（解析失败回传/空响应事实/token 预算/软上限/探索预算/同错复发指引）——
    // 它们都是 internal user 消息且不含 <tool_results>，与旧执行指令无法区分，导致
    // 注入后下一轮即被丢弃、守卫机制整体失效。现拆分为 transient 标记：事实注入
    // 跨轮可见（internal=true, transient 不设），旧执行指令标 transient 后本轮即弃
    if (m.transient && m.role === 'user') continue

    const msg: LLMMessage = { role: m.role, content: m.content }
    // M1 模板标签：user 消息中的 {{tpl:id}} 标记展开为模板全文+usage_hint。
    // 只展开 user 消息（assistant 不会产生标记；工具结果含 "{{" 被前置 includes 检查跳过）
    if (m.role === 'user' && m.content && m.content.includes('{{tpl:')) {
      msg.content = env?.expandTemplate
        ? env.expandTemplate(m.content)
        : m.content
    }
    // w3-3 多模态：图片旁路透传（压缩/老化逻辑只操作 content 字符串，images 原样保留）
    if (m.images && m.images.length > 0) {
      msg.images = m.images
    }
    // 长输入存档路径透传（compressMessage 截断标记引用，AI 可 read_file 恢复）
    if (m.archivedPath) {
      msg.archivedPath = m.archivedPath
    }
    // P1 per-step 摘要：大工具结果隔轮降级为 LLM 摘要（Map 未命中/空串占位时保持原文）
    if (m.isToolResult) {
      const summarized = contextGuard.toolResultSummaries.get(m.id)
      if (summarized) {
        msg.content = `<tool_results>（已压缩）${summarized}</tool_results>`
      }
    }
    if (m.fcToolCalls) {
      msg.tool_calls = m.fcToolCalls
      if (!m.content.trim()) msg.content = null
    }
    if (m.fcToolCallId) {
      msg.tool_call_id = m.fcToolCallId
    }
    filtered.push(msg)
  }

  // ── P1 架构对齐（2026-11-03，调研报告 20261103_调研-上下文机制三重闸与竞品对标）──
  // 逐轮老化下线：预算内历史**原样保留**（Cline/Roo 均如此——历史不碰，膨胀
  // 推迟到超预算的一次性压缩）。原 ageToolResults 每轮投影截断旧工具结果，
  // 是"AI 失忆→重读→回灌→再老化"循环的机制根源；P0 拆闸后该循环的"刹车"
  // 已拆，逐轮截断只剩制造重读动机的副作用，无保留价值。
  // ageToolResults 函数保留，用途重定位为**压缩期**中间段的类型化压缩器（见下）。
  const aged = filtered

  // P0-1：稳定上下文进 system 区预算；易变上下文（尾注块）按其 token 一起扣减预算
  const systemTokens = estimateTokens(systemContent) + estimateTokens(opts?.stableContext ?? '') + estimateTokens(dynamicContext ?? '')
  // P5 滑动窗口（对标 OpenDev）：超长会话（>100 条消息）提前收紧 budget 触发压缩，
  // 不等 token 超限——防止消息数无限增长拖慢每轮构建与推理（长上下文注意力稀释）
  const baseBudget = maxTokens - systemTokens
  const budget = aged.length > 100 ? Math.floor(baseBudget * 0.7) : baseBudget

  // 历史原样计算 token（无老化截断——超预算才动历史）
  // 对标 Trae：token 估算必须包含 tool_calls.arguments，否则 budget 永不超阈，三级压缩永不触发
  const totalTokens = aged.reduce((sum, m) => sum + estimateMessageTokens(m), 0)
  if (totalTokens <= budget) {
    return mergeConsecutiveMessages(aged, systemContent, dynamicContext, opts?.stableContext)
  }

  // ── 超预算：一次性压缩（竞品形态：只在边界事件动历史）──
  // 头部：第一条 user 消息始终保留（任务目标）
  // 尾部：最近 TAIL_KEEP 条消息始终保留（当前工作上下文）——对齐 Cline 尾保 20K tokens
  // 中间：类型化压缩（ageToolResults 的 veryOld 语义：read_file→区间锚摘要、
  //   edit→+N/-N 统计、get_errors→状态行、run_command→exit_code+尾3行）+ 超限渐进丢弃
  const head: LLMMessage[] = []
  let headEnd = 0
  // 找到第一条 user 消息作为头部
  for (let i = 0; i < aged.length; i++) {
    if (aged[i].role === 'user' && !aged[i].tool_call_id) {
      head.push(aged[i])
      headEnd = i + 1
      break
    }
  }

  const tailStart = Math.max(headEnd, aged.length - TAIL_KEEP)
  const tail = aged.slice(tailStart)
  // 中间段整体按 veryOld 压缩（keepRecent=0：中间段全部是最早被压缩的内容；
  // 钉住文件豁免保留——压缩期钉住语义：热文件不进类型化截断，维持全文）
  const middle = ageToolResults(aged.slice(headEnd, tailStart), 0, env?.isPathPinned ?? (() => false), env?.readIntervalsOf)

  // P1 修复（2026-10，复盘二-1）：最近一条存档长消息豁免压缩。
  // 长文档/剧本任务的"当前工作对象"（最新一次 >800 字粘贴的原文）落在中间段时
  // 被压到 300 字，AI 只能靠截断标记 + 剧情记忆脑补（实测整章原文被重建走样）。
  // 头部豁免只保护第一条 user 消息，任务中途进来的长消息没有保护——
  // 现豁免最近一条带 archivedPath 的 user 消息：保全文优先于保预算
  //（原文存档可随时 read_file 恢复，豁免是为了免去 AI 的恢复成本与脑补风险）。
  let lastArchivedIdx = -1
  for (let i = middle.length - 1; i >= 0; i--) {
    const m = middle[i] as LLMMessage & { archivedPath?: string }
    if (m.role === 'user' && !m.tool_call_id && m.archivedPath) { lastArchivedIdx = i; break }
  }
  const exemptArchived = lastArchivedIdx >= 0 ? (middle[lastArchivedIdx] as LLMMessage & { archivedPath?: string }) : null

  // 压缩中间消息（豁免消息原样保留）
  // 中间段已由 ageToolResults(keepRecent=0) 做了类型化压缩（read_file→区间锚一行、
  // edit→统计行、get_errors→状态行、run_command→exit+尾3行），compressMessage 对
  // tool 消息的 compressToolResults 再叠一层（保留 meta+前3行）只会重复劳动：
  // 摘要行通常短于"前3行"兜底，实际是幂等近似。维持链路不变（渐进丢弃依赖
  // compressedMiddle 与 droppedCallIds 的同一数组），行为稳定优先。
  const compressedMiddle = middle.map((m) => compressMessage(m, exemptArchived !== null && m === exemptArchived))

  // 计算压缩后 token，若仍超阈值，则进一步丢弃最早的中间消息
  let kept = [...head, ...compressedMiddle, ...tail]
  let keptTokens = kept.reduce((sum, m) => sum + estimateMessageTokens(m), 0)

  // 渐进式丢弃：从中间消息的头部开始丢弃，直到不超阈值或中间消息耗尽
  // 对标后端 _serialize_openai_messages 的配对修复逻辑：
  // 以 (assistant.tool_calls, tool.result) 为原子对——若丢弃的 assistant 消息有 tool_calls，
  // 则其后对应的 tool 结果消息也一起丢弃，避免产生孤立的 tool 结果（OpenAI 要求 tool 结果必须紧跟带 tool_calls 的 assistant）
  //
  // P1-1 清理前抢救（2026-11-01，对标 Anthropic Memory Tool）：
  // 本会话尚未用过抢救额度（salvageUsed < 2）时，丢弃触发改为"暂存签名 + 本轮跳过
  // 丢弃"——主循环消费 pendingDrop 注入抢救指令，AI 把关键事实写进回复后，
  // 下一轮重建（salvageUsed 已推进）才真正执行丢弃。超额度后回到直接丢弃。
  const convIdNow = env?.convId ?? null
  const salvageEligible = contextGuard.pendingDrop === null && contextGuard.salvageUsed < 2
  if (salvageEligible) {
    contextGuard.pendingDrop = {
      convId: convIdNow,
      signatures: middle.slice(0, Math.min(3, middle.length)).map((m) => {
        const calls = m.tool_calls?.map((tc) => tc.function?.name ?? '').filter(Boolean).join(',') ?? ''
        return `[${m.role}${calls ? `:${calls}` : ''}] ${(m.content ?? '').slice(0, 60)}`
      }),
      messageCount: middle.length,
    }
    // 本轮跳过丢弃：直接返回压缩后（无丢弃）的消息集——上下文可能仍超预算，
    // 由抢救指令驱动 AI 收敛（下一轮消息变短 + salvageUsed 推进后正常丢弃）
    return mergeConsecutiveMessages(dropOrphanToolResults(kept), systemContent, dynamicContext, opts?.stableContext)
  }
  let dropIdx = 0
  while (keptTokens > budget && dropIdx < compressedMiddle.length) {
    const dropped = compressedMiddle[dropIdx]
    keptTokens -= estimateMessageTokens(dropped)
    // 若丢弃的 assistant 带 tool_calls，连带丢弃其后所有对应的 tool 结果消息（按 tool_call_id 匹配）
    if (dropped.tool_calls && dropped.tool_calls.length > 0) {
      const droppedCallIds = new Set(dropped.tool_calls.map((tc) => tc.id))
      let j = dropIdx + 1
      while (j < compressedMiddle.length && droppedCallIds.has(compressedMiddle[j].tool_call_id ?? '')) {
        keptTokens -= estimateMessageTokens(compressedMiddle[j])
        j++
      }
      dropIdx = j
    } else {
      dropIdx++
    }
  }

  if (dropIdx > 0) {
    const droppedMsgs = compressedMiddle.slice(0, dropIdx)
    const droppedTool = droppedMsgs.filter((m) => m.role === 'tool' || (m.content ?? '').includes('<tool_results>')).length
    const droppedUser = droppedMsgs.filter((m) => m.role === 'user' && !(m.content ?? '').includes('<tool_results>')).length
    const droppedAssistant = droppedMsgs.filter((m) => m.role === 'assistant').length

    // P0：把丢弃消息交给 collector（主循环异步生成 LLM 摘要）
    if (opts?.collector) opts.collector.dropped = droppedMsgs

    // P0：LLM 结构化摘要优先（cache 匹配当前会话时），机械占位符兜底
    const compactCache = contextGuard.compactSummaryCache
    const llmSummary = compactCache && compactCache.convId === convIdNow && compactCache.summary
      ? compactCache.summary
      : null
    // 压缩后重注入包（对标 Claude Code compact 后白名单重注入）：
    // 摘要只回答"发生过什么"，不回答"现在的工作对象是什么"——AI 压缩后仍要花 3-5 轮
    // 重新 read_file/list_directory 找回工作现场，刚腾出的预算立刻被回灌吃掉（压缩→重读→再压缩震荡）。
    // 系统确定性知道的（fileChanges 精确记录、currentPlan 实时状态）主动递给 AI，
    // 替代其自发重新探索——每条都是硬事实，无脑补风险。
    const reinject = env?.buildReinjection ? env.buildReinjection() : ''
    const summary: LLMMessage = {
      role: 'system',
      content: llmSummary
        ? `[上下文摘要（auto-compact）] 以下早期消息（${droppedMsgs.length} 条：${droppedUser} 用户/${droppedAssistant} AI/${droppedTool} 工具结果）已压缩为此摘要，语义已保留，无需重读：\n\n${llmSummary}${reinject}`
        : `[上下文摘要] 已省略 ${droppedMsgs.length} 条早期消息（${droppedUser} 条用户消息、${droppedAssistant} 条 AI 回复、${droppedTool} 条工具结果）。任务目标已保留在上方。请基于当前消息继续。${reinject}`,
    }
    kept = [...head, summary, ...compressedMiddle.slice(dropIdx), ...tail]
    // P2-14 修复：压缩发生时通知用户（对标 TraeWork 上下文使用率可视化）
    // 通过 store 临时标记，UI 层监听后显示 toast 提示
    // P0：silent 模式（主循环 dry-run）跳过——正式 toast 由主循环摘要完成后统一发
    // P2-1：onCompacted 回调注入（原 useAIStore.setState 直写）
    if (!opts?.silent) {
      env?.onCompacted?.(droppedMsgs.length)
    }
  }

  // 配对完整性校验：压缩/丢弃后可能产生孤立 tool 结果，统一兜底清理
  return mergeConsecutiveMessages(dropOrphanToolResults(kept), systemContent, dynamicContext, opts?.stableContext)
}

/** 合并连续同角色消息，确保 user/assistant 交替（OpenAI API 要求）
 * 注意：tool 消息和带 tool_calls 的 assistant 消息独立存在，不参与合并
 * P0-1（2026-11-01）：stableContext 作第二条 system（缓存前缀），volatileContext
 * 改为最后一条 user 消息前置 <volatile_context> 块（易变内容后置，护住缓存前缀） */
export function mergeConsecutiveMessages(
  messages: LLMMessage[],
  systemContent: string,
  volatileContext?: string,
  stableContext?: string,
): LLMMessage[] {
  const merged: LLMMessage[] = [{ role: 'system', content: systemContent }]
  // P0-1 缓存断点链：稳定上下文作为第二条 system（跨轮字节级一致，缓存前缀一部分）；
  // 易变上下文改为消息流尾部注入（最后一条 user 消息前置 <volatile_context> 块）——
  // 旧方案每轮变化的第二条 system 会打断缓存前缀，整段历史每轮全价重发。
  if (stableContext) {
    merged.push({ role: 'system', content: stableContext })
  }
  for (const msg of messages) {
    if (msg.role === 'system') {
      // 系统摘要消息直接插入（不合并）
      merged.push(msg)
      continue
    }
    // tool 消息和带 tool_calls 的消息独立存在，不参与合并
    if (msg.role === 'tool' || msg.tool_calls) {
      merged.push(msg)
      continue
    }
    const last = merged[merged.length - 1]
    // msg.role 此处已收窄为 'user' | 'assistant'（'system'/'tool' 在上方分支已 continue），
    // 故 last.role === 'system' 时 msg.role === last.role 必为 false，无需再判 last.role !== 'system'
    if (msg.role === last.role && !last.tool_calls) {
      last.content = (last.content ?? '') + '\n\n' + (msg.content ?? '')
    } else {
      merged.push(msg)
    }
  }
  // 易变上下文尾注：找到最后一条 user 消息，前置 <volatile_context> 块。
  // 只附加进请求组装（不落库不进 UI），随请求重建——压缩/合并后 user 消息可能被
  // 合并成一个 content，尾注仍应贴在最后一个 user 消息上；无 user 消息（纯工具流
  // 异常态）时降级为独立 user 消息附加在末尾。
  if (volatileContext) {
    for (let i = merged.length - 1; i >= 0; i--) {
      if (merged[i].role === 'user' && !merged[i].tool_call_id) {
        merged[i] = {
          ...merged[i],
          content: `<volatile_context>\n${volatileContext}\n</volatile_context>\n\n${merged[i].content ?? ''}`,
        }
        return merged
      }
    }
    merged.push({ role: 'user', content: `<volatile_context>\n${volatileContext}\n</volatile_context>` })
  }
  return merged
}

/** 从回复中解析计划小节（对标 Trae：优先靠 todo_write 工具，正则仅作回退）
 * 兼容多种标题写法：## 计划 / ## 步骤 / ## Steps / ## 方案 / ## 执行计划
 */
export function parsePlan(text: string): PlanItem[] | null {
  const match = text.match(/##\s*(?:计[划划]|步[骤骤]|Steps?|方案|执行计划|Implementation\s+Plan)[\s\S]*?(?=\n##\s|$)/i)
  if (!match) return null
  const lines = match[0]
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    // 兼容三种列表格式：- / * / 数字.
    .filter((l) => /^([-*]\s+)|(\d+[.)]\s+)/.test(l))
  if (lines.length === 0) return null
  return lines.map((l, i) => ({
    id: `plan-${i}`,
    text: l.replace(/^([-*]|\d+[.)])\s+/, ''),
    done: false,
  }))
}
