// 会员管理接口
import request from './index'
import type { ApiResponse, Membership, MembershipForm } from '@/types'

// 获取会员列表
export function getMemberships() {
  return request.get<Membership[]>('/admin/memberships')
}

// 创建会员
export function createMembership(data: MembershipForm) {
  return request.post<Membership>('/admin/memberships', data)
}

// 更新会员
export function updateMembership(id: number, data: MembershipForm) {
  return request.put<Membership>(`/admin/memberships/${id}`, data)
}

// 删除会员
export function deleteMembership(id: number) {
  return request.delete(`/admin/memberships/${id}`)
}
