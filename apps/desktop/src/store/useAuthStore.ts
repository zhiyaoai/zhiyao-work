/**
 * 用户认证状态管理
 */
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { API_BASE_URL } from '@/config/app'
import { TIMEOUTS } from '@/lib/constants'

export interface UserInfo {
  id: number
  username: string
  email: string | null
  avatar: string | null
  phone: string | null
  status: string
  is_admin: boolean
  credits: number
  membership_id: number | null
  membership_name: string | null
  membership_expire_at: string | null
  created_at: string
}

interface AuthState {
  token: string | null
  user: UserInfo | null
  isAuthenticated: boolean
  setAuth: (token: string, user: UserInfo) => void
  updateUser: (user: Partial<UserInfo>) => void
  logout: () => void
  /** 用旧 token 换新 token（后端 7 天宽限）。成功更新 state 并返回 true；
   *  失败（超宽限期/网络）返回 false，不动登录态——由调用方决定是否 logout */
  refreshToken: () => Promise<boolean>
}

// 后端 API 基础地址（仅 origin，不含 /api 前缀），统一从 config/app 导入。
// 下方所有请求路径形如 `${API_BASE_URL}/api/client/...`。

/**
 * 加密 Storage 适配器：仅对 token 字段加密，user/isAuthenticated 明文存储。
 *
 * safeStorage 在 Electron 主进程通过系统密钥链（macOS Keychain / Windows DPAPI /
 * Linux libsecret）加解密，渲染进程通过 IPC 调用。非 Electron 环境
 * （Web 模式）或 safeStorage 不可用时降级到明文 localStorage。
 *
 * 加密格式：localStorage 中存储的 token 字段为 base64(safeStorage.encrypt(token))，
 * 前缀 'enc:' 标识已加密，便于解密失败时识别并清理。
 */
const ENCRYPTED_PREFIX = 'enc:'

interface DesktopAPISafeStorage {
  safeStorageEncrypt?: (plaintext: string) => Promise<string | null>
  safeStorageDecrypt?: (ciphertext: string) => Promise<string | null>
}

function getDesktopAPI(): DesktopAPISafeStorage | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as { desktopAPI?: DesktopAPISafeStorage }).desktopAPI ?? null
}

