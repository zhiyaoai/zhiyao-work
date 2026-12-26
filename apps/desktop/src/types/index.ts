// Zhiyao Work 全局类型定义

/** 文件树节点 */
export interface FileNode {
  name: string
  path: string // 相对项目根的路径
  kind: 'file' | 'dir'
  children?: FileNode[]
  size?: number
}

/** 打开的编辑器标签页 */
export interface EditorTab {
  path: string
  name: string
  dirty: boolean
}

/** AI 文件变更类型 */
export type FileChangeType = 'create' | 'edit' | 'delete'

/** AI 发起的文件变更记录（用于编辑器 Diff 可视化） */
export interface FileChange {
  /** 文件路径（项目相对路径） */
  path: string
  /** 变更类型 */
  type: FileChangeType
  /** 修改前内容（create 为空字符串） */
  oldContent: string
  /** 修改后内容（delete 为空字符串） */
  newContent: string
  /** 删除前二进制快照（base64，第六十三轮 P1）：delete 类型且文件为二进制
   *  （docx/xlsx/图片等）时捕获——文本 readFile 读二进制会得到乱码，写回即损坏，
   *  恢复必须走 base64 通道。文本文件不设此字段 */
  oldBase64?: string
  /** 变更时间戳 */
  timestamp: number
  /** 用户是否已查看过 diff（用于未读标记） */
  viewed: boolean
}

/** 视图模式 */
export type SidebarView = 'explorer' | 'search' | 'git' | 'settings-quick'
export type BottomView = 'terminal' | 'output' | 'problems'

/**
 * 右侧面板（RightPanel）顶部 Tab 标识
 * - task: 任务摘要（待办 / 上下文 / 文件树 / 文件编辑区）
 * - browser: 内置浏览器
 * - templates: 模板库（TemplateLibraryPanel）
 * - skills: 技能系统（SkillPanel）
 * - agents: 智能体管理（AgentPanel）
 * - mcp: MCP 目录（McpCatalogPanel）
 * - search: 全局搜索（SearchPanel，跨文件关键词/正则检索，点击结果定位行）
 *
 * 提升到全局 store 是为让 LeftSidebar 导航项可直达 RightPanel 对应 Tab
 * （对标 Trae Work 左侧导航点击即切右侧面板）。
 */
export type PanelTab = 'task' | 'browser' | 'templates' | 'skills' | 'agents' | 'mcp' | 'terminal' | 'workflow' | 'assets' | 'design-templates' | 'search'

/**
 * 右侧面板标签页实例（浏览器标签页模型）
 * - 任务摘要（task）固定存在、不可关闭；其余类型可开关
 * - browser 支持多开：每个实例独立 id，各自持有独立的 webview 状态
 */
export interface PanelTabInstance {
  /** 标签页实例唯一 id（task 固定为 'task'，其余为 `${kind}-${序号}`） */
  id: string
  /** 标签页类型 */
  kind: PanelTab
}

/**
 * 应用模式（批次 D 收敛后）：画板是唯一外壳，mode 恒为 'canvas'。
 * 历史值 'work'/'code'/'design' 仅存在于旧后端会话记录（Conversation.mode）
 * 与外部接口的 string 域中——前端类型域收窄为单值，编译器兜底防止死分支复活。
 */
export type AppMode = 'canvas'

/** Work 模式的能力区域标识 */
export type WorkCapability = 'docs' | 'search' | 'chart' | 'webpage'

/** AI 对话消息角色 */
export type ChatRole = 'user' | 'assistant' | 'system' | 'tool'

/** 对话模式：normal=省 token 模式（激进压缩），lossless=无损模式（保留完整上下文） */
export type ChatMode = 'normal' | 'lossless'

/**
 * 对话阶段状态机
 * - idle: 空闲，等待用户输入。新对话/中止/完成后回到此状态
 * - planning: 计划模式，引导 AI 先输出 ## 计划 小节
 * - executing: 执行阶段，AI 按计划调用工具执行
 * - done: 任务完成，循环已结束
 *
 * 每轮 callLLM 前根据 phase 动态拼装 system prompt，
 * 执行指令不进入 messages 数组，避免多轮后变成上下文噪声。
 */
