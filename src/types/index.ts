// 全局类型定义

// 统一响应格式
export interface ApiResponse<T = any> {
  code: number
  message: string
  data: T
}

// 分页响应
export interface PaginatedResponse<T> {
  items: T[]
  total: number
  page: number
  page_size: number
}

// 用户状态
export type UserStatus = 'active' | 'disabled'

// 用户
export interface User {
  id: number
  username: string
  email: string
  avatar?: string
  phone?: string
  status: UserStatus
  is_admin: boolean
  credits: number
  membership_id?: number
  membership_expire_at?: string
  created_at: string
  updated_at: string
}

// 创建/更新用户请求
export interface UserForm {
  username: string
  email: string
  password?: string
  phone?: string
  avatar?: string
  status: UserStatus
  is_admin?: boolean
  credits?: number
  membership_id?: number
  membership_expire_at?: string
}

// 会员等级
export interface Membership {
  id: number
  name: string
  description?: string
  price: number
  duration_days: number
  monthly_credits: number
  features?: string[]
  sort_order: number
  status: UserStatus
  created_at: string
  updated_at: string
}

// 创建/更新会员请求
export interface MembershipForm {
  name: string
  description?: string
  price: number
  duration_days: number
  monthly_credits: number
  /** 表单阶段为 string[]（tags 模式），提交后端时转为 Record<string, string> */
  features?: string[] | Record<string, string>
  sort_order: number
  status: UserStatus
}

// 支付方式
export type PaymentMethod = 'alipay' | 'wechat' | 'epay'

// 支付配置
export interface PaymentConfig {
  id: number
  method: PaymentMethod
  name: string
  config: Record<string, any>
  status: UserStatus
  created_at: string
  updated_at: string
}

// 创建/更新支付配置请求
export interface PaymentConfigForm {
  method: PaymentMethod
  name: string
  config: Record<string, any>
  status: UserStatus
}

// 订单状态
export type OrderStatus = 'pending' | 'paid' | 'failed' | 'refunded'

// 订单类型
export type OrderType = 'membership' | 'package' | 'unknown'

// 支付订单
export interface PaymentOrder {
  id: number
  order_no: string
  user_id: number
  membership_id?: number | null
  package_id?: number | null
  amount: number
  method: PaymentMethod
  status: OrderStatus
  trade_no?: string
  created_at: string
  paid_at?: string
  // 后端附带的扩展字段
  order_type?: OrderType
  subject_name?: string
  username?: string
}

// 模型协议
export type ModelProtocol = 'openai' | 'anthropic' | 'google' | 'cyberbara' | 'replicate' | 'agnes'

// 模型配置（一条记录即一个完整的模型配置，包含提供商信息和模型参数）
export interface ModelConfig {
  id: number
  name: string // 显示名称
  model_name: string // 实际模型名，如 gpt-4o
  provider: string // 提供商类型: openai/anthropic/deepseek/google/mistral/ollama/lmstudio/custom
  base_url: string // API 基础地址
  api_key: string | null // API Key（单 key 回退）
  api_keys: ApiKeyEntry[] | null // 多 Key 池：为空时回退 api_key
  key_pool_strategy: string // Key 池选择策略：round_robin/least_used/weighted
  enable_concurrent: boolean // 是否启用多 Key 并发生成
  protocol: string // API 协议: openai/anthropic/google
  is_default: boolean // 是否为该类型的工作流默认模型（同 model_type 内唯一）
  is_system_default: boolean // 是否为系统默认模型（未登录降级配置）
  max_tokens: number // 单次生成最大 token 数（输出上限）
  context_window: number // 模型上下文窗口大小（如 128000=128K）
  temperature: number
  credit_multiplier: number // 积分消耗速度倍率：1.0=标准，0.5=半速，2.0=双倍
  credits_per_call: number // 单次调用积分价格（画板生成节点用，0=不计费）
  supports_fc: boolean // 是否支持原生 Function Calling
  status: string // active/disabled
  model_type?: string // 模型类型: chat/text/image/video/audio
  async_mode?: boolean // 是否异步任务模式
  poll_interval?: number // 轮询间隔(秒)
  max_poll_duration?: number // 最大轮询时长(秒)
  created_at: string
  updated_at: string
}

