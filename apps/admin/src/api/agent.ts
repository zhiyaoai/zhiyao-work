// 智能体管理接口（后端 /api/admin/agents）
import request from './index'

/** 内置矢量头像（与前台 Zhiyao Work useAgentStore DEFAULT_AGENT_AVATARS 同源同 key）：
 *  icon 存短 key（"zy:xiaohong"），渲染时查本表得内联 data URI——
 *  后台与用户端展示一致，不依赖网络取图 */
const AVATAR_SVG = (bg: string, body: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="${bg}"/>${body}</svg>`,
  )}`

export const DEFAULT_AGENT_AVATARS: Record<string, string> = {
  // 知小红 · 秘书：文档页符号
  'zy:xiaohong': AVATAR_SVG(
    '#e0526b',
    '<g fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><rect x="21" y="15" width="22" height="34" rx="2.5"/><path d="M26 25h12M26 32h12M26 39h7"/></g>',
  ),
  // 知小蓝 · 程序员：代码括号
  'zy:xiaolan': AVATAR_SVG(
    '#3b82f6',
    '<g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="M25 21l-9 11 9 11"/><path d="M39 21l9 11-9 11"/><path d="M35 17l-6 30"/></g>',
  ),
  // 知小黄 · 导演：播放三角
  'zy:xiaohuang': AVATAR_SVG(
    '#f59e0b',
    '<path d="M25 20l20 12-20 12z" fill="#fff"/>',
  ),
  // 知小白 · 小说家：笔尖
  'zy:xiaobai': AVATAR_SVG(
    '#64748b',
    '<path d="M32 14l10 15-10 21-10-21z" fill="#fff"/><circle cx="32" cy="30" r="3" fill="#64748b"/>',
  ),
  // 知小黑 · 网络工程师：地球线框
  'zy:xiaohei': AVATAR_SVG(
    '#1e293b',
    '<g fill="none" stroke="#22d3ee" stroke-width="2.5"><circle cx="32" cy="32" r="15"/><ellipse cx="32" cy="32" rx="6.5" ry="15"/><path d="M17 32h30M19.5 24h25M19.5 40h25"/></g>',
  ),
  // 知小紫 · 自动化：齿轮环
  'zy:xiaozi': AVATAR_SVG(
    '#8b5cf6',
    '<circle cx="32" cy="32" r="12" fill="none" stroke="#fff" stroke-width="4.5" stroke-dasharray="6.3 4.2"/><circle cx="32" cy="32" r="5" fill="#fff"/>',
  ),
  // 知钥 · 全能 AGI：钥匙
  'zy:zhiyao': AVATAR_SVG(
    '#d97706',
    '<g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"><circle cx="25" cy="25" r="8"/><path d="M31 31l15 15M41 41l4-4M45 45l4-4"/></g>',
  ),
}

/**
 * 3D 风格上半身虚拟形象（H4，与前台 Zhiyao Work useAgentStore AGENT_FIGURES 同源同 key）：
 * 256×256 静态 SVG 退底图。admin 列表头像列与编辑弹窗预览优先用形象图，
 * 与前台 agent 形象展示保持一致。
 */
const FIGURE_SVG = (skin: string, hair: string, hairLight: string, cloth: string, clothDark: string, accent: string, badge: string) => {
  // 唯一 id 后缀：data URI 内的 <defs> gradient id 在同文档多次渲染时全局共享，
  // 同 id 不同色会串色——每个实例用随机 id 隔离
  const uid = Math.random().toString(36).slice(2, 8)
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
<defs>
  <radialGradient id="bg${uid}" cx=".5" cy=".3" r="1"><stop offset="0" stop-color="${accent}" stop-opacity=".25"/><stop offset=".65" stop-color="${accent}" stop-opacity=".08"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
  <linearGradient id="cl${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${cloth}"/><stop offset="1" stop-color="${clothDark}"/></linearGradient>
  <radialGradient id="fc${uid}" cx=".4" cy=".34" r=".85"><stop offset="0" stop-color="#ffe9d6"/><stop offset=".72" stop-color="${skin}"/><stop offset="1" stop-color="${skin}"/></radialGradient>
  <linearGradient id="hr${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${hairLight}"/><stop offset="1" stop-color="${hair}"/></linearGradient>
  <linearGradient id="sh${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity=".22"/><stop offset="1" stop-color="#000" stop-opacity="0"/></linearGradient>
</defs>
<rect width="256" height="256" fill="url(#bg${uid})"/>
<g>
  <ellipse cx="128" cy="84" rx="54" ry="55" fill="url(#hr${uid})"/>
  <path d="M74 92 Q66 62 88 52 Q80 34 104 34 Q100 22 124 26 Q150 20 158 42 Q180 48 172 76 Q184 84 176 100 Q186 112 170 116 L172 88 Q168 52 128 48 Q88 52 84 92 Z" fill="url(#hr${uid})" opacity=".9"/>
  <ellipse cx="128" cy="96" rx="45" ry="49" fill="url(#fc${uid})"/>
  <path d="M84 88 Q96 48 128 48 Q160 48 172 88 Q152 62 128 62 Q104 62 84 88 Z" fill="url(#hr${uid})"/>
  <ellipse cx="83" cy="104" rx="7" ry="10" fill="${skin}"/><ellipse cx="173" cy="104" rx="7" ry="10" fill="${skin}"/>
  <path d="M98 86 Q110 80 122 85" stroke="${hair}" stroke-width="3.5" fill="none" stroke-linecap="round" opacity=".75"/>
  <path d="M134 85 Q146 80 158 86" stroke="${hair}" stroke-width="3.5" fill="none" stroke-linecap="round" opacity=".75"/>
  <ellipse cx="110" cy="99" rx="6.5" ry="9" fill="#2d2a26"/><ellipse cx="146" cy="99" rx="6.5" ry="9" fill="#2d2a26"/>
  <circle cx="112" cy="96" r="2.2" fill="#fff"/><circle cx="148" cy="96" r="2.2" fill="#fff"/>
  <circle cx="108.5" cy="102" r="1.1" fill="#fff" opacity=".8"/><circle cx="144.5" cy="102" r="1.1" fill="#fff" opacity=".8"/>
  <ellipse cx="100" cy="114" rx="8" ry="4.5" fill="#f0a58f" opacity=".5"/><ellipse cx="156" cy="114" rx="8" ry="4.5" fill="#f0a58f" opacity=".5"/>
  <path d="M115 121 Q128 132 141 121" stroke="#8a5a44" stroke-width="4" fill="none" stroke-linecap="round"/>
  <path d="M42 256 Q46 184 128 176 Q210 184 214 256 Z" fill="url(#cl${uid})"/>
  <path d="M52 240 Q60 196 118 186 Q80 200 68 250 Z" fill="#fff" opacity=".1"/>
  <path d="M106 180 L128 208 L150 180 Q140 172 128 172 Q116 172 106 180 Z" fill="#fff" opacity=".92"/>
  <path d="M120 200 L128 208 L136 200 L133 194 L123 194 Z" fill="${clothDark}"/>
  ${badge}
  <rect x="0" y="230" width="256" height="26" fill="url(#sh${uid})"/>
</g>
</svg>`,
  )}`
}

export const AGENT_FIGURES: Record<string, string> = {
  // 知小红 · 秘书：棕黑发 + 玫红套装 + 文档徽章
  'zy:xiaohong': FIGURE_SVG('#f4c9a8', '#4a2c2a', '#6b4340', '#e0526b', '#b83c52', '#e0526b',
    '<rect x="150" y="208" width="34" height="42" rx="4" fill="#fff" opacity=".95"/><g stroke="#e0526b" stroke-width="2.4" fill="none" stroke-linecap="round"><path d="M156 218h22M156 228h22M156 238h14"/></g>'),
  // 知小蓝 · 程序员：黑蓝发 + 蓝西装 + 代码括号徽章
  'zy:xiaolan': FIGURE_SVG('#f4c9a8', '#1e2a3a', '#2f4257', '#3b82f6', '#2563eb', '#3b82f6',
    '<g stroke="#fff" stroke-width="3.4" fill="none" stroke-linecap="round" stroke-linejoin="round" transform="translate(140,206) scale(1.5)"><path d="M2 2l-6 8 6 8"/><path d="M16 2l6 8-6 8"/><path d="M13 0l-4 20"/></g>'),
  // 知小黄 · 导演：栗棕发 + 琥珀西装 + 场记板徽章
  'zy:xiaohuang': FIGURE_SVG('#f8d9ad', '#5c3a1e', '#7d5028', '#f59e0b', '#d97706', '#f59e0b',
    '<g transform="translate(146,210)"><rect x="0" y="6" width="40" height="28" rx="5" fill="#1e293b"/><path d="M8 6h24l-3-5H11z" fill="#334155"/><path d="M11 13l16 7-16 7z" fill="#f59e0b"/></g>'),
  // 知小白 · 小说家：浅灰白发 + 石板灰西装 + 钢笔徽章
  'zy:xiaobai': FIGURE_SVG('#f4d7c5', '#8e9aa8', '#aab6c2', '#64748b', '#475569', '#94a3b8',
    '<g transform="translate(146,208) rotate(38)"><rect x="-3" y="-30" width="6" height="46" rx="3" fill="#8a5a44"/><path d="M-8 -34 L0 -42 L8 -34 L0 -26 Z" fill="#cbd5e1"/></g>'),
  // 知小黑 · 网络工程师：乌黑发 + 暗夜蓝西装 + 地球线框徽章
  'zy:xiaohei': FIGURE_SVG('#e8bd98', '#171e2c', '#2a3550', '#1e293b', '#0f172a', '#22d3ee',
    '<g transform="translate(142,206)"><circle cx="20" cy="20" r="19" fill="none" stroke="#22d3ee" stroke-width="2.6"/><ellipse cx="20" cy="20" rx="8" ry="19" fill="none" stroke="#22d3ee" stroke-width="2.2"/><path d="M1 20h38M4 12h32M4 28h32" stroke="#22d3ee" stroke-width="2.2" fill="none"/></g>'),
  // 知小紫 · 自动化：深紫发 + 紫罗兰套装 + 齿轮环徽章
  'zy:xiaozi': FIGURE_SVG('#f4c9a8', '#3d2a5c', '#554079', '#8b5cf6', '#6d28d9', '#8b5cf6',
    '<g transform="translate(142,206)"><circle cx="20" cy="20" r="17" fill="none" stroke="#fff" stroke-width="3.6" stroke-dasharray="8.9 5.9"/><circle cx="20" cy="20" r="7" fill="#fff"/></g>'),
  // 知钥 · 全能 AGI：金棕发 + 琥珀金西装 + 钥匙徽章
  'zy:zhiyao': FIGURE_SVG('#f6dcb8', '#7a4a1f', '#9c6530', '#d97706', '#b45309', '#f59e0b',
    '<g stroke="#fff" stroke-width="3.4" fill="none" stroke-linecap="round" transform="translate(146,206) scale(1.6)"><circle cx="6" cy="6" r="7"/><path d="M11 11l13 13M18 18l3.6-3.6M22 22l3.6-3.6"/></g>'),
}

export interface AgentItem {
  id: number
  user_id: number
  username?: string
  email?: string
  name: string
  /** 职位头衔（展示用，如"秘书 · 文档与表格操作"） */
  job_title?: string | null
  description?: string | null
  trigger?: string | null
  system_prompt: string
  enabled_tools?: string[] | null
  icon?: string | null
  avatar?: string | null
  mode?: string
  model_id?: number | null
  /** M1 模板标签：默认关联模板 ID 列表（@菜单选中 agent 后浮出推荐） */
  default_template_ids?: number[] | null
  enabled: boolean
  call_count: number
  is_shared: boolean
  share_code?: string | null
  created_at: string
  updated_at: string
}

export interface AgentForm {
  name?: string
  job_title?: string | null
  description?: string | null
  system_prompt?: string
  enabled_tools?: string[] | null
  mode?: string
  enabled?: boolean
  icon?: string | null
  avatar?: string | null
  default_template_ids?: number[] | null
}

export interface AgentAvatarUploadResult {
  url: string
  filename: string
  size: number
  mime_type: string
}

export function getAgents(params?: { keyword?: string; user_id?: number }) {
  return request.get<{ items: AgentItem[]; total: number }>('/admin/agents', { params })
}

// 创建智能体（管理员代建，需指定 user_id 作为查询参数）
export function createAgent(data: Record<string, any>, userId?: number) {
  return request.post<AgentItem>('/admin/agents', data, {
    params: userId !== undefined ? { user_id: userId } : undefined,
  })
}

export function updateAgent(id: number, data: Partial<AgentForm>) {
  return request.put<AgentItem>(`/admin/agents/${id}`, data)
}

export function deleteAgent(id: number) {
  return request.delete(`/admin/agents/${id}`)
}

// 强制下线分享
export function forceUnshareAgent(id: number) {
  return request.post(`/admin/agents/${id}/unshare`)
}

// 上传智能体头像（落盘 data/agent_avatars/），返回相对路径 url
export function uploadAgentAvatar(file: File) {
  const formData = new FormData()
  formData.append('file', file)
  return request.post<AgentAvatarUploadResult>('/admin/agents/upload', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 120000
  })
}

