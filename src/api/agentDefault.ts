// 默认智能体蓝本接口（后端 /api/admin/agent-defaults）
// 蓝本 = 注册时给新用户发放的默认智能体及其默认模板（注册种子配置源）
import request from './index'

export interface BlueprintTemplateItem {
  slug: string
  name: string
  description?: string | null
  category?: string | null
  usage_hint?: string | null
  prompt: string
}

export interface AgentBlueprintItem {
  id: number
  slug: string
  name: string
  job_title?: string | null
  description?: string | null
  system_prompt: string
  enabled_tools?: string[] | null
  icon?: string | null
  templates?: BlueprintTemplateItem[] | null
  enabled: boolean
  sort_order: number
  created_at: string
  updated_at: string
}

export type AgentBlueprintForm = Partial<Omit<AgentBlueprintItem, 'id' | 'created_at' | 'updated_at'>>

export function getAgentBlueprints() {
  return request.get<{ items: AgentBlueprintItem[]; total: number }>('/admin/agent-defaults')
}

export function createAgentBlueprint(data: Record<string, any>) {
  return request.post<AgentBlueprintItem>('/admin/agent-defaults', data)
}

export function updateAgentBlueprint(id: number, data: Record<string, any>) {
  return request.put<AgentBlueprintItem>(`/admin/agent-defaults/${id}`, data)
}

export function deleteAgentBlueprint(id: number) {
  return request.delete(`/admin/agent-defaults/${id}`)
}

// 给指定用户重跑默认智能体发放（幂等补发：已有同名 agent/模板跳过，只补新增）
export function reseedUserAgents(userId: number) {
  return request.post<{ granted: number }>('/admin/agent-defaults/reseed', null, {
    params: { user_id: userId },
  })
}