export type ChatPhase = 'idle' | 'planning' | 'executing' | 'done'

/** AI 对话消息 */
export interface ChatMessage {
  id: string
  role: ChatRole
  content: string
  createdAt: number
  /** 思考过程（仅 assistant） */
  thinking?: string
  /** 工具调用 trace（UI 展示用） */
  toolCalls?: ToolCallTrace[]
  /** 引用的文件/片段 */
  references?: string[]
  /** 关联的计划 */
  plan?: PlanItem[]
  /** 状态 */
  status?: 'pending' | 'streaming' | 'done' | 'error' | 'interrupted'
  /** 本次对话消耗的积分（done 时后端返回，Zhiyao Work 独有成本可视化） */
  creditsConsumed?: number
  /** 本轮真实 token 用量（done 时后端返回，对标 Trae token_usage：预算追踪与占用展示） */
  lastUsage?: { prompt_tokens: number; completion_tokens: number }
  /** 标记为工具执行结果消息（显示样式不同） */
  isToolResult?: boolean
  /** 工具步骤（内嵌折叠展示，对标 Trae）：本条 AI 消息触发的工具调用 + 结果 */
  toolSteps?: ToolStep[]
  /** 流式期间工具调用参数生成进度（大参数透传，done 时清除）——治"转圈无反馈"盲区 */
  toolProgress?: { tool?: string; argsLen?: number }
  /** 长时间命令仍在运行的句柄（npm install / dev server 等），AI 不阻塞等待 */
  runningCommandHint?: { command: string; pid: number }[]
  /** 原生 FC：assistant 消息携带的工具调用（回传给 LLM 用） */
  fcToolCalls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  /** 原生 FC：tool 消息关联的工具调用 ID */
  fcToolCallId?: string
  /**
   * UI 不显示但发给 LLM 的消息（工具结果 / 守卫事实注入）
   * - 工具结果消息：role=tool 或 role=user，content 含 <tool_results>，AI 需要看到才能继续推理
   * - 守卫事实注入：解析失败回传 / 空响应事实 / token 预算 / 软上限 / 探索预算 / 同错复发指引
   * UI 渲染时过滤 internal=true 的消息；buildLLMMessages 不过滤（需发给 LLM）
  */
  internal?: boolean
  /**
   * 一次性 transient 指令消息：仅本轮生效，下一轮 buildLLMMessages 构建时丢弃。
   * 旧版 direction B 执行指令使用此标记；守卫事实注入（internal=true 但无 transient）
   * 需要跨轮可见，禁止误标——2026-09 P0 修复：旧过滤条件误杀全部事实注入
  */
  transient?: boolean
  /** w3-3 多模态：user 消息携带的图片（dataUrl 数组，粘贴/截图输入）。
   *  content 保持纯文本——图片走独立旁路字段，后端仅在协议序列化出口组装多模态格式 */
  images?: string[]
  /**
   * 用户长输入的存档路径（2026-09 对齐 Cursor 落盘引用架构）：
   * 发送时 >800 字的 user 消息原文写入项目 .zyctx/{id}.md（前端写盘走
   * 独立 API），压缩时截断标记带此路径——AI 随时 read_file 恢复全文，
   * 不可逆失忆变可恢复。无存档的消息保持旧行为（纯截断）
   */
  archivedPath?: string
  /**
   * P1-4 消息树：父消息的后端 DB id（服务端历史消息恢复时写入）。
   * 分支切换器按 parentId 定位兄弟分支；本轮新建消息无此字段。
   */
  serverParentId?: number
  /**
   * P1-4 消息树：同父兄弟数（含自身），后端 sibling_count 恢复。
   * >1 时 UI 渲染 ‹k/n› 分支切换器。
   */
  siblingCount?: number
  /**
   * P1-4 消息树：本条在兄弟中的序号（1-based，按 id 升序）。
   * ‹k/n› 切换器的 k。
   */
  siblingIndex?: number
  /**
   * P1-4 消息树：后端消息 DB id（server-{id} 的数字部分）。
   * 分支切换（switch-branch）需要以它为锚点。
   */
  serverId?: number
}

