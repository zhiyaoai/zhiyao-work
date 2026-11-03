/**
 * 画板浏览器节点注册表（AI 感知浏览器内容 · PRD §6.3）
 *
 * Electron <webview> 挂在渲染进程 DOM 中，其方法（executeJavaScript 等）
 * 可直接调用——AI 的 read_browser 工具经由本注册表取到目标 webview，
 * 读取页面文本与控制台输出，实现「看页面 → 修 bug → 再看验证」闭环。
 *
 * 每节点维护 console 缓冲（最近 200 条）：BrowserContent 挂载时监听
 * webview 的 console-message 事件写入，AI 可读到运行期报错（含 level）。
 */

import { TIMEOUTS } from '@/lib/constants'

export interface BrowserConsoleEntry {
  /** 0=log 1=warning 2=error（Chromium console-message 事件 level） */
  level: number
  message: string
  line: number
  sourceId: string
  at: number
}

interface WebviewLike extends HTMLElement {
  getURL(): string
  loadURL(url: string): Promise<void> | void
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  /** 编辑命令"粘贴"（第六十轮）：对页面当前焦点/选区执行粘贴——与人类 Ctrl+V
   *  同一管线（编辑器 paste 事件处理、换行转段落、字数统计全部原生正确）。
   *  可选：React 的 WebviewElement 类型未声明此方法（运行时存在），类型上容缺 */
  paste?(): void
  /** 第六十一轮：发送原生输入事件（键盘/鼠标）——isTrusted=true，站点无法区分
   *  真人操作。用于 browser_press（Tab/Enter/Escape/Ctrl+A 等单按键与组合键）。
   *  可选：类型容缺 */
  sendInputEvent?(event: { type: string; keyCode?: string }): void
  /** 第六十一轮：导航历史 */
  goBack?(): void
  goForward?(): void
  canGoBack?(): boolean
  canGoForward?(): boolean
  /** 第六十一轮：获取 webview 的 webContentsId（用于主进程 IPC 操作，如文件上传） */
  getWebContentsId?(): number
}

interface Entry {
  webview: WebviewLike
  console: BrowserConsoleEntry[]
}

const MAX_CONSOLE = 200
const registry = new Map<string, Entry>()

/** 最近活动节点（第五十五轮）：findEntry 兜底此前是"Map 插入序第一个有 URL 的节点"，
 *  注释一直声称"最近活动"但从未实现——多浏览器节点场景下不带 target 的动作会路由到
 *  最早创建的节点而非 AI 正在操作的那个（动作打到未就绪/已废弃的旧节点是瞬时
 *  GUEST VIEW MANAGER CALL 失败的嫌疑路径之一）。每次 findEntry 命中即刷新 */
let lastActiveNodeId: string | null = null

/** 动作引擎指纹（第五十五轮）：动作错误消息附带——连续多轮"笼统错误无诊断"事故中
 *  无法从用户日志判断前端是否已运行新版代码（Electron 变更需重启生效，是否重启
 *  无法远程确认）。指纹随版本更新，日志一眼可辨代码新旧 */
const ENGINE_TAG = 'R57'

/** 导航状态守卫（第五十八轮）：did-start-navigation → did-navigate 期间文档销毁重建，
 *  此时 executeJavaScript 注定被拒——Electron 内部 IPC handler 会在 reject 前打印
 *  "Error occurred in handler for 'GUEST VIEW MANAGER CALL'"（应用层 catch 也拦不住
 *  打印，这是 Electron 固有行为）。waitStable/probeAfter 在此窗口不发脚本，
 *  从源头消除该噪音日志。WeakSet 随 webview 销毁自动释放 */
const navigatingViews = new WeakSet<WebviewLike>()

/** 标记/清除 webview 的导航中状态（NodeFrame 的 did-start-navigation 置位，
 *  did-navigate / did-navigate-in-page / did-fail-load 清除） */
export function setBrowserNavigating(webview: object, flag: boolean): void {
  if (!webview) return
  if (flag) navigatingViews.add(webview as WebviewLike)
  else navigatingViews.delete(webview as WebviewLike)
}

export function registerBrowserView(nodeId: string, webview: WebviewLike, onConsole: (e: BrowserConsoleEntry) => void): void {
  unregisterBrowserView(nodeId)
  const entry: Entry = { webview, console: [] }
  registry.set(nodeId, entry)
  const listener = (ev: Event) => {
    const { level, message, line, sourceId } = ev as CustomEvent & {
      level?: number
      message?: string
      line?: number
      sourceId?: string
    }
    const item: BrowserConsoleEntry = {
      level: typeof level === 'number' ? level : 0,
      message: String(message ?? ''),
      line: typeof line === 'number' ? line : 0,
      sourceId: String(sourceId ?? ''),
      at: Date.now(),
    }
    entry.console.push(item)
    if (entry.console.length > MAX_CONSOLE) entry.console.splice(0, entry.console.length - MAX_CONSOLE)
    onConsole(item)
  }
  webview.addEventListener('console-message', listener)
}

export function unregisterBrowserView(nodeId: string): void {
  registry.delete(nodeId)
  // 注：不在此清 lastActiveNodeId——registerBrowserView（webview 重挂载）会先调本函数，
  // 清掉会让活动节点重挂载后丢失指针；findEntry 里 registry.get 的 undefined 守卫
  // 已天然处理"节点已删除"场景
}

export interface BrowserSnapshot {
  nodeId: string
  url: string
  text: string
  console: BrowserConsoleEntry[]
}

/** 列出已挂载的浏览器节点（url 匹配用） */
export function listBrowserViews(): Array<{ nodeId: string; url: string }> {
  const out: Array<{ nodeId: string; url: string }> = []
  registry.forEach((entry, nodeId) => {
    let url = ''
    try {
      url = entry.webview.getURL()
    } catch {
      url = ''
    }
    out.push({ nodeId, url })
  })
  return out
}

function safeURL(entry: Entry): string {
  try {
    return entry.webview.getURL()
  } catch {
    return ''
  }
}

/**
 * 读取浏览器内容快照：页面文本（innerText，截断）+ 控制台缓冲
 * target：url 关键词（hostname/路径模糊匹配）；缺省取最近活动的节点
 */
export async function readBrowserSnapshot(target?: string, maxText = 6000): Promise<BrowserSnapshot | null> {
  // 第五十五轮：复用 findEntry（关键词匹配 + lastActive 兜底）——此前的独立解析
  // 逻辑与 findEntry 重复且不刷新活动指针，同一 targetless 调用序列中读取与动作
  // 可能解析到不同节点
  const hit = findEntry(target)
  if (!hit) return null
  const entry = hit.entry
  const nodeId = hit.nodeId

  let text = ''
  try {
    const inner = await entry.webview.executeJavaScript('document.body ? document.body.innerText : ""')
    text = String(inner ?? '')
  } catch (e) {
    text = `（页面文本读取失败：${e instanceof Error ? e.message : String(e)}）`
  }
  if (text.length > maxText) text = `${text.slice(0, maxText)}\n…（已截断，共 ${text.length} 字）`

  return { nodeId, url: safeURL(entry), text, console: [...entry.console] }
}

// ============================================================
// P1 感知+动作闭环（PRD §14.5）：结构化 snapshot + 动作动词
// 设计原则：动词通用、场景不进代码——工具层只有 看/走/点/写/滚/等
// ============================================================

export interface BrowserElementInfo {
  index: number
  tag: string
  role?: string
  type?: string
  text: string
  placeholder?: string
  value?: string
  ariaLabel?: string
  name?: string
  id?: string
  inViewport: boolean
  rect: { x: number; y: number; w: number; h: number }
  /** 第六十一轮：元素所在的 iframe 路径（点分隔索引链，空=主文档）。
   *  跨域 iframe 的占位元素 index=-1，iframePath 指向该 iframe */
  iframePath?: string
}

