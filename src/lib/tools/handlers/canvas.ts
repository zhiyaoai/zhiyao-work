/**
 * 画布工作流组（后台「画布工作流」分组，9 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * canvas_get_snapshot / canvas_add_node / canvas_add_nodes / canvas_update_node /
 * canvas_delete_node / canvas_connect / canvas_execute / canvas_apply_template /
 * canvas_script_to_storyboard
 *
 * P4 Design 工作流：AI 通过 canvasBridge 桥接层操作当前工作流画板（链注入保持角色一致性）；
 * canvas_script_to_storyboard 走后端 LLM 解析（/api/client/canvas/script-to-storyboard）。
 */

import { useAIStore } from '@/store/useAIStore'
import { useAuthStore } from '@/store/useAuthStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { API_BASE_URL } from '@/config/app'
import { canvasBridge } from '@/lib/canvasBridge'
import type { CanvasNodeType, CanvasEdgeType } from '@/lib/canvas/types'
import { failResult, makeMetaLine, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'
import { TIMEOUTS } from '@/lib/constants'

/** 画板未就绪的统一兜底（扁平架构下画板常驻 ready，仅极端时序会走到——如正在切换项目）。
 *  仅用于 canvas_* 工具的 "not ready" 分支。 */
function canvasNotReadyResult(tool: string, summary: string): ToolResult {
  return failResult({
    tool, target: 'canvas', category: 'not_found', err_code: 'E_CANVAS_NOT_READY',
    message: '画板未就绪（可能正在切换项目），请稍候后重试',
    summary,
  })
}

/** P0-A（2026-09）：append 确认记忆——confirm_append 已确认过的节点集合（模块级，
 *  会话生命周期）。同节点后续 append 段直接放行；rewrite_prompt/覆盖写入清除。
 *  背景：150 万 token 事故中"分段 append 每段被拦一次"的乒乓（每段 2 轮）。 */
const confirmedAppendNodes = new Set<string>()

/* ── P1 修复（2026-09）：E-6 canvas_get_snapshot 分层输出 ──
 * 40+ 节点长片场景全量快照（含完整 prompt/modelId）token 线性膨胀——
 * 默认精简（id/type/title/status + 截断 prompt），include_details 指定节点附完整 data。 */

/** P2-8（2026-09）：节点类型白名单——AI 幻觉拼写（如 "imagee"/"vedio"）旧链
 *  无一处校验，createDefaultCanvasNodeData 在 DEFAULT_NODE_TITLE[type] 处
 *  TypeError 崩溃整条工具链。非法类型归一化为 text 并在结果中告知 AI 自纠 */
const CANONICAL_NODE_TYPES = new Set(['text', 'note', 'image', 'video', 'audio', 'stitch'])
function normalizeNodeType(raw: unknown): { type: CanvasNodeType; corrected: boolean } {
  const s = String(raw ?? '').trim().toLowerCase()
  if (CANONICAL_NODE_TYPES.has(s)) return { type: s as CanvasNodeType, corrected: false }
  // 常见幻觉拼写纠错（编辑距离 1 内的意图匹配）
  const fuzzy: Record<string, CanvasNodeType> = {
    imagee: 'image', images: 'image', img: 'image', picture: 'image',
    vedio: 'video', vidio: 'video', clip: 'video',
    txt: 'text', textarea: 'text', textnode: 'text',
    notenode: 'note', sticky: 'note',
    auido: 'audio', sound: 'audio', music: 'audio',
    stich: 'stitch', concat: 'stitch', merge: 'stitch',
  }
  if (fuzzy[s]) return { type: fuzzy[s], corrected: true }
  return { type: 'text', corrected: true }
}

/** 快照默认输出的 prompt 截断上限（字符） */
const SNAPSHOT_PROMPT_CAP = 200

/* @图片N 引用纪律防线（parseRefBindings/assetKeywords/checkRefUsage）已于
 * 2026-11-05 按用户决策整体移除：该纪律仅适用于即梦/Seedance 官方 @图片N 语法，
 * 对其他视频模型无效；且"绑定挂满每个镜头 + 正文提及关键词未 @ 即警告"的组合
 * 对 AI 构成不可满足义务（伏笔绑定的角色本镜不出场是合理状态），实测引发连环
 * 快照空转。@图片N 作为可选语法说明保留在提示词 L3（模型支持时可用，无校验）。 */

/* ── P1-6 双管线合一（2026-10）：prompt 写入的共享实现 ──
 * canvas_update_node 与 canvas_batch_update 的写入语义（rewrite 校验、append
 * 双写防线、确认记忆管理、写后回读）原先两处独立复制——append 防线、3000 字
 * 上限、"确认记忆清除"在两条管线间已经漂移出三个版本差异（如超长 append
 * 仅批量拦、rewrite 空串仅单节点拦）。防线修一处漏一处是结构性风险，
 * 收敛为单一实现，两条管线仅错误呈现不同：单节点 fail-fast 整体返回，
 * 批量跳过该项继续。 */
type PromptUpdateResolution =
  | { finalPatch: Record<string, unknown> }
  | { error: { err_code: Extract<ToolMeta['err_code'], string>; message: string } }

/** rewrite/append 语义解析（校验 + 双写防线 + 确认记忆），两条管线共用。
 * rewritePrompt/appendPrompt 传 null 表示未使用该模式。 */
function resolvePromptUpdate(params: {
  nodeId: string
  patch: Record<string, unknown>
  rewritePrompt: string | null
  appendPrompt: string | null
  confirmAppend: boolean
  /** 节点当前已有 prompt（调用方从快照读取；append 拼接与防线用） */
  existing: string
}): PromptUpdateResolution {
  const { nodeId, patch, rewritePrompt, appendPrompt, confirmAppend, existing } = params
  if (rewritePrompt !== null) {
    // rewrite_prompt（替换语义，一次调用 = 清空 + 写入）：顶层参数享序列化
    // 优势（3000 字上限，规避 JSON 转义劣化）；确认记忆清除（内容换主）
    if (rewritePrompt.length === 0) {
      return { error: { err_code: 'E_REWRITE_EMPTY', message: `节点 ${nodeId} rewrite_prompt 不能为空——要清空节点请传 data: { prompt: \"\" }` } }
    }
    if (rewritePrompt.length > 3000) {
      return { error: { err_code: 'E_REWRITE_TOO_LONG', message: `节点 ${nodeId} rewrite_prompt 单段上限 3000 字（收到 ${rewritePrompt.length} 字）。超长内容改用策略：rewrite_prompt 写前 3000 字 + append_prompt 逐段续写（首个 append 已确认过不再拦截）` } }
    }
    confirmedAppendNodes.delete(nodeId)
    return { finalPatch: { ...patch, prompt: rewritePrompt } }
  }
  if (appendPrompt !== null && appendPrompt.length > 0) {
    // append 超长校验（原仅批量管线拦截，2026-10 统一）：转义劣化风险随段长上升
    if (appendPrompt.length > 3000) {
      return { error: { err_code: 'E_APPEND_TOO_LONG', message: `节点 ${nodeId} append_prompt 单段上限 3000 字（收到 ${appendPrompt.length} 字），拆段续写` } }
    }
    // 首段（节点已有内容且未确认过）拦截一次；confirm 或已确认 → 放行
    if (existing.length > 300 && !confirmAppend && !confirmedAppendNodes.has(nodeId)) {
      return { error: { err_code: 'E_APPEND_ON_WRITTEN', message: `节点 ${nodeId} prompt 已有 ${existing.length} 字（storyboard/先前写入），append_prompt 是「拼接到末尾」不是替换。二选一：①整体改写 → 传顶层 rewrite_prompt（替换语义，不触发本防线）；②确认追加 → 重发本调用并加 confirm_append: true（本节点后续 append 不再重复拦截）` } }
    }
    confirmedAppendNodes.add(nodeId)
    return { finalPatch: { ...patch, prompt: existing + appendPrompt } }
  }
  return { finalPatch: patch }
}

/** 写后回读验证（2026-09-23 假阳性修复的统一版）：从 store 回读真实存储值——
 * ①存储值 ≠ 写入值时 ⚠ 提示（refLines 订阅等同步回写，以存储值为准报告）；
 * ②返回尾部 80 字切片（AI 从返回值直接确认写入效果，消除"写完拍快照复查"
 * 的动机，实测该复查一次 40K+）。expectedPrompt 传 undefined 表示纯元数据更新
 * （无尾部切片）。（2026-11-05 用户定稿移除 @图片N 引用纪律扫描——该纪律仅
 * 适用于即梦/Seedance 语法模型，且实测引发 AI 空转。） */
function verifyPromptWrite(nodeId: string, expectedPrompt: string | undefined): { note: string; storedPrompt: string } {
  const snap = (canvasBridge as unknown as { getSnapshot?: () => { nodes?: Array<{ id: string; type?: string; data?: { prompt?: string } }> } | null }).getSnapshot?.()
  const hit = snap?.nodes?.find((n) => n.id === nodeId)
  const storedPrompt = typeof hit?.data?.prompt === 'string' ? hit.data.prompt : ''
  let finalPrompt = storedPrompt
  let note = ''
  if (expectedPrompt !== undefined && expectedPrompt.length > 0) {
    if (storedPrompt && storedPrompt !== expectedPrompt) {
      // 存储值 ≠ 写入值（refLines 回写/剥离等同步回写发生）——以存储值为准报告，
      // 长度差异显式提醒（AI 可判断是否被意外改写）
      const delta = storedPrompt.length - expectedPrompt.length
      note = `，⚠ 写后有同步改写（${delta >= 0 ? '+' : ''}${delta} 字）`
    }
    if (!storedPrompt) finalPrompt = expectedPrompt // 极端时序回读为空 → 以写入值展示
    const tail = finalPrompt.slice(-80)
    note += `，prompt 尾部 80 字：「…${tail}」（回读自存储，无需快照复查）`
  }
  return { note, storedPrompt: finalPrompt }
}

/** include_details 指定节点的完整详情：媒体数组折叠为数量（URL/缩略图不进上下文），
 *  剔除运行时瞬态（口径同 .zyboard 落盘清洗），其余字段（prompt 全文/modelId/shotIndex 等）原样保留 */
function snapshotNodeDetail(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data }
  if (Array.isArray(out.imageOutputs)) out.imageOutputs = out.imageOutputs.length
  if (Array.isArray(out.videoHistory)) out.videoHistory = out.videoHistory.length
  delete out.generating
  delete out.streamText
  delete out.aiAction
  delete out.aiLock
  return out
}

