/**
 * 全局错误边界：渲染期异常兜底，防止整页白屏
 *
 * 之前项目无任何 ErrorBoundary——任何组件抛错（如 CodeMirror 内部 view 树
 * 崩溃 ChildCursor.findPos）会直接打穿 React 树白屏，用户只能重启应用。
 * 接入后降级为错误卡片：展示错误摘要 + 重试（重建子树）+ 重载页面。
 * 数据层（zustand store）在子树重建后保留，画板/会话状态不丢。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { trackCrash } from '@/lib/telemetry'

interface ErrorBoundaryProps {
  children: ReactNode
  /** 边界标识（错误卡片展示用，如「画板工作台」「编辑器」） */
  label?: string
}

interface ErrorBoundaryState {
  error: Error | null
  /** 重试计数：递增强制子树重建 */
  retryTick: number
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, retryTick: 0 }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ''}] 渲染崩溃:`, error, info.componentStack)
    // P5② 遥测：渲染崩溃计入本地聚合（上报受「诊断数据」开关控制）
    void trackCrash(`errorboundary:${this.props.label ?? 'ui'}`, error.message)
  }

  private handleRetry = () => {
    this.setState((s) => ({ error: null, retryTick: s.retryTick + 1 }))
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-zy-bg px-6 text-center">
          <div className="rounded-full bg-zy-danger/10 p-3">
            <svg className="h-6 w-6 text-zy-danger" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M12 9v4" strokeLinecap="round" />
              <path d="M12 17h.01" strokeLinecap="round" />
              <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" strokeLinejoin="round" />
            </svg>
          </div>
          <div className="text-sm font-medium text-zy-text">
            {this.props.label ?? '界面'}渲染出错
          </div>
          <div className="max-w-[480px] break-all rounded-md border border-zy-border-soft bg-zy-bg-soft px-3 py-2 font-mono text-[11px] leading-relaxed text-zy-text-dim">
            {this.state.error.message}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={this.handleRetry}
              className="btn-primary h-8 px-4 text-xs"
            >
              重试
            </button>
            <button
              onClick={() => window.location.reload()}
              className="btn-ghost h-8 px-4 text-xs"
            >
              重载页面
            </button>
          </div>
          <p className="text-[11px] text-zy-text-dim">
            重试不会丢失画板与会话数据；若持续出错请重载页面
          </p>
        </div>
      )
    }
    return <div key={this.state.retryTick} className="flex h-full w-full flex-col">{this.props.children}</div>
  }
}