export interface BrowserPageSnapshot {
  nodeId: string
  url: string
  title: string
  elements: BrowserElementInfo[]
  /** 全页可交互元素总数（视口模式下 elements 是其子集；编号按全页顺序分配保持稳定） */
  total?: number
  /** 第六十轮：视口中心被 role=dialog/aria-modal 容器遮挡时的弹窗摘要（null=无弹窗） */
  modal?: string | null
}

export interface BrowserActionResult {
  nodeId: string
  ok: boolean
  url: string
  detail: string
  /** 动作即返回验证（§14.8）：动作后页面变化摘要（URL/标题/目标元素新状态/视口关键元素），空串=无变化 */
  afterSummary?: string
}

/** 按 url 关键词定位浏览器节点（缺省取最近活动的已加载节点）。
 *  第五十五轮：forEach 闭包改 for..of——闭包内赋值的变量在外层做属性访问时
 *  TS 窄化失效（报 never），循环写法让控制流分析正常工作 */
function findEntry(target?: string): { entry: Entry; nodeId: string } | null {
  if (target) {
    const kw = target.toLowerCase()
    for (const [id, e] of registry) {
      const url = safeURL(e)
      if (url && url.toLowerCase().includes(kw)) {
        lastActiveNodeId = id
        return { entry: e, nodeId: id }
      }
    }
  }
  // 第五十五轮：兜底优先最近活动节点（此前是 Map 插入序第一个有 URL 的节点——
  // 多节点场景下 AI 的 targetless 动作会打到最早创建的节点而非正在操作的那个）
  if (lastActiveNodeId) {
    const e = registry.get(lastActiveNodeId)
    if (e && safeURL(e)) return { entry: e, nodeId: lastActiveNodeId }
  }
  for (const [id, e] of registry) {
    if (safeURL(e)) {
      lastActiveNodeId = id
      return { entry: e, nodeId: id }
    }
  }
  return null
}

/** 预解析 target → nodeId（第四十七轮人机锁）：动作执行前锁定节点输入需要先拿到
 *  nodeId——browserClick/Type 内部的 findEntry 不对外暴露，此导出让 tools.ts
 *  在调动作前就能锁定（覆盖脚本执行窗口），返回 null = 无匹配节点 */
export function browserTargetNodeId(target?: string): string | null {
  return findEntry(target)?.nodeId ?? null
}

/**
 * P6① 预览胶水·热重载联动：reload 所有打开着本地 dev server 地址的浏览器节点。
 *
 * edit_file/write_file 落盘后调用（外部做 ~600ms 防抖，吸收同一批多次写入）。
 * 仅 reload localhost/127.0.0.1 页面——外网页面不受影响；dev server 自身的 HMR
 * 失效时这里是兜底整页刷新。注册表无节点时静默 no-op。
 */
export function reloadLocalPreviewViews(): void {
  for (const { webview } of registry.values()) {
    try {
      const url = webview.getURL()
      if (/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(url)) {
        const wv = webview as WebviewLike & { reload?(): void }
        wv.reload?.()
      }
    } catch {
      // 单个节点 reload 失败不影响其余
    }
  }
}

/** 可交互元素选择器（snapshot 编号 / 稳定性采样共用——两个脚本的"元素"口径必须一致，
 *  否则稳定性判据与快照规模对不上） */
const INTERACTIVE_SEL = 'a[href],button,input,textarea,select,[contenteditable="true"],[contenteditable=""],[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="menuitem"],[role="option"],[role="textbox"],[role="combobox"],[role="searchbox"],[role="switch"],[onclick]'

/** snapshot 注入脚本：提取可交互元素 + 编号（挂 __zyidx attribute 实现编号↔元素握手）。
 *  参数 all：true=返回全页（≤250）；缺省=只返回视口内（≤60，治"选择过载"——重交互页
 *  250 元素平铺会让模型迷失，实测退化行为是空参数调用 browser_click 触发死循环）。
 *  关键设计：__zyidx 编号始终按全页 DOM 顺序分配（与展示模式无关）——scroll 不改
 *  DOM 顺序，滚动后重新 snapshot 同一元素编号不变，AI 之前记住的编号依然有效。
 *  第五十八轮：页面内捕获——异常返回空结构（与外层 catch 行为一致），不让 throw
 *  逃逸成 GUEST VIEW MANAGER CALL 噪音日志
 *  第六十一轮：iframe 穿透——递归遍历同源 iframe，内部元素分配全局编号并标记
 *  iframePath（点分隔的 iframe 索引链，如 "0"=第一个iframe内，"0.1"=嵌套）。
 *  跨域 iframe 受 Same-Origin Policy 限制无法访问 contentDocument，在清单标注
 *  "跨域iframe 不可访问"并给出 URL 供 AI 决策（通常需要导航到 iframe src 单独打开） */
const SNAPSHOT_SCRIPT = `(all) => {
  try {
  const SEL = ${JSON.stringify(INTERACTIVE_SEL)}
  // 递归清理所有文档（含 iframe）的旧编号
  function clearIdx(doc) {
    try { doc.querySelectorAll('[__zyidx]').forEach((el) => el.removeAttribute('__zyidx')) } catch (e) {}
    try {
      doc.querySelectorAll('iframe').forEach((f) => { try { clearIdx(f.contentDocument) } catch (e) {} })
    } catch (e) {}
  }
  clearIdx(document)
  const vw = window.innerWidth, vh = window.innerHeight
  const out = []
  let i = 0
  // 递归收集：doc=当前文档，iframePath=从主文档到当前文档的 iframe 索引链
  function collect(doc, iframePath) {
    if (i >= 250) return
    for (const el of doc.querySelectorAll(SEL)) {
      if (i >= 250) break
      const tag = el.tagName.toLowerCase()
      if (tag === 'input' && (el.type === 'hidden' || el.type === 'file')) continue
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue
      const r = el.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      const inVp = r.top < vh && r.bottom > 0 && r.left < vw && r.right > 0
      el.setAttribute('__zyidx', String(i))
      el.setAttribute('__zysig', tag + '|' + (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40))
      if ((all || inVp) && (all || out.length < 60)) {
        const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
        out.push({
          index: i, tag,
          role: el.getAttribute('role') || undefined,
          type: tag === 'input' ? (el.getAttribute('type') || 'text') : undefined,
          text: txt,
          placeholder: el.getAttribute('placeholder') || undefined,
          value: (typeof el.value === 'string' && el.value) ? el.value.slice(0, 40) : undefined,
          ariaLabel: el.getAttribute('aria-label') || undefined,
          name: el.getAttribute('name') || undefined,
          id: el.id || undefined,
          inViewport: inVp,
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          iframePath: iframePath || undefined,
        })
      }
      i++
    }
    // 递归遍历 iframe
    try {
      const iframes = doc.querySelectorAll('iframe')
      iframes.forEach((f, idx) => {
        if (i >= 250) return
        const childPath = iframePath ? iframePath + '.' + idx : String(idx)
        try {
          const cd = f.contentDocument
          if (cd) collect(cd, childPath)
          else out.push({ index: -1, tag: 'iframe', text: '[跨域iframe 内部不可访问]', value: f.src || '', iframePath: childPath, inViewport: true, rect: { x: 0, y: 0, w: 0, h: 0 } })
        } catch (e) {
          out.push({ index: -1, tag: 'iframe', text: '[跨域iframe 内部不可访问]', value: f.src || '', iframePath: childPath, inViewport: true, rect: { x: 0, y: 0, w: 0, h: 0 } })
        }
      })
    } catch (e) {}
  }
  collect(document, '')
  // 第六十轮：顶层弹窗检测——elementFromPoint(视口中心) 向上找 role=dialog /
  // aria-modal 容器。只认"中心被遮挡"（真实影响操作才报警；页面里隐藏的 dialog
  // 容器很常见，面积/class 启发式会误报）。AI 曾点出弹窗后不识别不关闭——弹窗
  // 元素与背景元素混排时模型缺乏"被挡住"的显式意识
  let modal = null
  try {
    const top = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2))
    const dlg = top && top.closest ? top.closest('[role="dialog"], [aria-modal="true"]') : null
    if (dlg) {
      const mt = (dlg.getAttribute('aria-label') || dlg.innerText || dlg.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
      modal = mt || '未命名弹窗'
    }
  } catch (e) {}
  return { url: location.href, title: document.title, total: i, elements: out, modal }
  } catch (e) {
    return { title: '', total: 0, elements: [], modal: null }
  }
}`

