import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { ThemeName, AccentName, LLMProvider, ServerModel } from '@/types'
import { PROVIDERS, getProvider } from '@/lib/llm'
import { normalizeTheme, normalizeAccent } from '@/lib/theme'
import { DEFAULT_LLM, API_BASE_URL } from '@/config/app'
import { useAuthStore } from '@/store/useAuthStore'

/** ===== API Key safeStorage 加密（P1 bugfix 2026-11-02）=====
 *  自定义模型 apiKey 此前明文落 localStorage——任何本机进程可读（隐私页却承诺
 *  "API Key 存储于本地"加密）。照 useAuthStore token 的 enc: 模式加密：
 *  写入时 customModels[*].apiKey 逐条加密加前缀；读取时解密还原。
 *  safeStorage 不可用（网页版/开发早期）降级明文，行为不回退。
 */
const ENC_PREFIX = 'enc:'

interface DesktopAPISafeStorage {
  safeStorageEncrypt?: (plaintext: string) => Promise<string | null>
  safeStorageDecrypt?: (ciphertext: string) => Promise<string | null>
}
function getDesktopAPI(): DesktopAPISafeStorage | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as { desktopAPI?: DesktopAPISafeStorage }).desktopAPI ?? null
}

const encryptedSettingsStorage = createJSONStorage(() => ({
  getItem: async (name: string): Promise<string | null> => {
    const raw = localStorage.getItem(name)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      const models = parsed?.state?.customModels
      const api = getDesktopAPI()
      if (Array.isArray(models) && api?.safeStorageDecrypt) {
        let changed = false
        for (const m of models) {
          const k = m?.apiKey
          if (typeof k === 'string' && k.startsWith(ENC_PREFIX)) {
            const dec = await api.safeStorageDecrypt(k.slice(ENC_PREFIX.length))
            if (dec !== null) { m.apiKey = dec; changed = true }
            else { m.apiKey = ''; changed = true } // 解密失败（密钥链变更）：清空重填
          }
        }
        if (changed) return JSON.stringify(parsed)
      }
      return raw
    } catch {
      return raw
    }
  },
  setItem: async (name: string, value: string): Promise<void> => {
    try {
      const parsed = JSON.parse(value)
      const models = parsed?.state?.customModels
      const api = getDesktopAPI()
      if (Array.isArray(models) && api?.safeStorageEncrypt) {
        const encPromises = models.map(async (m: { apiKey?: unknown }) => {
          const k = m.apiKey
          if (typeof k === 'string' && k && !k.startsWith(ENC_PREFIX)) {
            const enc = await api.safeStorageEncrypt!(k)
            if (enc !== null) m.apiKey = ENC_PREFIX + enc
          }
        })
        await Promise.all(encPromises)
        localStorage.setItem(name, JSON.stringify(parsed))
        return
      }
      localStorage.setItem(name, value)
    } catch {
      localStorage.setItem(name, value)
    }
  },
  removeItem: async (name: string): Promise<void> => {
    localStorage.removeItem(name)
  },
}))

/** 自定义模型用途：chat=主对话模型 / text|image|video|audio=工作流节点直连（免计费） */
export type CustomModelKind = 'chat' | 'text' | 'image' | 'video' | 'audio'

/** 用户自定义模型（扁平结构：一条 = 一个直连端点，与后台 ModelConfig 同构） */
interface CustomModel {
  id: string
  name: string
  model: string
  baseUrl: string
  apiKey: string
  provider: LLMProvider
  /** 模型用途：主对话 or 工作流某类节点直连 */
  modelType: CustomModelKind
  /** 上下文窗口（token）：前端上下文占用率/预算计算用，默认 128000 */
  contextWindow: number
  /** 单次生成上限（输出 token），默认 16384；后端按此 cap */
  maxTokens: number
}

/** 应用外壳形态（历史遗留类型）：legacy = 已删除的 Work/Code/Design 三模式；
 *  现统一画板工作台为唯一外壳，ShellMode 恒为 'canvas'，仅持久化迁移逻辑还引用 */
