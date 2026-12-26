import { GitBranch, Check, AlertCircle, Bot, ArrowUp, ArrowDown, MonitorDown, CircleDot } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useAIStore } from '@/store/useAIStore'
import { gitRepo } from '@/lib/git'
import { getLanguage } from '@/lib/fs'
import { THEMES } from '@/lib/theme'
import { useUpdateStore, isDesktopApp } from '@/lib/updateCheck'
import { useEffect, useState } from 'react'
import { Tooltip } from '@/components/Tooltip'
import { estimateContextTokens } from '@/components/canvas/SideViews'

/**
 * P5 修复：TokenRing 用量环的窗口上限。此前 128000 写死——与 P10.1 修复后
 * 的上下文预算自适应（按模型 contextWindow 计算 MAX_CONTEXT_TOKENS）口径不一，
 * 用量环在 48K 预算模型上显示"还有 60% 余量"而实际早已压缩。
 * 此处取当前模型 context_window（自定义模型取其设置值），与 useAIStore
 * buildLLMMessages 的窗口推导同源。模型未知时回退 128000。
 */
function useTokenMax(): number {
  const selectedModelId = useSettingsStore((s) => s.selectedModelId)
  const serverModels = useSettingsStore((s) => s.serverModels)
  if (selectedModelId === 'custom') {
    const s = useSettingsStore.getState()
    return (
      s.customModels.find((m) => m.id === s.activeChatCustomId)?.contextWindow || 128000
    )
  }
  const model =
    typeof selectedModelId === 'number'
      ? serverModels.find((m) => m.id === selectedModelId)
      : undefined
  return model?.context_window ?? 128000
}

function TokenRing({ used, max }: { used: number; max: number }) {
  const pct = Math.min(used / max, 1)
  const r = 6
  const c = 2 * Math.PI * r
  const offset = c * (1 - pct)
  const color = pct > 0.85 ? 'rgb(var(--zy-danger))' : pct > 0.6 ? 'rgb(var(--zy-warning))' : 'rgb(var(--zy-green))'
  return (
    <svg width="16" height="16" className="shrink-0">
      <circle cx="8" cy="8" r={r} fill="none" stroke="rgb(var(--zy-border))" strokeWidth="2" />
      <circle
        cx="8" cy="8" r={r} fill="none" stroke={color} strokeWidth="2"
        strokeDasharray={c} strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
        style={{ transition: 'stroke-dashoffset 0.3s ease' }}
      />
    </svg>
  )
}