// 头像展示地址：<img> 无法带 Authorization 头，走 /api/client/agents/asset?token= 通道
export function agentAssetUrl(path: string) {
  const base = import.meta.env.VITE_API_BASE_URL || '/api'
  const token = localStorage.getItem('token') ?? ''
  return `${base}/client/agents/asset?path=${encodeURIComponent(path)}&token=${encodeURIComponent(token)}`
}

/**
 * 形象/头像解析（H4）：zy: 内置 key 优先 3D 形象图（与前台 agent 形象一致），
 * 未命中回退矢量头像；其余路径同 avatarView 逻辑（上传图 / 直链 / 首字兜底）。
 */
export function agentFigureView(item: { icon?: string | null; avatar?: string | null; name: string }): { kind: 'figure' | 'img' | 'text'; src?: string; label?: string } {
  const v = item.icon || item.avatar || ''
  if (v.startsWith('zy:') && AGENT_FIGURES[v]) return { kind: 'figure', src: AGENT_FIGURES[v] }
  if (v.startsWith('zy:') && DEFAULT_AGENT_AVATARS[v]) return { kind: 'img', src: DEFAULT_AGENT_AVATARS[v] }
  if (v.startsWith('agent_avatars/')) return { kind: 'img', src: agentAssetUrl(v) }
  if (v.startsWith('data:image') || v.startsWith('http://') || v.startsWith('https://')) return { kind: 'img', src: v }
  if (!v) return { kind: 'text', label: (item.name || '?').slice(0, 1) }
  return { kind: 'text', label: v }
}
