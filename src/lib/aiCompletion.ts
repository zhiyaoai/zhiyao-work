/**
 * AI 代码补全扩展（CUE · 对标 Trae / Cursor Tab）
 *
 * 在 CodeMirror 6 编辑器中集成 AI 行内补全：
 * - 光标停顿（settings.aiCompletionDebounceMs，默认 300ms）后触发补全请求
 * - 发送光标前后代码 + 跨文件 related 上下文到后端 /api/client/chat/completion
 * - 以灰色幽灵文本展示补全建议；Tab 接受，Esc 取消
 *
 * P0 跨文件上下文（2026-10-28，gap-roadmap P0）：
 * - 触发时从光标行 + 前一非空行提取查询锚点，走 codeIndex BM25 检索 top-8 相关文件
 * - 每文件只取"命中行 ±8 行"窗口片段，总预算 6K 字符封顶
 * - 以 related: [{path, snippet}] 附在请求体，后端插入 <related_files> 供模型参考
 * - 性能护栏：索引未就绪静默降级为单文件；空行/注释行/纯空白不发请求
 *
 * 设计要点：
 * - 防抖：默认 300ms 避免每次按键都请求（settings 可调 300-800）
 * - 上下文截断：光标前 4000 字符 + 光标后 2000 字符
 * - AbortController：新请求发出时取消未完成的旧请求
 * - 空补全过滤：LLM 返回空串时不展示幽灵文本
 * - 检索缓存：同锚点 5 次请求内复用（连续键入不重复检索）
 */

import { autocompletion, CompletionResult, CompletionContext } from '@codemirror/autocomplete'
import { EditorView } from '@codemirror/view'
import { Extension } from '@codemirror/state'
import { API_BASE_URL } from '@/config/app'
import { useAuthStore } from '@/store/useAuthStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAppStore } from '@/store/useAppStore'
import { getLanguage } from '@/lib/fs'
import { getIndexedFileCount, isIndexed, searchCodebase } from '@/lib/codeIndex'
import { trackCompletion } from '@/lib/telemetry'

/** 当前未完成的补全请求 AbortController（新请求时取消旧的） */
let completionAbortController: AbortController | null = null

/** 连接预热（速度感知优化）：到补全端点的 DNS+TCP+TLS 握手 ~300-450ms，
 *  打第一个字时并行发一个废弃请求（0 token），握手藏进 300ms 防抖窗口内完成，
 *  真正的补全请求发出时连接已热——端到端等价于砍掉整段握手延迟。
 *  模块级 once：每窗口生命周期只预热一次（连接 keep-alive 复用） */
