// 用户管理接口
import request from './index'
import type { ApiResponse, PaginatedResponse, User, UserForm, UserDetailData } from '@/types'

// 用户列表查询参数
export interface UserQueryParams {
  page?: number
  page_size?: number
  keyword?: string
  status?: string
}

// 获取用户列表
export function getUsers(params: UserQueryParams) {
  return request.get<PaginatedResponse<User>>('/admin/users', { params })
}

// 创建用户
export function createUser(data: UserForm) {
  return request.post<User>('/admin/users', data)
}

// 获取用户详情
export function getUser(id: number) {
  return request.get<User>(`/admin/users/${id}`)
}

// P2 修复（2026-09）：API 分层收口——获取用户聚合详情
// （原 views/users/index.vue 直调 request.get('/admin/users/{id}/detail')，下沉至此）
export function getUserDetail(id: number) {
  return request.get<UserDetailData>(`/admin/users/${id}/detail`)
}

// 更新用户
// P1 修复（2026-09，C-6）：参数放宽为 Partial<UserForm>，支持部分更新
// （后端 UserUpdate 全字段 Optional 且 exclude_unset=True，仅更新传入字段），
// 状态启停等场景只传变更字段，避免手工拼装整条记录造成并发覆盖
export function updateUser(id: number, data: Partial<UserForm>) {
  return request.put<User>(`/admin/users/${id}`, data)
}

// 删除用户
export function deleteUser(id: number) {
  return request.delete(`/admin/users/${id}`)
}
