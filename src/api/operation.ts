// 运营管理接口：登录注册方式 / 注册送积分 / 邀请好友送积分 / 兑换码 / 邀请关系 / 系统公告 / 客户端更新推送
import request from './index'
import type {
  ApiResponse,
  AuthMethodsConfig,
  SignupBonusConfig,
  InviteRewardConfig,
  ClientUpdateConfig,
  RedemptionCode,
  RedemptionCodeCreate,
  RedemptionCodeBatch,
  RedemptionCodeStats,
  RedemptionCodeQueryParams,
  InviteRelation,
  InviteStats,
  InviteRelationQueryParams,
  Announcement,
  AnnouncementCreate,
  AnnouncementUpdate,
  AnnouncementQueryParams
} from '@/types'

// ============ 登录注册方式配置 ============

export function getAuthMethods() {
  return request.get<AuthMethodsConfig>('/admin/settings/auth')
}

export function updateAuthMethods(data: AuthMethodsConfig) {
  return request.put<AuthMethodsConfig>('/admin/settings/auth', data)
}

// ============ 注册送积分配置 ============

export function getSignupBonus() {
  return request.get<SignupBonusConfig>('/admin/settings/signup-bonus')
}

export function updateSignupBonus(data: SignupBonusConfig) {
  return request.put<SignupBonusConfig>('/admin/settings/signup-bonus', data)
}

// ============ 邀请好友送积分配置 ============

export function getInviteReward() {
  return request.get<InviteRewardConfig>('/admin/settings/invite-reward')
}

export function updateInviteReward(data: InviteRewardConfig) {
  return request.put<InviteRewardConfig>('/admin/settings/invite-reward', data)
}

// ============ 客户端更新推送配置 ============

export function getClientUpdate() {
  return request.get<ClientUpdateConfig>('/admin/settings/client-update')
}

export function updateClientUpdate(data: ClientUpdateConfig) {
  return request.put<ClientUpdateConfig>('/admin/settings/client-update', data)
}

// ============ 兑换码管理 ============

export function getRedemptionCodes(params: RedemptionCodeQueryParams = {}) {
  return request.get<{
    items: RedemptionCode[]
    total: number
    page: number
    page_size: number
    total_pages: number
  }>('/admin/redemption-codes', { params })
}

export function createRedemptionCodes(data: RedemptionCodeCreate) {
  return request.post<RedemptionCodeBatch>('/admin/redemption-codes', data)
}

export function deleteRedemptionCode(id: number) {
  return request.delete(`/admin/redemption-codes/${id}`)
}

export function toggleRedemptionCodeStatus(id: number, action: 'enable' | 'disable') {
  return request.patch<RedemptionCode>(`/admin/redemption-codes/${id}/status`, undefined, {
    params: { action }
  })
}

export function getRedemptionCodeStats() {
  return request.get<RedemptionCodeStats>('/admin/redemption-codes/stats')
}

// ============ 邀请关系 ============

export function getInviteRelations(params: InviteRelationQueryParams = {}) {
  return request.get<{
    items: InviteRelation[]
    total: number
    page: number
    page_size: number
    total_pages: number
  }>('/admin/invites', { params })
}

export function getInviteStats() {
  return request.get<InviteStats>('/admin/invites/stats')
}

// ============ 系统公告 ============

export function getAnnouncements(params: AnnouncementQueryParams = {}) {
  return request.get<{
    items: Announcement[]
    total: number
    page: number
    page_size: number
    total_pages: number
  }>('/admin/announcements', { params })
}

export function createAnnouncement(data: AnnouncementCreate) {
  return request.post<Announcement>('/admin/announcements', data)
}

export function updateAnnouncement(id: number, data: AnnouncementUpdate) {
  return request.put<Announcement>(`/admin/announcements/${id}`, data)
}

export function toggleAnnouncementStatus(id: number, action: 'publish' | 'archive' | 'revert') {
  return request.patch<Announcement>(`/admin/announcements/${id}/status`, undefined, {
    params: { action }
  })
}

export function deleteAnnouncement(id: number) {
  return request.delete(`/admin/announcements/${id}`)
}