/** 页面稳定性采样脚本（轻量：只数元素不挂编号不写 DOM）——条件等待的判据。
 *  第五十八轮：页面内捕获——执行环境异常时返回 loading 态（等待方视为不稳定帧），
 *  不让 throw 逃逸成 GUEST VIEW MANAGER CALL 噪音日志 */
const STABILITY_SCRIPT = `(() => { try { return { ready: document.readyState, n: document.querySelectorAll(${JSON.stringify(INTERACTIVE_SEL)}).length } } catch (e) { return { ready: 'loading', n: -1 } } })()`

/**
 * 条件等待（第四十轮）：替代固定 sleep——页面"稳定"即返回（可交互元素数连续
 * stableFrames 帧不变 + readyState 脱离 loading），快页面通常 300-500ms 提前返回，
 * 慢页面用满 maxMs 上限；不再采到中间态（固定 sleep 的两头病：网络快时白等、
 * 网络慢时探到半渲染页面）。minMs 保底（跳转型动作需给重定向留时间窗口）。
 * 探针执行失败（导航中文档销毁）视为不稳定帧继续等——重定向是预期而非错误。
 * @returns 实际等待毫秒数
 */
async function waitStable(webview: WebviewLike, minMs: number, maxMs: number, stableFrames = 2): Promise<number> {
  const started = Date.now()
  let lastN = -2
  let stable = 0
  for (;;) {
    await new Promise((r) => setTimeout(r, 150))
    if (Date.now() - started >= maxMs) break
    // 第五十八轮导航门：did-start-navigation → did-navigate 窗口内文档销毁重建，
    // 采样脚本注定被拒（且每次拒绝都会打一条 GUEST VIEW MANAGER CALL 噪音日志），
    // 此窗口不发脚本直接视为不稳定帧；maxMs 上限仍在，不会死等
    if (navigatingViews.has(webview)) {
      stable = 0
      lastN = -2
      continue
    }
    let cur: { ready?: string; n?: number } | null = null
    try {
      cur = (await webview.executeJavaScript(STABILITY_SCRIPT, true)) as { ready?: string; n?: number } | null
    } catch {
      stable = 0 // 导航中文档销毁——不稳定帧
      continue
    }
    const n = cur && typeof cur.n === 'number' ? cur.n : -1
    if (n === lastN && cur?.ready !== 'loading') stable++
    else stable = 0
    lastN = n
    if (Date.now() - started >= minMs && stable >= stableFrames) break
  }
  return Date.now() - started
}

/** 结构化元素提取（AI 的"眼睛"）：返回带编号的可交互元素清单（all 缺省=视口内 ≤60，true=全页 ≤250） */
export async function captureBrowserSnapshot(target?: string, opts?: { all?: boolean }): Promise<BrowserPageSnapshot | null> {
  const hit = findEntry(target)
  if (!hit) return null
  try {
    // 脚本是函数体（参数化 all），须以表达式形式调用：(${fn})(true/false)
    const res = await hit.entry.webview.executeJavaScript(`(${SNAPSHOT_SCRIPT})(${opts?.all ? 'true' : 'false'})`, true)
    const parsed = res as { url?: string; title?: string; total?: number; elements?: BrowserElementInfo[]; modal?: string | null }
    return {
      nodeId: hit.nodeId,
      url: parsed?.url ?? safeURL(hit.entry),
      title: String(parsed?.title ?? ''),
      elements: Array.isArray(parsed?.elements) ? parsed.elements : [],
      total: typeof parsed?.total === 'number' ? parsed.total : undefined,
      modal: typeof parsed?.modal === 'string' && parsed.modal ? parsed.modal : null,
    }
  } catch {
    return {
      nodeId: hit.nodeId,
      url: safeURL(hit.entry),
      title: '',
      elements: [],
      modal: null,
    }
  }
}

/** 动作前可视化：目标元素紫色高亮 overlay（1.5s 自动消失，不影响站点样式） */
function highlightSnippet(): string {
  return `{
    const r = el.getBoundingClientRect()
    const ov = document.createElement('div')
    ov.style.cssText = 'position:fixed;left:' + (r.left - 1) + 'px;top:' + (r.top - 1) + 'px;width:' + (r.width + 2) + 'px;height:' + (r.height + 2) + 'px;outline:2px solid #8b5cf6;background:rgba(139,92,246,.10);z-index:2147483647;pointer-events:none;border-radius:2px'
    document.documentElement.appendChild(ov)
    setTimeout(() => ov.remove(), 1500)
  }`
}

/** 构造"按编号寻址 + 签名校验 + 高亮"的动作脚本公共头。
 *  checkSig=false 时跳过签名校验（复验脚本专用——写入后元素内容必然变化，
 *  校验会误报漂移） */
function actionScript(index: number, body: string, checkSig = true, iframePath?: string): string {
  // 第六十一轮：iframe 穿透——根据 iframePath（点分隔的 iframe 索引链）解析到目标元素
  // 所在的 document。空 path = 主文档；"0" = 第一个 iframe；"0.1" = 第一个 iframe 内
  // 的第二个 iframe。跨域 iframe 在 snapshot 阶段已标注不可访问，不会有有效编号传入。
  const docResolver = iframePath
    ? `const __p = ${JSON.stringify(iframePath)}.split('.').map(Number)
  let __doc = document
  for (const __idx of __p) {
    const __fs = __doc.querySelectorAll('iframe')
    if (__idx >= __fs.length) return { ok: false, detail: 'iframe 路径无效: ${iframePath}' }
    __doc = __fs[__idx].contentDocument
    if (!__doc) return { ok: false, detail: '跨域 iframe 无法访问内部: ${iframePath}' }
  }`
    : 'const __doc = document'
  return `(() => {
  ${docResolver}
  const el = __doc.querySelector('[__zyidx="${index}"]')
  if (!el) return { ok: false, detail: '编号 ${index} 未找到——页面可能已变化，请先 browser_snapshot 重新观察后再操作' }
  ${checkSig ? `const sigNow = el.tagName.toLowerCase() + '|' + (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40)
  const sigOld = el.getAttribute('__zysig')
  // 第五十四轮：编号漂移校验——React/Vue DOM 复用会让 __zyidx 随节点漂移到重渲染
  // 后的别的内容上（点击不准/点到其他地方的根因）。内容不符即拦截。
  // 第五十七轮豁免：标记时为空、现在有内容 = AI 自己上次写入的结果（type 失败后
  // 重试同编号的合法场景），tag 未变即不算漂移——否则编辑器写入后重试会被误拦
  if (sigOld && sigNow !== sigOld) {
    const oldTxt = sigOld.slice(sigOld.indexOf('|') + 1).trim()
    const nowTxt = sigNow.slice(sigNow.indexOf('|') + 1).trim()
    const sameTag = sigOld.split('|')[0] === sigNow.split('|')[0]
    if (!(oldTxt === '' && nowTxt !== '' && sameTag)) {
      return { ok: false, detail: '编号 ${index} 已漂移（页面已更新）：标记时是 "' + sigOld + '"，当前是 "' + sigNow + '"——该编号不再指向你看到的元素。请 browser_snapshot 重新观察后再操作' }
    }
  }` : ''}
  try {
    ${highlightSnippet()}
    ${body}
  } catch (e) {
    // 第五十三轮：诊断捕获——Electron 的 GUEST VIEW MANAGER CALL 包装会吞掉页面内
    // 真实异常消息（只报 "Script failed to execute"），无法定位 throw 行。
    // 页面内捕获后原样透传 message，AI 与日志都能看到真实原因
    return { ok: false, detail: '页面内脚本异常[${ENGINE_TAG}]: ' + ((e && e.message) ? e.message : String(e)) + '（动作编号 ${index}）——请把此信息连同动作类型反馈给开发者', base: { url: location.href, title: document.title } }
  }
})()`
}

