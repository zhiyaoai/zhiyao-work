/**
 * 应用级配置中心
 *
 * LLM 配置统一由后台模型管理提供（管理员配置 base_url/api_key/model），
 * 前端不持有默认凭据，避免将 API Key 打包进客户端 bundle。
 */

/**
 * 后端 API 基础地址（仅 origin，不含 /api 前缀）
 *
 * 注意：Zhiyao Work 的 .env 中 VITE_API_BASE_URL 可能配置为带 /api 后缀
 * （与 apps/admin 端共享同一变量名时的历史遗留），此处统一剥离尾部 /api，
 * 保证下方所有请求路径形如 `${API_BASE_URL}/api/client/...` 不会出现双 /api。
 */
const _RAW_BASE = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000').replace(/\/api\/?$/, '')

/**
 * 解析后端 API 基础地址
 *
 * 开发模式（DEV）下返回空字符串：前端以相对路径 /api/... 发起请求（与 dev server
 * 同源），由 vite.config.ts 的 /api 代理转发到 HTTP 后端。这样无论 dev server
 * 是 HTTP 还是 HTTPS（自签，VITE_DEV_HTTPS），都不会触发混合内容拦截，也免去
 * 跨域 CORS 与自签证书 fetch 校验问题。局域网 IP 访问同样适用。
 *
 * 生产模式（Electron 打包，import.meta.env.DEV 为 false）保持 .env 原值不变，
 * 由 Electron preload 注入的 desktopAPI 或远程 URL 直接访问。
 */
function resolveApiBaseUrl(): string {
  if (import.meta.env.DEV) {
    return ''
  }
  return _RAW_BASE
}

export const API_BASE_URL = resolveApiBaseUrl()

/**
 * 默认 LLM 配置（空兜底）
 * 仅作为 getActiveConfig 在「未选模型」时的空值兜底，不持有真实凭据。
 * 调用方拿到空配置时应提示用户登录 / 选择模型。
 */
export const DEFAULT_LLM = {
  baseUrl: '',
  model: '',
  apiKey: '',
} as const
