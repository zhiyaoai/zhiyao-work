/**
 * 浏览器组（后台「浏览器」分组，11 个工具）——第六十二轮 B 批自 lib/tools.ts 原样迁移
 * read_browser / browser_navigate / browser_snapshot / browser_click / browser_type /
 * browser_scroll / browser_wait / browser_press / browser_back / browser_forward / browser_upload
 *
 * P1 浏览器操作六件套（PRD §14.5 感知+动作闭环）：动词通用、场景不进代码——
 * navigate 走 / snapshot 看 / click 点 / type 写 / scroll 滚 / wait 等；
 * 每次动作自动高亮目标元素 + 节点状态条（用户全程可见 AI 在操作什么）。
 * 第六十一轮：第一梯队能力扩展（press / back / forward / upload，原生键盘事件与 CDP 上传）。
 *
 * browserQuickElements（缺参自救速览）供 tools.ts 校验层共用，故导出。
 */

import { actionHint, debugLog, failResult, makeMetaLine, stripAnsiCodes, type ToolCtx, type ToolMeta, type ToolResult } from '@/lib/tools/shared'

/** browser_navigate 状态条展示用：url → hostname（解析失败返回原串截断） */
function safeHostname(url: string): string {
  try {
    return new URL(url).hostname || url.slice(0, 30)
  } catch {
    return url.slice(0, 30)
  }
}

/** 浏览器元素清单格式化（browser_snapshot / browser_navigate 首屏清单共用，第四十轮抽取） */
function formatBrowserElements(elements: Array<{ index: number; tag: string; type?: string; role?: string; placeholder?: string; value?: string; ariaLabel?: string; text?: string; inViewport?: boolean; iframePath?: string }>): string[] {
  return elements.map((e) => {
    const attrs = [
      e.tag,
      e.type ? `type=${e.type}` : '',
      e.role ? `role=${e.role}` : '',
      e.placeholder ? `placeholder="${e.placeholder}"` : '',
      e.value ? `value="${e.value}"` : '',
      e.ariaLabel ? `aria="${e.ariaLabel}"` : '',
    ].filter(Boolean).join(' ')
    const txt = e.text ? ` "${e.text}"` : ''
    const vp = e.inViewport ? '' : ' （视口外，先 browser_scroll）'
    // 第六十一轮：iframe 内元素标注 iframePath，跨域 iframe 占位元素（index=-1）
    // 标注"跨域不可访问"并给出 src——AI 需导航到 src 单独操作
    const iframe = e.iframePath
      ? e.index === -1
        ? `  [跨域iframe ${e.iframePath} 内部不可访问，src=${e.value || ''}]`
        : `  [iframe ${e.iframePath}]`
      : ''
    return `[${e.index}] <${attrs}>${txt}${vp}${iframe}`
  })
}

/** 浏览器动作缺参时的自救速览（错误即教学）：附当前页面视口内前 12 个可交互元素。
 *  零信息增量的重复错误（每次文案相同、无可用编号）是死循环温床——速览让模型
 *  一次失败即看到可选 [N]，立即自纠；顺带刷新 __zyidx（编号过期也一并救活）。
 *  第四十一轮：定义从 switch 前提升到 schema 校验前——校验（validateToolArgs）
 *  先于 switch 执行，缺 index 在校验层即被拒，case 内的速览文案永远轮不到
 *  （三十八轮改错了层，实测空参数报错文案不带速览证实）；故速览挂在两个
 *  拦截层（校验层 + case 层）共用——第六十二轮 B 批迁至本组并导出给 tools.ts */
export async function browserQuickElements(target: string): Promise<string> {
  try {
    const { captureBrowserSnapshot } = await import('@/lib/browserRegistry')
    const snap = await captureBrowserSnapshot(target || undefined)
    if (!snap) return '当前无已打开页面——先 browser_navigate(url) 打开。'
    if (snap.elements.length === 0) return '当前页面无可交互元素——可能仍在加载，先 browser_wait 再 browser_snapshot。'
    const lines = snap.elements.slice(0, 12).map((e) => {
      const label = e.text || e.placeholder || e.ariaLabel || e.name || e.id || ''
      return `[${e.index}] <${e.tag}${e.type ? ':' + e.type : ''}> ${label}`.trim()
    })
    return `当前页面可交互元素（视口内前 12 个，全页约 ${snap.total ?? snap.elements.length} 个）：\n${lines.join('\n')}\n——用上述编号作为 index 参数重新调用。`
  } catch {
    return ''
  }
}

