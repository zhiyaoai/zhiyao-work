// 模板管理接口（后端 /api/admin/templates）
import request from './index'

export type TemplateKind = 'prompt' | 'work_doc' | 'code_repo' | 'design_graph'

// work_doc 变量表单项
export interface WorkDocVariable {
  key: string
  label: string
  type: 'text' | 'textarea' | 'number' | 'date' | 'select'
  required?: boolean
  placeholder?: string
  default?: string
  options?: string[]
}

// work_doc 内容模板包
export interface WorkDocPayload {
  file_name: string
  file_type: 'md' | 'docx' | 'xlsx' | 'pptx'
  content?: string
  asset_url?: string
  variables?: WorkDocVariable[]
  fill_prompt: string
}

// code_repo 项目模板包
export interface CodeRepoPayload {
  git_url: string
  default_branch?: string
  install_command?: string
  run_command?: string
  verified?: boolean
}

// design_graph 画板工作流模板包
export interface DesignGraphPayload {
  graph: {
    nodes: Array<{ id: string; type: string; data: Record<string, any> }>
    edges: Array<{ source: string; target: string; edgeType?: string; weight?: number }>
  }
}

export type TemplatePayload = WorkDocPayload | CodeRepoPayload | DesignGraphPayload | Record<string, any> | null

export interface TemplateItem {
  id: number
  user_id: number | null
  username?: string | null
  email?: string | null
  name: string
  description?: string | null
  mode?: string | null
  category?: string | null
  icon?: string | null
  kind: TemplateKind
  prompt?: string | null
  /** M1 Agent 模板标签：AI 用法说明（模板标签展开时随正文注入，UI 不展示） */
  usage_hint?: string | null
  payload?: TemplatePayload
  thumb_url?: string | null
  initial_tools?: string[] | object[] | null
  is_system: boolean
  enabled: boolean
  use_count: number
  sort_order: number
  created_at: string
  updated_at: string
}

export interface TemplateForm {
  name: string
  description?: string
  mode?: string
  category?: string
  icon?: string
  kind?: TemplateKind
  prompt?: string
  usage_hint?: string | null
  payload?: TemplatePayload
  thumb_url?: string | null
  initial_tools?: string[] | object[] | null
  enabled?: boolean
  sort_order?: number
}

export interface TemplateAssetUploadResult {
  url: string
  filename: string
  size: number
  mime_type: string
}

export function getTemplates(params?: { keyword?: string; is_system?: boolean; kind?: TemplateKind; user_id?: number }) {
  return request.get<{ items: TemplateItem[]; total: number }>('/admin/templates', { params })
}

// data 类型放宽：表单字段 string 与后端期望 string|null 混合，由后端校验；
// userId 可选：传入时以该用户身份代建自定义模板，否则创建系统预置模板
export function createTemplate(data: Record<string, any>, userId?: number) {
  return request.post<TemplateItem>('/admin/templates', data, {
    params: userId !== undefined ? { user_id: userId } : undefined,
  })
}

export function updateTemplate(id: number, data: Record<string, any>) {
  return request.put<TemplateItem>(`/admin/templates/${id}`, data)
}

export function deleteTemplate(id: number) {
  return request.delete(`/admin/templates/${id}`)
}

// 上传模板资产（缩略图 / work_doc 模板文件），返回相对路径 url
export function uploadTemplateAsset(file: File) {
  const formData = new FormData()
  formData.append('file', file)
  return request.post<TemplateAssetUploadResult>('/admin/templates/upload', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 120000
  })
}

// code_repo 模板验证标记（白名单可信度）
export function verifyTemplate(id: number, verified: boolean) {
  return request.post<TemplateItem>(`/admin/templates/${id}/verify`, { verified })
}