/**
 * 后端返回的消息结构（对齐后端 MessageOut schema）
 * - 由 loadConversation 接口返回，用于将后端历史消息映射为前端 ChatMessage
 * - role 仍为 string（后端可能扩展新角色，前端再做窄化）
 */
export interface ServerMessage {
  id: number
  role: string
  content: string
  created_at: string
  /** P1-4 消息树：父消息 ID（NULL=根节点） */
  parent_id?: number | null
  /** P1-4 消息树：同父兄弟数（含自身） */
  sibling_count?: number
  /** P1-4 消息树：本条在兄弟中的序号（1-based） */
  sibling_index?: number
  /** 元数据：思考过程 / 原生 FC 工具调用等（与后端约定） */
  metadata?: {
    thinking?: string
    fcToolCalls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
    /** w3-3 多模态：user 消息持久化的图片 dataUrl 数组（后端保存于 Message.metadata_.images） */
    images?: string[]
    /** P0-3：role=tool 消息关联的 FC 调用 ID（后端 _persist_tail_tool_messages 写入） */
    tool_call_id?: string
    /** P0-3：role=tool 消息的工具名 */
    tool_name?: string
    /** P0-3：role=tool 消息的执行成功标志 */
    success?: boolean
    /** P0-3：assistant 中止残篇标记（前端停止/断连时后端尽力保存） */
    aborted?: boolean
    /** P0-3：本条消息消耗积分（后端流后扣费写入） */
    creditsConsumed?: number
  }
}

/** 工具调用 trace */
export interface ToolCallTrace {
  id: string
  name: string
  args: Record<string, unknown>
  result?: string
  status: 'running' | 'done' | 'error'
}

/** 工具执行步骤（内嵌在 AI 消息内折叠展示，对标 Trae） */
export interface ToolStep {
  id: string
  tool: string
  /** 显示参数（路径 / 命令等） */
  arg?: string
  /** 执行摘要（如「创建文件成功」「命令成功」） */
  summary?: string
  /** 详细结果（用于展开时查看） */
  detail?: string
  /** interrupted: 用户点击停止时工具仍在执行，被中止（P0-2：stop 立即定性，防止结果回来覆盖） */
  status: 'running' | 'done' | 'error' | 'interrupted'
  /** 开始时间戳（ms，创建步骤时写入——运行中实时计时的真值源，组件 remount 不归零） */
  startedAt?: number
  /** 执行耗时（毫秒，done/error 时填，对标 Trae 工具卡片耗时展示） */
  durationMs?: number
  /**
   * 信任放行标记（run_command 专用）：
   * 当信任模式开启且命令原本为 modify 级、被自动放行时置 true，
   * UI 据此在命令展示处显示"信任放行"绿色徽章。
   */
  trustBypass?: boolean
}

/** 计划模式条目 */
export interface PlanItem {
  id: string
  text: string
  done: boolean
  /** 步骤状态（结构化进度跟踪） */
  status?: 'pending' | 'running' | 'done' | 'skipped'
}

/**
 * 命令审批模式（AI 执行命令的审批策略）
 * - manual: 手动审批（标准模式），modify 级命令逐条弹窗审批
 * - auto:   自动审批（信任模式），modify 级自动放行，dangerous 仍拦截
 * - full:   全部自动审批，所有命令可执行（含 dangerous），完全交给 AI
 */
export type ApprovalMode = 'manual' | 'auto' | 'full'

/** LLM 提供商 */
export type LLMProvider =
  | 'openai'
  | 'anthropic'
  | 'deepseek'
  | 'google'
  | 'mistral'
  | 'ollama'
  | 'lmstudio'
  | 'custom'