export const BROWSER_TOOLS = [
  'read_browser',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_scroll',
  'browser_wait',
  'browser_press',
  'browser_back',
  'browser_forward',
  'browser_upload',
] as const

/** 浏览器组统一 handler：ctx 解构还原 executeOneInner 前言局部变量，case 体原样迁移 */
export async function browserHandler(ctx: ToolCtx): Promise<ToolResult> {
  const { tool, args, app, path, summary, t, streamMode, signal, recordChange, resolveSlot, resolveTree } = ctx
  switch (tool) {

      case 'read_browser': {
        // AI 感知画板浏览器（PRD §6.3）：读页面文本 + 控制台输出（含报错）
        // ——「看页面 → 修 bug → 再看验证」闭环的感知端
        const target = typeof args.url === 'string' ? args.url : ''
        const { readBrowserSnapshot } = await import('@/lib/browserRegistry')
        const snap = await readBrowserSnapshot(target || undefined)
        if (!snap) {
          return failResult({
            tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER',
            message: '画板中没有已打开页面的浏览器节点。可先用 run_command 启动 dev server，再在画板浏览器节点打开页面后重试。', summary,
          })
        }
        const errors = snap.console.filter((c) => c.level === 2).slice(-20)
        const warns = snap.console.filter((c) => c.level === 1).slice(-10)
        const parts: string[] = [
          `页面: ${snap.url || '(空白)'}\n`,
          '===== 页面文本 =====',
          snap.text || '(空)',
        ]
        if (errors.length > 0) {
          parts.push('\n===== 控制台错误（最近 20 条） =====')
          for (const e of errors) parts.push(`[${e.sourceId}:${e.line}] ${e.message}`)
        }
        if (warns.length > 0) {
          parts.push('\n===== 控制台警告（最近 10 条） =====')
          for (const w of warns) parts.push(`[${w.sourceId}:${w.line}] ${w.message}`)
        }
        return {
          tool, success: true,
          message: `已读取浏览器页面${errors.length > 0 ? `，发现 ${errors.length} 条控制台错误` : ''}`,
          summary: `read_browser ${snap.url}`,
          data: makeMetaLine({ tool, success: true, target: snap.url, category: 'read', shown_chars: snap.text.length, shown_lines: 0, total: snap.text.length, has_more: false, next_offset: null, err_code: null }) + '\n' + parts.join('\n'),
        }
      }

      case 'browser_navigate': {
        // URL 清洗：模型常用 markdown 反引号/引号包裹参数（实测 bing 导航带 ` 导致 ERR_FAILED）
        const rawUrl = String(args.url ?? '').replace(/[`\u201c\u201d\u2018\u2019"' \t]/g, '').trim()
        if (!rawUrl) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 url 参数（完整网址，如 https://example.com）', summary,
        })
        const url = /^[a-z][a-z\d+.-]*:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
        const br = await import('@/lib/browserRegistry')
        const { useBoardStore } = await import('@/store/useBoardStore')
        const board = useBoardStore.getState()
        // 人机锁（第四十七轮）：动作执行期间锁定节点输入，防用户误操作打断序列
        const lockNodeId = br.browserTargetNodeId(undefined)
        if (lockNodeId) board.setNodeAiLock(lockNodeId, true)
        const nav = await br.navigateBrowserView(undefined, url)
        if (lockNodeId) useBoardStore.getState().setNodeAiLock(lockNodeId, false)
        let nodeId: string | undefined
        if (nav) {
          nodeId = nav.nodeId
        } else {
          // 画板无已加载页面的浏览器节点：优先复用"空白起始页"节点，否则视口中心新建
          const blank = board.nodes.find((n) => n.data.kind === 'browser' && !n.data.url)
          if (blank) {
            board.setNodeUrl(blank.id, url)
            nodeId = blank.id
          } else {
            // 第四十六轮：AI 自动新建的浏览器节点用桌面级视口（900×640）——节点默认 340×250
            // 的窄视口会触发站点移动/窄屏响应式布局（侧栏消失、菜单收进汉堡按钮），AI 看到
            // 的页面结构与用户桌面浏览器不同，部分元素不可达；且视口内元素采样每屏更少，
            // 需要更多轮 scroll。用户手动拖拽仍用小默认尺寸（画板美观，自行放大）
            const zoom = board.viewport.zoom || 1
            const cx = (board.canvasSize.w / 2 - board.viewport.x) / zoom
            const cy = (board.canvasSize.h / 2 - board.viewport.y) / zoom
            nodeId = board.addNode('browser', { x: cx - 450, y: cy - 320 }, { url, w: 900, h: 640 })
          }
        }
        if (nodeId) {
          board.focusNode(nodeId)
          board.setNodeAiAction(nodeId, `AI 正在打开 ${safeHostname(url)}`)
          setTimeout(() => { useBoardStore.getState().setNodeAiAction(nodeId as string, '') }, 3500)
        }
        // 导航失败如实上报（反引号污染 URL / 网络不通 / 域名无法解析），AI 拿到原因才能自纠
        if (nav && !nav.ok) {
          return failResult({
            tool, target: url, category: 'not_supported', err_code: 'E_ACTION_FAILED',
            message: `导航失败：${nav.detail || '页面未能加载'}。请检查 URL 拼写；若网络可达，可换一个站点（如 https://www.baidu.com）或直接操作已打开的页面（browser_snapshot）`, summary,
          })
        }
        // navigate 即感知（第四十轮）：导航成功且拿到首屏清单时直接返回带编号元素——
        // 消除 navigate→wait→snapshot 三连中的后两轮 LLM 往返（每省一轮=省一次全上下文重传）
        if (nav && nav.ok && nav.viewport && nav.viewport.elements.length > 0) {
          const vp = nav.viewport
          const lines = formatBrowserElements(vp.elements).slice(0, 30)
          const total = vp.total ?? vp.elements.length
          return {
            tool, success: true,
            message: `已导航到 ${safeHostname(url)}（页面就绪，视口内 ${vp.elements.length} 个可交互元素，编号已附）`,
            summary: `browser_navigate ${url}`,
            data: makeMetaLine({ tool, success: true, target: url, category: 'browser', shown_chars: 0, shown_lines: vp.elements.length, total, has_more: total > vp.elements.length, next_offset: null, err_code: null })
              + `\n已导航到 ${url}（已等待页面就绪）。首屏视口元素：\n页面: ${vp.url}\n标题: ${vp.title || '(无)'}\n可交互元素（视口内 ${vp.elements.length} 个，全页约 ${total} 个）：\n${lines.join('\n')}\n——清单即最新编号，直接 browser_click / browser_type 操作（无需再 wait/snapshot）；找其他内容用 browser_scroll 后 browser_snapshot，或 snapshot(all:"true") 看全页。`,
          }
        }
        if (nav && nav.ok && nav.viewport && nav.viewport.elements.length === 0) {
          return {
            tool, success: true,
            message: `已导航到 ${url}（页面就绪但无可交互元素）`,
            summary: `browser_navigate ${url}`,
            data: makeMetaLine({ tool, success: true, target: url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null })
              + `\n已导航到 ${url}（已等待页面就绪）。首屏未发现可交互元素——页面可能为纯展示内容或渲染较慢，用 browser_snapshot 复查或 read_browser 读正文。`,
          }
        }
        return {
          tool, success: true,
          message: `已导航到 ${url}`,
          summary: `browser_navigate ${url}`,
          data: makeMetaLine({ tool, success: true, target: url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: null })
            + `\n已导航到 ${url}。页面加载需要时间：建议 browser_wait(text=预期文本) 等就绪，或直接 browser_snapshot 观察当前元素。`,
        }
      }

      case 'browser_snapshot': {
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        // all=true 返回全页（≤250）；缺省只返回视口内（≤60）——治选择过载（重交互页
        // 250 元素平铺时模型迷失，实测退化行为是空参数调用 click/type 触发死循环）
        const all = String(args.all) === 'true'
        const { captureBrowserSnapshot } = await import('@/lib/browserRegistry')
        const snap = await captureBrowserSnapshot(target || undefined, { all })
        if (!snap) {
          return failResult({
            tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER',
            message: '画板中没有已打开页面的浏览器节点。先用 browser_navigate(url) 打开页面。', summary,
          })
        }
        if (snap.elements.length === 0) {
          return {
            tool, success: true,
            message: '页面无可交互元素（可能仍在加载）',
            summary: `browser_snapshot ${snap.url}`,
            data: `页面: ${snap.url}\n标题: ${snap.title || '(无)'}\n未发现可交互元素——页面可能仍在加载，建议 browser_wait 等待后重试。`,
          }
        }
        const lines = formatBrowserElements(snap.elements)
        // 统计头明确"视口内/全页"关系，模型找不到目标时知道可用 all=true 扩大范围；
        // 编号按全页 DOM 顺序分配，滚动后编号不变（跨滚动复用编号是精准度的关键）
        const scope = all
          ? `全页 ${snap.elements.length} 个`
          : `视口内 ${snap.elements.length} 个（全页约 ${snap.total ?? snap.elements.length} 个，传 all:"true" 看全页）`
        // 第六十轮：弹窗置顶警告——视口中心被 dialog 遮挡时显式告知 AI"先处理弹窗"，
        // 弹窗元素与背景元素混排时模型缺乏"被挡住"意识（曾点出弹窗不识别不关闭）
        const modalLine = snap.modal
          ? [`⚠ 页面有弹窗/对话框遮挡: "${snap.modal}"`, '  ——弹窗可能挡住底层元素使其点击无效。若弹窗不是任务目标：在下方元素清单里找弹窗的关闭按钮（×/关闭/取消/我知道了）点击它，再继续原任务。']
          : []
        let body = [`页面: ${snap.url}`, `标题: ${snap.title || '(无)'}`, ...modalLine, `可交互元素（${scope}，click/type 按 [编号] 操作）：`, ...lines].join('\n')
        let truncated = false
        if (body.length > 8000) {
          body = `${body.slice(0, 8000)}\n…（已截断，共 ${body.length} 字；可用 browser_scroll 滚动后重新 snapshot 查看其他区域）`
          truncated = true
        }
        return {
          tool, success: true,
          message: `观察到 ${scope.replace(/（.*/, '')}可交互元素`,
          summary: `browser_snapshot ${snap.url}`,
          data: makeMetaLine({ tool, success: true, target: snap.url, category: 'browser', shown_chars: body.length, shown_lines: snap.elements.length, total: snap.elements.length, has_more: truncated, next_offset: null, err_code: null }) + '\n' + body,
        }
      }

      case 'browser_click': {
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const index = Number(args.index)
        // 第六十一轮：iframe 穿透——目标元素在 iframe 内时传 iframePath（点分隔索引链）
        const iframePath = typeof args.iframePath === 'string' ? args.iframePath : undefined
        if (!Number.isInteger(index) || index < 0) return failResult({
          tool, target, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: `缺少 index 参数——必传，取最近一次 browser_snapshot 返回的 [N] 编号（整数），如 {"index": 5}。\n${await browserQuickElements(target)}`,
          summary,
        })
        const br = await import('@/lib/browserRegistry')
        const { useBoardStore } = await import('@/store/useBoardStore')
        const lockNodeId = br.browserTargetNodeId(target || undefined)
        if (lockNodeId) useBoardStore.getState().setNodeAiLock(lockNodeId, true)
        const res = await br.browserClick(target || undefined, index, iframePath)
        if (lockNodeId) useBoardStore.getState().setNodeAiLock(lockNodeId, false)
        if (!res) {
          return failResult({
            tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER',
            message: '画板中没有已打开页面的浏览器节点。先用 browser_navigate(url) 打开页面。', summary,
          })
        }
        if (res.ok) {
          const board = useBoardStore.getState()
          board.setNodeAiAction(res.nodeId, `AI 点击了元素 [${index}]`)
          setTimeout(() => { useBoardStore.getState().setNodeAiAction(res.nodeId, '') }, 3500)
        }
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: `browser_click [${index}]`,
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_ACTION_FAILED' })
            + `\n页面: ${res.url}\n${res.detail}`
            + (res.afterSummary ? `\n\n===== 动作后页面状态 =====\n${res.afterSummary}\n\n已附动作后变化摘要——信息足够时无需再 browser_snapshot；需要完整元素清单时再调用。` : actionHint('browser_click', '点击可能触发跳转，建议 browser_wait 等待就绪后 browser_snapshot 验证。', res.ok)),
        }
      }

      case 'browser_type': {
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const index = Number(args.index)
        const text = typeof args.text === 'string' ? args.text : ''
        if (!Number.isInteger(index) || index < 0) return failResult({
          tool, target, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          // 错误即教学：同 browser_click——附速览打破零信息增量循环
          message: `缺少 index 参数——必传，取最近一次 browser_snapshot 返回的 [N] 编号（整数），如 {"index": 8, "text": "关键词"}。\n${await browserQuickElements(target)}`,
          summary,
        })
        if (!text) return failResult({
          tool, target, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 text 参数（要输入的完整文本）', summary,
        })
        const submit = String(args.submit) === 'true'
        // 第六十轮：append——富文本编辑器分段输入时在已有内容末尾追加（缺省整体
        // 替换——覆盖旧草稿语义；分段输入曾因替换语义互相覆盖）
        const append = String(args.append) === 'true'
        // 第六十一轮：iframe 穿透
        const iframePath = typeof args.iframePath === 'string' ? args.iframePath : undefined
        const br = await import('@/lib/browserRegistry')
        const { useBoardStore } = await import('@/store/useBoardStore')
        // 人机锁（第四十七轮）：type 常是长文本注入（含 submit 触发跳转），锁定窗口尤其重要
        const lockNodeId = br.browserTargetNodeId(target || undefined)
        if (lockNodeId) useBoardStore.getState().setNodeAiLock(lockNodeId, true)
        const res = await br.browserType(target || undefined, index, text, submit, append, iframePath)
        if (lockNodeId) useBoardStore.getState().setNodeAiLock(lockNodeId, false)
        if (!res) {
          return failResult({
            tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER',
            message: '画板中没有已打开页面的浏览器节点。先用 browser_navigate(url) 打开页面。', summary,
          })
        }
        if (res.ok) {
          const board = useBoardStore.getState()
          board.setNodeAiAction(res.nodeId, `AI 向元素 [${index}] 输入了 ${text.length} 字${submit ? ' 并提交' : ''}`)
          setTimeout(() => { useBoardStore.getState().setNodeAiAction(res.nodeId, '') }, 3500)
        }
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: `browser_type [${index}] ${text.length}字`,
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_ACTION_FAILED' })
            + `\n页面: ${res.url}\n${res.detail}`
            + (res.afterSummary ? `\n\n===== 动作后页面状态 =====\n${res.afterSummary}\n\n已附动作后变化摘要——信息足够时无需再 browser_snapshot；需要完整元素清单时再调用。` : actionHint('browser_type', '输入后建议 browser_snapshot 验证；提交动作触发跳转时用 browser_wait 等待。', res.ok)),
        }
      }

      case 'browser_scroll': {
        const directionRaw = typeof args.direction === 'string' ? args.direction.toLowerCase() : 'down'
        if (!['up', 'down', 'left', 'right'].includes(directionRaw)) return failResult({
          tool, target: '', category: 'missing_arg', err_code: 'E_SCHEMA',
          message: `direction 参数无效（${directionRaw}），可选 down/up/left/right`, summary,
        })
        const amountRaw = Number(args.amount)
        const amount = Number.isFinite(amountRaw) && amountRaw > 0 ? Math.min(amountRaw, 5000) : 600
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const { browserScroll } = await import('@/lib/browserRegistry')
        const res = await browserScroll(target || undefined, directionRaw as 'up' | 'down' | 'left' | 'right', amount)
        if (!res) {
          return failResult({
            tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER',
            message: '画板中没有已打开页面的浏览器节点。先用 browser_navigate(url) 打开页面。', summary,
          })
        }
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: `browser_scroll ${directionRaw} ${amount}px`,
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_ACTION_FAILED' })
            + `\n页面: ${res.url}\n${res.detail}` + actionHint('browser_scroll', '滚动后 browser_snapshot 获取新进入视口的元素。', res.ok),
        }
      }

      case 'browser_wait': {
        const text = typeof args.text === 'string' ? args.text : ''
        const selector = typeof args.selector === 'string' ? args.selector : ''
        const timeoutRaw = Number(args.timeout)
        const timeout = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(timeoutRaw, 30000) : 8000
        // 无 text/selector = 等待页面稳定（第四十二轮）：不再报错——schema 声明两者均
        // 非必填，case 报错与契约矛盾（模型按 schema 发空参被拒，是空参数死循环来源之一）
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const { browserWait } = await import('@/lib/browserRegistry')
        const res = await browserWait(target || undefined, { text: text || undefined, selector: selector || undefined }, timeout)
        if (!res) {
          return failResult({
            tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER',
            message: '画板中没有已打开页面的浏览器节点。先用 browser_navigate(url) 打开页面。', summary,
          })
        }
        // 超时即教学（第四十二轮）：等待超时已付出 8 秒代价，返回必须值回票价——附当前
        // 页面元素速览，让模型立刻知道"实际页面长什么样"而非只知道自己等的东西没出现
        // （等不存在的文本通常是模型记忆与实际页面脱节，速览直接消解脱节）
        let waitDetail = res.detail
        if (!res.ok) {
          const quick = await browserQuickElements(target)
          if (quick) waitDetail = `${res.detail}\n当前页面实际状态：\n${quick}`
        }
        return {
          tool, success: res.ok,
          message: waitDetail,
          summary: `browser_wait ${text || selector || '(等稳定)'}`,
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_WAIT_TIMEOUT' })
            + `\n页面: ${res.url}\n${waitDetail}`,
        }
      }

      case 'browser_press': {
        // 发送原生键盘事件（isTrusted=true）——Tab/Enter/Escape/方向键/Ctrl+A 等，
        // 合成 dispatchEvent 做不到的按键操作。key 用 Electron Accelerator 格式
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const key = typeof args.key === 'string' ? args.key : ''
        if (!key) return failResult({
          tool, target, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 key 参数——要发送的按键，如 "Tab"、"Enter"、"Escape"、"Backspace"、"ArrowDown"、"Control+A"（Electron Accelerator 格式）',
          summary,
        })
        const { browserPress } = await import('@/lib/browserRegistry')
        const res = await browserPress(target || undefined, key)
        if (!res) return failResult({ tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER', message: '画板中没有已打开页面的浏览器节点。', summary })
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: `browser_press ${key}`,
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_NO_BROWSER' }) + `\n页面: ${res.url}\n${res.detail}`,
        }
      }

      case 'browser_back': {
        // 导航后退
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const { browserGo } = await import('@/lib/browserRegistry')
        const res = await browserGo(target || undefined, 'back')
        if (!res) return failResult({ tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER', message: '画板中没有已打开页面的浏览器节点。', summary })
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: 'browser_back',
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_NO_BROWSER' }) + `\n页面: ${res.url}\n${res.detail}`,
        }
      }

      case 'browser_forward': {
        // 导航前进
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const { browserGo } = await import('@/lib/browserRegistry')
        const res = await browserGo(target || undefined, 'forward')
        if (!res) return failResult({ tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER', message: '画板中没有已打开页面的浏览器节点。', summary })
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: 'browser_forward',
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_NO_BROWSER' }) + `\n页面: ${res.url}\n${res.detail}`,
        }
      }

      case 'browser_upload': {
        // 为 input[type=file] 设置本地文件（CDP DOM.setFileInputFiles，真实文件上传）
        const target = typeof args.target === 'string' ? args.target : (typeof args.url === 'string' ? args.url : '')
        const index = Number(args.index)
        const filePath = typeof args.path === 'string' ? args.path : ''
        if (!Number.isInteger(index) || index < 0) return failResult({
          tool, target, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 index 参数——文件输入元素的编号', summary,
        })
        if (!filePath) return failResult({
          tool, target, category: 'missing_arg', err_code: 'E_MISSING_ARG',
          message: '缺少 path 参数——要上传的文件绝对路径', summary,
        })
        const { browserUpload } = await import('@/lib/browserRegistry')
        const res = await browserUpload(target || undefined, index, filePath)
        if (!res) return failResult({ tool, target, category: 'not_supported', err_code: 'E_NO_BROWSER', message: '画板中没有已打开页面的浏览器节点。', summary })
        return {
          tool, success: res.ok,
          message: res.detail,
          summary: `browser_upload ${filePath.split(/[/\\]/).pop()}`,
          data: makeMetaLine({ tool, success: res.ok, target: res.url, category: 'browser', shown_chars: 0, shown_lines: 0, total: 0, has_more: false, next_offset: null, err_code: res.ok ? null : 'E_NO_BROWSER' }) + `\n页面: ${res.url}\n${res.detail}`,
        }
      }
default:
      return failResult({ tool, target: path, category: 'not_supported', err_code: 'E_UNKNOWN_TOOL', message: `未知工具: ${tool}`, summary })
  }
}