/** 动作后状态探针脚本：URL/标题/目标元素新状态（含交互态与遮挡诊断）/视口内前 8 个可交互元素（新文档上下文执行，与动作脚本隔离）。
 *  第五十八轮：页面内捕获——执行环境异常返回 err 标记（消费方按跳转处理），不让 throw 逃逸成噪音日志 */
function probeScript(index: number, iframePath?: string): string {
  // 第六十一轮：iframe 穿透——同 actionScript 的 docResolver
  const docResolver = iframePath
    ? `const __p = ${JSON.stringify(iframePath)}.split('.').map(Number)
  let __doc = document
  for (const __idx of __p) {
    const __fs = __doc.querySelectorAll('iframe')
    if (__idx >= __fs.length) break
    __doc = __fs[__idx].contentDocument
    if (!__doc) break
  }`
    : 'const __doc = document'
  return `(() => {
  try {
  const r = { url: location.href, title: document.title, ready: document.readyState }
  ${docResolver}
  const el = __doc.querySelector('[__zyidx="${index}"]')
  if (el) {
    r.el = {
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 30),
      value: (typeof el.value === 'string' && el.value) ? el.value.slice(0, 40) : undefined,
      disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
      expanded: el.getAttribute('aria-expanded') || undefined,
      checked: (typeof el.checked === 'boolean') ? el.checked : undefined,
      occluded: (function () {
        try {
          const rc = el.getBoundingClientRect()
          if (rc.width === 0 || rc.height === 0) return '元素不可见（尺寸为 0，可能已隐藏）'
          const top = document.elementFromPoint(rc.left + rc.width / 2, rc.top + rc.height / 2)
          if (!top || top === el || el.contains(top)) return undefined
          return '被 <' + top.tagName.toLowerCase() + '> "' + (top.innerText || top.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 20) + '" 遮挡'
        } catch (e) { return undefined }
      })(),
    }
  }
  const SEL = 'a[href],button,input,textarea,select,[contenteditable="true"],[contenteditable=""],[role="button"],[role="link"],[role="tab"],[role="option"]'
  const vw = window.innerWidth, vh = window.innerHeight
  const vp = []
  for (const e of document.querySelectorAll(SEL)) {
    if (vp.length >= 8) break
    const rc = e.getBoundingClientRect()
    if (rc.width === 0 && rc.height === 0) continue
    if (rc.top >= vh || rc.bottom <= 0) continue
    if (e.disabled) continue
    const label = (e.innerText || e.getAttribute('placeholder') || e.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 24)
    const ty = e.tagName.toLowerCase() === 'input' ? ':' + (e.getAttribute('type') || 'text') : ''
    vp.push('<' + e.tagName.toLowerCase() + ty + '> ' + label)
  }
  r.viewport = vp
  // 第六十轮：弹窗检测（同 SNAPSHOT_SCRIPT）——动作后弹出弹窗时探针摘要显式告知
  try {
    const top = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2))
    const dlg = top && top.closest ? top.closest('[role="dialog"], [aria-modal="true"]') : null
    if (dlg) {
      const mt = (dlg.getAttribute('aria-label') || dlg.innerText || dlg.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
      r.modal = mt || '未命名弹窗'
    }
  } catch (e) {}
  return r
  } catch (e) {
    return { err: true, title: '', ready: 'loading' }
  }
})()`
}

/** 动作前基线：URL/标题 + 目标元素关键交互态（第五十二轮 click 验证闭环——
 * 点击前记录，探针后对比，"点击是否生效"从间接推断（页面无变化）升级为
 * 直接证据（元素前后状态变化 / 遮挡 / 禁用诊断） */
export interface ActionBaseline {
  url?: string
  title?: string
  elText?: string
  elDisabled?: boolean
  elExpanded?: string
  elChecked?: boolean
}

interface ProbeResult {
  url?: string
  title?: string
  ready?: string
  err?: boolean
  /** 第六十轮：动作后弹窗摘要（视口中心被 dialog 遮挡时） */
  modal?: string
  el?: { tag?: string; text?: string; value?: string; disabled?: boolean; expanded?: string; checked?: boolean; occluded?: string }
  viewport?: string[]
}

/** URL 显示截断：只保留 origin+path+search 的前 90 字符 */
function shortUrl(u: string): string {
  return u.length > 90 ? `${u.slice(0, 90)}…` : u
}

/**
 * 动作即返回验证（§14.8）：动作派发后条件等待页面稳定（waitStable，第四十轮替代
 * 固定 sleep），再以独立探针采集页面新状态，与动作前基线对比拼变化摘要。
 * 两段式设计——探针在新文档上下文执行，不受页面跳转中断影响（动作脚本内联等待
 * 会被导航杀死）。
 */
async function probeAfter(
  webview: WebviewLike,
  index: number,
  base: ActionBaseline | undefined,
  minMs: number,
  maxMs: number,
  iframePath?: string,
): Promise<string> {
  await waitStable(webview, minMs, maxMs)
  // 第五十八轮导航门：等待结束后仍在导航中（页面销毁重建窗口），探针注定被拒，
  // 直接返回跳转指引，不发注定失败的脚本（消 GUEST VIEW MANAGER CALL 噪音日志）
  if (navigatingViews.has(webview)) return '动作后页面正在导航（探针延后）——用 browser_wait 等待就绪后再观察。'
  let after: ProbeResult | null = null
  try {
    after = (await webview.executeJavaScript(probeScript(index, iframePath), true)) as ProbeResult | null
  } catch {
    return '动作后页面正在跳转（探针被导航中断）——用 browser_wait 等待就绪后再观察。'
  }
  if (!after || typeof after !== 'object') return ''
  // 第五十八轮：页面内捕获的执行环境异常（err 标记）按跳转处理——语义与上方 catch 相同
  if (after.err) return '动作后页面正在跳转/重建（探针未就绪）——用 browser_wait 等待就绪后再观察。'
  const lines: string[] = []
  // 第六十轮：动作后弹窗置顶——点击弹出弹窗（广告/登录/确认框）时显式告知，
  // 模型才有"先关弹窗"的意识（弹窗元素混排在视口清单里曾不被识别）
  if (after.modal) lines.push(`⚠ 动作后弹出弹窗/对话框: "${after.modal}"——可能挡住底层元素使其点击无效。若弹窗不是任务目标：browser_snapshot 后找弹窗的关闭/取消按钮（×/关闭/取消/我知道了）点击，再继续原任务。`)
  if (base) {
    if (after.url && after.url !== base.url) lines.push(`URL 已跳转: ${shortUrl(base.url || '(空)')} → ${shortUrl(after.url)}`)
    const bt = (base.title ?? '').slice(0, 30)
    const at = (after.title ?? '').slice(0, 30)
    if (at && at !== bt) lines.push(`标题: "${bt}" → "${at}"`)
  }
  if (after.el) {
    // 第五十二轮：元素前后状态对比——点击是否生效的直接证据
    const changes: string[] = []
    if (base?.elText !== undefined && after.el.text !== base.elText) changes.push(`文本 "${base.elText}" → "${after.el.text}"`)
    if (base?.elDisabled !== undefined && after.el.disabled !== base.elDisabled) changes.push(base.elDisabled ? '禁用 → 可用' : '可用 → 禁用')
    if (base?.elExpanded !== undefined && after.el.expanded !== base.elExpanded) changes.push(`展开状态 ${base.elExpanded} → ${after.el.expanded}`)
    if (base?.elChecked !== undefined && after.el.checked !== base.elChecked) changes.push(after.el.checked ? '已勾选' : '已取消勾选')
    const v = after.el.value !== undefined ? `，当前值: "${after.el.value}"` : ''
    if (changes.length > 0) {
      lines.push(`✓ 目标元素 [${index}] 状态已变化——动作生效: ${changes.join('；')}`)
    } else {
      lines.push(`目标元素 [${index}] 仍存在: <${after.el.tag}> "${after.el.text}"${v}`)
    }
    if (after.el.occluded) lines.push(`⚠ 诊断: 元素中心点${after.el.occluded}——事件可能未到达目标元素`)
    if (after.el.disabled) lines.push('⚠ 诊断: 元素当前处于禁用状态——点击不会生效')
  } else if (base?.elText !== undefined) {
    // 元素消失本身是变化信号（弹层关闭/交互后被移除），此前被"页面无变化"误报掩盖
    lines.push(`目标元素 [${index}] 已消失（重渲染或交互后被移除）——若非预期，browser_snapshot 复查`)
  }
  if (Array.isArray(after.viewport) && after.viewport.length > 0) {
    lines.push(`视口关键元素: ${after.viewport.slice(0, 8).join('  |  ')}`)
  }
  if (lines.length === 0) {
    return '页面与目标元素状态均无变化——动作很可能未生效。可 browser_wait 后 browser_snapshot 复查（元素 disabled/遮挡/需前置交互），或按错误应对决策表换路径'
  }
  return lines.join('\n')
}

