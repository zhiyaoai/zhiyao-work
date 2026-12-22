// 认证相关接口
import request from './index'
import type { ApiResponse, LoginRequest, LoginResponse, User } from '@/types'

// 登录
export function login(data: LoginRequest) {
  return request.post<LoginResponse>('/auth/login', data)
}

// 注册
export function register(data: { username: string; email: string; password: string }) {
  return request.post<LoginResponse>('/auth/register', data)
}

// 获取当前用户
export function getMe() {
  return request.get<User>('/auth/me')
}

// 刷新 token
export function refreshToken(token: string) {
  return request.post<LoginResponse>('/auth/refresh', { token })
}
