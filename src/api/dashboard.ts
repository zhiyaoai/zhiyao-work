// 仪表盘接口
import request from './index'
import type { ApiResponse, DashboardStats, DashboardAdvancedData } from '@/types'

// 获取仪表盘统计数据
export function getStats() {
  return request.get<DashboardStats>('/admin/dashboard')
}

// P2 修复（2026-09）：API 分层收口——获取高级运营指标
// （原 views/dashboard/index.vue 直调 request.get('/admin/dashboard/advanced')，下沉至此）
export function getDashboardAdvanced() {
  return request.get<DashboardAdvancedData>('/admin/dashboard/advanced')
}
