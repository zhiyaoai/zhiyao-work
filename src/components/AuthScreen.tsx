import { useState, useEffect } from 'react'
import {
  User, Mail, Sparkles, AlertCircle, Loader2,
  Github, Phone, MessageSquare, ChevronDown,
} from 'lucide-react'
import {
  useAuthStore,
  sendEmailCode,
  emailCodeLogin,
  fetchAuthMethods,
  githubLogin,
  sendSmsCode,
  smsLogin,
  type AuthMethods,
} from '@/store/useAuthStore'
import logoUrl from '../../build/logo.png'

/**
 * 登录/注册页面
 * 根据后台「注册登录管理」配置动态渲染：邮箱验证码 / GitHub / 手机验证码
 * 邮箱方式：用户名 + 邮箱 + 验证码（去除密码，注册/登录统一）
 */
export function AuthScreen() {
  const [methods, setMethods] = useState<AuthMethods | null>(null)
  const [methodsLoading, setMethodsLoading] = useState(true)
  const [tab, setTab] = useState<'email' | 'phone'>('email')

  // 邮箱验证码表单
  const [email, setEmail] = useState('')
  const [emailCode, setEmailCode] = useState('')
  const [emailCountdown, setEmailCountdown] = useState(0)
  const [emailSending, setEmailSending] = useState(false)
  const [emailDevCode, setEmailDevCode] = useState('')

  // 手机验证码表单
  const [phone, setPhone] = useState('')
  const [smsCode, setSmsCode] = useState('')
  const [smsUsername, setSmsUsername] = useState('')
  const [countdown, setCountdown] = useState(0)
  const [smsSending, setSmsSending] = useState(false)
  const [devCode, setDevCode] = useState('')

  // 共享
  const [inviteCode, setInviteCode] = useState('')
  const [showInvite, setShowInvite] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [githubLoading, setGithubLoading] = useState(false)

  useEffect(() => {
    fetchAuthMethods()
      .then((m) => {
        setMethods(m)
        if (m.email.enabled) setTab('email')
        else if (m.phone.enabled) setTab('phone')
      })
      .catch(() => {
        setMethods({ email: { enabled: true }, github: { enabled: false }, phone: { enabled: false } })
      })
      .finally(() => setMethodsLoading(false))
  }, [])

  // 邮箱验证码倒计时
  useEffect(() => {
    if (emailCountdown <= 0) return
    const t = setTimeout(() => setEmailCountdown((c) => c - 1), 1000)
    return () => clearTimeout(t)
  }, [emailCountdown])

  // 手机验证码倒计时
  useEffect(() => {
    if (countdown <= 0) return
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000)
    return () => clearTimeout(t)
  }, [countdown])

  const emailEnabled = methods?.email.enabled ?? true
  const githubEnabled = methods?.github.enabled ?? false
  const phoneEnabled = methods?.phone.enabled ?? false

  async function handleSendEmailCode() {
    setError('')
    if (!email) {
      setError('请输入邮箱')
      return
    }
    setEmailSending(true)
    try {
      const r = await sendEmailCode(email)
      setEmailCountdown(60)
      setEmailDevCode(r.dev_code || '')
    } catch (err) {
      setError((err as Error).message || '发送失败')
    } finally {
      setEmailSending(false)
    }
  }

  async function handleEmailLogin(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (!email || !emailCode) {
      setError('请填写邮箱和验证码')
      return
    }
    setLoading(true)
    try {
      await emailCodeLogin(email, emailCode, inviteCode || undefined)
    } catch (err) {
      setError((err as Error).message || '登录失败')
    } finally {
      setLoading(false)
    }
  }

  async function handleSendSms() {
    setError('')
    if (!phone) {
      setError('请输入手机号')
      return
    }
    setSmsSending(true)
    try {
      const r = await sendSmsCode(phone)
      setCountdown(60)
      setDevCode(r.dev_code || '')
    } catch (err) {
      setError((err as Error).message || '发送失败')
    } finally {
      setSmsSending(false)
    }
  }

  async function handleSmsLogin(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (!phone || !smsCode) {
      setError('请输入手机号和验证码')
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      await smsLogin(phone, smsCode, smsUsername || undefined, inviteCode || undefined)
    } catch (err) {
      setError((err as Error).message || '登录失败')
    } finally {
      setLoading(false)
    }
  }

  async function handleGithub() {
    setError('')
    setGithubLoading(true)
    try {
      await githubLogin(inviteCode || undefined)
    } catch (err) {
      setError((err as Error).message || 'GitHub 登录失败')
    } finally {
      setGithubLoading(false)
    }
  }

  if (methodsLoading) {
    return (
      <div className="flex items-center justify-center flex-1 w-full bg-zy-bg">
        <Loader2 className="w-6 h-6 animate-spin text-zy-accent" />
      </div>
    )
  }

  const hasForm = emailEnabled || phoneEnabled
  const showTab = emailEnabled && phoneEnabled

  return (
    <div className="relative flex items-center justify-center flex-1 w-full bg-zy-bg overflow-hidden">
      {/* 背景装饰 */}
      <div className="absolute inset-0 overflow-hidden">
        <div className="absolute -top-1/4 -left-1/4 w-1/2 h-1/2 rounded-full bg-zy-accent/10 blur-3xl" />
        <div className="absolute -bottom-1/4 -right-1/4 w-1/2 h-1/2 rounded-full bg-zy-accent/10 blur-3xl" />
      </div>

      <div className="relative z-10 w-full max-w-md mx-4">
        {/* Logo 与标题（品牌名：知钥AI，2026-10-28 更名） */}
        <div className="text-center mb-8">
          <img src={logoUrl} alt="知钥AI" className="w-16 h-16 rounded-xl mx-auto mb-4 shadow-lg shadow-zy-accent/20 object-cover" />
          <h1 className="text-2xl font-bold text-zy-text">知钥AI</h1>
          <p className="text-sm text-zy-text-soft mt-1">轻量级 AI 原生一体化工作台</p>
        </div>

        {/* 表单卡片 */}
        <div className="bg-zy-bg-soft/80 backdrop-blur-xl border border-zy-border-soft rounded-xl p-8 shadow-2xl">
          {/* GitHub 登录按钮 */}
          {githubEnabled && (
            <>
              <button
                onClick={handleGithub}
                disabled={githubLoading}
                className="w-full h-10 flex items-center justify-center gap-2 text-sm font-medium rounded-lg bg-[#24292f] text-white hover:bg-[#24292f]/90 transition-colors disabled:opacity-60"
              >
                {githubLoading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Github className="w-4 h-4" />
                )}
                {githubLoading ? '等待 GitHub 授权...' : '使用 GitHub 登录'}
              </button>
              {hasForm && (
                <div className="flex items-center gap-3 my-5">
                  <div className="flex-1 h-px bg-zy-border-soft" />
                  <span className="text-xs text-zy-text-dim">或</span>
                  <div className="flex-1 h-px bg-zy-border-soft" />
                </div>
              )}
            </>
          )}

          {/* 方式切换：邮箱 / 手机（仅当两者都启用时显示） */}
          {showTab && (
            <div className="flex gap-1 p-1 bg-zy-bg-elev rounded-lg mb-5">
              <button
                onClick={() => { setTab('email'); setError('') }}
                className={`flex-1 py-2 text-sm font-medium rounded-md transition-all flex items-center justify-center gap-1.5 ${
                  tab === 'email' ? 'bg-zy-accent text-white shadow-md' : 'text-zy-text-soft hover:text-zy-text'
                }`}
              >
                <Mail className="w-3.5 h-3.5" />
                邮箱
              </button>
              <button
                onClick={() => { setTab('phone'); setError('') }}
                className={`flex-1 py-2 text-sm font-medium rounded-md transition-all flex items-center justify-center gap-1.5 ${
                  tab === 'phone' ? 'bg-zy-accent text-white shadow-md' : 'text-zy-text-soft hover:text-zy-text'
                }`}
              >
                <Phone className="w-3.5 h-3.5" />
                手机
              </button>
            </div>
          )}

          {/* 邮箱验证码表单 */}
          {emailEnabled && tab === 'email' && (
            <form onSubmit={handleEmailLogin} className="space-y-4">
              <div>
                <label className="block text-xs text-zy-text-soft mb-1.5">邮箱</label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zy-text-dim" />
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="your@email.com"
                    required
                    className="w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md pl-10 pr-3 text-sm text-zy-text placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-zy-text-soft mb-1.5">验证码</label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <MessageSquare className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zy-text-dim" />
                    <input
                      type="text"
                      value={emailCode}
                      onChange={(e) => setEmailCode(e.target.value)}
                      placeholder="输入验证码"
                      required
                      maxLength={8}
                      className="w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md pl-10 pr-3 text-sm text-zy-text placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleSendEmailCode}
                    disabled={emailSending || emailCountdown > 0}
                    className="h-8 px-3 text-xs font-medium rounded-md border border-zy-border-soft text-zy-text-soft hover:border-zy-accent/50 hover:text-zy-accent transition-colors disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {emailCountdown > 0 ? `${emailCountdown}s` : emailSending ? '发送中...' : '获取验证码'}
                  </button>
                </div>
                {emailDevCode && (
                  <p className="mt-1.5 text-xs text-zy-accent">开发模式验证码：<span className="font-mono font-bold">{emailDevCode}</span></p>
                )}
              </div>

              {/* 邀请码（可展开） */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowInvite((v) => !v)}
                  className="flex items-center gap-1 text-xs text-zy-text-dim hover:text-zy-text-soft transition-colors"
                >
                  <ChevronDown className={`w-3 h-3 transition-transform ${showInvite ? 'rotate-180' : ''}`} />
                  邀请码（可选）
                </button>
                {showInvite && (
                  <input
                    type="text"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                    placeholder="输入邀请码"
                    maxLength={32}
                    className="mt-1.5 w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md px-3 text-sm text-zy-text font-mono tracking-wide placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                  />
                )}
              </div>

              {error && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-zy-danger/10 border border-zy-danger/30">
                  <AlertCircle className="w-4 h-4 text-zy-danger shrink-0 mt-0.5" />
                  <span className="text-xs text-zy-danger select-text">{error}</span>
                </div>
              )}

              <button type="submit" disabled={loading} className="btn-primary w-full h-10 text-sm font-medium rounded-lg">
                {loading ? '处理中...' : '登录 / 注册'}
              </button>
              <p className="text-center text-xs text-zy-text-dim">未注册邮箱将自动创建账号</p>
            </form>
          )}

          {/* 手机验证码表单 */}
          {phoneEnabled && tab === 'phone' && (
            <form onSubmit={handleSmsLogin} className="space-y-4">
              <div>
                <label className="block text-xs text-zy-text-soft mb-1.5">手机号</label>
                <div className="relative">
                  <Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zy-text-dim" />
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="请输入手机号"
                    required
                    className="w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md pl-10 pr-3 text-sm text-zy-text placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-zy-text-soft mb-1.5">用户名（可选，新用户注册用）</label>
                <div className="relative">
                  <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zy-text-dim" />
                  <input
                    type="text"
                    value={smsUsername}
                    onChange={(e) => setSmsUsername(e.target.value)}
                    placeholder="不填则自动生成"
                    className="w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md pl-10 pr-3 text-sm text-zy-text placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-zy-text-soft mb-1.5">验证码</label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <MessageSquare className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zy-text-dim" />
                    <input
                      type="text"
                      value={smsCode}
                      onChange={(e) => setSmsCode(e.target.value)}
                      placeholder="输入验证码"
                      required
                      maxLength={8}
                      className="w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md pl-10 pr-3 text-sm text-zy-text placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleSendSms}
                    disabled={smsSending || countdown > 0}
                    className="h-8 px-3 text-xs font-medium rounded-md border border-zy-border-soft text-zy-text-soft hover:border-zy-accent/50 hover:text-zy-accent transition-colors disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {countdown > 0 ? `${countdown}s` : smsSending ? '发送中...' : '获取验证码'}
                  </button>
                </div>
                {devCode && (
                  <p className="mt-1.5 text-xs text-zy-accent">开发模式验证码：<span className="font-mono font-bold">{devCode}</span></p>
                )}
              </div>

              {/* 邀请码（可展开） */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowInvite((v) => !v)}
                  className="flex items-center gap-1 text-xs text-zy-text-dim hover:text-zy-text-soft transition-colors"
                >
                  <ChevronDown className={`w-3 h-3 transition-transform ${showInvite ? 'rotate-180' : ''}`} />
                  邀请码（可选）
                </button>
                {showInvite && (
                  <input
                    type="text"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                    placeholder="输入邀请码"
                    maxLength={32}
                    className="mt-1.5 w-full h-8 bg-zy-bg-elev border border-zy-border-soft rounded-md px-3 text-sm text-zy-text font-mono tracking-wide placeholder-zy-text-dim focus:outline-none focus:border-zy-accent transition-colors"
                  />
                )}
              </div>

              {error && (
                <div className="flex items-start gap-2 p-3 rounded-lg bg-zy-danger/10 border border-zy-danger/30">
                  <AlertCircle className="w-4 h-4 text-zy-danger shrink-0 mt-0.5" />
                  <span className="text-xs text-zy-danger select-text">{error}</span>
                </div>
              )}

              <button type="submit" disabled={loading} className="btn-primary w-full h-10 text-sm font-medium rounded-lg">
                {loading ? '处理中...' : '登录 / 注册'}
              </button>
              <p className="text-center text-xs text-zy-text-dim">未注册手机号将自动创建账号</p>
            </form>
          )}

          {/* 仅 GitHub 启用时的提示 */}
          {!hasForm && githubEnabled && (
            <p className="mt-4 text-center text-xs text-zy-text-dim">点击上方按钮，使用 GitHub 账号登录</p>
          )}
        </div>

        {/* 底部信息 */}
        <div className="text-center mt-6">
          <p className="text-xs text-zy-text-dim flex items-center justify-center gap-1.5">
            <Sparkles className="w-3 h-3" />
            数据本地化 · 无遥测 · 开源可商用
          </p>
        </div>
      </div>
    </div>
  )
}
