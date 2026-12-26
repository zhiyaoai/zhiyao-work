import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import './index.css'

/**
 * 第三方库（Univer/RxJS）dispose 链路的已知噪音兜底：
 * 1. EmptyError 'no elements in sequence' 源自 Univer 内部 RxJS first() 在实例
 *    销毁/多实例并存时空序列 complete。两条抛出路径都要拦：
 *    - 异步：unhandled promise rejection（Uncaught (in promise)）
 *    - 同步：全局未捕获异常（Uncaught Error，RxJS 同步订阅时 first() 直接 throw）
 * 2. redi DI 噪音 '[redi]: Expect N dependency item(s) for id "Ss" but get 0'——
 *    Univer 实例销毁后依赖注入容器仍被异步访问（画板节点关闭→重开场景），
 *    混淆后的 token id 无法根治，功能不受影响（新实例依赖完整）。
 * 外部 try/catch 均不可达，且不影响 UI 与数据（UniverEditor 的 dispose 已有隔离层）。
 * 入口层降级为 warn，避免用户被无害红色报错误导。
 */
function isUniverNoiseError(err: { name?: string; message?: string } | undefined): boolean {
  if (!err) return false
  if (err.name === 'EmptyError' && err.message === 'no elements in sequence') return true
  const msg = err.message ?? ''
  return msg.includes('[redi]') || msg.includes('Did you forget to register it')
}

window.addEventListener('unhandledrejection', (e) => {
  if (isUniverNoiseError(e.reason as { name?: string; message?: string } | undefined)) {
    e.preventDefault()
    console.warn('[zhiyaow] 已忽略 Univer 销毁链路的无害噪音（async），功能不受影响', e.reason)
  }
})

window.addEventListener(
  'error',
  (e) => {
    if (isUniverNoiseError(e.error ?? { message: e.message })) {
      e.preventDefault()
      console.warn('[zhiyaow] 已忽略 Univer 销毁链路的无害噪音（sync），功能不受影响', e.error ?? e.message)
    }
  },
  true,
)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
