// 认证状态管理
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { User, LoginRequest } from '@/types'
import { login as loginApi, getMe } from '@/api/auth'

export const useAuthStore = defineStore('auth', () => {
  // 初始化时从 localStorage 恢复 token
  const token = ref<string>(localStorage.getItem('token') || '')
  // 初始化时从 localStorage 恢复 user
  const user = ref<User | null>(
    (() => {
      try {
        const u = localStorage.getItem('user')
        return u ? JSON.parse(u) : null
      } catch {
        return null
      }
    })()
  )

  // 登录：调用 API 并存储 token 和 user
  async function login(data: LoginRequest) {
    const res = await loginApi(data)
    token.value = res.data.access_token
    user.value = res.data.user
    // token 持久化到 localStorage
    localStorage.setItem('token', token.value)
    localStorage.setItem('user', JSON.stringify(user.value))
    return res.data
  }

  // 退出登录：清除状态和 localStorage
  function logout() {
    token.value = ''
    user.value = null
    localStorage.removeItem('token')
    localStorage.removeItem('user')
  }

  // 获取当前用户信息
  async function fetchUser() {
    const res = await getMe()
    user.value = res.data
    localStorage.setItem('user', JSON.stringify(user.value))
    return res.data
  }

  // 检查是否已认证
  function checkAuth() {
    return !!token.value
  }

  return { token, user, login, logout, fetchUser, checkAuth }
})
