// 积分管理接口
import request from './index'
import type {
  ApiResponse,
  CreditPackage,
  CreditPackageForm,
  CreditLog,
  CreditStats,
  CreditLogQueryParams
} from '@/types'

// ============ 积分包管理 ============

// 获取积分包列表
export function getCreditPackages() {
  return request.get<CreditPackage[]>('/admin/credits/packages')
}

// 创建积分包
export function createCreditPackage(data: CreditPackageForm) {
  return request.post<CreditPackage>('/admin/credits/packages', data)
}

// 更新积分包
export function updateCreditPackage(id: number, data: Partial<CreditPackageForm>) {
  return request.put<CreditPackage>(`/admin/credits/packages/${id}`, data)
}

// 删除积分包（下架）
export function deleteCreditPackage(id: number) {
  return request.delete(`/admin/credits/packages/${id}`)
}

// ============ 积分记录 ============

// 获取积分变动记录
export function getCreditLogs(params?: CreditLogQueryParams) {
  return request.get<{ list: CreditLog[]; total: number; page: number; page_size: number }>(
    '/admin/credits/logs',
    { params }
  )
}

// ============ 消耗统计 ============

// 获取积分消耗统计
export function getCreditStats() {
  return request.get<CreditStats>('/admin/credits/stats')
}

// ============ 用户积分调整 ============

// 管理员调整用户积分
export function adjustUserCredits(data: { user_id: number; delta: number; remark?: string }) {
  return request.post<{ user_id: number; credits: number; log_id: number }>(
    '/admin/credits/adjust',
    data
  )
}