export type ShellMode = 'legacy' | 'canvas'

interface SettingsState {
  theme: ThemeName
  /** 强调色预设（紫/蓝/青/橙） */
  accentColor: AccentName
  fontSize: number
  wordWrap: boolean
  /** P0：AI 代码补全开关（默认关——远端链路 1-2s 落鸡肋区，链路提速后可在设置页打开）+ 触发延迟 ms（300-800） */
  aiCompletionEnabled: boolean
  aiCompletionDebounceMs: number

  /** 从后端获取的模型列表 */
  serverModels: ServerModel[]
  /** 当前选择的模型 ID（数字为后端模型，'custom' 为自定义模型，'auto' 为智能选择） */
  selectedModelId: number | 'custom' | 'auto' | null
  /** 默认模型 ID（后端返回的默认模型） */
  defaultModelId: number | null
  /** 全局默认媒体模型 ID（画板生图/视频/音频用，画板级默认优先于全局） */
  defaultImageModelId: string | null
  defaultVideoModelId: string | null
  defaultAudioModelId: string | null
  /** 工作流文本节点默认模型 ID（chat 类模型；画板 text 节点预填） */
  defaultTextModelId: string | null
  /** 用户自定义模型列表（扁平：每条带 modelType 指明用途） */
  customModels: CustomModel[]
  /** 当前用于主对话的自定义模型 id（selectedModelId==='custom' 时生效） */
  activeChatCustomId: string | null
  /** 项目级模型记忆（多项目隔离 2026-10-30）：rootPath → 该项目上次用的模型。
   *  切项目时归档/恢复主对话模型选择（selectedModelId + activeChatCustomId），
   *  未记录的项目沿用全局当前值 */
  projectModelMemory: Record<string, { selectedModelId: number | 'custom' | 'auto' | null; activeChatCustomId: string | null }>
  /** 归档当前模型选择到旧项目，恢复目标项目的模型选择（openProject 调用） */
  switchProjectModel: (fromRoot: string | null, toRoot: string) => void
  /** 移除项目模型记忆（closeProject 调用） */
  dropProjectModel: (rootPath: string) => void
  /** 后台配置的工作流各类型默认模型 id（by-type 接口的 default_model_id） */
  wfDefaultModelIds: Partial<Record<'text' | 'image' | 'video' | 'audio', number | null>>

  /** 是否已从后端加载模型配置 */
  modelsLoaded: boolean

  onboardingCompleted: boolean

  setTheme: (t: ThemeName) => void
  setAccentColor: (a: AccentName) => void
  setFontSize: (n: number) => void
  setWordWrap: (v: boolean) => void
  setAiCompletionEnabled: (v: boolean) => void
  setAiCompletionDebounceMs: (n: number) => void
  /** 设置当前选择的模型 */
  setSelectedModel: (id: number | 'custom' | 'auto') => void
  /** 设置全局默认媒体模型（画板生图/视频/音频用） */
  setDefaultMediaModel: (kind: 'image' | 'video' | 'audio', modelId: string | null) => void
  /** 设置工作流文本节点默认模型 */
  setDefaultTextModel: (modelId: string | null) => void
  /** 新增自定义模型（返回新条目 id） */
  addCustomModel: () => string
  /** 更新自定义模型 */
  updateCustomModel: (id: string, patch: Partial<CustomModel>) => void
  /** 删除自定义模型 */
  removeCustomModel: (id: string) => void
  /** 设置当前主对话用的自定义模型 */
  setActiveChatCustomId: (id: string | null) => void
  /** 拉取后台工作流各类型默认模型 id（by-type 接口；设置页/执行预填用） */
  fetchWfDefaultModelIds: () => Promise<void>
  /** 解析某类型工作流节点的默认模型 id（前台设置默认 > 后台组内默认 > 自定义直连） */
  resolveWfDefaultModelId: (kind: 'text' | 'image' | 'video' | 'audio') => string | null
  completeOnboarding: () => void