/** click：完整鼠标事件序列（React/Vue 合成事件兼容）+ 动作即返回验证（第五十二轮：点击前基线 → 探针前后对比） */
export async function browserClick(target: string | undefined, index: number, iframePath?: string): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const script = actionScript(index, `
  const base = { url: location.href, title: document.title,
    // 点击前元素基线（第五十二轮）：文本/禁用/展开/勾选四态，探针后对比判断点击是否生效
    elText: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 30),
    elDisabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
    elExpanded: el.getAttribute('aria-expanded') || undefined,
    elChecked: (typeof el.checked === 'boolean') ? el.checked : undefined }
  el.scrollIntoView({ block: 'center' })
  const r = el.getBoundingClientRect()
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2
  const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0 }
  for (const t of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    el.dispatchEvent(t.startsWith('pointer') ? new PointerEvent(t, opts) : new MouseEvent(t, opts))
  }
  return { ok: true, detail: '已点击 <' + el.tagName.toLowerCase() + '>: ' + base.elText, base }`, true, iframePath)
  try {
    const res = (await hit.entry.webview.executeJavaScript(script, true)) as { ok?: boolean; detail?: string; base?: ActionBaseline } | undefined
    // 条件等待：快页面 ~300ms 稳定即探，跳转中页面用满 2s（min 300ms 给渲染留拍）
    const afterSummary = res?.ok === true ? await probeAfter(hit.entry.webview, index, res?.base, 300, 2000, iframePath) : ''
    return {
      nodeId: hit.nodeId,
      ok: res?.ok === true,
      url: safeURL(hit.entry),
      detail: String(res?.detail ?? '点击已派发'),
      afterSummary,
    }
  } catch (e) {
    // 第五十七轮诊断钩子（同 type）：主脚本被拒时留脚本头部铁证
    console.error('[browser-engine] click 主脚本被拒，脚本头部:', script.slice(0, 220))
    // 第五十五轮：笼统 IPC 错误（GUEST VIEW MANAGER CALL）此前不带任何指引——AI 拿不到
    // 可行动信息就臆造理论（实测臆造"知乎反自动化保护"并放弃输入改求用户手动粘贴）。
    // 附引擎指纹（辨代码新旧）+ 明示"非网站拦截"（脚本级 throw 已被页面内 try/catch
    // 拦截并带真实原因返回，能走到这里的拒绝只剩 webview 瞬时不可用/节点路由异常）
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `点击执行失败[${ENGINE_TAG}]：${e instanceof Error ? e.message : String(e)}——多为 webview 瞬时不可用或脚本异常（详见渲染器控制台 [browser-engine] 日志），并非网站反自动化拦截（真实拦截会返回明确消息）。处理：browser_wait 1~2 秒后原样重试一次；仍失败则 browser_snapshot 观察页面实际状态再决策` }
  }
}

/** type：input/textarea 走原型 setter（React 受控组件必须）；contenteditable 走
 *  粘贴主路径（第六十轮：写剪贴板 + webview.paste() 编辑命令——与人类手动粘贴
 *  同一管线，换行转段落/字数统计/编辑器 State 全部原生正确），编排失败才降级
 *  insertText 合成输入。append=true 时光标定位到内容末尾（追加语义——分段输入
 *  不覆盖已有内容），缺省全选（粘贴=整体替换，覆盖旧草稿语义） */
