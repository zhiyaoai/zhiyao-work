/**
 * 画板轻量 toast（PRD §11.3：右上角）
 * - DOM 直插（不走 React 树），零依赖零状态，任意模块（含 store/lib 层）可调用
 * - 样式内联（不依赖 tailwind JIT 扫描），主题色取 CSS 变量，随主题切换
 * 2026-10 类型化改造：
 * - 三级类型：ok（默认 2.6s）/ warn（4s）/ error（6s + 手动关闭 ×）
 * - 悬停暂停消失（error/warn 错误长文案读不完的问题）
 * - 堆叠上限 4 条（超出移除最旧，防止错误风暴刷屏）
 * - 容器 aria-live="polite"（P3 无障碍基线：屏幕阅读器可达）
 */
let host: HTMLDivElement | null = null

export type ToastKind = 'ok' | 'warn' | 'error'

const KIND_STYLE: Record<ToastKind, { border: string; duration: number; closable: boolean }> = {
  ok: { border: 'border:1px solid rgb(var(--zy-border))', duration: 2600, closable: false },
  warn: { border: 'border:1px solid rgb(var(--zy-warn, 217 119 6));border-left:3px solid rgb(var(--zy-warn, 217 119 6))', duration: 4000, closable: false },
  error: { border: 'border:1px solid rgb(var(--zy-danger, 220 38 38));border-left:3px solid rgb(var(--zy-danger, 220 38 38))', duration: 6000, closable: true },
}

function ensureHost(): HTMLDivElement {
  if (host && document.body.contains(host)) return host
  host = document.createElement('div')
  host.setAttribute('role', 'status')
  host.setAttribute('aria-live', 'polite')
  host.setAttribute('style', [
    'position:fixed',
    'top:14px',
    'right:14px',
    'z-index:9999',
    'display:flex',
    'flex-direction:column',
    'gap:8px',
    'pointer-events:none',
  ].join(';'))
  document.body.appendChild(host)
  return host
}

export function canvasToast(message: string, kind: ToastKind = 'ok'): void {
  const root = ensureHost()
  // 堆叠上限：超出时移除最旧的普通 toast（错误 toast 不挤）
  while (root.childElementCount >= 4) {
    const oldest = root.firstElementChild
    if (!oldest) break
    oldest.remove()
  }
  const conf = KIND_STYLE[kind]

  const el = document.createElement('div')
  el.textContent = message
  el.setAttribute('style', [
    'max-width:340px',
    'padding:8px 14px',
    'border-radius:10px',
    conf.border,
    'background:rgb(var(--zy-bg-elev))',
    'color:rgb(var(--zy-text))',
    'font-size:12px',
    'line-height:1.5',
    'box-shadow:0 6px 22px rgba(23,23,23,.12)',
    'opacity:0',
    'transform:translateY(-6px)',
    'transition:opacity .25s ease, transform .25s ease',
    ...(kind === 'warn' || kind === 'error' ? ['pointer-events:auto'] : []),
  ].join(';'))

  const dismiss = () => {
    el.style.opacity = '0'
    el.style.transform = 'translateX(8px)'
    setTimeout(() => el.remove(), 320)
  }
  // 悬停暂停：错误/警告 4~6s 内可能读不完，鼠标移上去暂停计时、移开恢复
  let timer: number | null = null
  const arm = () => {
    if (timer !== null) window.clearTimeout(timer)
    timer = window.setTimeout(dismiss, conf.duration)
  }
  if (conf.closable) {
    // error：手动关闭按钮（文案超长/需要截图留证时）
    el.style.display = 'flex'
    el.style.alignItems = 'flex-start'
    el.style.gap = '8px'
    const btn = document.createElement('button')
    btn.textContent = '×'
    btn.setAttribute('aria-label', '关闭提示')
    btn.setAttribute('style', [
      'flex:none',
      'border:none',
      'background:none',
      'color:rgb(var(--zy-text-dim))',
      'font-size:14px',
      'line-height:1.4',
      'padding:0 2px',
      'cursor:pointer',
    ].join(';'))
    btn.onclick = dismiss
    // textContent 已设消息文本 → 改为 span 包裹，按钮并排
    const msg = document.createElement('span')
    msg.textContent = message
    el.textContent = ''
    el.appendChild(msg)
    el.appendChild(btn)
  }
  if (kind === 'warn' || kind === 'error') {
    el.addEventListener('mouseenter', () => { if (timer !== null) window.clearTimeout(timer) })
    el.addEventListener('mouseleave', arm)
  }

  root.appendChild(el)
  requestAnimationFrame(() => {
    el.style.opacity = '1'
    el.style.transform = 'translateY(0)'
  })
  arm()
}