/** 模型配置 */
export interface ModelConfig {
  provider: LLMProvider
  model: string
  baseUrl?: string
  apiKey?: string
  temperature?: number
}

/** 后端返回的模型配置 */
export interface ServerModel {
  id: number
  name: string
  model_name: string
  provider: string
  base_url: string
  protocol: string
  /** 模型类型：chat=对话LLM / text=工作流文本节点 / image=文生图 / video=文生视频 / audio=音频生成 */
  model_type?: string
  is_default: boolean
  is_system_default: boolean
  /** 单次生成最大 token 数（输出上限），后端据此 cap LLM 请求的 max_tokens */
  max_tokens: number
  /** 模型上下文窗口大小（如 128000=128K），用于前端上下文占用率展示 */
  context_window: number
  temperature: number
  /** 积分消耗倍率（1.0=标准速度，0.5=半速，2.0=双倍消耗） */
  credit_multiplier: number
  /** 允许使用的模式：null/undefined=全部模式，['work','code']=仅指定模式可用 */
  allowed_modes?: string[] | null
  /** 是否支持原生 function calling（后端 supports_fc；false 时后端清空 tools，前端走文本标签协议） */
  supports_fc?: boolean
}

/** 主题：日间 GitHub Light / 夜间 Zhiyao Work Dark / 跟随系统 auto */
export type ThemeName = 'zhiyaow-dark' | 'github-light' | 'auto'
/** 解析后的实际主题（auto 已展开为日间/夜间） */
export type ResolvedTheme = 'zhiyaow-dark' | 'github-light'
/** 强调色预设（仅紫色系——与 demo 保持一致，其余强调色已移除） */
export type AccentName = 'purple'

/** Git 文件状态 */
export type GitStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'unchanged'

/** Git 变更条目 */
export interface GitChange {
  path: string
  status: GitStatus
  staged: boolean
  additions?: number
  deletions?: number
}

/** Git 提交记录 */
export interface GitCommit {
  oid: string
  message: string
  author: string
  email: string
  timestamp: number
  parents: string[]
}

/** 终端会话 */
export interface TerminalSession {
  id: string
  name: string
  cwd: string
}

/** AI 请求参数 */
export interface ChatRequestParams {
  messages: { role: ChatRole; content: string }[]
  context?: string
  stream?: boolean
}

/** Provider 元信息 */
export interface ProviderMeta {
  id: LLMProvider
  name: string
  docsUrl: string
  defaultBaseUrl?: string
  defaultModel?: string
  /** 是否走 OpenAI 兼容协议 */
  openAICompatible: boolean
}

/** 模板类型（内容模板库四类，对齐后端 TemplateKind Literal） */
export type TemplateKind = 'prompt' | 'work_doc' | 'code_repo' | 'design_graph'

/**
 * work_doc 变量表单项（"做同款"时弹表单收集用户输入，替换模板占位符）
 */
export interface WorkDocVariable {
  /** 变量名（对应模板中 {var} 占位符） */
  key: string
  /** 表单显示名 */
  label: string
  /** 表单控件类型 */
  type: 'text' | 'textarea' | 'number' | 'date' | 'select'
  /** 是否必填 */
  required?: boolean
  /** 占位提示 */
  placeholder?: string
  /** 默认值 */
  default?: string
  /** type=select 时的选项列表 */
  options?: string[]
}

/**
 * work_doc 文档内容模板包（对齐后端 payload 结构）
 * - md 模板：content 内联文本，做同款直接落盘
 * - docx/xlsx/pptx 模板：asset_url 服务端文件路径（GET /api/client/templates/{id}/asset 下载）
 */
export interface WorkDocPayload {
  /** 落盘文件名（含扩展名，支持 {var} 占位符） */
  file_name: string
  /** 文档类型 */
  file_type: 'md' | 'docx' | 'xlsx' | 'pptx'
  /** AI 填充指令（{var} 替换表单值，{file_path} 注入落盘路径） */
  fill_prompt: string
  /** 变量表单 */
  variables?: WorkDocVariable[]
  /** 内联文本内容（md 模板，与 asset_url 二选一） */
  content?: string
  /** 模板文件下载相对路径（二进制模板） */
  asset_url?: string
}