// 多 Key 池条目
export interface ApiKeyEntry {
  key: string
  weight?: number // 权重（weighted 策略用），默认 1.0
  max_concurrent?: number | null // 单 key 最大并发数
  rpm_limit?: number | null // 单 key 每分钟请求上限
}

// Key 池实时状态（脱敏，供仪表盘展示）
export interface KeyPoolStatus {
  key_masked: string
  weight: number
  max_concurrent: number | null
  rpm_limit: number | null
  index: number
  status: string // healthy/unhealthy/cooldown
  fail_count: number
  cooldown_remaining: number
  in_flight: number
  rpm_used: number
}

// Key 池全局健康总览
export interface KeyPoolHealthSummary {
  total_keys: number
  healthy: number
  unhealthy: number
  cooldown: number
  in_flight: number
  total_models: number
}

export interface KeyPoolHealthModel {
  model_id: number
  model_name: string
  name: string
  provider: string
  protocol: string
  model_type: string
  keys: KeyPoolStatus[]
}

export interface KeyPoolHealth {
  summary: KeyPoolHealthSummary
  models: KeyPoolHealthModel[]
}

// ============================================================
// Key 健康监控：调用量统计 + 告警
// ============================================================

// 调用量统计 - 时间线（按小时聚合）
export interface CallStatsTimelinePoint {
  hour: string
  total: number
  success: number
  failure: number
  error_rate: number
}

// 调用量统计 - 按 Key 维度
export interface CallStatsByKey {
  key_masked: string
  key_index: number
  total: number
  success: number
  failure: number
  error_rate: number
}

// 调用量统计 - 汇总
export interface CallStatsSummary {
  total_calls: number
  total_success: number
  total_failure: number
  overall_error_rate: number
}

// 调用量统计响应
export interface CallStats {
  timeline: CallStatsTimelinePoint[]
  by_key: CallStatsByKey[]
  summary: CallStatsSummary
}

// 告警规则
export interface AlertRule {
  id: number
  name: string
  type: 'key_unhealthy' | 'low_availability' | 'high_error_rate'
  threshold: number
  model_config_id: number | null
  notify_email: string | null
  notify_webhook: string | null
  enabled: boolean
  last_triggered: string | null
  created_at: string
  updated_at: string
}

// 告警规则创建/更新表单
export interface AlertRuleForm {
  name: string
  type: 'key_unhealthy' | 'low_availability' | 'high_error_rate'
  threshold: number
  model_config_id: number | null
  notify_email: string | null
  notify_webhook: string | null
  enabled: boolean
}

// 告警历史记录
export interface AlertRecord {
  id: number
  rule_id: number
  rule_name: string
  message: string
  details: Record<string, unknown> | null
  created_at: string
}

// 告警检查结果
export interface AlertCheckResult {
  triggered_count: number
  triggered: Array<{
    rule_id: number
    rule_name: string
    type: string
    message: string
  }>
}

// 创建/更新模型配置请求
export interface ModelConfigForm {
  name: string
  model_name: string
  provider: string
  base_url: string
  /** 编辑模式留空 = 不传该字段（后端 exclude_unset 保留原值）；null = 显式清空 */
  api_key?: string | null
  api_keys: ApiKeyEntry[] | null
  key_pool_strategy: string
  enable_concurrent: boolean
  protocol: string
  is_default: boolean
  is_system_default: boolean
  max_tokens: number
  context_window: number
  temperature: number
  credit_multiplier: number
  credits_per_call: number // 单次调用积分价格（画板生成节点用，0=不计费）
  supports_fc: boolean
  status: string
  model_type?: string // 模型类型: chat/text/image/video/audio
  async_mode?: boolean // 是否异步任务模式
  poll_interval?: number // 轮询间隔(秒)
  max_poll_duration?: number // 最大轮询时长(秒)
  capabilities?: { aspect_ratios?: string[]; resolutions?: string[]; durations?: string[] } | null // 能力矩阵（image/video）
  extra_params?: Record<string, unknown> | null // 附加参数 JSON：浅合并进生成请求体（透传非标参数），model 不可覆盖
}