/** 查默认 video 模型单镜时长上限（capabilities.durations 最大值；未配置/查询失败
 *  回退 15s）——传后端驱动分镜公式（镜头数 = 总时长 ÷ 单镜时长），换模型不改代码 */
async function resolveMaxShotSeconds(): Promise<number> {
  try {
    const token = useAuthStore.getState().token
    const r = await fetch(`${API_BASE_URL}/api/client/models/by-type?type=video`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    if (!r.ok) return 15
    const json = await r.json()
    const models = (json?.data?.models ?? []) as Array<{ id: number | string; capabilities?: { durations?: string[] } | null }>
    const defaultId = json?.data?.default_model_id
    // 默认模型优先；无默认（未配置 is_default）取列表第一个——与 autoSelectModel 回退序一致
    const model = models.find((m) => String(m.id) === String(defaultId)) ?? models[0]
    const durations = model?.capabilities?.durations
    if (!Array.isArray(durations) || durations.length === 0) return 15
    const nums = durations.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    return nums.length > 0 ? Math.max(...nums) : 15
  } catch {
    return 15
  }
}

export const CANVAS_TOOLS = [
  'canvas_get_snapshot',
  'canvas_add_node',
  'canvas_add_nodes',
  'canvas_update_node',
  'canvas_batch_update',
  'canvas_delete_node',
  'canvas_connect',
  'canvas_update_edge',
  'canvas_disconnect',
  'canvas_execute',
  'canvas_execute_node',
  'canvas_apply_template',
  'canvas_auto_layout',
  'canvas_script_to_storyboard',
] as const

/** 2026-11-06：执行结果摘要——执行是 await 到跑完的，返回值直接附终态汇总
 *  （AI 不必再拍快照确认；旧文案"已触发执行"诱发多余的轮询）。
 *  口径：对本次执行的节点读终态 status/errorMessage，成功/失败分行，失败附原因。
 *  未入摘要的 ID（执行中节点被用户删除等边缘情形）跳过不计。 */
function summarizeExecution(ranIds: string[]): string {
  if (ranIds.length === 0) return ''
  const snap = canvasBridge.getSnapshot()
  if (!snap) return ''
  const byId = new Map(snap.nodes.map((n) => [n.id, n]))
  const okList: string[] = []
  const failList: string[] = []
  for (const id of ranIds) {
    const n = byId.get(id)
    if (!n) continue
    const title = String(n.title || id)
    if (n.status === 'success') okList.push(`「${title}」`)
    else {
      const errMsg = typeof (n.data as Record<string, unknown> | undefined)?.errorMessage === 'string'
        ? String((n.data as Record<string, unknown>).errorMessage).slice(0, 80)
        : '未知原因'
      failList.push(`「${title}」失败：${errMsg}`)
    }
  }
  const parts: string[] = []
  if (okList.length > 0) parts.push(`成功 ${okList.length} 个：${okList.join('、')}`)
  if (failList.length > 0) parts.push(`失败 ${failList.length} 个：${failList.join('；')}`)
  if (parts.length === 0) return '（无终态变化——节点可能均已复用既有输出未重跑）'
  return parts.join('。')
}

/** A1（2026-11-04）：connectNodes 结构化结果 → err_code 映射（AI 按码走对恢复路径） */
const CONNECT_ERR_MAP: Record<string, { code: ToolMeta['err_code']; hint: string }> = {
  not_wf: { code: 'E_CONNECT_NOT_WF', hint: '只有工作流节点（wf）之间允许连线，且节点必须存在——请用 canvas_get_snapshot 确认节点 ID' },
  shot_target: { code: 'E_CONNECT_SHOT_TARGET', hint: 'shot（镜头顺序）边只能连到 stitch 成片节点' },
  shot_source: { code: 'E_CONNECT_SHOT_SOURCE', hint: 'shot（镜头顺序）边的源必须是 video 视频节点' },
  error: { code: 'E_CONNECT', hint: '连线失败' },
}

/** 画布工作流组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function canvasHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'canvas_get_snapshot': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const snap = canvasBridge.getSnapshot()
        // P1 修复（2026-09）：E-6 分层输出——默认节点列表仅 id/type/title/status
        // + 截断 prompt（modelId 省略），40+ 节点长片场景 token 从线性膨胀降为常量级；
        // include_details（节点 id 数组）指定节点附完整 data（prompt 全文/modelId/
        // 媒体产物数量/shotIndex/shotGroup 等），按需二次查询
        const rawInclude = args.include_details as unknown
        const detailIds = new Set(
          Array.isArray(rawInclude) ? rawInclude.map((v) => String(v)) : [],
        )
        const nodeCount = snap?.node_count ?? 0
        const detailCount = detailIds.size
        // P0 修复（2026-09 死循环根因）：detailCount 旧实现统计「AI 传入的 ID 数」
        // 而非实际命中数——apply_template 会替换全部节点 ID（旧 ID 全部失效），
        // 传入失效 ID 时 body 无任何 data 却谎报「含 N 个节点完整详情」，AI 误以为
        // 调用成功该有详情而每轮重调同一参数（实测 5 连拍触发死循环守卫）。
        // 改为实际命中数 + 未命中 ID 明示（AI 一次即自纠）
        const hitCount = snap
          ? snap.nodes.filter((n) => detailIds.has(n.id)).length
          : 0
        const missedIds = snap
          ? [...detailIds].filter((id) => !snap.nodes.some((n) => n.id === id))
          : [...detailIds]
        const missNote = missedIds.length > 0
          ? `。⚠ include_details 有 ${missedIds.length} 个 ID 未命中（画板上不存在，apply_template 后 ID 会全部更换）：${missedIds.slice(0, 5).join('、')}${missedIds.length > 5 ? ' 等' : ''}——现有全部节点 ID 见下方 nodes 列表，请改用列表中的 ID`
          : ''
        const snapMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'viewed', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        if (!snap) {
          return { tool, success: true, message: `画板快照：0 节点，0 连线`, summary, data: makeMetaLine(snapMeta) + '\n' + JSON.stringify({ node_count: 0, edge_count: 0, nodes: [], edges: [] }) }
        }
        const body = {
          node_count: snap.node_count,
          edge_count: snap.edge_count,
          nodes: snap.nodes.map((n) => {
            const prompt = typeof n.data?.prompt === 'string' ? n.data.prompt : ''
            const promptBrief =
              prompt.length > SNAPSHOT_PROMPT_CAP
                ? `${prompt.slice(0, SNAPSHOT_PROMPT_CAP)}…（共 ${prompt.length} 字，include_details 可查完整）`
                : prompt
            const brief: Record<string, unknown> = {
              id: n.id,
              type: n.type,
              title: n.title,
              status: n.status,
              prompt: promptBrief,
            }
            if (detailIds.has(n.id)) brief.data = snapshotNodeDetail(n.data)
            return brief
          }),
          edges: snap.edges,
        }
        // 已读索引登记（画板域 conversationContext，2026-09）：命中的详情节点写入
        // 会话级索引——messages 老化截断后 AI 仍能从系统上下文"画板节点已查索引"
        // 看到已查事实，不为确认已知信息重拍快照
        const readHits = snap.nodes
          .filter((n) => detailIds.has(n.id))
          .map((n) => ({ id: n.id, title: String(n.title ?? ''), promptChars: typeof n.data?.prompt === 'string' ? n.data.prompt.length : 0 }))
        if (readHits.length > 0) useAIStore.getState().markCanvasNodesRead(readHits)
        // 自防呆（2026-09 连环快照根因修复）：精简模式下把全部节点 ID 汇总进 message——
        // AI 下一轮要 include_details 时无需"先拿 ID"（旧行为：无参快照→截断→以为缺数据
        // →换参数再拍→连环空转，实测 6+ 次烧 24 万 token）。ID 清单随快照本体返回，
        // 信息断点在第二次调用前必然闭合
        const allIdList = snap.nodes.map((n) => n.id)
        const idHint = detailCount === 0 && allIdList.length > 0
          ? `。全部节点 ID：[${allIdList.join(', ')}]——需查完整 prompt 时直接把上述 ID 传入 include_details 一次查齐（勿逐节点拍快照）`
          : ''
        // 引用纪律校验已移除（2026-11-05 用户定稿）：@图片N 纪律仅适用于
        // 即梦/Seedance 官方语法，对其他模型无效且实测引发 AI 空转
        return { tool, success: true, message: `画板快照：${nodeCount} 节点，${snap.edge_count} 连线${detailCount > 0 ? `（含 ${hitCount}/${detailCount} 个节点完整详情）` : '（精简模式：prompt 截断 200 字，需完整 prompt/模型配置时传 include_details）——截断是正常设计不是数据缺失：结构信息（节点/类型/状态）已完整，截断的只是 prompt 正文；需要全部节点详情时一次传齐 include_details，不要逐节点反复快照'}${missNote}${idHint}`, summary, data: makeMetaLine(snapMeta) + '\n' + JSON.stringify(body, null, 2) }
      }

      case 'canvas_add_node': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        // P2-8：类型白名单校验——AI 幻觉拼写不再引发下游 TypeError 崩溃
        const { type: nodeType, corrected } = normalizeNodeType(args.type)
        const nodeData = (args.data as unknown as Record<string, unknown>) ?? {}
        const position = args.position as unknown as { x: number; y: number } | undefined
        const id = canvasBridge.addNode(nodeType, nodeData, position)
        if (!id) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_ADD_NODE', message: '添加节点失败', summary })
        const addMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'created', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        // 返回标题映射：AI 后续 canvas_connect 时按标题精确寻址（光秃 id 无法语义对位）
        const added = [{ id, title: String(nodeData.title ?? ''), type: nodeType }]
        const correctedNote = corrected
          ? `（注意：请求中的 type「${String(args.type)}」不是合法节点类型，已按意图归一化为 ${nodeType}；合法类型为 text/note/image/video/audio/stitch）`
          : ''
        return { tool, success: true, message: `已添加 ${nodeType} 节点「${added[0].title || id}」: ${id}（连线请用此 id）${correctedNote}`, summary, data: makeMetaLine(addMeta) + '\n' + JSON.stringify({ id, added, ...(corrected ? { type_corrected: { from: String(args.type), to: nodeType } } : {}) }) }

      }
      case 'canvas_add_nodes': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const batchNodes = (args.nodes as unknown as Array<{ type: string; data?: Record<string, unknown>; position?: { x: number; y: number } }>) ?? []
        if (batchNodes.length === 0) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_ADD_NODE', message: 'nodes 数组为空', summary })
        // boolean 归一化（unpackBySchema）后已是真 boolean；兼容字符串 "false"（未归一化形态）。
        // args 声明类型 Record<string,string> 是 FC 链路的保守契约，归一化层会原地改写真结构——
        // 运行时按 unknown 宽容判断，不依赖声明类型
        const rawAutoLayout: unknown = args.auto_layout
        const autoLayout = rawAutoLayout !== false && rawAutoLayout !== 'false'
        // P2-8：批量入口同款白名单校验（逐节点归一化，纠错类型回传 AI）
        const correctedList: Array<{ i: number; from: string; to: string }> = []
        const ids = canvasBridge.addNodes(
          batchNodes.map((bn, i) => {
            const n = normalizeNodeType(bn.type)
            if (n.corrected) correctedList.push({ i, from: String(bn.type), to: n.type })
            return {
              type: n.type,
              data: bn.data,
              position: bn.position,
            }
          }),
          autoLayout,
        )
        if (ids.length === 0) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_ADD_NODE', message: '批量添加节点失败', summary })
        const batchMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'created', shown_chars: 0, shown_lines: 0, total: ids.length, has_more: false, next_offset: null, err_code: null }
        // 标题映射表：AI 批量添加 N 节点后只拿到 id 数组无法语义对位（哪个是角色定妆、
        // 哪个是分镜全靠记忆），连线极易错连/漏连——按请求顺序返回 {id, title, type}
        // 映射，canvas_connect 时按标题精确寻址
        const added = batchNodes.map((bn, i) => ({
          id: ids[i],
          title: String(bn.data?.title ?? ''),
          type: normalizeNodeType(bn.type).type,
        })).filter((a) => a.id)
        const correctedNote = correctedList.length > 0
          ? `（注意：${correctedList.length} 个节点的 type 非法已归一化：${correctedList.map((c) => `#${c.i}「${c.from}」→${c.to}`).join('、')}；合法类型为 text/note/image/video/audio/stitch）`
          : ''
        return { tool, success: true, message: `已批量添加 ${ids.length} 个节点${correctedNote}`, summary, data: makeMetaLine(batchMeta) + '\n' + JSON.stringify({ ids, added, type_corrected: correctedList }) }
      }

      case 'canvas_update_node': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const nodeId = args.node_id as string
        const patch = (args.data as unknown as Record<string, unknown>) || {}
        // append_prompt（顶层参数）：长 prompt 追加模式。原始事故是 add_nodes 嵌套
        // 数组超长（9 节点×800 字同时序列化），非单字符串参数——单调用单参数 3000 字
        // （≈4.5K token）远低于 FC 16K+ 预算，实测 800 字段全成功。2026-09-21 放宽
        // 800→3000：视频节点 prompt 1500-3000 字原本需 2-4 段串行追加（实测 16 轮
        // 搬砖 = 55 万 token 过路费），3000 上限一段写完，轮数 ÷3~4。转义劣化风险
        // 随段长上升的教训仍有效——超过 3000 字仍需分段
        // rewrite_prompt（顶层参数，2026-09 P0）：替换语义——一次调用 = 清空 + 写入，
        // 享顶层参数的序列化优势且明确的覆盖意图无需 append 防线确认
        // 2026-10 P1-6：校验/防线/确认记忆/写后回读已收敛到 resolvePromptUpdate
        // 与 verifyPromptWrite 共享实现（与 canvas_batch_update 同一语义源）
        const appendPrompt = typeof args.append_prompt === 'string' ? args.append_prompt : null
        const rewritePrompt = typeof args.rewrite_prompt === 'string' ? args.rewrite_prompt : null
        const confirmAppend = args.confirm_append === true
        // append 需要节点当前已有内容（拼接与防线判据）——rewrite/纯 data 不需要快照
        let existing = ''
        if (appendPrompt !== null && appendPrompt.length > 0) {
          const bridge = canvasBridge as unknown as {
            getSnapshot?: () => { nodes?: Array<{ id: string; title?: string; prompt?: string; data?: { prompt?: string } }> } | null
          }
          const hit = bridge.getSnapshot?.()?.nodes?.find((n) => n.id === nodeId)
          existing = typeof hit?.data?.prompt === 'string' ? hit.data.prompt : (typeof hit?.prompt === 'string' ? hit.prompt : '')
        }
        const resolved = resolvePromptUpdate({ nodeId, patch, rewritePrompt, appendPrompt, confirmAppend, existing })
        if ('error' in resolved) {
          return failResult({ tool, target: 'canvas', category: 'invalid_arg', err_code: resolved.error.err_code, message: resolved.error.message, summary })
        }
        const ok = canvasBridge.updateNode(nodeId, resolved.finalPatch)
        if (!ok) return failResult({ tool, target: 'canvas', category: 'not_found', err_code: 'E_NODE_NOT_FOUND', message: `节点不存在: ${nodeId}`, summary })
        const updMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        const promptLen = typeof resolved.finalPatch.prompt === 'string' ? resolved.finalPatch.prompt.length : 0
        const { note: verifyNote } = verifyPromptWrite(nodeId, typeof resolved.finalPatch.prompt === 'string' ? resolved.finalPatch.prompt : undefined)
        return { tool, success: true, message: `已更新节点: ${nodeId}${rewritePrompt !== null ? `（rewrite 整体替换 ${rewritePrompt.length} 字）` : appendPrompt !== null ? `（追加 ${appendPrompt.length} 字，当前 prompt 共 ${promptLen} 字）` : ''}${verifyNote}`, summary, data: makeMetaLine(updMeta) }
      }

      case 'canvas_batch_update': {
        // P1-C（2026-09，subagent 摘要回传模式移植）：批量改写通道——主 agent
        // 一轮指挥 N 节点，返回 N 行摘要（id+字数+尾部切片）而非 N 轮上下文重发。
        // 背景：150 万事故中 6 节点改写走了 25 轮（逐节点 update × 每轮全量重发
        // 40K+）。本通道与并行 update_node 语义等价，但单次调用结构更简单
        // （无多调用批次参数丢失风险）且返回值是 O(N) 行摘要。
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const updates = (args.updates ?? []) as Array<{
          node_id?: string
          rewrite_prompt?: string
          append_prompt?: string
          confirm_append?: boolean
          data?: Record<string, unknown>
        }>
        if (!Array.isArray(updates) || updates.length === 0) {
          return failResult({ tool, target: 'canvas', category: 'invalid_arg', err_code: 'E_MISSING_ARG', message: '缺少 updates 数组（[{node_id, rewrite_prompt|append_prompt, data}]）', summary })
        }
        if (updates.length > 8) {
          return failResult({ tool, target: 'canvas', category: 'invalid_arg', err_code: 'E_BATCH_TOO_LARGE', message: `单批最多 8 个节点（收到 ${updates.length} 个）——超长参数是 JSON 转义劣化重灾区，拆成多批发送`, summary })
        }
        const bridge = canvasBridge as unknown as {
          getSnapshot?: () => { nodes?: Array<{ id: string; type?: string; data?: { prompt?: string } }> } | null
        }
        const snap = bridge.getSnapshot?.()
        const results: string[] = []
        let okCount = 0
        for (const u of updates) {
          const nid = String(u.node_id ?? '')
          if (!nid) { results.push('⏭ 一项缺少 node_id，已跳过'); continue }
          const hit = snap?.nodes?.find((n) => n.id === nid)
          if (!hit) { results.push(`❌ ${nid} 不存在`); continue }
          const rw = typeof u.rewrite_prompt === 'string' ? u.rewrite_prompt : null
          const ap = typeof u.append_prompt === 'string' && u.append_prompt.length > 0 ? u.append_prompt : null
          if (!rw && !ap && !u.data) { results.push(`⏭ ${nid} 无可更新字段，跳过`); continue }
          // 2026-10 P1-6：rewrite/append 校验、防线与确认记忆走 resolvePromptUpdate
          // 共享实现（与 canvas_update_node 同一语义源），本管线只负责逐项容错
          const existing = typeof hit.data?.prompt === 'string' ? hit.data.prompt : ''
          const resolved = resolvePromptUpdate({
            nodeId: nid,
            patch: { ...(u.data ?? {}) },
            rewritePrompt: rw,
            appendPrompt: ap,
            confirmAppend: u.confirm_append === true,
            existing,
          })
          if ('error' in resolved) {
            const isAppendGuard = resolved.error.err_code === 'E_APPEND_ON_WRITTEN'
            results.push(`${isAppendGuard ? '⚠' : '❌'} ${resolved.error.message}${isAppendGuard ? '——本项被跳过，其余继续' : ''}`)
            continue
          }
          const ok = canvasBridge.updateNode(nid, resolved.finalPatch)
          if (ok) {
            okCount++
            // 写后回读（verifyPromptWrite 共享实现：尾部切片 + 同步改写 ⚠ + 引用纪律）
            const { note, storedPrompt } = verifyPromptWrite(nid, typeof resolved.finalPatch.prompt === 'string' ? resolved.finalPatch.prompt : undefined)
            results.push(`✅ ${nid}${rw !== null ? ` rewrite ${rw.length} 字` : ap !== null ? ` append 后共 ${storedPrompt.length} 字` : ' 元数据'}${note}`)
          } else {
            results.push(`❌ ${nid} 更新失败（节点不存在）`)
          }
        }
        const buMeta: ToolMeta = { tool, success: okCount > 0, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: okCount, has_more: false, next_offset: null, err_code: okCount > 0 ? null : 'E_BATCH_ALL_FAILED' }
        return { tool, success: okCount > 0, message: `批量更新 ${okCount}/${updates.length} 个节点：\n${results.join('\n')}`, summary, data: makeMetaLine(buMeta) }
      }

      case 'canvas_delete_node': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        // 2026-11-06 批量删除：node_ids 数组一次删多个（单条 node_id 向后兼容）。
        // 产物防线（A4）批量同款：任一目标含产物且未 confirm → 拦截并一次列明
        // 全部含产物节点（AI 一次向用户转述，避免逐节点拦截 N 轮）
        const batchNodeIds = args.node_ids as unknown as string[] | undefined
        const nodeId = args.node_id as string | undefined
        const ids = Array.isArray(batchNodeIds) && batchNodeIds.length > 0
          ? batchNodeIds.map(String)
          : nodeId ? [String(nodeId)] : []
        if (ids.length === 0) {
          return failResult({ tool, target: 'canvas', category: 'missing_arg', err_code: 'E_MISSING_ARG', message: '缺少 node_id 或 node_ids', summary })
        }
        const snap = canvasBridge.getSnapshot()
        const byId = new Map((snap?.nodes ?? []).map((n) => [n.id, n]))
        const missingNodes = ids.filter((id) => !byId.has(id))
        const existing = ids.filter((id) => byId.has(id))
        if (missingNodes.length === ids.length) {
          return failResult({ tool, target: 'canvas', category: 'not_found', err_code: 'E_NODE_NOT_FOUND', message: `节点不存在: ${missingNodes.slice(0, 5).join('、')}${missingNodes.length > 5 ? ' 等' : ''}`, summary })
        }
        // 产物检测（A4 同款判据）
        const withOutput = existing.filter((id) => {
          const d = byId.get(id)?.data as Record<string, unknown> | undefined
          return d?.status === 'success'
            || (Array.isArray(d?.videoHistory) && (d?.videoHistory as unknown[]).length > 0)
            || (Array.isArray(d?.imageOutputs) && (d?.imageOutputs as unknown[]).length > 0)
        })
        if (withOutput.length > 0 && args.confirm !== true) {
          const names = withOutput.map((id) => `「${String((byId.get(id)?.data as Record<string, unknown>)?.title ?? id)}」`).join('、')
          return failResult({
            tool,
            target: 'canvas',
            category: 'conflict',
            err_code: 'E_DELETE_CONFIRM',
            message: `${withOutput.length} 个节点已有生成产物（视频/图片）：${names}——删除将移除画板引用与连线（磁盘文件保留）。**必须先向用户确认**（自然语言转述，说明哪些节点、含什么产物），用户同意后带 confirm: true 重发本调用；用户不同意则不要删。无产物节点无需确认`,
            summary,
          })
        }
        // 逐个删除（含产物已确认/无产物），收集结果行（batch_update 风格）
        const lines: string[] = []
        let okCount = 0
        for (const id of existing) {
          const title = String((byId.get(id)?.data as Record<string, unknown>)?.title ?? id)
          if (canvasBridge.deleteNode(id)) {
            okCount++
            lines.push(`✅ 「${title}」`)
          } else {
            lines.push(`❌ ${id} 删除失败（节点不存在）`)
          }
        }
        const delMeta: ToolMeta = { tool, success: okCount > 0, target: 'canvas', category: 'deleted', shown_chars: 0, shown_lines: 0, total: okCount, has_more: false, next_offset: null, err_code: okCount > 0 ? null : 'E_NODE_NOT_FOUND' }
        const missNote = missingNodes.length > 0 ? `（${missingNodes.length} 个不存在已跳过: ${missingNodes.slice(0, 3).join('、')}）` : ''
        const single = okCount === 1 && existing.length === 1
          ? `已删除节点「${String((byId.get(existing[0])?.data as Record<string, unknown>)?.title ?? existing[0])}」（级联连线一并删除）`
          : `已删除 ${okCount}/${ids.length} 个节点：\n${lines.join('\n')}`
        return { tool, success: okCount > 0, message: `${single}${missNote}。画板上有「撤销」提示，磁盘产物文件保留`, summary, data: makeMetaLine(delMeta) }
      }

      case 'canvas_connect': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        // 批量连线模式（edges 数组）：多连线场景一次调用完成——从根上规避
        // 并行发多个 canvas_connect 时厂商 FC 批量丢参（实测 12 连发全 {}）。
        // edges 与单条 source_id/target_id 二选一，edges 优先。
        // A1（2026-11-04）：结果结构化——每条带 fail_reason，AI 按细分码修正
        // 参数（换目标节点/换边类型）而非笼统重试
        const batchEdges = args.edges as unknown as Array<{ source_id?: string; target_id?: string; edge_type?: CanvasEdgeType; weight?: number }> | undefined
        if (Array.isArray(batchEdges) && batchEdges.length > 0) {
          const results: Array<{ source_id: string; target_id: string; edge_type: string; ok: boolean; fail_reason?: string }> = []
          let okCount = 0
          for (const e of batchEdges) {
            if (!e?.source_id || !e?.target_id) {
              results.push({ source_id: String(e?.source_id ?? ''), target_id: String(e?.target_id ?? ''), edge_type: String(e?.edge_type ?? 'context'), ok: false, fail_reason: 'not_wf' })
              continue
            }
            const w = typeof e.weight === 'number' ? e.weight : null
            const r = canvasBridge.connect(e.source_id, e.target_id, null, null, e.edge_type ?? null, w)
            results.push({ source_id: e.source_id, target_id: e.target_id, edge_type: String(e?.edge_type ?? 'context'), ok: r.ok, ...(r.ok ? {} : { fail_reason: r.reason }) })
            if (r.ok) okCount++
          }
          const failList = results.filter((r) => !r.ok)
          const batchConnMeta: ToolMeta = { tool, success: okCount > 0, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: results.length, has_more: false, next_offset: null, err_code: null }
          const desc = results.map((r) => `${r.source_id.slice(0, 12)}→${r.target_id.slice(0, 12)}(${r.edge_type})${r.ok ? '' : ` ✗${r.fail_reason ? `[${r.fail_reason}]` : ''}`}`).join('、')
          if (okCount === 0) {
            const first = failList[0]
            const m = first?.fail_reason ? CONNECT_ERR_MAP[first.fail_reason] : undefined
            return failResult({ tool, target: 'canvas', category: 'failed', err_code: m?.code ?? 'E_CONNECT', message: `批量连线全部失败（${failList.length} 条）${m ? `：${m.hint}` : ''}。失败明细：${desc.slice(0, 400)}`, summary })
          }
          return { tool, success: true, message: `批量连线完成：${okCount}/${results.length} 条成功${failList.length > 0 ? `，${failList.length} 条失败：${desc.slice(0, 300)}` : ''}`, summary, data: makeMetaLine(batchConnMeta) + '\n' + JSON.stringify({ results }) }
        }
        // 单条连线模式（向后兼容）
        const sourceId = args.source_id as string
        const targetId = args.target_id as string
        const edgeType = (args.edge_type as CanvasEdgeType | undefined) ?? null
        const weight = typeof args.weight === 'number' ? args.weight : null
        const r = canvasBridge.connect(sourceId, targetId, null, null, edgeType, weight)
        const edgeDesc = edgeType ? `${edgeType}${weight !== null ? `·${weight}` : ''}` : ''
        if (!r.ok) {
          const m = r.reason ? CONNECT_ERR_MAP[r.reason] : undefined
          return failResult({ tool, target: 'canvas', category: 'failed', err_code: m?.code ?? 'E_CONNECT', message: `连线失败（${sourceId} → ${targetId}）：${r.message ?? m?.hint ?? '未知原因'}`, summary })
        }
        const connMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        return { tool, success: true, message: `已连线: ${sourceId} → ${targetId}${edgeDesc ? ` (${edgeDesc})` : ''}${r.reason === 'dup' ? '（边已存在，幂等）' : ''}`, summary, data: makeMetaLine(connMeta) }
      }

      case 'canvas_update_edge': {
        // A3（2026-11-04）：边属性更新——AI 修正边类型/权重（如 storyboard 铺板后
        // 调整 scene 失配镜的参考类型）。校验与 UI 齿轮面板同源（updateEdgeData）
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const edgeId = args.edge_id as string
        if (!edgeId) return failResult({ tool, target: 'canvas', category: 'missing_arg', err_code: 'E_MISSING_ARG', message: '缺少 edge_id（从 canvas_get_snapshot 的 edges[].id 获取）', summary })
        const edgeType = args.edge_type as CanvasEdgeType | undefined
        const weight = typeof args.weight === 'number' ? args.weight : undefined
        if (edgeType === undefined && weight === undefined) {
          return failResult({ tool, target: 'canvas', category: 'invalid_arg', err_code: 'E_MISSING_ARG', message: '至少传 edge_type 或 weight 之一', summary })
        }
        const ok = canvasBridge.updateEdgeData(edgeId, { ...(edgeType !== undefined ? { edgeType } : {}), ...(weight !== undefined ? { weight } : {}) })
        if (!ok) return failResult({ tool, target: 'canvas', category: 'not_found', err_code: 'E_EDGE_NOT_FOUND', message: `边不存在: ${edgeId}`, summary })
        const ueMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        return { tool, success: true, message: `已更新边 ${edgeId}${edgeType !== undefined ? `（类型→${edgeType}）` : ''}${weight !== undefined ? `（权重→${weight}）` : ''}`, summary, data: makeMetaLine(ueMeta) }
      }

      case 'canvas_disconnect': {
        // A3（2026-11-04）：删除边——AI 拆链（如换参考源后清旧边）。支持单条/批量
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const batchIds = args.edge_ids as unknown as string[] | undefined
        const single = args.edge_id as string | undefined
        const ids = Array.isArray(batchIds) && batchIds.length > 0 ? batchIds.map(String) : single ? [String(single)] : []
        if (ids.length === 0) return failResult({ tool, target: 'canvas', category: 'missing_arg', err_code: 'E_MISSING_ARG', message: '缺少 edge_id 或 edge_ids（从 canvas_get_snapshot 的 edges[].id 获取）', summary })
        // 快照校验存在性（removeEdge 无返回值，边不存在静默）
        const snap = canvasBridge.getSnapshot()
        const existIds = new Set(snap?.edges.map((e) => e.id) ?? [])
        const missing = ids.filter((id) => !existIds.has(id))
        for (const id of ids) {
          if (existIds.has(id)) canvasBridge.removeEdge(id)
        }
        if (missing.length === ids.length) {
          return failResult({ tool, target: 'canvas', category: 'not_found', err_code: 'E_EDGE_NOT_FOUND', message: `边不存在: ${missing.join('、')}`, summary })
        }
        const dcMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'deleted', shown_chars: 0, shown_lines: 0, total: ids.length - missing.length, has_more: false, next_offset: null, err_code: null }
        return { tool, success: true, message: `已删除 ${ids.length - missing.length} 条边${missing.length > 0 ? `（${missing.length} 条不存在已跳过: ${missing.slice(0, 3).join('、')}）` : ''}`, summary, data: makeMetaLine(dcMeta) }
      }

      case 'canvas_execute': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        // 2026-11-06：执行是 await 到跑完的（runGraph 全程阻塞）——返回值直接附
        // 结果摘要，AI 不必再拍快照确认（旧文案"已触发执行"在时序上撒谎：等了
        // 几分钟却让 AI 以为还在跑，诱发多余的确认性快照轮询）。
        // 摘要口径：执行前记下全部可执行节点 ID，执行后读终态汇总（成功/失败/失败原因）
        const preSnap = canvasBridge.getSnapshot()
        const ranIds = (preSnap?.nodes ?? [])
          .filter((n) => n.type !== 'note')
          .map((n) => n.id)
        const execResult = await canvasBridge.execute()
        if (!execResult.ok) {
          // P2-7：reason → err_code 精确映射——AI 据 err_code 走对恢复路径
          // （busy 等待 / upstream_pending 先跑上游 / no_project 选目录 / …），
          // 不再一律 E_NO_MODEL 误导 AI 去改模型配置
          const reasonMap: Record<string, ToolMeta['err_code']> = {
            cancelled: 'E_CANCELLED',
            no_model: 'E_NO_MODEL',
            not_ready: 'E_CANVAS_NOT_READY',
            busy: 'E_BUSY',
            no_project: 'E_NO_PROJECT',
            upstream_pending: 'E_UPSTREAM_PENDING',
            not_executable: 'E_NOT_EXECUTABLE',
            error: 'E_EXEC_ERROR',
          }
          return failResult({
            tool,
            target: 'canvas',
            category: 'failed',
            err_code: reasonMap[execResult.reason] ?? 'E_UNKNOWN',
            message: execResult.message,
            summary,
          })
        }
        const execMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        const resultSummary = summarizeExecution(ranIds)
        return { tool, success: true, message: `工作流执行完成。${resultSummary}。产物已写入项目 design/assets/ 目录；失败节点可 canvas_execute_node 单点重跑`, summary, data: makeMetaLine(execMeta) }
      }

      case 'canvas_execute_node': {
        // A2（2026-11-04）：单节点执行——AI 单点重生成/重跑某镜头，不必全图执行。
        // 复用手动生成按钮的 executeNode（闸门同款：busy/no_model/upstream_pending
        // 等结构化原因），reason→err_code 映射与 canvas_execute 共用
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const nodeId = args.node_id as string
        if (!nodeId) return failResult({ tool, target: 'canvas', category: 'missing_arg', err_code: 'E_MISSING_ARG', message: '缺少 node_id', summary })
        const execResult = await canvasBridge.executeNode(nodeId)
        if (!execResult.ok) {
          const reasonMap: Record<string, ToolMeta['err_code']> = {
            cancelled: 'E_CANCELLED',
            no_model: 'E_NO_MODEL',
            not_ready: 'E_CANVAS_NOT_READY',
            busy: 'E_BUSY',
            no_project: 'E_NO_PROJECT',
            upstream_pending: 'E_UPSTREAM_PENDING',
            not_executable: 'E_NOT_EXECUTABLE',
            error: 'E_EXEC_ERROR',
          }
          return failResult({
            tool,
            target: 'canvas',
            category: 'failed',
            err_code: reasonMap[execResult.reason] ?? 'E_UNKNOWN',
            message: `节点 ${nodeId} 执行失败：${execResult.message}`,
            summary,
          })
        }
        const enMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        const nodeResultSummary = summarizeExecution([nodeId])
        return { tool, success: true, message: `节点执行完成。${nodeResultSummary}`, summary, data: makeMetaLine(enMeta) }
      }

      case 'canvas_apply_template': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const graph = args.graph as unknown as { nodes: Array<{ id: string; type: string; data: Record<string, unknown>; position?: { x: number; y: number } }>; edges: Array<{ source: string; target: string }> }
        if (!graph?.nodes) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_TEMPLATE', message: '模板 graph 缺少 nodes', summary })
        // H（2026-11-04）：破坏性写入运行时防线——与 E_APPEND_ON_WRITTEN 同构的
        // 确认-放行模式。画板已有 wf 节点且未传 confirm_clear → 拦截并说明后果；
        // AI 确认用户意图（或画板为空）后重发带 confirm_clear: true 放行
        const confirmClear = args.confirm_clear === true
        const r = canvasBridge.applyTemplate(graph, confirmClear)
        if (r && typeof r === 'object' && 'error' in r && (r as { error?: string }).error === 'E_APPLY_WILL_CLEAR') {
          const wf = r as { error: string; node_count: number; titles: string[] }
          return failResult({
            tool,
            target: 'canvas',
            category: 'conflict',
            err_code: 'E_APPLY_WILL_CLEAR',
            message: `画板已有 ${wf.node_count} 个工作流节点（${wf.titles.join('、')}${wf.node_count > 3 ? ' 等' : ''}），apply_template 为替换语义——将清空全部现有节点再铺模板。**必须先向用户说明后果并获得明确同意**（用户回复确认替换/重新铺板）后，才可带 confirm_clear: true 重发；用户未同意时不得自行确认，改用 canvas_add_nodes 追加（不清画板）。不要向用户复述本报错原文，用自然语言转述`,
            summary,
          })
        }
        const idMap = r as Record<string, string>
        const tplMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'created', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null }
        // P0 修复（2026-09 死循环根因）：铺板替换全部节点 ID（旧 ID 全部作废），
        // 旧实现只回「已应用模板：N 节点」——AI 后续 connect/update_node/snapshot
        // include_details 用的仍是模板旧 ID，全部落空且无提示（实测引发 5 连拍
        // 死循环）。回传旧→新 ID 映射，AI 后续操作直接换用新 ID
        return { tool, success: true, message: `已应用模板：${graph.nodes.length} 节点。⚠ 节点 ID 已全部更换（apply_template 为替换语义）——后续 connect/update_node/get_snapshot(include_details) 必须用下方 id_map 中的新 ID，旧 ID 全部失效`, summary, data: makeMetaLine(tplMeta) + '\n' + JSON.stringify({ id_map: idMap }) }
      }

      case 'canvas_auto_layout': {
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        // G（2026-11-04）作用域：'all'（默认，旧行为）全图重排；'recent' 只重排
        // 最近一批新增节点。提示词指引：画板上已有非本轮节点时必须传 recent，
        // 防 AI 追加创作把用户手动微调过的布局整块拽走
        const rawScope: unknown = args.scope
        const scope: 'all' | 'recent' = rawScope === 'recent' ? 'recent' : 'all'
        const count = canvasBridge.autoLayout(scope)
        if (count === 0) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_LAYOUT', message: scope === 'recent' ? '最近一批新增节点已不在画板上（或没有可整理的新节点）——若要整理全部节点改传 scope:"all"' : '画板上没有可整理的工作流节点', summary })
        const layMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'modified', shown_chars: 0, shown_lines: 0, total: count, has_more: false, next_offset: null, err_code: null }
        return { tool, success: true, message: `已按连线关系整理为分层布局（${scope === 'recent' ? `仅最近一批新增的 ${count} 个节点，其余节点坐标未动` : `全部 ${count} 个节点`}；资产在左、下游逐层右排）`, summary, data: makeMetaLine(layMeta) }
      }

      case 'canvas_script_to_storyboard': {
        // FR-1.1 脚本转画布：调后端 LLM 解析剧本→镜头表，再批量创建画布节点
        if (!canvasBridge.isReady()) {
          return canvasNotReadyResult(tool, summary)
        }
        const script = (args.script as string) ?? ''
        if (!script.trim()) return failResult({ tool, target: 'canvas', category: 'missing_arg', err_code: 'E_MISSING_ARG', message: '缺少 script 参数', summary })
        const style = (args.style as string) ?? '短剧'
        const shotCount = typeof args.shot_count === 'number' ? args.shot_count : null
        // P1-B：用户自定义 prompt 模板透传后端——LLM 直接按模板生成，替代"生成后
        // 手动改写"两阶段（150 万事故的写入死锁釜底抽薪）
        const promptTemplate = typeof args.prompt_template === 'string' && args.prompt_template.trim() ? args.prompt_template.slice(0, 3000) : null
        // boolean 归一化后已是真 boolean；兼容字符串 "false"（未归一化形态，类型说明同上）
        const rawCharacterLock: unknown = args.character_lock
        const characterLock = rawCharacterLock !== false && rawCharacterLock !== 'false'
        try {
          // 视频模型单镜时长上限（capabilities 驱动）：后端分镜公式与前端 duration
          // 钳制共用——10s 模型出短分镜，20s/60s 模型出长镜头，无需改代码
          const maxShotSec = await resolveMaxShotSeconds()
          const token = useAuthStore.getState().token
          const _timeoutCtrl = new AbortController()
          const _timeoutTimer = setTimeout(() => _timeoutCtrl.abort(), TIMEOUTS.TOOL_CALL_SLOW)
          const res = await fetch(`${API_BASE_URL}/api/client/canvas/script-to-storyboard`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ script, style, shot_count: shotCount, character_lock: characterLock, max_shot_seconds: maxShotSec, prompt_template: promptTemplate }),
            signal: _timeoutCtrl.signal,
          })
          clearTimeout(_timeoutTimer)
          if (!res.ok) {
            const errText = await res.text().catch(() => '')
            return failResult({ tool, target: 'canvas', category: 'error', err_code: 'E_LLM_PARSE', message: `脚本解析请求失败 (${res.status}): ${errText.slice(0, 200)}`, summary })
          }
          const body = await res.json()
          const data = body?.data ?? body
          const shots = (data?.shots ?? []) as Array<{ shot_id?: number; scene?: string; scene_group?: string; shotGroup?: string; shotIndex?: number; characters?: string[]; props?: string[]; camera?: string; dialogue?: string; duration?: number; prompt?: string }>
          if (shots.length === 0) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_LLM_PARSE', message: 'LLM 解析未返回镜头表', summary })
          // 资产定妆表（2026-09 资产定妆扩展）：后端 LLM 一并产出的
          // character/scene/prop/style 定妆 prompt + scene→prop 依赖映射——
          // 连带铺建定妆图节点与资产间边，砍掉 AI 手工重建 19 轮的开销
          const assets = (data?.assets ?? []) as Array<{ asset_type?: string; name?: string; prompt?: string; props_in_scene?: string[] }>
          const validAssets = assets.filter((a) =>
            ['character', 'scene', 'prop', 'style'].includes(String(a.asset_type ?? ''))
            && String(a.name ?? '').trim() !== ''
            && String(a.prompt ?? '').trim() !== '',
          )
          // 镜头表 → 画布节点：**video 节点**（R72 长片管线：分镜即视频镜头，
          // 直接送 stitch 成片串接）。duration 钳制：LLM 预估值 × 模型上限
          // [max(4, 60%上限) ~ 上限]，防止越界（10s 模型不会出 15s 节点）
          const batchNodes = shots.map((s) => ({
            type: 'video' as CanvasNodeType,
            data: {
              title: `镜头${s.shot_id ?? 0}：${s.scene ?? ''}`.slice(0, 50),
              prompt: s.prompt ?? '',
              duration: String(Math.min(maxShotSec, Math.max(Math.round(maxShotSec * 0.6), Math.round(s.duration ?? maxShotSec)))),
              aspectRatio: '9:16',
              shotIndex: s.shotIndex ?? s.shot_id ?? undefined,
              shotGroup: (s.shotGroup ?? s.scene_group ?? s.scene ?? '').toString().slice(0, 8) || undefined,
            },
          }))
          const ids = canvasBridge.addNodes(batchNodes, true)
          if (ids.length === 0) return failResult({ tool, target: 'canvas', category: 'failed', err_code: 'E_ADD_NODE', message: '批量创建镜头节点失败', summary })
          const charAssets = (data?.character_assets ?? {}) as Record<string, number>
          const charCount = Object.keys(charAssets).length
          // ── 资产定妆连带铺建（2026-09）：一轮替代 AI 手工 19 轮 add+append ──
          // 定妆 prompt 全部走 append_prompt 分段（节点数据进 store 不经 LLM JSON
          // 序列化，无转义劣化问题；但仍分段追加——append_prompt 路径与 AI 手工
          // 一致，且每段即时可见）
          const assetIdMap = new Map<string, string>()  // `${type}:${name}` → 新节点 id
          let assetNodeCount = 0
          let propSceneEdges = 0
          // scene 失配镜头名单（连线完整性显式化：失配进返回值供 AI 补连）
          const unanchoredScenes: number[] = []
          let propShotEdges = 0
          const typeTitle: Record<string, string> = { character: '角色定妆', scene: '场景定妆', prop: '道具定妆', style: '风格定调' }
          // J（2026-11-04）锚点就近布局：定妆节点排在其锚定镜头的正左半列——
          // 镜头 id → 位置（铺板后从 boardStore 读）；每个资产先收集锚定的镜头 y 群，
          // 定妆 x = 镜头列 x - 180、y = 锚定镜头群纵向中点（多镜引用居中），
          // 同镜头多个资产时按出现序 ±40px 递增偏移铺开。视觉分组即语义分组，
          // 交叉线大幅下降（对齐方案 §7.5.2-J）
          const shotPos = new Map<string, { x: number; y: number }>()
          const snapNodes = canvasBridge.getSnapshot()?.nodes ?? []
          for (const sn of snapNodes) {
            if (ids.includes(sn.id) && sn.position) shotPos.set(sn.id, { x: sn.position.x, y: sn.position.y })
          }
          // 资产 → 锚定镜头群（先于建边收集：character/style 挂满每镜、
          // scene 按 matchSceneAsset、prop 按出场名单——与下方建边同源判据）
          const anchorsOf = new Map<string, string[]>() // assetKey → 镜头 id 列表
          const addAnchor = (assetKey: string, shotId: string | undefined) => {
            if (!shotId) return
            const arr = anchorsOf.get(assetKey) ?? []
            arr.push(shotId)
            anchorsOf.set(assetKey, arr)
          }
          if (validAssets.length > 0) {
            // scene 匹配器（与建边逻辑同源，提前定义共用）
            const sceneAssetKeys = validAssets
              .filter((a) => String(a.asset_type) === 'scene')
              .map((a) => ({ key: String(a.name).trim(), full: `scene:${String(a.name).trim()}` }))
            const matchSceneAssetKey = (sceneText: string): string | null => {
              if (!sceneText) return null
              const direct = sceneAssetKeys.find((se) => sceneText.includes(se.key) || se.key.includes(sceneText))
              if (direct) return direct.full
              const core = (s: string) => s.replace(/[（(].*?[)）]/g, '').replace(/[-—·，,。.\s]*(日|夜|内|外|景|定妆)$/g, '').trim()
              const textCore = core(sceneText)
              if (textCore.length < 2) return null
              const hit = sceneAssetKeys.find((se) => {
                const keyCore = core(se.key)
                return keyCore.length >= 2 && (keyCore.includes(textCore.slice(0, 4)) || textCore.slice(0, 4).includes(keyCore.slice(0, 4)))
                  || (keyCore.slice(0, 3) === textCore.slice(0, 3) && keyCore.slice(0, 3).length >= 2)
              })
              return hit?.full ?? null
            }
            shots.forEach((s, i) => {
              const shotId = ids[i]
              if (!shotId) return
              for (const a of validAssets) {
                const t = String(a.asset_type)
                const key = `${t}:${String(a.name).trim()}`
                if (t === 'character' || t === 'style') addAnchor(key, shotId)
                else if (t === 'scene' && matchSceneAssetKey(String(s.scene_group ?? s.scene ?? '')) === key) addAnchor(key, shotId)
                else if (t === 'prop' && (s.props ?? []).map((p) => String(p).trim()).includes(String(a.name).trim())) addAnchor(key, shotId)
              }
            })
            // 锚点位置计算 + 铺建
            const ordered = [...validAssets].sort((a, b) =>
              (a.asset_type === 'scene' ? 1 : 0) - (b.asset_type === 'scene' ? 1 : 0),
            )
            const ASSET_W = 180 // 半列间距
            const occupiedY = new Map<string, number[]>() // 镜头 x 桶 → 已占 y（多资产铺开防重叠）
            const assetPositions = ordered.map((a) => {
              const key = `${String(a.asset_type)}:${String(a.name).trim()}`
              const anchors = (anchorsOf.get(key) ?? []).map((sid) => shotPos.get(sid)).filter(Boolean) as Array<{ x: number; y: number }>
              let pos: { x: number; y: number }
              if (anchors.length > 0) {
                const anchorX = Math.min(...anchors.map((p) => p.x))
                const midY = anchors.length === 1 ? anchors[0].y : (Math.min(...anchors.map((p) => p.y)) + Math.max(...anchors.map((p) => p.y))) / 2
                const bucket = `${anchorX - ASSET_W}`
                const used = occupiedY.get(bucket) ?? []
                let y = midY
                let guard = 0
                while (used.some((u) => Math.abs(u - y) < 260) && guard < 20) {
                  y += 280
                  guard++
                }
                used.push(y)
                occupiedY.set(bucket, used)
                pos = { x: anchorX - ASSET_W, y }
              } else {
                // 无锚点（scene 失配等）：落在镜头群正上方的资产半列一排（视觉上"未接线资产"）
                const minX = shotPos.size > 0
                  ? Math.min(...[...shotPos.values()].map((p) => p.x)) - ASSET_W
                  : 0
                const bucket = `orphan:${minX}`
                const used = occupiedY.get(bucket) ?? []
                let y = -300 - used.length * 280
                used.push(y)
                occupiedY.set(bucket, used)
                pos = { x: minX, y }
              }
              return pos
            })
            const assetNodes = ordered.map((a, i) => ({
              type: 'image' as CanvasNodeType,
              data: {
                title: `${typeTitle[String(a.asset_type)]}·${String(a.name).slice(0, 20)}`,
                prompt: '',  // 骨架先建，prompt 走 append_prompt 分段
                aspectRatio: a.asset_type === 'scene' ? '16:9' : '1:1',
              },
              position: assetPositions[i],
            }))
            const assetIds = canvasBridge.addNodes(assetNodes, false)
            ordered.forEach((a, i) => {
              const id = assetIds[i]
              if (!id) return
              assetIdMap.set(`${String(a.asset_type)}:${String(a.name).trim()}`, id)
              assetNodeCount++
              // prompt 整段直写（程序化路径不经 LLM JSON 序列化，无转义劣化；
              // append_prompt 拼接逻辑在工具 handler 层，bridge 层不识别该字段）
              canvasBridge.updateNode(id, { prompt: String(a.prompt ?? '') })
            })
            // 资产间边：道具定妆 --prop--> 场景定妆（scene.props_in_scene 映射）
            for (const a of validAssets) {
              if (String(a.asset_type) !== 'scene') continue
              const sceneId = assetIdMap.get(`scene:${String(a.name).trim()}`)
              if (!sceneId) continue
              for (const propName of (a.props_in_scene ?? []).map((p) => String(p).trim())) {
                const propId = assetIdMap.get(`prop:${propName}`)
                if (propId && propId !== sceneId) {
                  canvasBridge.connect(propId, sceneId, null, null, 'prop', null)
                  propSceneEdges++
                }
              }
            }
            // 资产→镜头边：character/style 挂满每个镜头（工具默认铺边，锁一致参考）；
            // scene 按场次名匹配挂到同场镜头；prop 按镜头 props 字段挂出场道具。
            // 2026-09 连线完整性修复：旧实现只连 character/style/prop→场景——
            // scene 失配静默丢失、prop→镜头无数据可连，资产成"画板孤岛"
            // （auto_layout 排不进分镜层），且返回值谎称"全部参考边"误导 AI 跳过补连
            const charAssetIds = [...assetIdMap.entries()]
              .filter(([k]) => k.startsWith('character:')).map(([, v]) => v)
            const styleAssetIds = [...assetIdMap.entries()]
              .filter(([k]) => k.startsWith('style:')).map(([, v]) => v)
            const sceneAssetEntries = [...assetIdMap.entries()]
              .filter(([k]) => k.startsWith('scene:'))
              .map(([k, v]) => ({ key: k.slice('scene:'.length), id: v }))
            const propAssetEntries = [...assetIdMap.entries()]
              .filter(([k]) => k.startsWith('prop:'))
              .map(([k, v]) => ({ key: k.slice('prop:'.length), id: v }))
            // 核心词匹配（scene 匹配增强）：LLM 的 scene_group 常是"咖啡馆-日"、
            // 资产名是"咖啡馆内景"这类同指异形——双向 contains 失配后，退化为
            // 去掉常见修饰词后取前缀核心词匹配（≥2 字才参与，防 1 字误命中）
            const matchSceneAsset = (sceneText: string): { id: string; key: string } | null => {
              if (!sceneText) return null
              const direct = sceneAssetEntries.find((se) =>
                sceneText.includes(se.key) || se.key.includes(sceneText),
              )
              if (direct) return direct
              const core = (s: string) => s.replace(/[（(].*?[)）]/g, '').replace(/[-—·，,。.\s]*(日|夜|内|外|景|定妆)$/g, '').trim()
              const textCore = core(sceneText)
              if (textCore.length < 2) return null
              return sceneAssetEntries.find((se) => {
                const keyCore = core(se.key)
                return keyCore.length >= 2 && (keyCore.includes(textCore.slice(0, 4)) || textCore.slice(0, 4).includes(keyCore.slice(0, 4)))
                  || (keyCore.slice(0, 3) === textCore.slice(0, 3) && keyCore.slice(0, 3).length >= 2)
              }) ?? null
            }
            shots.forEach((s, i) => {
              const shotId = ids[i]
              if (!shotId) return
              for (const cid of charAssetIds) canvasBridge.connect(cid, shotId, null, null, 'character', null)
              for (const sid of styleAssetIds) canvasBridge.connect(sid, shotId, null, null, 'style', null)
              // scene 挂边：镜头 scene_group/scene 文本与场景资产名匹配（先精确后核心词）
              const sceneText = String(s.scene_group ?? s.scene ?? '')
              const hitScene = matchSceneAsset(sceneText)
              if (hitScene) {
                canvasBridge.connect(hitScene.id, shotId, null, null, 'scene', null)
              } else if (sceneAssetEntries.length > 0) {
                unanchoredScenes.push(s.shot_id ?? i + 1)
              }
              // prop 挂边：镜头 props 字段（后端已按 prop 资产名白名单过滤）精确匹配
              for (const propName of (s.props ?? []).map((p) => String(p).trim())) {
                const pe = propAssetEntries.find((p) => p.key === propName)
                if (pe) {
                  canvasBridge.connect(pe.id, shotId, null, null, 'prop', null)
                  propShotEdges++
                }
              }
            })
          }
          const sbMeta: ToolMeta = { tool, success: true, target: 'canvas', category: 'created', shown_chars: 0, shown_lines: 0, total: ids.length, has_more: false, next_offset: null, err_code: null }
          const totalDur = shots.reduce((acc, s) => acc + (s.duration ?? 15), 0)
          const assetSummary = assetNodeCount > 0
            ? `，连带铺建 ${assetNodeCount} 个定妆节点（角色/场景/道具/风格），character/style 已挂满每个镜头${propShotEdges > 0 ? `，prop 已挂 ${propShotEdges} 条道具→镜头边` : ''}${propSceneEdges > 0 ? `，${propSceneEdges} 条道具→场景参考边` : ''}`
            : '。⚠ 后端未返回资产定妆表——需按资产先行原则手工补建定妆图（canvas_add_nodes 短骨架 + append_prompt 分段）'
          // scene 失配显式化（2026-09 连线完整性）：失配镜头名单进返回值——"静默丢失"
          // 变"显式负债"，AI 按名单 canvas_connect 补 scene 边即可
          const sceneMissNote = unanchoredScenes.length > 0
            ? `。⚠ ${unanchoredScenes.length} 个镜头未匹配到场景资产（shot_id：${unanchoredScenes.slice(0, 8).join('、')}${unanchoredScenes.length > 8 ? ' 等' : ''}）——scene 边缺失，需按场景名手动 canvas_connect 补连（场景资产 ID 见 asset_nodes）`
            : ''
          const detail = `已解析 ${shots.length} 个镜头（预计成片约 ${Math.round(totalDur)} 秒），创建 ${ids.length} 个视频镜头节点（每镜 ${Math.round(maxShotSec * 0.6)}-${maxShotSec}s，含 shotIndex/shotGroup）${assetSummary}${sceneMissNote}${charCount > 0 ? `，锁定 ${charCount} 个角色资产` : ''}。后续步骤：①补连续性锚——本工具不自动连 continuity，相邻镜头需要首帧无缝衔接时（同空间时间连续）用 canvas_connect 的 edges 数组一次批量连齐（source/target 用本返回 data 里的 ids）；②审核建议（按需抽查代表镜头：首镜 + duration 最长镜 + scene 失配镜如有）——一次 canvas_get_snapshot 传 include_details（ID 直接用本返回 data 里的 ids + asset_nodes），与本次修改任务无关的镜头不要查询；③storyboard 已为每个节点写入完整 prompt——**用户要求换模板/改写时用顶层 rewrite_prompt 整体替换**（一次调用 = 清空+写入，不触发 append 防线；不要用 data.prompt——嵌套长文本是转义劣化重灾区），仅追加新段落才用 append_prompt（300+ 字节点首次需 confirm_append，确认后免拦）；④添加 stitch 成片节点，全部镜头 shot 边连入；⑤canvas_auto_layout 整理；⑥向用户确认后 canvas_execute`
          return { tool, success: true, message: detail, summary, data: makeMetaLine(sbMeta) + '\n' + JSON.stringify({ ids, asset_nodes: Object.fromEntries(assetIdMap), shot_count: shots.length, character_assets: charAssets, total_duration_sec: Math.round(totalDur) }) }
        } catch (e) {
          return failResult({ tool, target: 'canvas', category: 'error', err_code: 'E_LLM_PARSE', message: `脚本解析异常: ${e instanceof Error ? e.message : String(e)}`, summary })
        }
      }
default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