  /** 从后端 API 获取模型列表（登录后调用） */
  fetchServerModels: () => Promise<void>
  /** 获取系统默认模型（未登录时调用） */
  fetchSystemDefaultModels: () => Promise<void>

  /** 获取当前选中模型的请求参数 */
  resolveModel: () => {
    provider: LLMProvider
    model: string
    baseUrl: string
    apiKey: string
    temperature?: number
  } | null
}

/** 将后端 provider 字段映射为前端 LLMProvider 类型 */
function mapProvider(provider: string): LLMProvider {
  const mapping: Record<string, LLMProvider> = {
    openai: 'openai',
    anthropic: 'anthropic',
    deepseek: 'deepseek',
    google: 'google',
    mistral: 'mistral',
    ollama: 'ollama',
    lmstudio: 'lmstudio',
  }
  return mapping[provider] ?? 'custom'
}

/** 新自定义模型条目默认值。
 *  2026-11-03 架构收缩：自定义模型仅保留对话类（工作流生成类退役——画板
 *  生成走后台模型计费闭环）。kind 参数保留仅为类型兼容，恒按 chat 建。 */
function newCustomModel(_kind?: CustomModelKind): CustomModel {
  return {
    id: `cm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: '自定义对话模型',
    model: '',
    baseUrl: '',
    apiKey: '',
    provider: 'custom',
    modelType: 'chat',
    contextWindow: 128000,
    maxTokens: 16384,
  }
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => ({
      theme: 'zhiyaow-dark',
      accentColor: 'purple',
      fontSize: 13,
      wordWrap: false,
      // AI 补全默认关闭（2026-10-29 决策）：远端后端 + LLM 中转链路端到端 1-2s，
      // 落在补全价值的鸡肋区；产品 agent 优先，手敲比例低。
      // 功能保留（开关/延迟/related 上下文/预热优化全在），后续链路提速后可在设置页打开
      aiCompletionEnabled: false,
      aiCompletionDebounceMs: 300,

      serverModels: [],
      selectedModelId: null,
      defaultModelId: null,
      defaultImageModelId: null,
      defaultVideoModelId: null,
      defaultAudioModelId: null,
      defaultTextModelId: null,
      customModels: [],
      activeChatCustomId: null,
      projectModelMemory: {},
      switchProjectModel: (fromRoot, toRoot) => {
        if (fromRoot === toRoot) return
        set((s) => {
          const memory = { ...s.projectModelMemory }
          // 归档旧项目（顶层是激活项目的现场）
          if (fromRoot) {
            memory[fromRoot] = {
              selectedModelId: s.selectedModelId,
              activeChatCustomId: s.activeChatCustomId,
            }
          }
          // 恢复目标项目（无记录 = 沿用全局当前值，不强行清空）
          const target = memory[toRoot]
          if (!target) return { projectModelMemory: memory }
          return {
            projectModelMemory: memory,
            selectedModelId: target.selectedModelId,
            activeChatCustomId: target.activeChatCustomId,
          }
        })
      },
      dropProjectModel: (rootPath) =>
        set((s) => {
          const { [rootPath]: _drop, ...rest } = s.projectModelMemory
          return { projectModelMemory: rest }
        }),
      wfDefaultModelIds: {},

      modelsLoaded: false,

      onboardingCompleted: true,

      setTheme: (t) => set({ theme: t }),
      setAccentColor: (a) => set({ accentColor: a }),
      setFontSize: (n) => set({ fontSize: Math.max(10, Math.min(n, 24)) }),
      setWordWrap: (v) => set({ wordWrap: v }),
      setAiCompletionEnabled: (v) => set({ aiCompletionEnabled: v }),
      setAiCompletionDebounceMs: (n) => set({ aiCompletionDebounceMs: Math.max(300, Math.min(n, 800)) }),
      setSelectedModel: (id) => set({ selectedModelId: id }),
      setDefaultMediaModel: (kind, modelId) =>
        set(
          kind === 'image'
            ? { defaultImageModelId: modelId }
            : kind === 'video'
              ? { defaultVideoModelId: modelId }
              : { defaultAudioModelId: modelId },
        ),
      setDefaultTextModel: (modelId) => set({ defaultTextModelId: modelId }),
      addCustomModel: () => {
        const m = newCustomModel('chat')
        set((s) => ({ customModels: [...s.customModels, m] }))
        return m.id
      },
      updateCustomModel: (id, patch) =>
        set((s) => ({
          customModels: s.customModels.map((m) => (m.id === id ? { ...m, ...patch } : m)),
        })),
      removeCustomModel: (id) =>
        set((s) => {
          // 悬空引用清理（P1 bugfix 2026-11-02）：defaultXxxModelId 存 custom:<id> 形态，
          // 删除该条后不清理 → 下拉显示空值且画板节点解析落空。统一回退后台默认。
          const dangling = `custom:${id}`
          const clearIfDangling = (v: string | null) => (v === dangling ? null : v)
          return {
            customModels: s.customModels.filter((m) => m.id !== id),
            activeChatCustomId: s.activeChatCustomId === id ? null : s.activeChatCustomId,
            defaultTextModelId: clearIfDangling(s.defaultTextModelId),
            defaultImageModelId: clearIfDangling(s.defaultImageModelId),
            defaultVideoModelId: clearIfDangling(s.defaultVideoModelId),
            defaultAudioModelId: clearIfDangling(s.defaultAudioModelId),
          }
        }),
      setActiveChatCustomId: (id) => set({ activeChatCustomId: id }),
      fetchWfDefaultModelIds: async () => {
        // by-type 接口 2026-10 起必须登录（get_current_user）：未登录直接跳过，
        // 避免四连 401 噪音；各类型视为未配置默认（resolveWfDefaultModelId 自行降级）
        const token = useAuthStore.getState().token
        if (!token) {
          set({ wfDefaultModelIds: {} })
          return
        }
        try {
          const kinds = ['text', 'image', 'video', 'audio'] as const
          const results = await Promise.all(
            kinds.map(async (k) => {
              // 各类型直接查同名字段（text=工作流文本模型，与节点下拉/自定义模型分类同口径）
              const res = await fetch(`${API_BASE_URL}/api/client/models/by-type?type=${k}`, {
                headers: { Authorization: `Bearer ${token}` },
              })
              if (!res.ok) return [k, null] as const
              const json = await res.json()
              return [k, (json.data?.default_model_id ?? null) as number | null] as const
            }),
          )
          set({ wfDefaultModelIds: Object.fromEntries(results) })
        } catch {
          // 后端不可用时保持空映射（各类型视为未配置默认）
        }
      },
      resolveWfDefaultModelId: (kind) => {
        const s = get()
        const local =
          kind === 'text' ? s.defaultTextModelId
          : kind === 'image' ? s.defaultImageModelId
          : kind === 'video' ? s.defaultVideoModelId
          : s.defaultAudioModelId
        if (local) return local
        const backend = s.wfDefaultModelIds[kind]
        if (backend != null) return String(backend)
        // 自定义工作流模型已退役（2026-11-03）：生成节点恒用后台模型
        return null
      },
      completeOnboarding: () => set({ onboardingCompleted: true }),

      fetchServerModels: async () => {
        const token = useAuthStore.getState().token
        if (!token) return

        try {
          const res = await fetch(`${API_BASE_URL}/api/client/models/default`, {
            headers: { Authorization: `Bearer ${token}` },
          })
          if (!res.ok) return
          const json = await res.json()
          const data = json.data as {
            models: ServerModel[]
            default_model: ServerModel | null
          }
          if (!data?.models) return

          const defaultId = data.default_model?.id ?? data.models[0]?.id ?? null
          set((s) => ({
            serverModels: data.models,
            defaultModelId: defaultId,
            selectedModelId: s.selectedModelId ?? defaultId,
            modelsLoaded: true,
          }))
          // 顺带拉取工作流各类型默认（执行预填用；失败静默）
          void get().fetchWfDefaultModelIds()
        } catch {
          // 后端不可用时静默降级到本地配置
        }
      },

      fetchSystemDefaultModels: async () => {
        // 10 秒超时：避免后端无响应时 fetch 永远 pending（启动卡死）
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 10000)
        try {
          const res = await fetch(`${API_BASE_URL}/api/client/models/system-default`, {
            signal: ctrl.signal,
          })
          if (!res.ok) return
          const json = await res.json()
          const data = json.data as {
            models: ServerModel[]
            default_model: ServerModel | null
          }
          if (!data?.models) return

          const defaultId = data.default_model?.id ?? data.models[0]?.id ?? null
          set((s) => ({
            serverModels: data.models,
            defaultModelId: defaultId,
            selectedModelId: s.selectedModelId ?? defaultId,
            modelsLoaded: true,
          }))
        } catch {
          // 后端不可用时静默降级
        } finally {
          clearTimeout(timer)
        }
      },

      resolveModel: () => {
        const state = get()
        const id = state.selectedModelId

        // 自定义模型（激活条目）
        if (id === 'custom') {
          const cm = state.customModels.find((m) => m.id === state.activeChatCustomId)
          if (cm) {
            return {
              provider: cm.provider,
              model: cm.model,
              baseUrl: cm.baseUrl,
              apiKey: cm.apiKey,
            }
          }
          return null
        }

        // Auto 智能选择模式（对标 TraeWork Auto）：自动路由到合适的模型
        // 策略：优先选默认模型；若无默认则选倍率最低的（性价比最高）
        // 模式过滤由后端 chat_stream 根据 ModelConfig.allowed_modes 处理，前端无需重复
        if (id === 'auto') {
          const autoModel = state.serverModels.find((m) => m.id === state.defaultModelId)
            ?? state.serverModels.sort((a, b) => (a.credit_multiplier ?? 1) - (b.credit_multiplier ?? 1))[0]
            ?? state.serverModels[0]
          if (autoModel) {
            return {
              provider: mapProvider(autoModel.provider),
              model: autoModel.model_name,
              baseUrl: autoModel.base_url,
              apiKey: '',
              temperature: autoModel.temperature,
            }
          }
        }

        // 后端模型（API Key 由后端 chat_stream 内部从数据库读取，前端不持有）
        if (id !== null && id !== 'auto') {
          const model = state.serverModels.find((m) => m.id === id)
          if (model) {
            return {
              provider: mapProvider(model.provider),
              model: model.model_name,
              baseUrl: model.base_url,
              apiKey: '',
              temperature: model.temperature,
            }
          }
        }

        // 兜底：使用内置默认配置
        return {
          provider: 'custom' as LLMProvider,
          model: DEFAULT_LLM.model,
          baseUrl: DEFAULT_LLM.baseUrl,
          apiKey: DEFAULT_LLM.apiKey,
        }
      },
    }),
    {
      name: 'zhiyaow-settings',
      version: 11,
      // API Key safeStorage 加密：写入加密/读取解密（见文件头注释）
      storage: encryptedSettingsStorage,
      migrate: (persisted, version) => {
        const s = (persisted ?? {}) as Partial<SettingsState>
        // 主题现有三档：日间 github-light / 夜间 zhiyaow-dark / 跟随系统 auto
        // 强调色新增 mono（黑白灰），默认使用 mono；旧版本紫色/非法值统一回落 mono
        // 旧版本遗留的主题值（github-dark/tokyo-night/dracula/one-dark/mono）统一归一化为夜间
        s.theme = normalizeTheme(s.theme as string | undefined)
        if (version < 5) {
          return {
            theme: s.theme,
            accentColor: normalizeAccent(s.accentColor as string | undefined),
            fontSize: s.fontSize ?? 13,
            wordWrap: s.wordWrap ?? false,
            aiCompletionEnabled: s.aiCompletionEnabled ?? false,
            aiCompletionDebounceMs: s.aiCompletionDebounceMs ?? 300,
            serverModels: [],
            selectedModelId: null,
            defaultModelId: null,
            defaultImageModelId: null,
            defaultVideoModelId: null,
            defaultAudioModelId: null,
            defaultTextModelId: null,
            customModels: [],
            activeChatCustomId: null,
            modelsLoaded: false,
            onboardingCompleted: true,
          }
        }
        // v6 → v7: 移除 selectedModelByMode（改为后端 allowed_modes 统一配置）
        if (version < 7) {
          const { selectedModelByMode: _dropped, ...rest } = s as Record<string, unknown>
          Object.assign(s, rest as Partial<SettingsState>)
        }
        // v10 → v11: 批次 D 移除旧三模式外壳——丢弃 shellMode 持久化字段
        // （v9→v10 的「统一切 canvas」迁移随之完成历史使命）
        if (version < 11) {
          delete (s as Record<string, unknown>).shellMode
        }
        return s as SettingsState
      },
      // 合并持久化数据时同样归一化主题（version=5 直通 migrate 之外的场景）
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<SettingsState> & {
          customModel?: Record<string, unknown>
        }
        // 旧版单条 customModel（无 modelType）迁移为列表形态：仅迁移主配置（chat）。
        // 2026-11-03 架构收缩：工作流生成类自定义模型退役——存量非 chat 条目
        // 一律过滤（画板生成恒用后台模型计费）
        let customModels: CustomModel[] = Array.isArray(p.customModels)
          ? p.customModels
              .filter((m) => (m.modelType ?? 'chat') === 'chat')
              .map((m) => ({
                ...newCustomModel('chat'),
                ...m,
                modelType: 'chat' as const,
                contextWindow: Number(m.contextWindow) >= 0 ? Number(m.contextWindow) : 128000,
                maxTokens: Number(m.maxTokens) >= 0 ? Number(m.maxTokens) : 16384,
              }))
          : []
        if (p.customModel && typeof p.customModel === 'object' && (p.customModel as { model?: string }).model) {
          const old = p.customModel as {
            name?: string; model: string; baseUrl?: string; apiKey?: string
            provider?: LLMProvider; contextWindow?: number; maxTokens?: number
            subModels?: Record<string, { model?: string; baseUrl?: string; apiKey?: string; inheritKey?: boolean }>
          }
          const chat = {
            ...newCustomModel('chat'),
            name: old.name || '自定义对话模型',
            model: old.model,
            baseUrl: old.baseUrl || '',
            apiKey: old.apiKey || '',
            provider: old.provider || 'custom',
            contextWindow: Number(old.contextWindow) >= 0 ? Number(old.contextWindow) : 128000,
            maxTokens: Number(old.maxTokens) >= 0 ? Number(old.maxTokens) : 16384,
          }
          customModels = [chat, ...customModels]
          // 旧 subModels（text/image/video/audio）不再迁移——生成类自定义已退役
        }
        return {
          ...current,
          ...p,
          aiCompletionEnabled: p.aiCompletionEnabled ?? false,
          aiCompletionDebounceMs: p.aiCompletionDebounceMs ?? 300,
          theme: normalizeTheme(p.theme as string | undefined),
          accentColor: normalizeAccent(p.accentColor as string | undefined),
          customModels,
        }
      },
      partialize: (s) => ({
        theme: s.theme,
        accentColor: s.accentColor,
        fontSize: s.fontSize,
        wordWrap: s.wordWrap,
        aiCompletionEnabled: s.aiCompletionEnabled,
        aiCompletionDebounceMs: s.aiCompletionDebounceMs,
        serverModels: s.serverModels,
        selectedModelId: s.selectedModelId,
        defaultModelId: s.defaultModelId,
        defaultImageModelId: s.defaultImageModelId,
        defaultVideoModelId: s.defaultVideoModelId,
        defaultAudioModelId: s.defaultAudioModelId,
        defaultTextModelId: s.defaultTextModelId,
        customModels: s.customModels,
        activeChatCustomId: s.activeChatCustomId,
        modelsLoaded: s.modelsLoaded,
        onboardingCompleted: s.onboardingCompleted,
      }),
    },
  ),
)

export { PROVIDERS, getProvider }