const encryptedStorage = createJSONStorage(() => ({
  getItem: async (name: string): Promise<string | null> => {
    const raw = localStorage.getItem(name)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      const token = parsed?.state?.token
      if (typeof token === 'string' && token.startsWith(ENCRYPTED_PREFIX)) {
        const api = getDesktopAPI()
        if (api?.safeStorageDecrypt) {
          const decrypted = await api.safeStorageDecrypt(token.slice(ENCRYPTED_PREFIX.length))
          if (decrypted !== null) {
            parsed.state.token = decrypted
            return JSON.stringify(parsed)
          }
          // 解密失败：safeStorage 不可用或密钥链变更，清理无效 token
          parsed.state.token = null
          parsed.state.isAuthenticated = false
          return JSON.stringify(parsed)
        }
      }
      return raw
    } catch {
      return raw
    }
  },
  setItem: async (name: string, value: string): Promise<void> => {
    try {
      const parsed = JSON.parse(value)
      const token = parsed?.state?.token
      if (typeof token === 'string' && token && !token.startsWith(ENCRYPTED_PREFIX)) {
        const api = getDesktopAPI()
        if (api?.safeStorageEncrypt) {
          const encrypted = await api.safeStorageEncrypt(token)
          if (encrypted !== null) {
            parsed.state.token = ENCRYPTED_PREFIX + encrypted
            localStorage.setItem(name, JSON.stringify(parsed))
            return
          }
        }
      }
      // 非 Electron 环境或 token 为空：明文存储
      localStorage.setItem(name, value)
    } catch {
      localStorage.setItem(name, value)
    }
  },
  removeItem: async (name: string): Promise<void> => {
    localStorage.removeItem(name)
  },
}))

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      token: null,
      user: null,
      isAuthenticated: false,
      setAuth: (token, user) => {
        set({ token, user, isAuthenticated: true })
      },
      updateUser: (user) => {
        set((s) => ({ user: s.user ? { ...s.user, ...user } : null }))
      },
      logout: () => {
        set({ token: null, user: null, isAuthenticated: false })
      },
      refreshToken: async () => {
        const old = useAuthStore.getState().token
        if (!old) return false
        try {
          const res = await fetch(`${API_BASE_URL}/api/client/auth/refresh`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${old}` },
          })
          if (!res.ok) return false
          const json = await res.json()
          const newToken = json?.data?.access_token
          if (typeof newToken !== 'string' || !newToken) return false
          set({ token: newToken })
          return true
        } catch {
          return false
        }
      },
    }),
    {
      name: 'zhiyaow-auth',
      storage: encryptedStorage,
      partialize: (s) => ({ token: s.token, user: s.user, isAuthenticated: s.isAuthenticated }),
    },
  ),
)

/** API 请求封装，自动携带 token
 *
 * 内置超时（AbortController，默认 10 秒），避免后端无响应时 fetch 永远 pending 导致 UI 卡死。
 * 可通过 timeout 参数为慢请求（如 loadConversation 加载长历史）传入更长超时。
 * 401 时先尝试续期（refresh 后端 7 天宽限；并发请求同时 401 只发一次 refresh），
 * 续期成功重放原请求；续期失败才清理登录态跳登录页。
 */
// 全局 refresh 单飞（single-flight）：并发 401 共享同一次续期 Promise
let refreshInFlight: Promise<boolean> | null = null

export async function apiFetch<T = unknown>(
  path: string,
  options: RequestInit = {},
  // 请求超时（毫秒），默认 10 秒；大请求（加载长对话历史等）可传入更长超时
  timeout: number = TIMEOUTS.API_DEFAULT,
): Promise<T> {
  const token = useAuthStore.getState().token
  // 429 限流指数退避重试（最多 3 次）：模式切换/删除等场景易触发请求风暴
  const MAX_RETRIES = 3
  for (let attempt = 0; ; attempt++) {
    // 超时控制：后端无响应时主动中止，避免 UI 永久卡死
    const timeoutCtrl = new AbortController()
    const timeoutTimer = setTimeout(() => timeoutCtrl.abort(), timeout)
    let res: Response
    try {
      res = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        signal: options.signal ?? timeoutCtrl.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...options.headers,
        },
      })
    } catch (e) {
      clearTimeout(timeoutTimer)
      if (e instanceof DOMException && e.name === 'AbortError') {
        throw new Error(`请求超时（${Math.round(timeout / 1000)} 秒无响应），请检查网络或后端服务`)
      }
      throw e
    }
    clearTimeout(timeoutTimer)

    // 429 Too Many Requests：指数退避重试（尊重 Retry-After 响应头）
    if (res.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = res.headers.get('Retry-After')
      const delay = retryAfter
        ? Math.min(parseInt(retryAfter, 10) * 1000, 8000)
        : Math.min(1000 * Math.pow(2, attempt), 8000)
      console.warn(`[apiFetch] 429 限流，${delay}ms 后重试 (${attempt + 1}/${MAX_RETRIES}): ${path}`)
      await new Promise((r) => setTimeout(r, delay))
      continue
    }

    // 401 token 失效：先续期重放（7 天宽限），续不上才清理登录态
    if (res.status === 401) {
      if (!refreshInFlight) {
        refreshInFlight = useAuthStore.getState().refreshToken().finally(() => {
          refreshInFlight = null
        })
      }
      const refreshed = await refreshInFlight
      if (refreshed && !options.signal?.aborted) {
        // 续期成功：带新 token 重放本请求（单次，不再递归重放——续期后仍 401
        // 属异常，走下方错误路径交给调用方）
        const token2 = useAuthStore.getState().token
        const res2 = await fetch(`${API_BASE_URL}${path}`, {
          ...options,
          headers: {
            'Content-Type': 'application/json',
            ...(token2 ? { Authorization: `Bearer ${token2}` } : {}),
            ...options.headers,
          },
        })
        if (res2.status !== 401) {
          if (!res2.ok) {
            const err = await res2.json().catch(() => ({ detail: res2.statusText }))
            throw new Error(err.detail || `请求失败 ${res2.status}`)
          }
          const json2 = await res2.json()
          return json2.data ?? json2
        }
      }
      // 续期失败（超 7 天宽限）或重放仍 401：清理登录态
      useAuthStore.getState().logout()
      throw new Error('登录已过期，请重新登录')
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: res.statusText }))
      throw new Error(err.detail || `请求失败 ${res.status}`)
    }
    const json = await res.json()
    return json.data ?? json
  }
}

/** 邮箱验证码：发送验证码（开发模式返回 dev_code 供测试） */
export async function sendEmailCode(
  email: string,
): Promise<{ sent: boolean; dev_code?: string }> {
  return apiFetch('/api/client/auth/email/send', {
    method: 'POST',
    body: JSON.stringify({ email }),
  })
}

/** 邮箱验证码登录/注册（未注册自动注册，用户名由邮箱前缀生成） */
export async function emailCodeLogin(
  email: string,
  code: string,
  inviteCode?: string,
): Promise<UserInfo> {
  const data = await apiFetch<{ access_token: string; user: UserInfo }>(
    '/api/client/auth/email/login',
    {
      method: 'POST',
      body: JSON.stringify({
        email,
        code,
        invite_code: inviteCode || null,
      }),
    },
  )
  useAuthStore.getState().setAuth(data.access_token, data.user)
  return data.user
}

/** 获取当前用户信息 */
export async function fetchProfile(): Promise<UserInfo> {
  const user = await apiFetch<UserInfo>('/api/client/user/profile')
  useAuthStore.getState().updateUser(user)
  return user
}

/** 会员等级 */
export interface Membership {
  id: number
  name: string
  description: string | null
  price: number
  duration_days: number
  monthly_credits: number
  features: Record<string, unknown> | null
}

/** 获取会员等级列表 */
export async function fetchMemberships(): Promise<Membership[]> {
  return apiFetch('/api/client/memberships')
}

/** 获取支付方式列表 */
export async function fetchPaymentMethods(): Promise<
  Array<{ id: number; method: string; name: string }>
> {
  return apiFetch('/api/client/payments/methods')
}

/** 创建支付订单（会员套餐或积分包二选一） */
export async function createOrder(
  params: { membershipId?: number; packageId?: number; paymentMethod: string },
): Promise<{
  order_no: string
  amount: number
  membership_id: number | null
  package_id: number | null
  payment_method: string
  pay_url: string
  status: string
}> {
  return apiFetch('/api/client/payments/orders', {
    method: 'POST',
    body: JSON.stringify({
      membership_id: params.membershipId ?? null,
      package_id: params.packageId ?? null,
      payment_method: params.paymentMethod,
    }),
  })
}

/** 查询订单支付状态 */
export async function queryOrderStatus(orderNo: string): Promise<{
  order_no: string
  status: string
  amount: number
  method: string
  paid_at: string | null
}> {
  return apiFetch(`/api/client/payments/orders/${orderNo}/status`)
}

// ============ 积分系统 ============

/** 积分余额 */
export interface CreditBalance {
  credits: number
  total_consumed: number
  total_recharged: number
}

/** 积分包 */
export interface CreditPackage {
  id: number
  name: string
  credits: number
  bonus: number
  price: number
  description: string | null
  sort_order: number
  status: string
}

/** 查询积分余额 */
export async function fetchCreditBalance(): Promise<CreditBalance> {
  const data = await apiFetch<CreditBalance>('/api/client/credits/balance')
  // 同步更新 user.credits
  useAuthStore.getState().updateUser({ credits: data.credits })
  return data
}

/** 获取积分包列表 */
export async function fetchCreditPackages(): Promise<CreditPackage[]> {
  return apiFetch('/api/client/credits/packages')
}

/** 购买积分包 */
export async function rechargeCredits(packageId: number): Promise<{
  credits: number
  recharged: number
  log_id: number
}> {
  const data = await apiFetch<{
    credits: number
    recharged: number
    log_id: number
  }>('/api/client/credits/recharge', {
    method: 'POST',
    body: JSON.stringify({ package_id: packageId }),
  })
  // 同步更新 user.credits
  useAuthStore.getState().updateUser({ credits: data.credits })
  return data
}

// ============ 邀请 & 兑换码 ============

/** 我的邀请统计 */
export interface InviteStats {
  invite_code: string
  invited_count: number
  rewarded_count: number
  pending_count: number
  total_credits_earned: number
}

/** 获取我的邀请码与邀请统计 */
export async function fetchInviteStats(): Promise<InviteStats> {
  return apiFetch('/api/client/user/invite-stats')
}

/** 兑换码兑换结果 */
export interface RedeemResult {
  credits: number
  granted: number
  code_id: number
}

/** 使用兑换码兑换积分 */
export async function redeemCode(code: string): Promise<RedeemResult> {
  const data = await apiFetch<RedeemResult>('/api/client/credits/redeem', {
    method: 'POST',
    body: JSON.stringify({ code }),
  })
  // 同步更新 user.credits
  useAuthStore.getState().updateUser({ credits: data.credits })
  return data
}

// ============ 系统公告（w3-4）============

/** 客户端公告（仅已发布且未过期，置顶在前） */
export interface ClientAnnouncement {
  id: number
  title: string
  content: string
  type: 'notice' | 'update' | 'activity' | string
  pinned: boolean
  published_at: string | null
}

/** 拉取系统公告列表（登录用户） */
export async function fetchAnnouncements(limit = 10): Promise<ClientAnnouncement[]> {
  const data = await apiFetch<{ items: ClientAnnouncement[] }>(
    `/api/client/announcements?limit=${limit}`,
  )
  return data.items
}

// ============ 登录方式（邮箱 / GitHub / 手机验证码）============

/** 后台配置的可用登录方式（脱敏） */
export interface AuthMethods {
  email: { enabled: boolean }
  github: { enabled: boolean }
  phone: { enabled: boolean }
}

/** 获取可用登录方式（免登录） */
export async function fetchAuthMethods(): Promise<AuthMethods> {
  return apiFetch('/api/client/auth/methods')
}

/** GitHub 登录：启动授权并轮询结果。
 *
 * 流程：调后端拿授权 URL → 用系统浏览器打开（Electron 拦截 window.open 走 shell.openExternal）
 * → 轮询 poll 接口直到 ok/error/超时。
 */
export async function githubLogin(inviteCode?: string): Promise<UserInfo> {
  const start = await apiFetch<{ auth_url: string; state: string }>(
    '/api/client/auth/github/login',
    {
      method: 'POST',
      body: JSON.stringify({ invite_code: inviteCode || null }),
    },
  )
  // 用系统浏览器打开 GitHub 授权页
  window.open(start.auth_url, '_blank')

  // 轮询回调结果（最长等待 10 分钟）
  const deadline = Date.now() + 10 * 60 * 1000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500))
    try {
      const r = await apiFetch<{
        status: string
        access_token?: string
        user?: UserInfo
        error?: string
      }>(`/api/client/auth/github/poll?state=${encodeURIComponent(start.state)}`)
      if (r.status === 'ok' && r.access_token && r.user) {
        useAuthStore.getState().setAuth(r.access_token, r.user)
        return r.user
      }
      if (r.status === 'error') {
        throw new Error(r.error || 'GitHub 登录失败')
      }
      // status === 'pending' 继续轮询
    } catch (e) {
      // poll 过期会返回 404，终止轮询
      throw e
    }
  }
  throw new Error('GitHub 登录超时，请重试')
}

/** 发送短信验证码（开发模式返回 dev_code 供测试） */
export async function sendSmsCode(
  phone: string,
): Promise<{ sent: boolean; dev_code?: string }> {
  return apiFetch('/api/client/auth/sms/send', {
    method: 'POST',
    body: JSON.stringify({ phone }),
  })
}

/** 手机验证码登录（未注册自动注册） */
export async function smsLogin(
  phone: string,
  code: string,
  username?: string,
  inviteCode?: string,
): Promise<UserInfo> {
  const data = await apiFetch<{ access_token: string; user: UserInfo }>(
    '/api/client/auth/sms/login',
    {
      method: 'POST',
      body: JSON.stringify({
        phone,
        code,
        username: username || null,
        invite_code: inviteCode || null,
      }),
    },
  )
  useAuthStore.getState().setAuth(data.access_token, data.user)
  return data.user
}