export function StatusBar() {
  const projectName = useAppStore((s) => s.projectName)
  const isGitRepo = useAppStore((s) => s.isGitRepo)
  const activeTab = useAppStore((s) => s.activeTab)
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen)
  const cursorPosition = useAppStore((s) => s.cursorPosition)
  const theme = useSettingsStore((s) => s.theme)
  const fontSize = useSettingsStore((s) => s.fontSize)
  const serverModels = useSettingsStore((s) => s.serverModels)
  const selectedModelId = useSettingsStore((s) => s.selectedModelId)
  const activeChatCustomName = useSettingsStore(
    (s) => s.customModels.find((m) => m.id === s.activeChatCustomId)?.name ?? '',
  )
  // P3-5a（20261102 二阶 PRD）：口径修复——旧 totalTokens 是"会话累计输出估算"，
  // 却拿去除以单轮窗口上限（分子分母口径错位：几轮任务就显示 300%/接近上限，
  // 实际单轮占用可能才 20%）。改为与压缩触发同源的"上下文占用"（单轮口径，
  // estimateContextTokens 与 SideViews 同源）+ 真实计费口径的会话累计积分。
  const aiMessages = useAIStore((s) => s.messages)
  const totalTokens = estimateContextTokens(aiMessages)
  const sessionCredits = aiMessages.reduce((sum, m) => sum + (m.creditsConsumed ?? 0), 0)
  // 更新推送：桌面端新版本徽标 / 网页版下载入口（2026-10）
  const hasUpdate = useUpdateStore((s) => s.updateInfo?.has_update === true)
  const latestVersion = useUpdateStore((s) => s.updateInfo?.latest_version ?? '')
  const downloadUrl = useUpdateStore((s) => s.downloadUrl)

  const [gitStat, setGitStat] = useState({ staged: 0, working: 0 })

  useEffect(() => {
    const update = () => {
      setGitStat({
        staged: gitRepo.stagedCount(),
        working: gitRepo.workingCount(),
      })
    }
    update()
    const t = setInterval(update, 1000)
    return () => clearInterval(t)
  }, [projectName, activeTab])

  // 当前模型名
  const modelName = selectedModelId === 'custom'
    ? (activeChatCustomName || '自定义')
    : selectedModelId === 'auto'
    ? 'Auto'
    : (serverModels.find((m) => m.id === selectedModelId)?.name ?? '默认')

  const language = activeTab ? getLanguage(activeTab) : null
  // P5 修复：Token 上限随当前模型窗口（原 128000 写死）
  const tokenMax = useTokenMax()
  const tokenPct = totalTokens / tokenMax

  return (
    <div className="flex items-center h-6 px-3 bg-zy-bg text-zy-text-soft text-xs select-none">
      {/* Git 分支 */}
      <div className="flex items-center gap-1 whitespace-nowrap">
        <GitBranch className="w-3 h-3 shrink-0" />
        <span className="truncate max-w-[120px]">{projectName ? (isGitRepo ? 'main' : '非 Git') : '-'}</span>
      </div>

      {isGitRepo && (
        <>
          {/* 上下行箭头（本地仓库无远程，显示 0/0 占位） */}
          <Tooltip label="无远程仓库，领先/落后均为 0" side="top">
            <span className="flex items-center gap-0.5 ml-2 text-zy-text-dim">
              <ArrowUp className="w-3 h-3" />0
              <ArrowDown className="w-3 h-3" />0
            </span>
          </Tooltip>

          <Tooltip label="Git 变更" side="top">
            <button
              onClick={() => useAppStore.getState().setSidebarView('git')}
              className="flex items-center gap-2 ml-2 hover:bg-zy-bg-elev px-2 h-6 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span className="flex items-center gap-1">
                <Check className="w-3 h-3 shrink-0 text-zy-green" />
                {gitStat.staged}
              </span>
              <span className="flex items-center gap-1">
                <AlertCircle className="w-3 h-3 shrink-0 text-zy-warning" />
                {gitStat.working}
              </span>
            </button>
          </Tooltip>
        </>
      )}

      <div className="flex-1" />

      {/* 光标位置 行:列 */}
      {cursorPosition && (
        <Tooltip label="光标位置" side="top">
          <span className="px-2 h-6 flex items-center whitespace-nowrap shrink-0 cursor-default text-zy-text-dim">
            行 {cursorPosition.line}，列 {cursorPosition.col}
          </span>
        </Tooltip>
      )}

      {/* 缩进类型 */}
      <Tooltip label="缩进类型" side="top">
        <span className="px-2 h-6 flex items-center whitespace-nowrap shrink-0 cursor-default text-zy-text-dim">
          Spaces: 2
        </span>
      </Tooltip>

      {/* 语言 ID */}
      {language && (
        <Tooltip label="语言" side="top">
          <span className="px-2 h-6 flex items-center whitespace-nowrap shrink-0 cursor-default text-zy-text-dim">
            {language}
          </span>
        </Tooltip>
      )}

      {/* 当前模型 */}
      <Tooltip label="当前模型" side="top">
        <button
          onClick={() => setSettingsOpen(true)}
          className="flex items-center gap-1 px-2 h-6 hover:bg-zy-bg-elev hover:text-zy-text whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Bot className="w-3 h-3 shrink-0" />
          <span className="truncate max-w-[100px]">{modelName}</span>
        </button>
      </Tooltip>

      {/* 上下文占用环（P3-5a：单轮口径，与压缩触发同源）+ 会话累计积分（真实计费） */}
      <Tooltip
        label={`上下文占用：${totalTokens.toLocaleString()} / ${tokenMax.toLocaleString()}（${Math.round(tokenPct * 100)}%）${tokenPct > 0.85 ? '（接近压缩线）' : ''} · 本会话累计消耗积分 ${sessionCredits}`}
        side="top"
      >
        <button
          onClick={() => setSettingsOpen(true)}
          className={`flex items-center gap-1 px-2 h-6 hover:bg-zy-bg-elev whitespace-nowrap shrink-0 cursor-pointer ${
            tokenPct > 0.85 ? 'text-zy-danger' : tokenPct > 0.6 ? 'text-zy-warning' : 'hover:text-zy-text'
          }`}
        >
          <TokenRing used={totalTokens} max={tokenMax} />
          <span>{sessionCredits > 0 ? `-${sessionCredits}积分` : `${Math.round(tokenPct * 100)}%`}</span>
        </button>
      </Tooltip>

      {/* 主题（P5 修复：中文映射复用 theme.ts THEMES，原直出枚举 'zhiyaow-dark'） */}
      <Tooltip label="主题" side="top">
        <button
          onClick={() => setSettingsOpen(true)}
          className="px-2 h-6 hover:bg-zy-bg-elev hover:text-zy-text whitespace-nowrap shrink-0 cursor-pointer"
        >
          {THEMES.find((t) => t.id === theme)?.name ?? theme}
        </button>
      </Tooltip>

      {/* 更新推送（2026-10）：
          - 桌面端有新版本：版本徽标，点击重新打开更新弹窗（跳过后悔药）
          - 网页版：下载桌面版入口（后台「更新推送」配置的下载地址；未配置不显示） */}
      {isDesktopApp() ? (
        hasUpdate && (
          <Tooltip label={`新版本 v${latestVersion} 可用，点击查看`} side="top">
            <button
              onClick={() => useUpdateStore.getState().openUpdateModal()}
              className="flex items-center gap-1 px-2 h-6 text-zy-accent hover:bg-zy-bg-elev whitespace-nowrap shrink-0 cursor-pointer"
            >
              <CircleDot className="w-3 h-3 shrink-0" />
              <span>v{latestVersion}</span>
            </button>
          </Tooltip>
        )
      ) : (
        downloadUrl && (
          <Tooltip label="网页版功能受限（终端/本地项目），下载桌面版体验完整功能" side="top">
            <a
              href={downloadUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 px-2 h-6 text-zy-accent hover:bg-zy-bg-elev whitespace-nowrap shrink-0"
            >
              <MonitorDown className="w-3 h-3 shrink-0" />
              下载桌面版
            </a>
          </Tooltip>
        )
      )}
      <Tooltip label="字号" side="top">
        <span className="px-2 h-6 flex items-center whitespace-nowrap shrink-0 cursor-default text-zy-text-dim">
          {fontSize}px
        </span>
      </Tooltip>
      <Tooltip label="编码" side="top">
        <span className="px-2 h-6 flex items-center whitespace-nowrap shrink-0 cursor-default text-zy-text-dim">
          UTF-8
        </span>
      </Tooltip>
      <Tooltip label="行尾" side="top">
        <span className="px-2 h-6 flex items-center whitespace-nowrap shrink-0 cursor-default text-zy-text-dim">
          LF
        </span>
      </Tooltip>
    </div>
  )
}
