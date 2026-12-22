import { useState, useEffect, useMemo } from 'react'
import {
  X,
  Coins,
  Check,
  User as UserIcon,
  Mail,
  Loader2,
  Zap,
  TrendingUp,
  Sparkles,
  Crown,
  CreditCard,
  ArrowLeft,
  Gift,
  Ticket,
  Copy,
  Users,
} from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import {
  useAuthStore,
  fetchCreditPackages,
  fetchCreditBalance,
  fetchMemberships,
  fetchPaymentMethods,
  createOrder,
  queryOrderStatus,
  fetchProfile,
  fetchInviteStats,
  redeemCode,
  type Membership,
  type CreditPackage,
  type InviteStats,
} from '@/store/useAuthStore'

/**
 * 个人中心弹窗
 * - 顶部：用户信息 + 积分余额 + 会员状态
 * - 中部：会员套餐选择（对标 Trae 5 档）
 * - 底部：积分包充值
 */
export function ProfileCenter() {
  const open = useAppStore((s) => s.profileOpen)
  const setOpen = useAppStore((s) => s.setProfileOpen)
  const user = useAuthStore((s) => s.user)

  const [memberships, setMemberships] = useState<Membership[]>([])
  const [packages, setPackages] = useState<CreditPackage[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [successMsg, setSuccessMsg] = useState('')

  // 购买流程状态（会员套餐或积分包共用一套支付流程）
  const [selectedMembership, setSelectedMembership] = useState<Membership | null>(null)
  const [selectedPackage, setSelectedPackage] = useState<CreditPackage | null>(null)
  const [paymentMethods, setPaymentMethods] = useState<Array<{ id: number; method: string; name: string }>>([])
  const [paying, setPaying] = useState(false)
  const [pendingOrder, setPendingOrder] = useState<{ orderNo: string; amount: number } | null>(null)
  const [pollingStatus, setPollingStatus] = useState(false)

  // 邀请 & 兑换码
  const [inviteStats, setInviteStats] = useState<InviteStats | null>(null)
  const [redeemInput, setRedeemInput] = useState('')
  const [redeeming, setRedeeming] = useState(false)
  const [redeemError, setRedeemError] = useState('')
  const [copied, setCopied] = useState(false)

  // 加载所有数据
  useEffect(() => {
    if (!open) return
    setLoading(true)
    setError('')
    setSuccessMsg('')
    setRedeemError('')
    Promise.all([
      fetchMemberships(),
      fetchCreditPackages(),
      fetchPaymentMethods(),
      fetchInviteStats().catch(() => null),
    ])
      .then(([mbs, pkgs, methods, invite]) => {
        setMemberships(mbs)
        setPackages(pkgs)
        setPaymentMethods(methods)
        if (invite) setInviteStats(invite)
      })
      .catch((err) => setError((err as Error).message || '加载失败'))
      .finally(() => setLoading(false))
  }, [open])

  // 轮询订单状态
  useEffect(() => {
    if (!pendingOrder) return
    setPollingStatus(true)
    let stopped = false
    const poll = async () => {
      for (let i = 0; i < 60; i++) {
        if (stopped) return
        try {
          const r = await queryOrderStatus(pendingOrder.orderNo)
          if (r.status === 'paid') {
            setSuccessMsg('支付成功！权益已发放到您的账户')
            setPendingOrder(null)
            // 刷新用户信息和积分
            await fetchProfile().catch(() => {})
            await fetchCreditBalance().catch(() => {})
            return
          }
        } catch {
          // 忽略轮询错误
        }
        await new Promise((r) => setTimeout(r, 2000))
      }
      setPendingOrder(null)
    }
    poll()
    return () => {
      stopped = true
      setPollingStatus(false)
    }
  }, [pendingOrder])

  // 选支付方式下单（会员套餐或积分包共用）
  const handleSubscribe = async (method: string) => {
    setPaying(true)
    setError('')
    setSuccessMsg('')
    try {
      const r = selectedMembership
        ? await createOrder({ membershipId: selectedMembership.id, paymentMethod: method })
        : selectedPackage
          ? await createOrder({ packageId: selectedPackage.id, paymentMethod: method })
          : null
      if (!r) return
      // 跳转支付页
      window.open(r.pay_url, '_blank')
      setPendingOrder({ orderNo: r.order_no, amount: r.amount })
      setSelectedMembership(null)
      setSelectedPackage(null)
    } catch (err) {
      setError((err as Error).message || '下单失败')
    } finally {
      setPaying(false)
    }
  }

  // 点击积分包：复用支付流程
  const handlePurchasePackage = (pkg: CreditPackage) => {
    setSelectedPackage(pkg)
    setError('')
  }

  // 兑换码兑换
  const handleRedeem = async () => {
    const code = redeemInput.trim()
    if (!code) {
      setRedeemError('请输入兑换码')
      return
    }
    setRedeeming(true)
    setRedeemError('')
    try {
      const r = await redeemCode(code)
      setSuccessMsg(`兑换成功！获得 ${r.granted} 积分`)
      setRedeemInput('')
      // 刷新余额与统计
      await fetchCreditBalance().catch(() => {})
      await fetchInviteStats().then(setInviteStats).catch(() => {})
    } catch (err) {
      setRedeemError((err as Error).message || '兑换失败')
    } finally {
      setRedeeming(false)
    }
  }

  // 复制邀请码
  const handleCopyInvite = async () => {
    if (!inviteStats?.invite_code) return
    try {
      await navigator.clipboard.writeText(inviteStats.invite_code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setRedeemError('复制失败，请手动复制')
    }
  }

  if (!open) return null

  const credits = user?.credits ?? 0
  const creditColor = credits < 10 ? 'text-zy-danger' : credits < 50 ? 'text-zy-warning' : 'text-zy-green'
  const expireText = user?.membership_expire_at
    ? new Date(user.membership_expire_at).toLocaleDateString('zh-CN')
    : null

  // 推荐档位（Pro）
  const recommendedName = 'Pro'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-4xl bg-zy-bg-soft border border-zy-border rounded-xl shadow-2xl flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-zy-border-soft shrink-0">
          <h2 className="text-title font-semibold text-zy-text">个人中心</h2>
          <button onClick={() => setOpen(false)} className="btn-ghost w-7 h-7 p-0">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-auto px-6 py-5 space-y-6">
          {/* 用户信息 + 余额卡片 */}
          <div className="flex items-center gap-5 p-5 bg-gradient-to-r from-zy-bg-elev to-zy-bg-soft rounded-lg border border-zy-border-soft">
            <div className="w-14 h-14 rounded-full bg-gradient-to-br from-zy-accent to-zy-accent-soft flex items-center justify-center shrink-0">
              <UserIcon className="w-7 h-7 text-white" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-base font-semibold text-zy-text">{user?.username || '-'}</span>
                {user?.is_admin && (
                  <span className="text-xs px-1.5 py-0.5 rounded-md bg-zy-accent/20 text-zy-accent">管理员</span>
                )}
                {user?.membership_name && (
                  <span className="text-xs px-1.5 py-0.5 rounded-md bg-zy-accent/20 text-zy-accent flex items-center gap-1">
                    <Crown className="w-2.5 h-2.5" />
                    {user.membership_name}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1 mt-1 text-[12px] text-zy-text-dim">
                <Mail className="w-3 h-3 shrink-0" />
                <span className="truncate">{user?.email || '-'}</span>
              </div>
            </div>
            <div className="flex gap-6 shrink-0 pl-4 border-l border-zy-border-soft">
              <div className="flex flex-col items-end">
                <div className="flex items-center gap-1">
                  <Coins className={`w-4 h-4 ${creditColor}`} />
                  <span className={`text-xl font-bold ${creditColor}`}>{credits.toLocaleString()}</span>
                </div>
                <span className="text-xs text-zy-text-dim mt-0.5">积分余额</span>
              </div>
              {expireText && (
                <div className="flex flex-col items-end">
                  <span className="text-sm font-semibold text-zy-text">{expireText}</span>
                  <span className="text-xs text-zy-text-dim mt-0.5">会员到期</span>
                </div>
              )}
            </div>
          </div>

          {/* 成功提示 */}
          {successMsg && (
            <div className="px-4 py-2.5 rounded-lg bg-zy-green/15 text-zy-green text-xs flex items-center gap-2">
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>{successMsg}</span>
              <button onClick={() => setSuccessMsg('')} className="ml-auto shrink-0 hover:opacity-70">
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* 错误提示 */}
          {error && (
            <div className="px-4 py-2.5 rounded-lg bg-zy-danger/15 text-zy-danger text-xs">{error}</div>
          )}

          {/* 轮询提示 */}
          {pendingOrder && (
            <div className="px-4 py-3 rounded-lg bg-zy-accent/10 border border-zy-accent/30 text-xs text-zy-text-soft flex items-center gap-3">
              <Loader2 className="w-4 h-4 text-zy-accent animate-spin shrink-0" />
              <div className="flex-1">
                <div className="text-zy-text font-medium">订单 {pendingOrder.orderNo.slice(-8)} 等待支付中</div>
                <div className="text-xs text-zy-text-dim mt-0.5">支付完成后自动刷新会员状态（约 2 秒一次）</div>
              </div>
              <span className="text-zy-accent font-semibold">¥{pendingOrder.amount}</span>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="w-6 h-6 text-zy-accent animate-spin" />
            </div>
          ) : (
            <>
              {/* ============ 会员套餐 ============ */}
              <section>
                <div className="flex items-center gap-2 mb-4">
                  <Sparkles className="w-4 h-4 text-zy-accent" />
                  <h3 className="text-sm font-semibold text-zy-text">选择会员套餐</h3>
                  <span className="text-xs text-zy-text-dim">订阅后每月自动发放积分</span>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
                  {memberships.map((m) => {
                    const isCurrent = user?.membership_id === m.id
                    const isRecommended = m.name === recommendedName
                    const isFree = m.price === 0
                    return (
                      <div
                        key={m.id}
                        className={`relative flex flex-col p-4 rounded-lg border transition-all ${
                          isCurrent
                            ? 'border-zy-accent bg-zy-accent/5'
                            : isRecommended
                              ? 'border-zy-accent/60 bg-zy-bg-elev'
                              : 'border-zy-border-soft bg-zy-bg-elev hover:border-zy-accent/40'
                        }`}
                      >
                        {/* 角标 */}
                        {isCurrent && (
                          <span className="absolute -top-2 left-3 text-xs px-2 py-0.5 rounded-md bg-zy-accent text-white">
                            当前
                          </span>
                        )}
                        {!isCurrent && isRecommended && (
                          <span className="absolute -top-2 left-3 text-xs px-2 py-0.5 rounded-md bg-gradient-to-r from-zy-accent to-zy-accent-soft text-white">
                            推荐
                          </span>
                        )}

                        {/* 套餐名 */}
                        <div className="text-sm font-semibold text-zy-text mb-1">{m.name}</div>
                        <div className="text-xs text-zy-text-dim mb-3 line-clamp-2 min-h-[28px]">
                          {m.description || ''}
                        </div>

                        {/* 价格 */}
                        <div className="flex items-baseline gap-0.5 mb-2">
                          <span className="text-xs text-zy-text-dim">¥</span>
                          <span className="text-2xl font-bold text-zy-text">{m.price.toFixed(m.price === 0 ? 0 : m.price < 10 ? 1 : 0)}</span>
                          <span className="text-xs text-zy-text-dim ml-1">/ {m.duration_days}天</span>
                        </div>

                        {/* 每月积分 */}
                        <div className="flex items-center gap-1 mb-3">
                          <Zap className="w-3 h-3 text-zy-accent" />
                          <span className="text-sm font-semibold text-zy-accent">
                            {m.monthly_credits.toLocaleString()}
                          </span>
                          <span className="text-xs text-zy-text-dim">积分/月</span>
                        </div>

                        {/* 功能列表 */}
                        <ul className="space-y-1 mb-4 flex-1">
                          {Object.entries(m.features || {}).slice(0, 4).map(([k, v]) => (
                            <li key={k} className="flex items-start gap-1 text-xs text-zy-text-soft">
                              <Check className="w-3 h-3 text-zy-green shrink-0 mt-0.5" />
                              <span>{String(v)}</span>
                            </li>
                          ))}
                        </ul>

                        {/* 订阅按钮 */}
                        {isCurrent ? (
                          <button
                            disabled
                            className="btn-ghost w-full h-7 text-xs font-medium cursor-default"
                          >
                            当前套餐
                          </button>
                        ) : isFree ? (
                          <button
                            disabled
                            className="btn-ghost w-full h-7 text-xs font-medium cursor-default"
                          >
                            免费用户
                          </button>
                        ) : (
                          <button
                            onClick={() => {
                              setSelectedMembership(m)
                              setError('')
                            }}
                            className={`w-full h-7 rounded-md text-xs font-medium transition-colors ${
                              isRecommended
                                ? 'btn-primary'
                                : 'btn-ghost'
                            }`}
                          >
                            立即订阅
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              </section>

              {/* ============ 积分包充值 ============ */}
              <section>
                <div className="flex items-center gap-2 mb-3">
                  <TrendingUp className="w-4 h-4 text-zy-accent" />
                  <h3 className="text-sm font-semibold text-zy-text">积分包充值</h3>
                  <span className="text-xs text-zy-text-dim">额外补充积分，永久有效</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {packages.map((pkg) => {
                    const total = pkg.credits + pkg.bonus
                    return (
                      <button
                        key={pkg.id}
                        onClick={() => handlePurchasePackage(pkg)}
                        className="relative text-left p-3 rounded-lg border border-zy-border-soft bg-zy-bg-elev hover:border-zy-accent/50 transition-all group"
                      >
                        <div className="flex items-center gap-1.5 mb-1.5">
                          <Zap className="w-3.5 h-3.5 text-zy-accent shrink-0" />
                          <span className="text-xs font-semibold text-zy-text">{pkg.name}</span>
                        </div>
                        <div className="flex items-baseline gap-1 mb-0.5">
                          <span className="text-xl font-bold text-zy-accent">{total.toLocaleString()}</span>
                          <span className="text-xs text-zy-text-dim">积分</span>
                        </div>
                        {pkg.bonus > 0 && (
                          <div className="text-xs text-zy-green mb-1">含 {pkg.bonus} 赠送</div>
                        )}
                        <div className="flex items-center justify-between mt-2">
                          <span className="text-base font-bold text-zy-text">¥{pkg.price.toFixed(2)}</span>
                          <span className="text-xs text-zy-accent group-hover:underline">去支付</span>
                        </div>
                      </button>
                    )
                  })}
                </div>
              </section>

              {/* ============ 邀请好友 + 兑换码 ============ */}
              <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {/* 邀请好友 */}
                <div className="p-4 rounded-lg border border-zy-border-soft bg-zy-bg-elev">
                  <div className="flex items-center gap-2 mb-3">
                    <Users className="w-4 h-4 text-zy-accent" />
                    <h4 className="text-sm font-semibold text-zy-text">邀请好友</h4>
                  </div>

                  {inviteStats ? (
                    <>
                      <div className="text-xs text-zy-text-dim mb-1.5">我的邀请码</div>
                      <div className="flex items-center gap-2 mb-3">
                        <code className="flex-1 px-3 py-2 rounded-md bg-zy-bg-soft border border-zy-border-soft text-zy-accent font-mono text-base font-bold tracking-widest">
                          {inviteStats.invite_code}
                        </code>
                        <button
                          onClick={handleCopyInvite}
                          className="btn-ghost h-9 px-3 flex items-center gap-1.5"
                          title="复制邀请码"
                        >
                          {copied ? (
                            <Check className="w-4 h-4 text-zy-green" />
                          ) : (
                            <Copy className="w-4 h-4" />
                          )}
                          <span className="text-xs">{copied ? '已复制' : '复制'}</span>
                        </button>
                      </div>

                      <div className="grid grid-cols-3 gap-2 mb-2">
                        <div className="px-2 py-1.5 rounded-md bg-zy-bg-soft text-center">
                          <div className="text-base font-bold text-zy-text">{inviteStats.invited_count}</div>
                          <div className="text-[10px] text-zy-text-dim">已邀请</div>
                        </div>
                        <div className="px-2 py-1.5 rounded-md bg-zy-bg-soft text-center">
                          <div className="text-base font-bold text-zy-green">{inviteStats.rewarded_count}</div>
                          <div className="text-[10px] text-zy-text-dim">已奖励</div>
                        </div>
                        <div className="px-2 py-1.5 rounded-md bg-zy-bg-soft text-center">
                          <div className="text-base font-bold text-zy-accent">{inviteStats.total_credits_earned}</div>
                          <div className="text-[10px] text-zy-text-dim">已得积分</div>
                        </div>
                      </div>

                      <div className="text-[11px] text-zy-text-dim leading-relaxed">
                        分享邀请码给好友，好友注册成功后双方可获得积分奖励
                      </div>
                    </>
                  ) : (
                    <div className="text-xs text-zy-text-dim">邀请信息加载中...</div>
                  )}
                </div>

                {/* 兑换码 */}
                <div className="p-4 rounded-lg border border-zy-border-soft bg-zy-bg-elev">
                  <div className="flex items-center gap-2 mb-3">
                    <Ticket className="w-4 h-4 text-zy-accent" />
                    <h4 className="text-sm font-semibold text-zy-text">兑换码</h4>
                  </div>
                  <div className="text-xs text-zy-text-dim mb-1.5">输入兑换码获取积分</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={redeemInput}
                      onChange={(e) => {
                        setRedeemInput(e.target.value)
                        setRedeemError('')
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !redeeming) handleRedeem()
                      }}
                      placeholder="请输入兑换码"
                      className="flex-1 h-9 px-3 rounded-md bg-zy-bg-soft border border-zy-border-soft text-zy-text text-sm font-mono tracking-wide focus:outline-none focus:border-zy-accent/60"
                      disabled={redeeming}
                    />
                    <button
                      onClick={handleRedeem}
                      disabled={redeeming || !redeemInput.trim()}
                      className="btn-primary h-9 px-4 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
                    >
                      {redeeming ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Gift className="w-3.5 h-3.5" />
                      )}
                      兑换
                    </button>
                  </div>
                  {redeemError && (
                    <div className="mt-2 text-xs text-zy-danger">{redeemError}</div>
                  )}
                  <div className="mt-3 text-[11px] text-zy-text-dim leading-relaxed">
                    每个兑换码仅可兑换一次，多用户兑换码达到上限后失效。请通过官方活动或购买积分包获取兑换码。
                  </div>
                </div>
              </section>

              {/* 积分说明 */}
              <div className="px-4 py-3 rounded-lg bg-zy-bg-elev/50 border border-zy-border-soft">
                <h4 className="text-xs font-semibold text-zy-text mb-2 flex items-center gap-1.5">
                  <Coins className="w-3.5 h-3.5 text-zy-accent" />
                  积分说明
                </h4>
                <div className="text-xs text-zy-text-soft space-y-1">
                  <p>• AI 对话按 token 消耗积分，每 1000 token ≈ 1 积分（基础倍率）</p>
                  <p>• 订阅会员每月自动发放对应额度积分，到期未用清零</p>
                  <p>• 积分包充值的积分永久有效，不随会员周期清零</p>
                  <p>• 积分余额不足时无法使用 AI 对话，请及时充值或订阅</p>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* ============ 支付方式选择弹层 ============ */}
      {(selectedMembership || selectedPackage) && (
        <PaymentMethodDialog
          membership={selectedMembership}
          pkg={selectedPackage}
          methods={paymentMethods}
          paying={paying}
          onClose={() => {
            setSelectedMembership(null)
            setSelectedPackage(null)
          }}
          onConfirm={handleSubscribe}
        />
      )}
    </div>
  )
}

/** 支付方式选择子弹层（会员套餐或积分包共用） */
function PaymentMethodDialog({
  membership,
  pkg,
  methods,
  paying,
  onClose,
  onConfirm,
}: {
  membership: Membership | null
  pkg: CreditPackage | null
  methods: Array<{ id: number; method: string; name: string }>
  paying: boolean
  onClose: () => void
  onConfirm: (method: string) => void
}) {
  const [selected, setSelected] = useState<string | null>(null)

  // 计算订单摘要
  const summary = useMemo(() => {
    if (membership) {
      const price = membership.price
      const display = price < 10 ? price.toFixed(1) : price === Math.floor(price) ? price.toFixed(0) : price.toFixed(2)
      return {
        title: '确认订阅',
        subjectLabel: '套餐',
        subjectName: membership.name,
        rows: [
          { label: '每月积分', value: `${membership.monthly_credits.toLocaleString()} 积分` },
          { label: '有效期', value: `${membership.duration_days} 天` },
        ],
        amount: display,
        isMembership: true,
      }
    }
    if (pkg) {
      const total = pkg.credits + pkg.bonus
      return {
        title: '确认购买',
        subjectLabel: '积分包',
        subjectName: pkg.name,
        rows: [
          { label: '积分数量', value: `${total.toLocaleString()} 积分` },
          ...(pkg.bonus > 0 ? [{ label: '含赠送', value: `${pkg.bonus} 积分` }] : []),
        ],
        amount: pkg.price.toFixed(2),
        isMembership: false,
      }
    }
    return null
  }, [membership, pkg])

  if (!summary) return null

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-zy-bg-soft border border-zy-border rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-5 py-3 border-b border-zy-border-soft">
          <button onClick={onClose} className="btn-ghost w-7 h-7 p-0 -ml-1">
            <ArrowLeft className="w-4 h-4" />
          </button>
          <h3 className="text-sm font-semibold text-zy-text">{summary.title}</h3>
        </div>

        <div className="p-5 space-y-4">
          {/* 订单摘要 */}
          <div className="p-4 rounded-lg bg-zy-bg-elev border border-zy-border-soft">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-zy-text-dim">{summary.subjectLabel}</span>
              <span className="text-sm font-semibold text-zy-text">{summary.subjectName}</span>
            </div>
            {summary.rows.map((row) => (
              <div key={row.label} className="flex items-center justify-between mb-2">
                <span className="text-xs text-zy-text-dim">{row.label}</span>
                <span className="text-sm font-semibold text-zy-accent">{row.value}</span>
              </div>
            ))}
            <div className="flex items-center justify-between pt-2 border-t border-zy-border-soft">
              <span className="text-xs text-zy-text-dim">应付金额</span>
              <span className="text-lg font-bold text-zy-text">¥{summary.amount}</span>
            </div>
          </div>

          {/* 支付方式 */}
          <div>
            <div className="text-xs text-zy-text-dim mb-2">选择支付方式</div>
            <div className="space-y-3">
              {methods.length === 0 && (
                <div className="text-xs text-zy-text-dim py-2">暂无可用支付方式，请联系管理员</div>
              )}
              {methods.map((m) => (
                <button
                  key={m.id}
                  onClick={() => setSelected(m.method)}
                  className={`w-full flex items-center gap-3 p-3 rounded-lg border transition-all ${
                    selected === m.method
                      ? 'border-zy-accent bg-zy-accent/5'
                      : 'border-zy-border-soft bg-zy-bg-elev hover:border-zy-accent/40'
                  }`}
                >
                  <CreditCard className={`w-4 h-4 ${selected === m.method ? 'text-zy-accent' : 'text-zy-text-dim'}`} />
                  <span className="text-sm text-zy-text flex-1 text-left">{m.name}</span>
                  <div
                    className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                      selected === m.method ? 'border-zy-accent' : 'border-zy-border'
                    }`}
                  >
                    {selected === m.method && <div className="w-2 h-2 rounded-full bg-zy-accent" />}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* 确认按钮 */}
          <button
            onClick={() => selected && onConfirm(selected)}
            disabled={!selected || paying}
            className="w-full py-2.5 rounded-lg bg-zy-accent text-white text-sm font-semibold hover:bg-zy-accent-soft disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2"
          >
            {paying ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                正在下单...
              </>
            ) : summary.isMembership ? (
              <>
                <Crown className="w-4 h-4" />
                确认支付 ¥{summary.amount}
              </>
            ) : (
              <>
                <Zap className="w-4 h-4" />
                确认支付 ¥{summary.amount}
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