let prewarmed = false
function prewarmCompletionEndpoint(): void {
  if (prewarmed) return
  prewarmed = true
  const token = useAuthStore.getState().token
  if (!token) return
  void fetch(`${API_BASE_URL}/api/client/chat/completion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model_id: -1, prefix: '', suffix: '', file_path: 'prewarm', language: 'text' }),
    // keepalive 不必要（非页面卸载场景）；abort 兜底防悬挂
  }).catch(() => {
    // 预热失败（404/网络断）：不重试、不提示——真正请求自己会暴露问题
  })
}

/** related 检索结果缓存（连续键入复用，避免每 300ms 都跑 BM25） */
let relatedCache: { anchorsKey: string; related: RelatedSnippet[]; uses: number } | null = null
const RELATED_CACHE_MAX_USES = 5

/** 相关文件片段（发送给后端的跨文件上下文单元） */
export interface RelatedSnippet {
  path: string
  snippet: string
}

/** related 片段总字符预算（6K 封顶） */
const RELATED_TOTAL_BUDGET = 6000
/** related 命中文件数上限 */
const RELATED_MAX_FILES = 8
/** 命中行上下文窗口（±8 行） */
const RELATED_LINE_WINDOW = 8

/**
 * 从 CodeMirror 编辑器状态提取光标前后的代码文本
 */
function extractContext(view: EditorView): { prefix: string; suffix: string } {
  const { state } = view
  const pos = state.selection.main.head
  const doc = state.doc.toString()
  // 光标前最多 4000 字符
  const prefix = doc.slice(Math.max(0, pos - 4000), pos)
  // 光标后最多 2000 字符
  const suffix = doc.slice(pos, Math.min(doc.length, pos + 2000))
  return { prefix, suffix }
}

/**
 * 触发过滤（P0）：空行、纯空白行、注释行内不发请求——
 * 这些位置要么无法构成有意义的锚点，要么补全结果无价值，纯耗 LLM 调用
 */
function shouldSkipCompletion(view: EditorView): boolean {
  const { state } = view
  const pos = state.selection.main.head
  const line = state.doc.lineAt(pos)
  const before = line.text.slice(0, pos - line.from)
  const trimmed = before.trim()
  if (!trimmed) return true // 空行 / 行首空白处
  // 注释行（// # /* * -- 等开头）——文档注释补全价值低且锚点无效
  if (/^(\/\/|#|\/\*|\*|--|;;)/.test(trimmed)) return true
  return false
}

/**
 * 从光标位置提取检索锚点：当前行已输入部分 + 前一个非空行
 * （足够 BM25 命中相关文件，又不至于把整段代码当查询词）
 */
function extractAnchors(view: EditorView): string[] {
  const { state } = view
  const pos = state.selection.main.head
  const lineNo = state.doc.lineAt(pos).number
  const anchors: string[] = []
  // 当前行（光标前部分）
  const cur = state.doc.lineAt(pos)
  const curText = cur.text.slice(0, pos - cur.from).trim()
  if (curText) anchors.push(curText)
  // 前一个非空行（向上最多找 5 行）
  for (let n = lineNo - 1; n >= Math.max(1, lineNo - 5) && anchors.length < 2; n--) {
    const t = state.doc.line(n).text.trim()
    if (t) anchors.push(t)
  }
  return anchors
}

/**
 * 读取项目文件内容（related 片段提取用；走 store 缓存避免重复 I/O）
 */
async function readFileForRelated(path: string): Promise<string | null> {
  const { project } = useAppStore.getState()
  if (!project) return null
  try {
    return await project.readFile(path)
  } catch {
    return null
  }
}

/**
 * P0 核心：跨文件 related 上下文检索
 * - BM25 检索 top-8 命中文件（跳过当前文件——已在 prefix 里）
 * - 每文件取首个命中行 ±8 行窗口
 * - 总预算 6K 字符，超出按分数顺序截断
 * - 索引未就绪（0 文件）返回空数组（静默降级为单文件补全）
 */
async function gatherRelatedContext(anchors: string[], currentPath: string): Promise<RelatedSnippet[]> {
  if (!anchors.length) return []
  if (getIndexedFileCount() === 0) return [] // 索引未就绪：静默降级

  const { project } = useAppStore.getState()
  if (!project) return []

  const query = anchors.join(' ').slice(0, 400)
  const startTime = performance.now()

  const { hits } = await searchCodebase(query, {
    maxResults: 24,
    maxBruteForceFiles: 0, // 补全路径不跑索外暴力扫描（延迟优先）
    getUnindexedFiles: () => [],
    readUnindexedFile: async () => null,
    isInScope: (p) => p !== currentPath,
  })

  // 性能护栏：检索超过 30ms 直接放弃（补全延迟优先于上下文质量）
  if (performance.now() - startTime > 30) return []

  // 按文件聚合首个命中行
  const seen = new Set<string>()
  const firstHitLine = new Map<string, number>()
  for (const h of hits) {
    if (h.path === currentPath || seen.has(h.path)) continue
    seen.add(h.path)
    firstHitLine.set(h.path, h.line)
    if (seen.size >= RELATED_MAX_FILES) break
  }
  if (!seen.size) return []

  // 并行读盘（原串行 await 8 次文件 I/O 在补全关键路径上——Windows 单次冷读
  // 10-50ms，串行最坏 300ms+；Promise.all 一次并发取回再按预算截取）
  const entries = [...firstHitLine.entries()]
  const contents = await Promise.all(entries.map(([path]) => readFileForRelated(path)))
  const related: RelatedSnippet[] = []
  let budget = RELATED_TOTAL_BUDGET
  for (let i = 0; i < entries.length; i++) {
    if (budget <= 200) break
    const [path, hitLine] = entries[i]
    const content = contents[i]
    if (!content) continue
    const lines = content.split(/\r?\n/)
    const from = Math.max(0, hitLine - 1 - RELATED_LINE_WINDOW)
    const to = Math.min(lines.length, hitLine + RELATED_LINE_WINDOW)
    let snippet = lines.slice(from, to).join('\n')
    if (snippet.length > budget) snippet = snippet.slice(0, budget)
    budget -= snippet.length
    related.push({ path, snippet })
    if (related.length >= RELATED_MAX_FILES) break
  }
  return related
}

/**
 * 组装补全 user prompt（与后端 chat.py code_completion 的 user_prompt 同构）：
 * related 块（若有）+ 代码围栏 prefix<CURSOR>suffix。
 */
function buildCompletionPrompt(
  prefix: string,
  suffix: string,
  related: RelatedSnippet[],
  language: string,
): string {
  let relatedBlock = ''
  if (related.length) {
    const parts: string[] = []
    for (const item of related.slice(0, 8)) {
      if (item.path && item.snippet) parts.push(`--- ${item.path} ---\n${item.snippet}`)
    }
    if (parts.length) {
      relatedBlock = (
        '<related_files>\n' + parts.join('\n') + '\n</related_files>\n'
        + 'Snippets above are related definitions from this project. '
        + 'Prefer consistency with existing signatures and naming.\n'
      )
    }
  }
  return (
    `${relatedBlock}\`\`\`${language}\n${prefix}<CURSOR>${suffix}\n\`\`\`\n`
    + 'Complete the code at <CURSOR>.'
  )
}

