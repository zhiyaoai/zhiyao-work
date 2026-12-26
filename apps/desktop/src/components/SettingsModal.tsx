import { useRef, useState, useMemo, useEffect, forwardRef, useImperativeHandle } from 'react'
import { X, Settings, Key, Palette, Shield, Plug, Bot, Brain, Plus, Sun, Moon, Monitor, AlertTriangle, Trash2, Activity, ChevronDown } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import type { ServerModel } from '@/types'
import { THEMES } from '@/lib/theme'
import { McpSettingsTab, type McpSettingsTabHandle } from '@/components/McpSettingsTab'
import { AgentsSettingsTab } from '@/components/AgentsSettingsTab'
import { MemorySettingsTab } from '@/components/MemorySettingsTab'
import { ModelSelect } from '@/components/ModelSelect'
import { isTelemetryEnabled, setTelemetryEnabled, getLocalMetricsSummary } from '@/lib/telemetry'

type Tab = 'general' | 'providers' | 'mcp' | 'agents' | 'memory' | 'privacy'

// 每个 Tab 的元数据：图标 + 标题 + 副标题描述（用于 header 展示）
const TAB_META: Record<Tab, { label: string; icon: React.ReactNode; desc: string }> = {
  general:        { label: '通用',          icon: <Settings className="w-4 h-4" />,          desc: '主题、编辑器外观与基础偏好' },
  providers:      { label: '模型与密钥',     icon: <Key className="w-4 h-4" />,              desc: '对话模型与工作流模型选择，支持自定义模型直连' },
  mcp:            { label: 'MCP 服务器',     icon: <Plug className="w-4 h-4" />,             desc: '注册外部 MCP 服务器，扩展 AI 工具能力' },
  agents:         { label: '我的 Agents',    icon: <Bot className="w-4 h-4" />,             desc: '定义专属 Agent，绑定人设与工具白名单' },
  memory:         { label: 'Global Memory',  icon: <Brain className="w-4 h-4" />,             desc: 'AI 自动识别用户偏好/规则并记录' },
  privacy:        { label: '隐私',           icon: <Shield className="w-4 h-4" />,          desc: '本地优先、BYOK、无遥测的隐私承诺' },
}

// 侧边栏分组（2026-10 UI 反馈：自定义模型合入「模型与密钥」，独立 tab 移除）
const TAB_GROUPS: { title: string; tabs: Tab[] }[] = [
  { title: '常用',    tabs: ['general', 'privacy'] },
  { title: 'AI 能力', tabs: ['providers', 'mcp', 'agents', 'memory'] },
]

/** 对外句柄：让 header「新增」按钮能驱动当前 tab 内部的新增流程 */
export interface SettingsTabHandle {
  openCreate?: () => void
}