export async function browserType(
  target: string | undefined,
  index: number,
  text: string,
  submit: boolean,
  append = false,
  iframePath?: string,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const textLit = JSON.stringify(text)
  const textNorm = text.replace(/\s+/g, '').length
  // 复验脚本（第四十九轮）：只读，按 index 重解析元素（写入后页面可能重渲染，
  // 复验须在新文档上下文执行，与写入脚本隔离）。
  // 第五十轮：双口径长度——input/textarea 是纯文本（\n 在 value 里保真，用 rawLen 严格比较）；
  // contenteditable 的 \n/空格在 DOM 中不保真（execCommand 丢 \n、连续空格折叠），
  // 用 normLen（空白归一化）比较。另返回当前开头 40 字，给 AI 直接核对证据
  const verifyScript = actionScript(index, `
  const tag = el.tagName.toLowerCase()
  const ce = !(tag === 'input' || tag === 'textarea')
  const raw = ce ? (el.innerText || el.textContent || '') : (el.value || '')
  return { ok: true, tag, rawLen: raw.length, normLen: raw.replace(/\\s+/g, '').length, head: raw.replace(/\\s+/g, ' ').trim().slice(0, 40) }`, false, iframePath)
  const script = actionScript(index, `
  const base = { url: location.href, title: document.title }
  el.focus()
  const tag = el.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea') {
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set
    if (setter) setter.call(el, ${textLit}); else el.value = ${textLit}
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    // 第四十九轮：即时回读——此前此路径零验证（"已输入 N 字"纯计数），与
    // contenteditable 路径的回读验证不对称。第五十轮：失败消息附当前值开头
    // （旧措辞"编辑器文本仅 N 字"会被 AI 误读为"已插入 N 字"带病发布）
    const got = (el.value || '').length
    if (got !== ${textLit}.length) return { ok: false, detail: '内容未完整写入——写入后回读 ' + got + ' 字（期望 ' + ${textLit}.length + '）。当前值开头: "' + (el.value || '').slice(0, 40) + '"。输入被编辑器拒绝或截断，绝不能提交，需重输', base }
  } else {
    // contenteditable 富文本编辑器（知乎/掘金/公众号等回答框）：第六十轮粘贴主路径——
    // 本脚本只做焦点与光标定位，实际写入由宿主编排（写系统剪贴板 + webview.paste()
    // 编辑命令）。理由：手动粘贴是人类输入长文的自然方式且编辑器原生支持（换行转
    // 段落、字数统计、State 同步全部正确）；此前 insertText 合成输入换行被静默丢弃
    // 且可能被编辑器拒绝，AI 分段输入时又因全选替换语义互相覆盖。
    // 定位策略：缺省全选编辑器内容（粘贴=整体替换——覆盖旧草稿语义）；append=true
    // 时选区折叠到内容末尾（粘贴=追加——分段输入不覆盖已有内容）。
    // 教训（第五十七轮根因）：模板字面量内的注释禁写字面反斜杠转义——注释里的
    // 换行转义曾让整个脚本 SyntaxError（GUEST VIEW MANAGER CALL 笼统错误真凶）
    el.focus()
    const sel = window.getSelection()
    if (sel) {
      sel.removeAllRanges()
      const range = document.createRange()
      range.selectNodeContents(el)
      ${append ? 'range.collapse(false)' : ''}
      sel.addRange(range)
    }
    const beforeTxt = el.innerText || el.textContent || ''
    return { ok: true, staged: 'paste', beforeNorm: beforeTxt.replace(/\\s+/g, '').length, base }
  }
  if (${submit ? 'true' : 'false'}) {
    const ke = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }
    el.dispatchEvent(new KeyboardEvent('keydown', ke))
    el.dispatchEvent(new KeyboardEvent('keyup', ke))
    const form = el.closest('form')
    if (form) { try { form.requestSubmit() } catch (e) {} }
  }
  return { ok: true, detail: '已输入 ' + ${textLit}.length + ' 字' + (${submit ? 'true' : 'false'} ? '，并提交' : ''), base }`, true, iframePath)
  // 第六十轮：insertText 降级脚本——粘贴编排失败（IPC/paste 不可用）时的合成输入
  // 路径。append=true：选区折叠到末尾后单段 insertText（追加，分段续输场景每段
  // 无换行）；缺省：R57 自适应逻辑（整体 insertText 优先，被拒且含换行才清空重选
  // 逐段 fallback——内容绝对优先于结构，绝不为结构保真冒内容风险）
  const fbScript = actionScript(index, `
  const base = { url: location.href, title: document.title }
  el.focus()
  const sel = window.getSelection()
  if (sel) {
    sel.removeAllRanges()
    const range = document.createRange()
    range.selectNodeContents(el)
    ${append ? 'range.collapse(false)' : ''}
    sel.addRange(range)
  }
  const raw = ${textLit}
  const beforeTxt = el.innerText || el.textContent || ''
  const beforeNorm = beforeTxt.replace(/\\s+/g, '').length
  let okIns = document.execCommand('insertText', false, raw)
  let segs = 1
  if (!okIns && !${append} && /[\\r\\n]/.test(raw)) {
    // 整体被拒且含换行（替换模式）：清空重选，逐段 fallback
    if (sel) {
      sel.removeAllRanges()
      const rg = document.createRange()
      rg.selectNodeContents(el)
      sel.addRange(rg)
    }
    okIns = true
    segs = 0
    const paras = raw.split(/\\r\\n|\\r|\\n/)
    for (let i = 0; i < paras.length; i++) {
      segs++
      if (paras[i]) okIns = document.execCommand('insertText', false, paras[i]) && okIns
      if (i < paras.length - 1) {
        if (!document.execCommand('insertParagraph')) document.execCommand('insertLineBreak')
      }
    }
  }
  if (!okIns) return { ok: false, detail: 'insertText 被该编辑器拦截（execCommand 返回 false）——此编辑器可能只接受真实键盘输入，无法合成输入', beforeNorm, base }
  // 空白归一化验证（换行与空格在富文本 DOM 不保真）；append 模式按增量判定
  const norm = (s) => (s || '').replace(/\\s+/g, '').length
  const curTxt = el.innerText || el.textContent || ''
  const got = norm(curTxt)
  const want = ${append} ? beforeNorm + norm(raw) : norm(raw)
  const head = curTxt.replace(/\\s+/g, ' ').trim().slice(0, 40)
  if (got < want) return { ok: false, detail: '内容未完整写入编辑器——空白归一后' + (${append} ? '总量 ' + got + ' 字符（期望 ' + want + '，含此前内容）' : '实际 ' + got + ' 字符（期望 ' + want + '）') + '。编辑器当前开头: "' + head + '"。注意：编辑器现在并不包含你的完整输入，绝不能发布，需先重输或核实', beforeNorm, base }
  return { ok: true, detail: '已输入 ' + raw.length + ' 字（' + (${append} ? '在末尾追加；' : '') + (segs > 1 ? segs + ' 段' : '单段——换行未保留') + '，合成输入降级路径——换行未保留如需分段可在编辑器内调整；当前开头: "' + head + '"——与预期一致即写入正确。submit 不适用于富文本——发布/提交请用 browser_click 点击页面上的发布按钮）', beforeNorm, base }`, false, iframePath)
  try {
    const res = (await hit.entry.webview.executeJavaScript(script, true)) as { ok?: boolean; detail?: string; staged?: string; beforeNorm?: number; base?: ActionBaseline } | undefined
    let finalOk = res?.ok === true
    let detail = String(res?.detail ?? '输入已完成')
    // 第六十轮：粘贴主路径编排——写系统剪贴板（IPC 到主进程，renderer 的
    // contextIsolation 下不能直接用 clipboard 模块）→ webview 聚焦 → paste()
    // 编辑命令（与人类 Ctrl+V 同一管线）→ 等编辑器消化（React 状态更新异步）→
    // verifyScript 增量/总量验证。编排层失败（IPC/paste 异常）才降级 insertText
    // （fbScript）；粘贴已发出但验证未达标则报失败不再 fallback——追加模式下
    // fallback 会造成内容重复，重试路径由决策表接管
    let ceBase = -1
    if (res?.staged === 'paste') {
      if (typeof res.beforeNorm === 'number') ceBase = res.beforeNorm
      let pasted = false
      try {
        await window.desktopAPI?.clipboardWriteText(text)
        hit.entry.webview.focus()
        // paste 方法缺失（类型容缺但运行时存在）时显式 throw——静默跳过会把
        // "未粘贴"伪装成成功，落入 catch 才能走 insertText 降级
        if (typeof hit.entry.webview.paste !== 'function') throw new Error('webview.paste unavailable')
        hit.entry.webview.paste()
        await waitStable(hit.entry.webview, 300, 2000)
        pasted = true
      } catch { /* 编排失败（IPC/paste 不可用）→ 下方降级 insertText */ }
      if (pasted) {
        try {
          const prev = (await hit.entry.webview.executeJavaScript(verifyScript, true)) as { normLen?: number; head?: string } | undefined
          const got = typeof prev?.normLen === 'number' ? prev.normLen : -1
          const targetN = ceBase >= 0 && append ? ceBase + textNorm : textNorm
          const head = String(prev?.head ?? '')
          if (got >= targetN) {
            finalOk = true
            detail = `已粘贴 ${text.length} 字（${append ? `在已有内容末尾追加——此前内容保留，当前开头 "${head}" 是第一段的开头` : `真实粘贴事件流——换行与分段完整保留；当前开头: "${head}"——与你的文章开头一致即写入正确`}。剪贴板已被本次输入占用。submit 不适用于富文本——发布/提交请用 browser_click 点击页面上的发布按钮）`
          } else {
            finalOk = false
            detail = `粘贴后验证未达标（编辑器实际 ${got} 字符 < 目标 ${targetN}${append ? '（含此前内容）' : ''}，当前开头: "${head}"）——编辑器现在不含完整输入，绝不能发布。处理：browser_wait 1 秒后重试一次；仍失败则用 ask_user 请用户手动粘贴长文`
          }
        } catch {
          // 验证脚本被导航/渲染中断——保守按成功，下方 600ms 复验兜底
          finalOk = true
          detail = `已发出粘贴（${text.length} 字，即时验证暂不可用——延迟复验将确认）。剪贴板已被本次输入占用`
        }
      } else {
        const fb = (await hit.entry.webview.executeJavaScript(fbScript, true)) as { ok?: boolean; detail?: string; beforeNorm?: number } | undefined
        finalOk = fb?.ok === true
        if (fb?.detail) detail = String(fb.detail)
        if (typeof fb?.beforeNorm === 'number') ceBase = fb.beforeNorm
      }
    }
    // 第四十九轮：延迟复验——草稿恢复时序覆盖（知乎发布事故根因）。写入瞬间的验证
    // 通过 ≠ 内容留存：编辑器异步恢复草稿（草稿加载晚于输入完成）会在写入后数百 ms
    // 用旧草稿覆盖 DOM，瞬时回读抓不住（写入时真的有 506 字，发布时只剩旧草稿 50 字）。
    // 第五十轮：失败也复验——四象限处理：①成功→复验不足=被覆盖（失败+指引重输）；
    // ②失败→复验达标=即时误判或框架延迟生效（翻转成功，ProseMirror 类框架异步渲染
    // 时瞬时读旧值）；③失败→复验仍不足=报延迟时刻准确现状（编辑器真实内容+开头，
    // 杜绝 AI 把诊断数字误读为"已插入 N 字"带病发布）。submit 跳过复验（表单提交后
    // 跳转，元素状态无意义）
    if (!submit) {
      await new Promise((r) => setTimeout(r, 600))
      try {
        const rev = (await hit.entry.webview.executeJavaScript(verifyScript, true)) as { ok?: boolean; tag?: string; rawLen?: number; normLen?: number; head?: string } | undefined
        const isCE = rev?.tag !== 'input' && rev?.tag !== 'textarea'
        // 第六十轮：append 模式的复验口径是总量（此前内容基线 ceBase + 本次输入）
        const want = isCE ? (append && ceBase >= 0 ? ceBase + textNorm : textNorm) : text.length
        const got = isCE ? (typeof rev?.normLen === 'number' ? rev.normLen : undefined) : (typeof rev?.rawLen === 'number' ? rev.rawLen : undefined)
        const head = String(rev?.head ?? '')
        if (got !== undefined) {
          if (finalOk && got < want) {
            finalOk = false
            detail = `输入内容在 600ms 后被页面覆盖（当前实际 ${got} 字符 < 期望 ${want}，编辑器当前开头: "${head}"）——典型原因：编辑器异步恢复旧草稿（草稿加载晚于输入完成）或框架状态重置。处理：browser_wait 2 秒等页面就绪后重新 browser_type 输入（草稿恢复已结束，重输不会再被覆盖）；重输后仍被覆盖则用 ask_user 请用户手动粘贴长文`
          } else if (!finalOk && got >= want) {
            finalOk = true
            detail = `已输入 ${text.length} 字（600ms 延迟复验确认内容已写入，编辑器当前开头: "${head}"——与你的文章开头一致即写入正确；submit 不适用于富文本——发布/提交请用 browser_click 点击页面上的发布按钮）`
          } else if (!finalOk && got < want) {
            detail = `内容未写入编辑器（600ms 后实际 ${got} 字符 < 期望 ${want}，编辑器当前开头: "${head}"）——编辑器现在不含你的输入，绝不能发布。处理：browser_wait 2 秒后重新 browser_type 完整输入；多次失败则用 ask_user 请用户手动粘贴长文`
          }
        }
      } catch { /* 复验被导航中断——保守维持写入成功判定 */ }
    }
    // 条件等待：纯输入已在复验中等待 600ms，min 归零；submit 大概率触发跳转——min 800ms 给重定向
    // 留窗口（太早探会采到跳转前旧页面造成误判），上限 2.5s 等新页面渲染
    const afterSummary = finalOk ? await probeAfter(hit.entry.webview, index, res?.base, submit ? 800 : 0, submit ? 2500 : 1200, iframePath) : ''
    return {
      nodeId: hit.nodeId,
      ok: finalOk,
      url: safeURL(hit.entry),
      detail,
      afterSummary,
    }
  } catch (e) {
    // 第五十七轮诊断钩子：主脚本被拒时把脚本头部打进渲染器控制台——编译期
    // SyntaxError 走不到页面内 catch（第五十轮注释换行转义事故的教训），
    // 用户贴控制台日志即可直接看到坏脚本现场
    console.error('[browser-engine] type 主脚本被拒，脚本头部:', script.slice(0, 220))
    // 第五十五轮：指纹 + 指引（同 click——笼统错误曾致 AI 臆造"编辑器反自动化保护"放弃输入）
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `输入执行失败[${ENGINE_TAG}]：${e instanceof Error ? e.message : String(e)}——多为 webview 瞬时不可用或脚本异常（详见渲染器控制台 [browser-engine] 日志），并非网站反自动化拦截（真实拦截会返回明确消息）。处理：browser_wait 1~2 秒后原样重试一次；仍失败则 browser_snapshot 观察页面实际状态再决策` }
  }
}