/**
 * 调用后端补全 API（P0：附 related 跨文件上下文）
 */
async function fetchCompletion(
  prefix: string,
  suffix: string,
  filePath: string,
  language: string,
  related: RelatedSnippet[],
  signal: AbortSignal,
): Promise<string> {
  const token = useAuthStore.getState().token
  if (!token) return ''

  // 获取当前选中的模型 ID
  const settings = useSettingsStore.getState()
  const rawModelId = settings.selectedModelId

  // ── BYOK 直连（2026-11-02 修订 9）：自定义模型不再静默禁用补全——
  // pFetch 走主进程代理（绕渲染层 CORS）；失败静默返回空，与后端 completion
  // 端点同语义："尽力而为"，编辑器不因补全失败打扰用户 ──
  if (rawModelId === 'custom') {
    const cm = settings.customModels.find((m) => m.modelType === 'chat' && m.model.trim() && m.baseUrl.trim())
    if (!cm) return ''
    try {
      const base = cm.baseUrl.trim().replace(/\/+$/, '')
      const url = /\/v\d+$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`
      const systemPrompt = (
        `You are a code completion engine. The user is editing a ${language} file. `
        + 'Complete the code at the cursor position. '
        + 'Output ONLY the completion text that should be inserted at <CURSOR>. '
        + 'Do not repeat the code before the cursor. Do not add markdown code fences. '
        + 'Do not add explanations. Keep it concise (1-3 lines typically).'
      )
      const userContent = buildCompletionPrompt(prefix, suffix, related, language)
      // 修订 9：走 pFetch（Electron 下主进程代理，绕渲染层 CORS——网关无
      // CORS 头时渲染层 fetch "Failed to fetch"）；失败静默返回空
      const { pFetch } = await import('./canvas/directExecutor')
      const r = await pFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cm.apiKey}`,
        },
        body: JSON.stringify({
          model: cm.model.trim(),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
          max_tokens: 128,
          temperature: 0.2,
          stream: false,
        }),
        signal,
      })
      if (!r.ok) return ''
      const j = r.json as { choices?: Array<{ message?: { content?: string } }> } | null
      return (j?.choices?.[0]?.message?.content ?? '').replace(/^```[\w]*\n?|```$/g, '').trim()
    } catch {
      return ''
    }
  }

  if (rawModelId === null) return ''

  // Auto 模式：解析为实际模型 ID（优先默认模型，否则选倍率最低的）
  let modelId: number
  if (rawModelId === 'auto') {
    const autoModel = settings.serverModels.find((m) => m.id === settings.defaultModelId)
      ?? settings.serverModels.sort((a, b) => (a.credit_multiplier ?? 1) - (b.credit_multiplier ?? 1))[0]
    if (!autoModel) return ''
    modelId = autoModel.id
  } else {
    modelId = rawModelId
  }

  const resp = await fetch(`${API_BASE_URL}/api/client/chat/completion`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      model_id: modelId,
      prefix,
      suffix,
      file_path: filePath,
      language,
      // P0 跨文件上下文：后端以 <related_files> 块注入 prompt
      related: related.length ? related : undefined,
    }),
    signal,
  })

  if (!resp.ok) return ''

  const data = await resp.json()
  return data?.data?.completion ?? ''
}

