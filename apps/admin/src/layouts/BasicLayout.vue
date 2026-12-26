<script setup lang="ts">
// 后台主布局：侧边栏 + 顶栏 + 内容区
import { ref, computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { message, Modal } from 'ant-design-vue'
import {
  DashboardOutlined,
  UserOutlined,
  SettingOutlined,
  WalletOutlined,
  CloudOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  LogoutOutlined,
  UserOutlined as UserAvatarOutlined,
  DownOutlined,
  MessageOutlined,
  GoldOutlined,
  BarChartOutlined,
  CrownOutlined,
  GiftOutlined,
  TeamOutlined,
  KeyOutlined,
  HeartOutlined,
  RocketOutlined,
  SoundOutlined,
  AppstoreOutlined,
  CloudUploadOutlined
} from '@ant-design/icons-vue'
import { useAuthStore } from '@/store/auth'

const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const { user } = storeToRefs(authStore)

// 侧边栏折叠状态
const collapsed = ref(false)
// 菜单展开的子菜单 key
const openKeys = ref<string[]>([])
// 选中的菜单项
const selectedKeys = ref<string[]>([route.path])

// 当前路由对应的标题，用于面包屑
const currentTitle = computed(() => (route.meta.title as string) || '')

// 根据当前路径自动展开子菜单
watch(
  () => route.path,
  (path) => {
    selectedKeys.value = [path]
    if (path.startsWith('/billing')) {
      openKeys.value = ['billing']
    }
    if (path.startsWith('/operation')) {
      openKeys.value = ['operation']
    }
    if (path.startsWith('/models')) {
      openKeys.value = ['models']
    }
    if (path.startsWith('/settings')) {
      openKeys.value = ['settings']
    }
  },
  { immediate: true }
)

// 菜单点击跳转
function onMenuClick({ key }: { key: string }) {
  router.push(key)
}

// 退出登录确认
function handleLogout() {
  Modal.confirm({
    title: '确认退出',
    content: '确定要退出登录吗？',
    okText: '退出',
    cancelText: '取消',
    onOk: () => {
      authStore.logout()
      message.success('已退出登录')
      router.push('/login')
    }
  })
}
</script>

<template>
  <a-layout class="basic-layout">
    <!-- 侧边栏 -->
    <a-layout-sider
      v-model:collapsed="collapsed"
      :trigger="null"
      collapsible
      :width="220"
      class="layout-sider"
    >
      <!-- Logo -->
      <div class="logo">
        <span class="logo-icon">Z</span>
        <span v-if="!collapsed" class="logo-text">Zhiyao Work 管理后台</span>
      </div>
      <a-menu
        v-model:selectedKeys="selectedKeys"
        v-model:openKeys="openKeys"
        theme="dark"
        mode="inline"
        @click="onMenuClick"
      >
        <a-menu-item key="/dashboard">
          <DashboardOutlined />
          <span>仪表盘</span>
        </a-menu-item>
        <a-menu-item key="/users">
          <UserOutlined />
          <span>用户管理</span>
        </a-menu-item>
        <a-sub-menu key="billing">
          <template #title>
            <CrownOutlined />
            <span>会员与积分</span>
          </template>
          <a-menu-item key="/billing/memberships">
            <CrownOutlined />
            会员套餐
          </a-menu-item>
          <a-menu-item key="/billing/orders">
            <WalletOutlined />
            订单列表
          </a-menu-item>
          <a-menu-item key="/billing/credits">
            <GoldOutlined />
            积分包管理
          </a-menu-item>
          <a-menu-item key="/billing/stats">
            <BarChartOutlined />
            消耗统计
          </a-menu-item>
        </a-sub-menu>
        <a-sub-menu key="models">
          <template #title>
            <CloudOutlined />
            <span>模型配置</span>
          </template>
          <a-menu-item key="/models">
            <CloudOutlined />
            模型配置
          </a-menu-item>
          <a-menu-item key="/models/key-health">
            <HeartOutlined />
            Key 健康仪表盘
          </a-menu-item>
        </a-sub-menu>
        <a-menu-item key="/tools">
          <AppstoreOutlined />
          <span>工具管理</span>
        </a-menu-item>
        <a-sub-menu key="operation">
          <template #title>
            <RocketOutlined />
            <span>运营管理</span>
          </template>
          <a-menu-item key="/operation/signup-bonus">
            <GiftOutlined />
            注册送积分
          </a-menu-item>
          <a-menu-item key="/operation/invite-reward">
            <TeamOutlined />
            邀请好友送积分
          </a-menu-item>
          <a-menu-item key="/operation/redemption-codes">
            <KeyOutlined />
            兑换码管理
          </a-menu-item>
          <a-menu-item key="/operation/announcements">
            <SoundOutlined />
            公告管理
          </a-menu-item>
        </a-sub-menu>
        <a-sub-menu key="settings">
          <template #title>
            <SettingOutlined />
            <span>系统设置</span>
          </template>
          <a-menu-item key="/settings/payment">
            <WalletOutlined />
            支付配置
          </a-menu-item>
          <a-menu-item key="/settings/auth">
            <UserOutlined />
            注册登录管理
          </a-menu-item>
          <a-menu-item key="/settings/client-update">
            <CloudUploadOutlined />
            更新推送
          </a-menu-item>
          <a-menu-item key="/settings">
            <SettingOutlined />
            系统信息
          </a-menu-item>
        </a-sub-menu>
      </a-menu>
    </a-layout-sider>

    <a-layout class="layout-main">
      <!-- 顶栏 -->
      <a-layout-header class="layout-header">
        <div class="header-left">
          <span class="trigger" @click="collapsed = !collapsed">
            <MenuFoldOutlined v-if="!collapsed" />
            <MenuUnfoldOutlined v-else />
          </span>
          <a-breadcrumb class="breadcrumb">
            <a-breadcrumb-item>首页</a-breadcrumb-item>
            <a-breadcrumb-item>{{ currentTitle }}</a-breadcrumb-item>
          </a-breadcrumb>
        </div>
        <div class="header-right">
          <a-dropdown>
            <span class="user-info" @click.prevent>
              <a-avatar :size="32" class="user-avatar">
                <template #icon><UserAvatarOutlined /></template>
              </a-avatar>
              <span class="username">{{ user?.username || '管理员' }}</span>
              <DownOutlined class="dropdown-icon" />
            </span>
            <template #overlay>
              <a-menu>
                <a-menu-item key="profile" disabled>
                  <UserOutlined />
                  <span>个人信息</span>
                </a-menu-item>
                <a-menu-divider />
                <a-menu-item key="logout" @click="handleLogout">
                  <LogoutOutlined />
                  <span>退出登录</span>
                </a-menu-item>
              </a-menu>
            </template>
          </a-dropdown>
        </div>
      </a-layout-header>

      <!-- 内容区 -->
      <a-layout-content class="layout-content">
        <router-view />
      </a-layout-content>
    </a-layout>
  </a-layout>
</template>

<style scoped>
.basic-layout {
  min-height: 100vh;
}

.layout-sider {
  box-shadow: 2px 0 8px rgba(0, 0, 0, 0.08);
}

.logo {
  height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  overflow: hidden;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.logo-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  background: linear-gradient(135deg, #4f46e5, #764ba2);
  color: #fff;
  font-weight: 700;
  font-size: 20px;
  flex-shrink: 0;
}

.logo-text {
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
}

.layout-main {
  background: #f5f6fa;
}

.layout-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: #fff;
  padding: 0 24px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.06);
  height: 60px;
  line-height: 60px;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 16px;
}

.trigger {
  font-size: 18px;
  cursor: pointer;
  padding: 4px;
  color: #4f46e5;
  transition: color 0.2s;
}

.trigger:hover {
  color: #764ba2;
}

.breadcrumb {
  font-size: 14px;
}

.header-right {
  display: flex;
  align-items: center;
}

.user-info {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  padding: 0 8px;
  border-radius: 6px;
  transition: background 0.2s;
}

.user-info:hover {
  background: #f5f6fa;
}

.user-avatar {
  background: linear-gradient(135deg, #4f46e5, #764ba2);
}

.username {
  font-size: 14px;
  color: #1f2937;
}

.dropdown-icon {
  font-size: 10px;
  color: #9ca3af;
}

.layout-content {
  margin: 16px;
  padding: 24px;
  background: #fff;
  border-radius: 12px;
  min-height: calc(100vh - 92px);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}
</style>