// 仪表盘统计数据
export interface DashboardStats {
  user_count: number
  new_users_today: number
  order_count: number
  total_revenue: number
  [key: string]: any
}

// P2 修复（2026-09）：API 分层收口——仪表盘高级运营指标响应类型（GET /admin/dashboard/advanced）
export interface DashboardAdvancedData {
  dau: number
  mau: number
  retention_1d: number
  retention_7d: number
  retention_30d: number
  arpu: number
  arppu: number
  paid_conversion_rate: number
  credits_consumed_today: number
  credits_consumed_7d: Array<{ date: string; count: number }>
}

// P2 修复（2026-09）：API 分层收口——用户聚合详情响应类型（GET /admin/users/{id}/detail）
// 基本信息 + 订单 + 积分日志 + 对话 + 邀请关系
export interface UserDetailData {
  user: User | null
  orders: PaymentOrder[]
  credit_logs: CreditLog[]
  conversations: Conversation[]
  invite: {
    inviter: any | null
    invited: any[]
  }
}

// 登录请求
export interface LoginRequest {
  username: string
  password: string
}

// 登录响应
export interface LoginResponse {
  access_token: string
  token_type: string
  user: User
}

// 当前用户信息
export interface CurrentUser {
  id: number
  username: string
  email: string
  is_admin: boolean
  avatar?: string
}

// 对话记录（列表项）
export interface Conversation {
  id: number
  user_id: number
  username: string | null
  title: string
  message_count: number
  created_at: string
  updated_at: string
}

// 对话消息
export interface ConversationMessage {
  id: number
  role: 'system' | 'user' | 'assistant'
  content: string
  thinking: string | null
  created_at: string
}

// 对话详情（含消息）
export interface ConversationDetail extends Omit<Conversation, 'message_count'> {
  model_name: string | null
  messages: ConversationMessage[]
}

// 对话列表查询参数
export interface ConversationQueryParams {
  page?: number
  page_size?: number
  user_id?: number
  username?: string
  keyword?: string
}

// ============ 积分系统 ============

// 积分包
export interface CreditPackage {
  id: number
  name: string
  credits: number
  bonus: number
  price: number
  description: string | null
  sort_order: number
  status: string
  created_at: string
  updated_at: string
}

// 创建/更新积分包请求
export interface CreditPackageForm {
  name: string
  credits: number
  bonus: number
  price: number
  description?: string
  sort_order: number
  status: string
}

// 积分变动来源
export type CreditSource = 'chat' | 'recharge' | 'admin_adjust' | 'package' | 'system' | 'canvas'

// 积分变动记录
export interface CreditLog {
  id: number
  user_id: number
  username: string | null
  delta: number
  balance_after: number
  source: CreditSource
  model_name: string | null
  conversation_id: number | null
  input_tokens: number
  output_tokens: number
  detail: Record<string, any> | null
  remark: string | null
  created_at: string
}

// 积分消耗统计
export interface CreditStats {
  total_consumed: number
  total_recharged: number
  today_consumed: number
  active_users: number
  top_models: Array<{ model_name: string; consumed: number }>
  recent_logs: CreditLog[]
}

// 积分记录查询参数
export interface CreditLogQueryParams {
  page?: number
  page_size?: number
  user_id?: number
  source?: string
}

// ============ 运营管理 - 登录注册方式 ============

// 邮箱验证码登录配置
export interface EmailAuthConfig {
  enabled: boolean
  smtp_host: string
  smtp_port: number
  smtp_username: string
  smtp_password: string
  smtp_from_email: string
  smtp_use_ssl: boolean
}