/**
 * AI 补全源函数：CodeMirror autocompletion 的自定义 source
 *
 * 返回 CompletionResult 时，CodeMirror 会以幽灵文本形式展示补全
 */
async function aiCompletionSource(
  context: CompletionContext,
): Promise<CompletionResult | null> {
  const view = context.view
  if (!view) return null

  // 设置开关（P0）：用户可在设置页关闭 AI 补全
  const settings = useSettingsStore.getState()
  if (!settings.aiCompletionEnabled) return null

  // 触发过滤：空行/注释行不发请求
  if (shouldSkipCompletion(view)) return null

  // 连接预热：第一次触发即热身（握手 ~400ms 藏进防抖窗口，真正的请求免握手）
  prewarmCompletionEndpoint()

  // 获取当前文件路径（从 DOM data 属性读取，由 CodeEditor 组件设置）
  const editorEl = view.dom.closest('[data-file-path]')
  const filePath = editorEl?.getAttribute('data-file-path') ?? ''
  const language = getLanguage(filePath) || 'text'

  const { prefix, suffix } = extractContext(view)

  // P0：跨文件 related 上下文（带缓存——连续键入 5 次内复用同一检索结果）
  const anchors = extractAnchors(view)
  const anchorsKey = anchors.join('\u0001')
  let related: RelatedSnippet[] = []
  if (anchors.length && isIndexed(filePath)) {
    if (relatedCache && relatedCache.anchorsKey === anchorsKey && relatedCache.uses < RELATED_CACHE_MAX_USES) {
      related = relatedCache.related
      relatedCache.uses++
    } else {
      related = await gatherRelatedContext(anchors, filePath)
      relatedCache = related.length ? { anchorsKey, related, uses: 1 } : null
    }
  }

  // 取消上一个未完成的请求
  if (completionAbortController) {
    completionAbortController.abort()
  }
  completionAbortController = new AbortController()

  try {
    const completion = await fetchCompletion(
      prefix,
      suffix,
      filePath,
      language,
      related,
      completionAbortController.signal,
    )

    if (!completion) return null

    // P5② 遥测：补全展示埋点（本地聚合）
    trackCompletion(true)

    // 返回补全结果：从光标位置插入补全文本
    return {
      from: context.pos,
      options: [
        {
          label: completion,
          type: 'ai-completion',
          apply: (view, _completion, from, _to) => {
            // P5② 遥测：Tab 接受埋点
            trackCompletion(false)
            view.dispatch({ changes: { from, insert: completion } })
          },
        },
      ],
      validFor: () => false, // 禁用自动重新验证
    }
  } catch (e) {
    // AbortError 是正常取消，忽略
    if (e instanceof DOMException && e.name === 'AbortError') return null
    return null
  }
}

/**
 * AI 补全幽灵文本样式
 */
const completionTheme = EditorView.baseTheme({
  // AI 补全幽灵文本样式：灰色半透明
  '.cm-tooltip-autocomplete .cm-completionLabel': {
    display: 'none', // 不显示补全菜单，直接内联
  },
  // 幽灵文本直接以装饰形式展示
  '.cm-aiGhostText': {
    color: 'var(--zy-text-dim, #6b7280)',
    opacity: '0.6',
    fontStyle: 'italic',
    pointerEvents: 'none',
  },
})

/**
 * 创建 AI 代码补全扩展
 *
 * @returns CodeMirror Extension 数组
 */
export function aiCompletion(): Extension[] {
  return [
    completionTheme,
    autocompletion({
      override: [aiCompletionSource],
      activateOnTyping: true,
      // 防抖（P0）：settings.aiCompletionDebounceMs（300-800，默认 300）——
      // 实例创建时读取；设置变更后对新开编辑器生效
      activateOnTypingDelay: useSettingsStore.getState().aiCompletionDebounceMs ?? 300,
      defaultKeymap: true,
      // 自定义 Tooltip 位置：内联在光标处
      tooltipClass: () => 'cm-aiCompletion-tooltip',
    }),
  ]
}