/**
 * code_repo 项目模板包（白名单 git 仓库，做同款 git clone 后引导安装运行）
 */
export interface CodeRepoPayload {
  /** git 仓库地址 */
  git_url: string
  /** 默认分支（空则用仓库默认） */
  default_branch?: string
  /** 安装命令（如 npm install） */
  install_command?: string
  /** 启动命令（如 npm run dev） */
  run_command?: string
  /** 管理端验证标记（白名单可信度） */
  verified?: boolean
}

/**
 * design_graph 画板工作流模板包（做同款时铺到画板）
 */
export interface DesignGraphPayload {
  graph: {
    nodes: Array<{ id: string; type: string; data: Record<string, unknown> }>
    edges: Array<{ source: string; target: string; edgeType?: string; weight?: number }>
  }
}

/** 模板 payload 联合（后端为自由 dict，未知 kind 时兜底 Record） */
export type TemplatePayload =
  | WorkDocPayload
  | CodeRepoPayload
  | DesignGraphPayload
  | Record<string, unknown>
  | null

/**
 * 对话模板（对齐后端 TemplateOut schema）
 * - 系统预置（is_system=true）：admin 后台维护，用户不可改
 * - 用户自定义（is_system=false）：用户从"保存为模板"按钮创建
 *
 * kind 区分内容载体：
 *   - prompt        纯对话模板，内容在 prompt 字段
 *   - work_doc      文档内容模板（payload=WorkDocPayload），做同款落盘文件
 *   - code_repo     开源项目模板（payload=CodeRepoPayload），做同款 git clone
 *   - design_graph  画板工作流模板（payload=DesignGraphPayload），做同款铺画板
 *
 * initial_tools 兼容两种格式：
 *   - 简单字符串列表（系统预置）：["read_file", "run_command"]
 *   - 完整对象列表（带参数）：[{ tool: "read_file", args: { path: "README.md" } }]
 */
export interface Template {
  id: number
  name: string
  description: string | null
  /** 适用场景（历史字段名 mode）：work/code/design 分类标签；为空表示通用 */
  mode: string | null
  /** 分类标签（如"文档"、"质量"、"测试"） */
  category: string | null
  /** 图标名（lucide-react 组件名，如 FileText / Table / Globe） */
  icon: string | null
  /** 模板类型（内容载体按 kind 区分） */
  kind: TemplateKind
  /** 模板内容：用户首条消息（仅 kind=prompt 时有值，注入到 AIPanel 输入框） */
  prompt: string | null
  /** 内容模板包（kind 非 prompt 时有值，结构见各 Payload 接口） */
  payload: TemplatePayload
  /** 卡片缩略图（服务端相对路径，可选） */
  thumb_url: string | null
  /** 推荐工具链 JSON（兼容字符串列表与对象列表） */
  initial_tools: Array<string | Record<string, unknown>> | null
  /** 是否系统预置（True 不可被用户修改/删除） */
  is_system: boolean
  /** 是否启用 */
  enabled: boolean
  /** 排序权重（越大越靠前） */
  sort_order: number
  /** 使用次数（用于排序热度模板） */
  use_count: number
  /** 创建时间（ISO 字符串） */
  created_at: string
}

/** 收窄工具：判定模板 payload 是否为 work_doc 类型 */
export function isWorkDocPayload(p: TemplatePayload): p is WorkDocPayload {
  return p != null && 'file_name' in p && 'fill_prompt' in p
}

/** 收窄工具：判定模板 payload 是否为 code_repo 类型 */
export function isCodeRepoPayload(p: TemplatePayload): p is CodeRepoPayload {
  return p != null && 'git_url' in p
}

