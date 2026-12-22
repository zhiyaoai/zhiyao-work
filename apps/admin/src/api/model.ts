// 模型配置接口
import request from './index'
import type { ApiResponse, ModelConfig, ModelConfigForm, KeyPoolStatus, KeyPoolHealth, CallStats, AlertRule, AlertRuleForm, AlertRecord, AlertCheckResult } from '@/types'

export type { ModelConfig, ModelConfigForm, KeyPoolStatus, KeyPoolHealth, CallStats, AlertRule, AlertRuleForm, AlertRecord, AlertCheckResult }

// 模型配置查询参数
export interface ModelConfigQueryParams {
  provider?: string
}

// 获取模型配置列表
export function getModelConfigs(params?: ModelConfigQueryParams) {
  return request.get<ModelConfig[]>('/admin/models', { params })
}

// 创建模型配置
export function createModelConfig(data: ModelConfigForm) {
  return request.post<ModelConfig>('/admin/models', data)
}

// 更新模型配置（支持部分字段更新：后端 exclude_unset 语义，如仅传 { status } 切换启停）
export function updateModelConfig(id: number, data: Partial<ModelConfigForm>) {
  return request.put<ModelConfig>(`/admin/models/${id}`, data)
}

// 删除模型配置
export function deleteModelConfig(id: number) {
  return request.delete(`/admin/models/${id}`)
}

// 查看模型 Key 池实时状态
export function getKeyPoolStatus(id: number) {
  return request.get<KeyPoolStatus[]>(`/admin/models/${id}/keypool-status`)
}

// 全局 Key 池健康总览（聚合所有模型）
export function getKeyPoolHealth() {
  return request.get<KeyPoolHealth>('/admin/models/keypool-health')
}

// ============================================================
// Key 调用量统计 + 告警配置
// ============================================================

// 获取 Key 调用量统计（按小时聚合）
export function getKeyCallStats(hours = 24, modelConfigId?: number) {
  const params: Record<string, number> = { hours }
  if (modelConfigId !== undefined) {
    params.model_config_id = modelConfigId
  }
  return request.get<CallStats>('/admin/key-health/stats', { params })
}

// 获取告警规则列表
export function getAlertRules() {
  return request.get<AlertRule[]>('/admin/key-health/alerts')
}

// 创建告警规则
export function createAlertRule(data: AlertRuleForm) {
  return request.post<AlertRule>('/admin/key-health/alerts', data)
}

// 更新告警规则
export function updateAlertRule(id: number, data: Partial<AlertRuleForm>) {
  return request.put<AlertRule>(`/admin/key-health/alerts/${id}`, data)
}

// 删除告警规则
export function deleteAlertRule(id: number) {
  return request.delete(`/admin/key-health/alerts/${id}`)
}

// 获取告警历史记录
export function getAlertRecords(limit = 50, ruleId?: number) {
  const params: Record<string, number> = { limit }
  if (ruleId !== undefined) {
    params.rule_id = ruleId
  }
  return request.get<AlertRecord[]>('/admin/key-health/alerts/records', { params })
}

// 手动触发告警检查
export function checkAlerts() {
  return request.post<AlertCheckResult>('/admin/key-health/alerts/check')
}