/** scroll：窗口滚动（viewport 视角） */
export async function browserScroll(
  target: string | undefined,
  direction: 'up' | 'down' | 'left' | 'right',
  amount: number,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0
  const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0
  const script = `(() => {
    window.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'smooth' })
    return { ok: true, detail: '已滚动 ${direction} ${amount}px' }
  })()`
  try {
    await hit.entry.webview.executeJavaScript(script, true)
    return { nodeId: hit.nodeId, ok: true, url: safeURL(hit.entry), detail: `已滚动 ${direction} ${amount}px` }
  } catch (e) {
    // 第五十五轮：指纹 + 指引（同 click/type）
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `滚动失败[${ENGINE_TAG}]：${e instanceof Error ? e.message : String(e)}——多为 webview 瞬时不可用。处理：browser_wait 1~2 秒后原样重试一次；仍失败则 browser_snapshot 观察页面实际状态再决策` }
  }
}

/** wait：轮询等待文本出现或选择器命中（renderer 侧定时轮询，不占页面） */
export async function browserWait(
  target: string | undefined,
  cond: { text?: string; selector?: string },
  timeoutMs = 8000,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  if (!cond.text && !cond.selector) {
    // 无参调用 = 等待页面稳定（第四十二轮）：schema 里 text/selector 均非必填，模型按
    // 契约发空参是合法的——此前 case 层报错"至少传一个"与 schema 声明矛盾（模型按
    // schema 行事却被拒，是空参数死循环的一类来源）。稳定判据与 probeAfter 同源
    // （waitStable），快页面 ~300-500ms 返回，慢页面上限 3s
    const waited = await waitStable(hit.entry.webview, 300, 3000)
    let title = ''
    try {
      title = String(await hit.entry.webview.executeJavaScript('document.title', true))
    } catch { /* 跳转中拿不到标题不影响结果 */ }
    return { nodeId: hit.nodeId, ok: true, url: safeURL(hit.entry), detail: `页面已稳定（等待 ${waited}ms）——无 text/selector 时默认等待页面加载稳定。等待特定内容请传 text 参数` + (title ? `，当前标题「${title.slice(0, 40)}」` : '') }
  }
  const textLit = JSON.stringify(cond.text ?? '')
  const selLit = JSON.stringify(cond.selector ?? '')
  const script = `(() => {
    const hasText = ${textLit} ? (document.body && document.body.innerText.includes(${textLit})) : true
    const hasSel = ${selLit} ? !!document.querySelector(${selLit}) : true
    return hasText && hasSel
  })()`
  const started = Date.now()
  for (;;) {
    try {
      const ok = await hit.entry.webview.executeJavaScript(script, true)
      if (ok === true) {
        // P3-4（20261102 二阶，SparkIcon 白屏事故）：条件匹配成功 ≠ 页面健康——
        // 实测 browser_wait 匹配到 Header Logo 文本后宣布页面正常，而 lazy chunk
        // 随后抛 SyntaxError 整树卸载成白屏。匹配成功时附控制台错误速览（最近 3 条
        // level=2），有错误则显式降级 detail——阻断"文本在 = 渲染成功"的误判路径。
        const errs = hit.entry.console.filter((c) => c.level === 2).slice(-3)
        const errNote = errs.length > 0
          ? `。⚠️ 但控制台有 ${errs.length}+ 条错误（${errs.map((e) => String(e.message).slice(0, 80)).join(' | ')}）——页面可能已崩溃/部分未渲染，用 read_browser 看完整错误后再下结论`
          : ''
        return { nodeId: hit.nodeId, ok: true, url: safeURL(hit.entry), detail: `条件已满足（等待 ${Date.now() - started}ms）${errNote}` }
      }
    } catch { /* 页面跳转瞬间可能失败，继续轮询 */ }
    if (Date.now() - started >= timeoutMs) {
      return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `等待超时（${timeoutMs}ms）：${cond.text ? `文本「${cond.text}」` : ''}${cond.selector ? `选择器 ${cond.selector}` : ''} 未出现` }
    }
    await new Promise((r) => setTimeout(r, 400))
  }
}