export const SettingsModal = forwardRef<SettingsTabHandle>(function SettingsModal(_, ref) {
  const open = useAppStore((s) => s.settingsOpen)
  const setOpen = useAppStore((s) => s.setSettingsOpen)
  const [tab, setTab] = useState<Tab>('general')
  const mcpRef = useRef<McpSettingsTabHandle>(null)
  const providersRef = useRef<ProvidersTabHandle>(null)

  // 转发当前可用的 openCreate（按 tab 路由到对应 tab 实例）
  useImperativeHandle(ref, () => ({
    openCreate: () => {
      if (tab === 'mcp') mcpRef.current?.openCreate()
      else if (tab === 'providers') providersRef.current?.openCreate()
    },
  }), [tab])

  // Esc 关闭（对标 Arco Modal：键盘可达；排除 IME 组合态避免误关）
  // 捕获阶段 + stopPropagation：优先于外层 Esc 逻辑（如沉浸挂件最小化），一次按键只关一层
  // Tab = focus trap（P3-16）：模态内循环，防逃逸到底层 UI
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      } else if (e.key === 'Tab') {
        e.preventDefault()
        const container = document.querySelector('[role="dialog"][aria-label="设置"]')
        const focusables = container?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        )
        if (focusables && focusables.length > 0) {
          const idx = Array.prototype.indexOf.call(focusables, document.activeElement)
          const next = e.shiftKey
            ? (idx <= 0 ? focusables.length - 1 : idx - 1)
            : (idx === focusables.length - 1 ? 0 : idx + 1)
          focusables[next].focus()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, setOpen])

  if (!open) return null

  const current = TAB_META[tab]
  const canAdd = tab === 'mcp' || tab === 'providers'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-overlay-fade-in"
      onClick={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        className="w-full max-w-3xl h-[80vh] bg-zy-bg-soft border border-zy-border-soft rounded-xl shadow-xl ring-1 ring-black/5 flex overflow-hidden animate-modal-pop"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 侧边 Tab（分组） */}
        <div className="w-52 bg-zy-bg border-r border-zy-border-soft p-2 shrink-0 overflow-y-auto thin-scrollbar">
          <div className="px-2 py-2 text-sm font-semibold flex items-center gap-2 mb-3">
            <Settings className="w-4 h-4" />
            设置
          </div>
          {TAB_GROUPS.map((group) => (
            <div key={group.title} className="mb-3">
              <div className="px-2 mb-1 text-[10px] uppercase tracking-wide text-zy-text-dim font-medium">
                {group.title}
              </div>
              {group.tabs.map((id) => {
                const t = TAB_META[id]
                const active = tab === id
                return (
                  <button
                    key={id}
                    onClick={() => setTab(id)}
                    // 2026-10 UI 反馈：选中态去紫——中性底 + 加粗 + 左缘指示条
                    //（对标 VS Code 侧栏选中：背景表达选中，强调色只用于小面积标识）
                    className={`relative flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-left transition-colors ${
                      active
                        ? 'bg-zy-bg-elev text-zy-text font-medium'
                        : 'text-zy-text-soft hover:bg-zy-bg-elev/60 hover:text-zy-text'
                    }`}
                  >
                    {active && <span className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-zy-text-dim" />}
                    {t.icon}
                    {t.label}
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        {/* 内容区 */}
        <div className="flex-1 flex flex-col min-w-0">
          <div className="flex items-center justify-between px-4 py-3 border-b border-zy-border-soft gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="text-zy-accent shrink-0">{current.icon}</span>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold leading-tight truncate">{current.label}</h2>
                <p className="text-[11px] text-zy-text-dim leading-tight mt-0.5 truncate">{current.desc}</p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {canAdd && (
                <button
                  onClick={() => {
                    if (tab === 'mcp') mcpRef.current?.openCreate()
                    else if (tab === 'providers') providersRef.current?.openCreate()
                  }}
                  className="flex items-center gap-1 px-2.5 h-7 rounded-md bg-zy-accent text-white text-xs font-medium hover:bg-zy-accent/90 transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  新增模型
                </button>
              )}
              <button onClick={() => setOpen(false)} className="btn-ghost w-7 h-7 p-0" aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-auto p-4 thin-scrollbar">
            {tab === 'general' && <GeneralTab />}
            {tab === 'providers' && <ProvidersTab ref={providersRef} />}
            {tab === 'mcp' && <McpSettingsTab ref={mcpRef} />}
            {tab === 'agents' && <AgentsSettingsTab />}
            {tab === 'memory' && <MemorySettingsTab />}
            {tab === 'privacy' && <PrivacyTab />}
          </div>
        </div>
      </div>
    </div>
  )
})

function GeneralTab() {
  const theme = useSettingsStore((s) => s.theme)
  const setTheme = useSettingsStore((s) => s.setTheme)
  const fontSize = useSettingsStore((s) => s.fontSize)
  const setFontSize = useSettingsStore((s) => s.setFontSize)
  const wordWrap = useSettingsStore((s) => s.wordWrap)
  const setWordWrap = useSettingsStore((s) => s.setWordWrap)
  const aiCompletionEnabled = useSettingsStore((s) => s.aiCompletionEnabled)
  const setAiCompletionEnabled = useSettingsStore((s) => s.setAiCompletionEnabled)
  const aiCompletionDebounceMs = useSettingsStore((s) => s.aiCompletionDebounceMs)
  const setAiCompletionDebounceMs = useSettingsStore((s) => s.setAiCompletionDebounceMs)

  return (
    <div className="space-y-5">
      <Section title="主题" icon={<Palette className="w-3.5 h-3.5" />}>
        <div className="grid grid-cols-2 gap-3">
          {THEMES.map((t) => (
            <button
              key={t.id}
              onClick={() => setTheme(t.id)}
              className={`flex items-center gap-2 p-2.5 border rounded-lg transition-colors ${
                theme === t.id ? 'border-zy-accent bg-zy-accent/10' : 'border-zy-border hover:border-zy-text-dim'
              }`}
            >
              <span
                className="w-5 h-5 rounded-md border border-zy-border-soft flex items-center justify-center"
                style={{ background: t.preview }}
              >
                {t.icon === 'sun' ? (
                  <Sun className="w-3 h-3 text-zy-warning" />
                ) : t.icon === 'monitor' ? (
                  <Monitor className="w-3 h-3 text-zy-text-soft" />
                ) : (
                  <Moon className="w-3 h-3 text-zy-accent-2" />
                )}
              </span>
              <span className="text-xs">{t.name}</span>
            </button>
          ))}
        </div>
      </Section>

      <Section title="编辑器">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-xs text-zy-text-soft">字号</label>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={10}
                max={24}
                value={fontSize}
                onChange={(e) => setFontSize(Number(e.target.value))}
                className="w-32"
              />
              <span className="text-xs text-zy-text w-10">{fontSize}px</span>
            </div>
          </div>
          <Toggle label="自动换行" desc="长行自动折行显示" value={wordWrap} onChange={setWordWrap} />
          {/* P0（gap-roadmap）：AI 代码补全开关 + 触发延迟——跨文件 related 上下文版 */}
          <Toggle
            label="AI 代码补全"
            desc="光标停顿后生成幽灵文本建议（Tab 接受），含跨文件相关定义上下文"
            value={aiCompletionEnabled}
            onChange={setAiCompletionEnabled}
          />
          {aiCompletionEnabled && (
            <div className="flex items-center justify-between">
              <label className="text-xs text-zy-text-soft">补全触发延迟</label>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={300}
                  max={800}
                  step={50}
                  value={aiCompletionDebounceMs}
                  onChange={(e) => setAiCompletionDebounceMs(Number(e.target.value))}
                  className="w-32"
                />
                <span className="text-xs text-zy-text w-12">{aiCompletionDebounceMs}ms</span>
              </div>
            </div>
          )}
        </div>
      </Section>
    </div>
  )
}

/** 轻量折叠区（2026-11-03 设置页重排）：低频配置默认收起，不占主视觉 */
function Disclosure({ label, hint, defaultOpen = false, children }: {
  label: string
  hint?: string
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="rounded-lg border border-zy-border-soft">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zy-bg-elev/60 transition-colors"
      >
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 text-zy-text-dim transition-transform ${open ? '' : '-rotate-90'}`} />
        <span className="text-xs font-medium">{label}</span>
        {hint && <span className="ml-auto text-[10px] text-zy-text-dim">{hint}</span>}
      </button>
      {open && <div className="px-3 pb-3">{children}</div>}
    </div>
  )
}

/** ProvidersTab 对外句柄：header「新增模型」按钮驱动内部新增自定义模型 */
export interface ProvidersTabHandle {
  openCreate: () => void
}

/** 模型与密钥（2026-11-03 重排：符合用户心智模型，有主次）
 *  ① 对话模型（主区）：平台模型下拉 + Auto；「我的模型」折叠区挂 BYOK 直连
 *  ② 画板生成（次区）：图像/视频/音频/文字 默认模型，仅后台模型（生成类
 *     自定义模型已退役——UI 认知过载 + 画板生成走平台计费闭环）
 *  自定义模型 id 语义：selectedModelId 存 `custom:<cmId>` */
const ProvidersTab = forwardRef<ProvidersTabHandle>(function ProvidersTab(_, ref) {
  const serverModels = useSettingsStore((s) => s.serverModels)
  const selectedModelId = useSettingsStore((s) => s.selectedModelId)
  const setSelectedModel = useSettingsStore((s) => s.setSelectedModel)
  const defaultModelId = useSettingsStore((s) => s.defaultModelId)
  const mode = useAppStore((s) => s.mode)
  // 注意：zustand 选择器必须返回稳定引用（原始值），返回内联对象会导致
  // useSyncExternalStore 快照永不相等 → 无限重渲染。故拆成独立订阅。
  const defaultTextModelId = useSettingsStore((s) => s.defaultTextModelId)
  const defaultImageModelId = useSettingsStore((s) => s.defaultImageModelId)
  const defaultVideoModelId = useSettingsStore((s) => s.defaultVideoModelId)
  const defaultAudioModelId = useSettingsStore((s) => s.defaultAudioModelId)
  const defaults = { text: defaultTextModelId, image: defaultImageModelId, video: defaultVideoModelId, audio: defaultAudioModelId }
  const setDefaultTextModel = useSettingsStore((s) => s.setDefaultTextModel)
  const setDefaultMediaModel = useSettingsStore((s) => s.setDefaultMediaModel)

  // 工作流默认模型：text=chat 类（model_type 为空/chat），image/video/audio 按 model_type 分桶
  const wfModelLists = useMemo(
    () => ({
      text: serverModels.filter((m) => !m.model_type || m.model_type === 'chat'),
      image: serverModels.filter((m) => m.model_type === 'image'),
      video: serverModels.filter((m) => m.model_type === 'video'),
      audio: serverModels.filter((m) => m.model_type === 'audio'),
    }),
    [serverModels],
  )

  const wfRows: Array<{ kind: 'text' | 'image' | 'video' | 'audio'; label: string }> = [
    { kind: 'image', label: '图像' },
    { kind: 'video', label: '视频' },
    { kind: 'audio', label: '音频' },
    { kind: 'text', label: '文字' },
  ]
  const wfDefaultModelIds = useSettingsStore((s) => s.wfDefaultModelIds)
  const fetchWfDefaultModelIds = useSettingsStore((s) => s.fetchWfDefaultModelIds)
  const customModels = useSettingsStore((s) => s.customModels)
  const activeChatCustomId = useSettingsStore((s) => s.activeChatCustomId)
  const setActiveChatCustomId = useSettingsStore((s) => s.setActiveChatCustomId)
  const addCustomModel = useSettingsStore((s) => s.addCustomModel)

  useEffect(() => {
    if (serverModels.length > 0) void fetchWfDefaultModelIds()
  }, [serverModels.length, fetchWfDefaultModelIds])

  // 主列表只显示对话模型（chat 类）；image/video/audio 工作流模型仅在下方「工作流默认模型」下拉中出现
  // 批次 D 收敛：mode 恒 canvas（全量能力），不再按 allowed_modes 过滤——
  // 后台把模型配成仅 legacy 模式可用时不应在画板「消失」，可用性由 status 控制
  const modeModels = useMemo(
    () =>
      serverModels.filter(
        (m) => !m.model_type || m.model_type === 'chat',
      ),
    [serverModels],
  )

  /** 对话类自定义模型（完整配置的才可选） */
  const chatCustoms = useMemo(
    () => customModels.filter((m) => m.modelType === 'chat' && m.model.trim() && m.baseUrl.trim()),
    [customModels],
  )

  // 对话模型下拉选中值：后台模型 → 数字 id；自定义 → custom:<id>；Auto → auto
  const chatSelectValue =
    selectedModelId === 'auto'
      ? 'auto'
      : selectedModelId === 'custom'
        ? activeChatCustomId
          ? `custom:${activeChatCustomId}`
          : 'custom'
        : selectedModelId != null
          ? String(selectedModelId)
          : ''

  const chatSelect = (v: string) => {
    if (v === 'auto') setSelectedModel('auto')
    else if (v.startsWith('custom:')) {
      setActiveChatCustomId(v.slice('custom:'.length))
      setSelectedModel('custom')
    } else if (v === 'custom') {
      // 裸 custom（旧数据兜底）：不指定条目，selectedModelId='custom' 由 activeChatCustomId 定位
      setSelectedModel('custom')
    } else if (v) setSelectedModel(Number(v))
  }

  // header「新增模型」：追加一条空白自定义模型（滚动到该卡片供填写）
  const listRef = useRef<HTMLDivElement>(null)
  const [highlightId, setHighlightId] = useState<string | null>(null)
  useImperativeHandle(ref, () => ({
    openCreate: () => {
      const id = addCustomModel()
      setHighlightId(id)
      requestAnimationFrame(() => {
        listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
      })
    },
  }), [addCustomModel])

  return (
    <div className="space-y-5">
      {/* ── ① 对话模型（主区）── */}
      <div>
        <div className="flex items-center gap-2 mb-2 px-1">
          <span className="text-[10px] uppercase tracking-wide text-zy-text-dim font-medium">对话模型</span>
          <span className="text-[10px] text-zy-text-dim">按 token 消耗积分</span>
        </div>
        <ModelSelect
          value={chatSelectValue}
          onChange={chatSelect}
          placeholder="选择对话模型"
          options={[
            { value: 'auto', label: 'Auto', suffix: '（智能选择）' },
            ...modeModels.map((m) => ({
              value: String(m.id),
              label: m.name,
              suffix: defaultModelId === m.id ? '（默认）' : undefined,
              badge: `${m.credit_multiplier}x`,
              badgeTone: 'multiplier' as const,
            })),
            ...(chatCustoms.length > 0
              ? chatCustoms.map((m) => ({
                  value: `custom:${m.id}`,
                  label: m.name,
                  badge: '直连',
                  badgeTone: 'neutral' as const,
                }))
              : []),
          ]}
        />
      </div>

      {/* 我的模型（BYOK 直连，折叠区）：接入你自己的 OpenAI 兼容对话模型，
          Key 不上传、不消耗积分 */}
      <div ref={listRef}>
        <Disclosure label={`我的模型${customModels.length > 0 ? `（${customModels.length}）` : ''}`} hint="直连你的 API，不消耗积分">
          {customModels.length === 0 ? (
            <div className="text-center text-xs text-zy-text-dim py-4 border border-dashed border-zy-border-soft rounded-lg">
              暂无模型，点击右上角「新增模型」接入你的 OpenAI 兼容对话模型
            </div>
          ) : (
            <div className="space-y-2">
              {customModels.map((m) => (
                <CustomModelCard
                  key={m.id}
                  model={m}
                  highlight={highlightId === m.id}
                  onHighlightDone={() => setHighlightId((h) => (h === m.id ? null : h))}
                />
              ))}
            </div>
          )}
        </Disclosure>
      </div>

      {/* ── ② 画板生成（次区）：生成类模型由平台提供，按次消耗积分 ── */}
      <div className="border-t border-zy-border-soft pt-4">
        <div className="flex items-center gap-2 mb-2 px-1">
          <span className="text-[10px] uppercase tracking-wide text-zy-text-dim font-medium">画板生成默认</span>
          <span className="text-[10px] text-zy-text-dim">平台提供，按次消耗积分</span>
        </div>
        <div className="space-y-2">
          {wfRows.map(({ kind, label }) => {
            const list = wfModelLists[kind]
            const current = defaults[kind]
            const backendDefault = wfDefaultModelIds[kind]
            const backendDefaultName = backendDefault
              ? list.find((m) => m.id === backendDefault)?.name ?? `#${backendDefault}`
              : null
            return (
              <div key={kind} className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-xs text-zy-text-soft">{label}</span>
                <ModelSelect
                  className="flex-1"
                  value={current ?? ''}
                  onChange={(v) => {
                    if (kind === 'text') setDefaultTextModel(v || null)
                    else setDefaultMediaModel(kind, v || null)
                  }}
                  placeholder="后台默认"
                  options={[
                    {
                      value: '',
                      label: '后台默认',
                      suffix: backendDefaultName ? `（${backendDefaultName}）` : '（未配置）',
                    },
                    ...list
                      .filter((m) => m.id !== backendDefault)
                      .map((m) => ({ value: String(m.id), label: m.name })),
                  ]}
                />
              </div>
            )
          })}
        </div>
        <p className="mt-2 px-1 text-[10px] text-zy-text-dim">
          画板生成节点未指定模型时使用此处的默认；选「后台默认」即跟随管理后台配置。
        </p>
      </div>
    </div>
  )
})

/** 自定义模型卡片（原 CustomModelTab 内联卡片抽出为独立组件，支持高亮定位） */
function CustomModelCard({
  model,
  highlight,
  onHighlightDone,
}: {
  model: ReturnType<typeof useSettingsStore.getState>['customModels'][number]
  highlight: boolean
  onHighlightDone: () => void
}) {
  const updateCustomModel = useSettingsStore((s) => s.updateCustomModel)
  const removeCustomModel = useSettingsStore((s) => s.removeCustomModel)
  const upd = (patch: Partial<typeof model>) => updateCustomModel(model.id, patch)
  // 高亮淡出（header 新增模型后定位到卡片）
  useEffect(() => {
    if (!highlight) return
    const t = window.setTimeout(onHighlightDone, 1600)
    return () => window.clearTimeout(t)
  }, [highlight, onHighlightDone])

  // 测试连接（P1 UI 优化 2026-11-02）：主进程直发一次 1-token 探测请求，
  // 实时反馈连通性/延迟/网关侧模型名——配置错误当场可见，不用发消息试错
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle')
  const [testDetail, setTestDetail] = useState('')
  const canTest = model.model.trim() && model.baseUrl.trim()
  const runTest = async () => {
    if (!canTest || testState === 'testing') return
    setTestState('testing')
    setTestDetail('')
    const api = (window as { desktopAPI?: { llmTestChat?: (cfg: { baseUrl: string; apiKey: string; model: string; kind?: string }) => Promise<{ ok: boolean; latency_ms?: number; detail?: string }> } }).desktopAPI
    if (!api?.llmTestChat) {
      setTestState('fail')
      setTestDetail('测试仅支持桌面端')
      return
    }
    const result = await api.llmTestChat({ baseUrl: model.baseUrl, apiKey: model.apiKey, model: model.model, kind: 'chat' })
    if (result.ok) {
      setTestState('ok')
      setTestDetail(result.detail ?? '连通正常')
    } else {
      setTestState('fail')
      setTestDetail(result.detail ?? '连接失败')
    }
  }

  return (
    <div
      className={`rounded-lg border p-3 space-y-2.5 transition-colors ${
        highlight ? 'border-zy-accent/70 bg-zy-accent/5' : 'border-zy-border-soft'
      }`}
    >
      <div className="flex items-center gap-2">
        <input
          className="input h-7 flex-1 text-xs font-medium"
          placeholder="显示名称，如：我的 GPT-4o"
          value={model.name}
          onChange={(e) => upd({ name: e.target.value })}
        />
        <button
          onClick={runTest}
          disabled={!canTest || testState === 'testing'}
          className={`shrink-0 rounded-md border px-2 py-1 text-[11px] transition-colors ${
            testState === 'ok'
              ? 'border-zy-green/50 text-zy-green'
              : testState === 'fail'
                ? 'border-red-400/50 text-red-400'
                : 'border-zy-border text-zy-text-soft hover:border-zy-accent/60 hover:text-zy-text disabled:opacity-40'
          }`}
          title="直连测试：发一次 1-token 探测请求验证配置"
        >
          {testState === 'testing' ? '测试中…' : testState === 'ok' ? '已连通' : testState === 'fail' ? '失败' : '测试连接'}
        </button>
        <button
          onClick={() => removeCustomModel(model.id)}
          className="shrink-0 rounded-md p-1.5 text-zy-text-dim hover:text-red-400 hover:bg-red-400/10"
          title="删除"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
      {testDetail && (
        <div
          className={`text-[11px] rounded-md px-2 py-1 ${
            testState === 'ok' ? 'text-zy-green bg-zy-green/5' : 'text-red-400 bg-red-400/5'
          }`}
        >
          {testDetail}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <input
          className="input h-7 text-xs"
          placeholder="模型名，如 gpt-4o"
          value={model.model}
          onChange={(e) => upd({ model: e.target.value })}
        />
        <input
          className="input h-7 text-xs"
          placeholder="Base URL，如 https://api.openai.com/v1"
          value={model.baseUrl}
          onChange={(e) => upd({ baseUrl: e.target.value })}
        />
      </div>
      <input
        type="password"
        className="input h-7 w-full text-xs"
        placeholder="API Key，sk-..."
        value={model.apiKey}
        onChange={(e) => upd({ apiKey: e.target.value })}
      />
      {/* 上下文窗口/输出上限（对话模型参数） */}
        <div className="grid grid-cols-2 gap-3 pt-1">
          <div>
            <label className="mb-1 block text-[11px] text-zy-text-dim">上下文窗口（Token）· 输入</label>
            <input
              type="number"
              min={0}
              step={1000}
              className="input h-7 text-xs"
              placeholder="留空使用默认值"
              value={model.contextWindow || ''}
              onChange={(e) => upd({ contextWindow: Math.max(0, Number(e.target.value) || 0) })}
            />
            <div className="mt-1.5 flex gap-1.5">
              {[128000, 256000, 512000, 1048576].map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => upd({ contextWindow: v })}
                  className={`rounded-pill border px-2 py-0.5 text-[10px] transition-colors ${
                    model.contextWindow === v
                      ? 'border-zy-accent/70 bg-zy-accent/10 text-zy-accent'
                      : 'border-zy-border text-zy-text-dim hover:border-zy-accent/50 hover:text-zy-text'
                  }`}
                >
                  {v >= 1048576 ? '1M' : `${Math.round(v / 1024)}k`}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-zy-text-dim">输出</label>
            <input
              type="number"
              min={0}
              step={1024}
              className="input h-7 text-xs"
              placeholder="留空使用默认值"
              value={model.maxTokens || ''}
              onChange={(e) => upd({ maxTokens: Math.max(0, Number(e.target.value) || 0) })}
            />
            <div className="mt-1.5 flex gap-1.5">
              {[4096, 16384, 32768, 131072].map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => upd({ maxTokens: v })}
                  className={`rounded-pill border px-2 py-0.5 text-[10px] transition-colors ${
                    model.maxTokens === v
                      ? 'border-zy-accent/70 bg-zy-accent/10 text-zy-accent'
                      : 'border-zy-border text-zy-text-dim hover:border-zy-accent/50 hover:text-zy-text'
                  }`}
                >
                  {v >= 131072 ? '128k' : `${Math.round(v / 1024)}k`}
                </button>
              ))}
            </div>
          </div>
        </div>
    </div>
  )
}