/** 收窄工具：判定模板 payload 是否为 design_graph 类型 */
export function isDesignGraphPayload(p: TemplatePayload): p is DesignGraphPayload {
  return p != null && 'graph' in p && typeof (p as DesignGraphPayload).graph === 'object'
}

/**
 * Skill（可复用能力，对标 TraeWork SKILL.md）
 *
 * 一段可复用的「系统提示词 + 推荐工具 + 触发关键词」组合。
 * - 内置 Skill（isBuiltIn=true）：前端预置，prompt 不可改，仅可切换 enabled
 * - 用户 Skill（isBuiltIn=false）：用户自建，可完整编辑/删除
 *
 * 在对话中可一键"应用"：把 prompt 注入为系统提示或追加到输入框。
 * 持久化在 localStorage（纯前端，不依赖后端）。
 */
export interface Skill {
  /** 唯一 ID（内置用 'builtin-xxx'，用户自建用 'user-xxx'） */
  id: string
  /** 名称 */
  name: string
  /** 描述（卡片副标题，一句话说明能力） */
  description: string
  /** 系统提示词正文（应用时注入到对话） */
  prompt: string
  /** 触发关键词（用于搜索匹配 / 用户输入命中时推荐） */
  triggerKeywords: string[]
  /** 推荐工具列表（如 read_file / write_file / run_command） */
  recommendedTools: string[]
  /** 图标名（lucide-react 组件名，如 Code2 / FlaskConical） */
  icon: string
  /** 分类标签（如 开发 / 测试 / 文档 / 数据 / 安全） */
  category: string
  /** 是否内置 Skill（true=不可改 prompt / 不可删，仅可切换 enabled） */
  isBuiltIn: boolean
  /** 是否启用 */
  enabled: boolean
  /** 创建时间（ISO 字符串） */
  createdAt: string
  /** 更新时间（ISO 字符串） */
  updatedAt: string
}

/**
 * 自定义智能体（Agent）
 *
 * 对标 Trae @Agent：用户可定义专属 Agent（如「@前端专家」），
 * 对话中可一键"使用"，把 Agent 的 systemPrompt 设为当前对话系统提示，
 * modelId 切换为该 Agent 推荐的模型，mcpServerIds 绑定允许的 MCP 列表。
 *
 * 支持分享：用户可生成 6 位 shareCode 公开分享，其他人凭 shareCode 导入副本。
 */
export interface Agent {
  /** 主键 ID */
  id: number
  /** 智能体名称（@ 调用 / 卡片标题） */
  name: string
  /** 简短描述（卡片副标题） */
  description: string
  /** 人设系统提示词（使用时注入到对话） */
  systemPrompt: string
  /** 推荐模型 ID（null = 不强制切换，沿用当前模型） */
  modelId: number | null
  /** 适用场景（历史字段名 mode，现 Agent 恒在画板工作台运行，值恒为 canvas） */
  mode: string
  /** 图标 emoji 或 URL */
  icon: string
  /** 允许的 MCP 服务器 ID 列表（空数组表示不允许 MCP） */
  mcpServerIds: number[]
  /** 是否已公开分享（true = 可凭 shareCode 被其他用户导入） */
  isShared: boolean
  /** 分享码（6 位随机字符串，isShared=true 时有效） */
  shareCode: string | null
  /** 使用次数（用于热度排序） */
  useCount: number
  /** 创建时间（ISO 字符串） */
  createdAt: string
  /** 更新时间（ISO 字符串） */
  updatedAt: string
}

/**
 * 智能体分享信息
 *
 * - code: 6 位分享码（用于 URL 定位）
 * - agent: 被分享的智能体详情（已剥离创建者隐私字段）
 * - expiresAt: 过期时间（null = 永不过期，目前实现均不过期）
 */
export interface AgentShare {
  /** 分享码（6 位） */
  code: string
  /** 被分享的智能体（不含 user_id 等隐私字段） */
  agent: Agent
  /** 过期时间（ISO 字符串，null 表示永不过期） */
  expiresAt: string | null
}