/** 第六十一轮：browser_press——发送原生键盘事件（isTrusted=true）。
 *  与 browser_type 的合成输入不同，press 走 webview.sendInputEvent，
 *  站点无法区分真人操作——用于单按键（Tab/Enter/Escape/方向键）和组合键
 *  （Ctrl+A 全选、Ctrl+C 复制等），这些是合成 dispatchEvent 做不到的。
 *  key 用 Accelerator 格式（Electron 原生）：'Tab'|'Enter'|'Escape'|
 *  'Backspace'|'Delete'|'ArrowUp/Down/Left/Right'|'Control+A' 等 */
export async function browserPress(
  target: string | undefined,
  key: string,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const wv = hit.entry.webview
  if (typeof wv.sendInputEvent !== 'function') {
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: '当前环境不支持原生键盘事件（webview.sendInputEvent 不可用）' }
  }
  // 完整按键序列：keyDown → keyUp（char 类型由 Electron 自动处理可打印字符）
  try {
    wv.sendInputEvent({ type: 'keyDown', keyCode: key })
    wv.sendInputEvent({ type: 'keyUp', keyCode: key })
  } catch (e) {
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `按键发送失败：${(e as Error).message}` }
  }
  return { nodeId: hit.nodeId, ok: true, url: safeURL(hit.entry), detail: `已发送按键「${key}」（原生事件，isTrusted=true）` }
}

/** 第六十一轮：browser_back/forward——导航历史。点错链接或进入错误页面时退回/前进。
 *  canGoBack/canGoForward 为 false 时返回失败提示，不静默空操作 */
export async function browserGo(
  target: string | undefined,
  direction: 'back' | 'forward',
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const wv = hit.entry.webview
  const can = direction === 'back' ? wv.canGoBack?.() : wv.canGoForward?.()
  if (!can) {
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `没有可${direction === 'back' ? '后退' : '前进'}的历史记录` }
  }
  try {
    if (direction === 'back') wv.goBack?.()
    else wv.goForward?.()
  } catch (e) {
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `导航${direction === 'back' ? '后退' : '前进'}失败：${(e as Error).message}` }
  }
  return { nodeId: hit.nodeId, ok: true, url: safeURL(hit.entry), detail: `已${direction === 'back' ? '后退' : '前进'}到上一页` }
}

/** 第六十一轮：browser_upload——为指定 input[type=file] 设置本地文件。
 *  浏览器安全策略禁止 JS 设置 input.files 为本地路径、合成事件也到不了文件选择器，
 *  唯一可行路径是 CDP DOM.setFileInputFiles（主进程 IPC 执行）。
 *  index 对应 snapshot 中 input[type=file] 的编号；path 为绝对路径。 */
export async function browserUpload(
  target: string | undefined,
  index: number,
  filePath: string,
): Promise<BrowserActionResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  const wv = hit.entry.webview
  const wcId = wv.getWebContentsId?.()
  if (wcId == null) {
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: '无法获取 webview 的 webContentsId' }
  }
  // 将编号转为 CSS 选择器（__zyidx 属性）
  const selector = `[__zyidx="${index}"]`
  try {
    const res = await window.desktopAPI?.uploadFile(wcId, [filePath], selector)
    if (!res) {
      return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: '上传接口不可用（desktopAPI.uploadFile 未定义）' }
    }
    return { nodeId: hit.nodeId, ok: res.ok, url: safeURL(hit.entry), detail: res.detail }
  } catch (e) {
    return { nodeId: hit.nodeId, ok: false, url: safeURL(hit.entry), detail: `上传调用失败: ${(e as Error).message}` }
  }
}

/**
 * navigate：导航已有浏览器节点到 url
 * loadURL 错误分级：ERR_ABORTED(-3) 是前加载被打断的正常信号（静默）；
 * 其他错误（ERR_FAILED/-2 网络或 URL 非法）如实上报——AI 需要知道导航没成功
 * 返回 null 表示无匹配节点（由调用方决定是否新建）
 */
export interface BrowserNavResult {
  nodeId: string
  ok: boolean
  detail: string
  /** navigate 即感知（第四十轮）：导航成功时附带首屏视口元素清单（带编号，可直接
   *  click/type）——消除 navigate→wait→snapshot 三连中的后两轮 LLM 往返 */
  viewport?: BrowserPageSnapshot
}

export async function navigateBrowserView(
  target: string | undefined,
  url: string,
): Promise<BrowserNavResult | null> {
  const hit = findEntry(target)
  if (!hit) return null
  let loadErrMsg = ''
  try {
    await Promise.race([
      Promise.resolve(hit.entry.webview.loadURL(url)).catch((e: unknown) => {
        const errno = (e as { errno?: number })?.errno
        const msg = e instanceof Error ? e.message : String(e)
        // ERR_ABORTED（重定向打断初始加载）是正常信号；errno 属性经 Electron 内部 IPC
        // 包装后会丢失（错误只剩合并后的 message 字符串，实测知乎重定向以
        // "Error invoking remote method ..." 形态到达且 errno 为 undefined），
        // 需按消息文本兜底识别，否则正常重定向被误报为"导航失败"
        if (errno === -3 || /ERR_ABORTED/.test(msg)) return
        loadErrMsg = msg
      }),
      new Promise((r) => setTimeout(r, TIMEOUTS.BROWSER_SLOW_PAGE)), // 慢页面不让工具卡死（超时由下方 url 轮询兜底）
    ])
  } catch { /* 同步阶段异常 */ }
  const started = Date.now()
  for (;;) {
    await new Promise((r) => setTimeout(r, 200))
    if (safeURL(hit.entry) === url) break
    if (Date.now() - started >= 3000) break
  }
  const finalUrl = safeURL(hit.entry)
  const ok = !loadErrMsg && finalUrl === url
  let viewport: BrowserPageSnapshot | undefined
  if (ok) {
    // URL 切换 ≠ DOM 就绪：条件等待稳定性（重定向链会经历多轮文档销毁，waitStable
    // 把探针失败视为不稳定帧继续等），随后采集首屏视口清单随结果返回
    await waitStable(hit.entry.webview, 400, 2500)
    try {
      const res = await hit.entry.webview.executeJavaScript(`(${SNAPSHOT_SCRIPT})(false)`, true)
      const parsed = res as { url?: string; title?: string; total?: number; elements?: BrowserElementInfo[] }
      viewport = {
        nodeId: hit.nodeId,
        url: parsed?.url ?? finalUrl,
        title: String(parsed?.title ?? ''),
        elements: Array.isArray(parsed?.elements) ? parsed.elements : [],
        total: typeof parsed?.total === 'number' ? parsed.total : undefined,
      }
    } catch { /* 页面可能仍在跳转——首屏清单缺失不影响导航结果本身 */ }
  }
  return { nodeId: hit.nodeId, ok, detail: loadErrMsg || (ok ? '' : `页面地址未切换到目标（当前: ${finalUrl || '(空白)'}）`), viewport }
}