function PrivacyTab() {
  // P5② 遥测开关（默认关）：匿名指标每日上报；崩溃本地留痕不受开关控制
  const [telemetryOn, setTelemetryOn] = useState(isTelemetryEnabled())
  const [metricsSummary] = useState(getLocalMetricsSummary)

  return (
    <div className="space-y-4 text-sm">
      <div className="bg-zy-green/10 border border-zy-green/30 rounded-lg p-3">
        <div className="flex items-center gap-2 text-zy-green font-medium mb-1">
          <Shield className="w-4 h-4" />
          隐私承诺
        </div>
        <ul className="text-xs text-zy-text-soft space-y-1 mt-2">
          <li>• 代码永不离开本地（仅向用户配置的 LLM Provider 发送 Prompt + 上下文摘要）</li>
          <li>• 无账号级追踪、无数据分析</li>
          <li>• API Key 存储于本地</li>
          <li>• BYOK：用户自带密钥，成本可控</li>
        </ul>
      </div>

      <Section title="诊断数据（匿名遥测）" icon={<Activity className="w-3.5 h-3.5" />}>
        <div className="space-y-2">
          <Toggle
            label="匿名诊断数据上报"
            desc="每日一次上报匿名使用指标（工具成功率、任务步数、补全接受率、崩溃计数），帮助改进产品稳定性"
            value={telemetryOn}
            onChange={(v) => { setTelemetryOn(v); setTelemetryEnabled(v) }}
          />
          <div className="text-[11px] text-zy-text-dim leading-relaxed bg-zy-bg-elev rounded-md p-2 space-y-0.5">
            <p>• 绝不上报：Prompt 内容、文件内容、文件路径、代码片段</p>
            <p>• 崩溃详情只保留错误类型与首行摘要，且只存本地日志</p>
            <p>• 匿名安装 id，不关联账号；关闭后指标仅保留在本机</p>
            <p className="pt-1 border-t border-zy-border-soft/60 mt-1">
              本机当前聚合：{metricsSummary.tasks} 个任务 / {metricsSummary.crashes} 次异常记录
              {metricsSummary.completionRate !== null && ` / 补全接受率 ${metricsSummary.completionRate}%`}
            </p>
          </div>
        </div>
      </Section>

      <div className="bg-zy-bg-elev rounded-lg p-3">
        <div className="text-xs font-medium mb-1">本地日志</div>
        <p className="text-xs text-zy-text-soft leading-relaxed">
          工具调用与崩溃日志保留在本机 <code className="px-1 py-0.5 bg-zy-bg rounded text-zy-cyan">~/.zhiyaow/logs</code>（7 天，自动脱敏密钥），
          可在日志视图一键导出报障，不主动上传。
        </p>
      </div>
    </div>
  )
}

function Section({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="text-xs font-semibold text-zy-text mb-2 flex items-center gap-1.5">
        {icon}
        {title}
      </h3>
      {children}
    </div>
  )
}

function Toggle({ label, desc, value, onChange }: { label: string; desc: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between">
      <div>
        <div className="text-xs text-zy-text">{label}</div>
        <div className="text-xs text-zy-text-dim">{desc}</div>
      </div>
      <button
        onClick={() => onChange(!value)}
        className={`w-9 h-5 rounded-full transition-colors relative ${value ? 'bg-zy-accent' : 'bg-zy-bg-elev'}`}
      >
        <span
          className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
            value ? 'translate-x-[18px]' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  )
}
