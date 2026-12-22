// 路由配置
import { createRouter, createWebHistory } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import { message } from 'ant-design-vue'
import { useAuthStore } from '@/store/auth'

const routes: RouteRecordRaw[] = [
  {
    path: '/login',
    name: 'Login',
    component: () => import('@/views/login/index.vue'),
    meta: { title: '登录' }
  },
  {
    path: '/',
    component: () => import('@/layouts/BasicLayout.vue'),
    redirect: '/dashboard',
    meta: { requiresAuth: true, requiresAdmin: true },
    children: [
      {
        path: 'dashboard',
        name: 'Dashboard',
        component: () => import('@/views/dashboard/index.vue'),
        meta: { title: '仪表盘' }
      },
      {
        path: 'users',
        name: 'Users',
        component: () => import('@/views/users/index.vue'),
        meta: { title: '用户管理' }
      },
      {
        path: 'billing/memberships',
        name: 'BillingMemberships',
        component: () => import('@/views/memberships/index.vue'),
        meta: { title: '会员套餐' }
      },
      {
        path: 'billing/orders',
        name: 'BillingOrders',
        component: () => import('@/views/payments/orders.vue'),
        meta: { title: '订单列表' }
      },
      {
        path: 'billing/credits',
        name: 'BillingCredits',
        component: () => import('@/views/credits/packages.vue'),
        meta: { title: '积分包管理' }
      },
      {
        path: 'billing/stats',
        name: 'BillingStats',
        component: () => import('@/views/credits/stats.vue'),
        meta: { title: '消耗统计' }
      },
      {
        path: 'models',
        name: 'ModelConfigs',
        component: () => import('@/views/models/configs.vue'),
        meta: { title: '模型配置' }
      },
      {
        path: 'models/key-health',
        name: 'KeyHealth',
        component: () => import('@/views/models/key-health.vue'),
        meta: { title: 'Key 健康仪表盘' }
      },
      {
        path: 'tools',
        name: 'ToolManagement',
        component: () => import('@/views/tools/index.vue'),
        meta: { title: '工具管理' }
      },
      {
        path: 'settings/payment',
        name: 'PaymentSettings',
        component: () => import('@/views/payments/config.vue'),
        meta: { title: '支付配置' }
      },
      {
        path: 'settings/auth',
        name: 'AuthSettings',
        component: () => import('@/views/settings/auth.vue'),
        meta: { title: '注册登录管理' }
      },
      {
        path: 'settings/client-update',
        name: 'ClientUpdate',
        component: () => import('@/views/settings/client-update.vue'),
        meta: { title: '更新推送' }
      },
      {
        path: 'settings',
        name: 'Settings',
        component: () => import('@/views/settings/index.vue'),
        meta: { title: '系统设置' }
      },
      {
        path: 'operation/signup-bonus',
        name: 'SignupBonus',
        component: () => import('@/views/operation/signup-bonus.vue'),
        meta: { title: '注册送积分' }
      },
      {
        path: 'operation/invite-reward',
        name: 'InviteReward',
        component: () => import('@/views/operation/invite-reward.vue'),
        meta: { title: '邀请好友送积分' }
      },
      {
        path: 'operation/redemption-codes',
        name: 'RedemptionCodes',
        component: () => import('@/views/operation/redemption-codes.vue'),
        meta: { title: '兑换码管理' }
      },
      {
        path: 'operation/announcements',
        name: 'Announcements',
        component: () => import('@/views/operation/announcements.vue'),
        meta: { title: '公告管理' }
      }
    ]
  },
  {
    path: '/:pathMatch(.*)*',
    redirect: '/dashboard'
  }
]

const router = createRouter({
  history: createWebHistory(),
  routes
})

// 路由守卫
const WHITE_LIST = ['/login']

router.beforeEach((to, _from, next) => {
  // P1 修复（2026-09，C-8）：守卫内调用 useAuthStore()（不能在模块顶层——router/index.ts 是
  // 模块级文件，Pinia 在 main.ts 中先于 router 安装，守卫回调触发时 Pinia 已就绪）。
  // token 与 user 统一从 auth store 读取，单一数据源，不再手动 JSON.parse(localStorage.user)。
  const authStore = useAuthStore()
  const token = authStore.token
  const user = authStore.user

  // 白名单：/login
  if (WHITE_LIST.includes(to.path)) {
    // 已登录用户访问登录页，跳转到首页
    if (token && to.path === '/login') {
      next('/')
      return
    }
    next()
    return
  }

  // 未登录跳转到 /login
  if (!token) {
    next('/login')
    return
  }

  // 非 admin 用户跳转到 /login 并提示
  if (to.matched.some((r) => r.meta.requiresAdmin) && !user?.is_admin) {
    // P1 修复（2026-09，A-4）：文案明确是账号权限问题而非登录态问题
    message.error('该账号无管理后台权限，请联系管理员开通')
    next('/login')
    return
  }

  next()
})

export default router
