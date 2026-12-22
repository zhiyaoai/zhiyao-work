// 对话记录管理接口
import request from './index'
import type {
  ApiResponse,
  Conversation,
  ConversationDetail,
  ConversationQueryParams,
  PaginatedResponse
} from '@/types'

// 获取对话列表
export function getConversations(params: ConversationQueryParams) {
  return request.get<PaginatedResponse<Conversation>>('/admin/conversations', { params })
}

// 获取对话详情（含全部消息）
export function getConversationDetail(id: number) {
  return request.get<ConversationDetail>(`/admin/conversations/${id}`)
}

// 删除对话
export function deleteConversation(id: number) {
  return request.delete(`/admin/conversations/${id}`)
}
