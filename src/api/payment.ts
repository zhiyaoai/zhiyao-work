// 支付管理接口
import request from './index'
import type { ApiResponse, PaginatedResponse, PaymentConfig, PaymentConfigForm, PaymentOrder } from '@/types'

// 订单查询参数
export interface OrderQueryParams {
  page?: number
  page_size?: number
  status?: string
}

// 获取支付配置列表
export function getPaymentConfigs() {
  return request.get<PaymentConfig[]>('/admin/payments/config')
}

// 创建支付配置
export function createPaymentConfig(data: PaymentConfigForm) {
  return request.post<PaymentConfig>('/admin/payments/config', data)
}

// 更新支付配置
export function updatePaymentConfig(id: number, data: PaymentConfigForm) {
  return request.put<PaymentConfig>(`/admin/payments/config/${id}`, data)
}

// 删除支付配置
export function deletePaymentConfig(id: number) {
  return request.delete(`/admin/payments/config/${id}`)
}

// 获取订单列表
export function getOrders(params: OrderQueryParams) {
  return request.get<PaginatedResponse<PaymentOrder>>('/admin/payments/orders', { params })
}

// P2 修复（2026-09）：API 分层收口——手动履约订单
// （原 views/payments/orders.vue 直调 request.post('/admin/payments/orders/{id}/fulfill')，下沉至此）
export function fulfillOrder(id: number) {
  return request.post<PaymentOrder>(`/admin/payments/orders/${id}/fulfill`)
}

// P2 修复（2026-09）：API 分层收口——关闭订单
// （原 views/payments/orders.vue 直调 request.post('/admin/payments/orders/{id}/close')，下沉至此）
export function closeOrder(id: number) {
  return request.post<PaymentOrder>(`/admin/payments/orders/${id}/close`)
}

// P2 修复（2026-09）：API 分层收口——退款订单
// （原 views/payments/orders.vue 直调 request.post('/admin/payments/orders/{id}/refund')，下沉至此）
export function refundOrder(id: number) {
  return request.post<PaymentOrder>(`/admin/payments/orders/${id}/refund`)
}