// GitHub OAuth 配置
export interface GithubAuthConfig {
  enabled: boolean
  client_id: string
  client_secret: string
}

// 手机验证码登录配置
export interface PhoneAuthConfig {
  enabled: boolean
  sms_provider: string
  sms_api_key: string
  sms_api_secret: string
  sms_sign_name: string
  sms_template_code: string
}

// 登录注册方式总配置
export interface AuthMethodsConfig {
  email: EmailAuthConfig
  github: GithubAuthConfig
  phone: PhoneAuthConfig
}

// ============ 运营管理 - 注册送积分 ============

export interface SignupBonusConfig {
  enabled: boolean
  credits: number
}

// ============ 运营管理 - 邀请好友送积分 ============

// 邀请奖励方式：仅邀请 / 邀请+完成任意消费
export type InviteRewardType = 'invite_only' | 'invite_and_purchase'

export interface InviteRewardConfig {
  enabled: boolean
  credits: number
  invited_credits: number
  reward_type: InviteRewardType
}

// ============ 系统设置 - 客户端更新推送 ============

// 提示型更新推送：客户端轮询比较版本 → 引导跳转下载页手动安装
export interface ClientUpdateConfig {
  enabled: boolean
  latest_version: string
  download_url: string
  notes: string
  force: boolean
}

// ============ 运营管理 - 兑换码 ============

export type RedemptionCodeStatus = 'unused' | 'used' | 'disabled'

export interface RedemptionCode {
  id: number
  code: string
  credits: number
  batch_id: string | null
  remark: string | null
  status: RedemptionCodeStatus
  created_by: number
  used_by: number | null
  used_at: string | null
  expires_at: string | null
  max_uses: number
  used_count: number
  created_at: string
}

export interface RedemptionCodeCreate {
  credits: number
  count: number
  remark?: string
  max_uses?: number
  expires_in_days?: number
}

export interface RedemptionCodeBatch {
  batch_id: string
  count: number
  codes: RedemptionCode[]
}

export interface RedemptionCodeStats {
  total: number
  unused: number
  used: number
  disabled: number
  unused_credits: number
  total_redeemed: number
}

export interface RedemptionCodeQueryParams {
  page?: number
  page_size?: number
  status?: RedemptionCodeStatus | string
  batch_id?: string
}

// ============ 运营管理 - 系统公告 ============

export type AnnouncementStatus = 'draft' | 'published' | 'archived'
export type AnnouncementType = 'notice' | 'update' | 'activity'

export interface Announcement {
  id: number
  title: string
  content: string
  type: AnnouncementType
  status: AnnouncementStatus
  pinned: boolean
  created_by: number
  published_at: string | null
  expires_at: string | null
  created_at: string
  updated_at: string
}

export interface AnnouncementCreate {
  title: string
  content: string
  type?: AnnouncementType
  status?: 'draft' | 'published'
  pinned?: boolean
  expires_at?: string | null
}

export interface AnnouncementUpdate {
  title?: string
  content?: string
  type?: AnnouncementType
  status?: AnnouncementStatus
  pinned?: boolean
  expires_at?: string | null
}

export interface AnnouncementQueryParams {
  page?: number
  page_size?: number
  status?: AnnouncementStatus | string
}

// ============ 运营管理 - 邀请关系 ============

export type InviteRelationStatus = 'pending' | 'rewarded'

export interface InviteRelation {
  id: number
  inviter_user_id: number
  inviter_username: string | null
  invited_user_id: number
  invited_username: string | null
  invite_code: string
  status: InviteRelationStatus
  credits_granted: number
  created_at: string
  rewarded_at: string | null
}

export interface InviteStats {
  total_relations: number
  rewarded: number
  pending: number
  total_credits_granted: number
}

export interface InviteRelationQueryParams {
  page?: number
  page_size?: number
  inviter_user_id?: number
  status?: InviteRelationStatus | string
}
