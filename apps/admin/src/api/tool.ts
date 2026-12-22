// 工具管理接口（后端 /api/admin/tools）：客户端上报的工具目录
import request from './index'

export interface ToolCatalogEntry {
  name: string
  label: string
  description: string
}

export interface ToolCatalogGroup {
  group: string
  tools: ToolCatalogEntry[]
}

export interface ToolCatalogData {
  client_version: string | null
  reported_at: string | null
  total_tools: number
  groups: ToolCatalogGroup[]
}

export function getToolCatalog() {
  return request.get<ToolCatalogData>('/admin/tools/catalog')
}
