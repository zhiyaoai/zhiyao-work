/**
 * Agent 智能体统一 store
 *
 * 职责：
 * - agents 列表单一数据源（画板右上角头像排 / AIPanel @提及菜单 / 编辑弹窗 共用）
 * - 默认智能体由服务端按蓝本发放（agent_blueprints，admin 后台可配置）：
 *   注册时发放 + GET /api/client/agents 兜底幂等补发，客户端零种子逻辑
 * - CRUD 薄封装（后端 /api/client/agents，apiFetch 自动带 token）
 *
 * 激活机制（不在本 store）：useAIStore.setActiveAgent(id, name) → 发送时随 agentId
 * 提交 → 后端 chat.py 注入 system_prompt + 工具白名单交集（P1-5 既有链路）。
 */

import { create } from 'zustand'
import { apiFetch, useAuthStore } from '@/store/useAuthStore'
import { API_BASE_URL } from '@/config/app'
import { FILE_OPS_TOOLS } from '@/lib/tools/handlers/fileOps'
import { OFFICE_TOOLS } from '@/lib/tools/handlers/office'
import { TERMINAL_TOOLS } from '@/lib/tools/handlers/terminal'
import { BROWSER_TOOLS } from '@/lib/tools/handlers/browser'
import { INTERACTION_TOOLS } from '@/lib/tools/handlers/interaction'
import { CANVAS_TOOLS } from '@/lib/tools/handlers/canvas'
import { AGENTS_TOOLS } from '@/lib/tools/handlers/agents'

/**
 * 内置 SVG 头像（第六十八轮：默认头像弃用 emoji，改统一风格的矢量图形）
 *
 * icon 字段存短 key（"zy:xiaohong"），渲染时查 DEFAULT_AGENT_AVATARS 得到内联
 * data URI——零网络请求、任意缩放不糊；后台上传的图片头像存 agent_avatars/
 * 相对路径，经 /api/client/agents/asset?token= 鉴权取图（img 标签无 header）。
 */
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
 * 3D 风格上半身虚拟形象（R71 视觉升级）：静态 SVG 退底图，256×256，用于编辑弹窗
 * 展示、划入排头像与悬停卡片的大图区。与头像 key 一一对应；参数化发色/肤色/服装。
 * 造型：柔光渐变背景 + 蓬松头发 + 高光脸部 + 立体肩部 + 职业徽章浮层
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
  <!-- 发型底层：蓬松椭圆 + 两侧发束 -->
  <ellipse cx="128" cy="84" rx="54" ry="55" fill="url(#hr${uid})"/>
  <path d="M74 92 Q66 62 88 52 Q80 34 104 34 Q100 22 124 26 Q150 20 158 42 Q180 48 172 76 Q184 84 176 100 Q186 112 170 116 L172 88 Q168 52 128 48 Q88 52 84 92 Z" fill="url(#hr${uid})" opacity=".9"/>
  <!-- 脖子：必须渲染在"脸"之前——上部被脸覆盖、下部被西装+衬衫领口覆盖，
       只露出下巴到衣领间一小段（y~143-176）。两版教训：
       ① 初版画在脸后 → 纯色 skin 块叠在脸的渐变肤色上像贴补丁（头颈割裂感来源）
       ② 二版缩到 y172 → 与西装顶 y176 间留 4px 空隙露背景（断开感来源）。
       现在底部伸到 y186 深入西装后方，接缝由覆盖保证而非精确对位。
       三版（2026-09）：又长又细感 = 裸露段长（脸底145→领口172 = 27px）且窄（24px）。
       双管齐下：①脖子加宽到 36px（x110-146，约占脸宽 40%）
                 ②西装顶部上提 y176→168、衬衫 V 领上提 y172→164——裸露段压到 ~20px -->
  <path d="M110 126 L110 186 Q128 195 146 186 L146 126 Q128 136 110 126 Z" fill="${skin}"/>
  <path d="M110 126 L110 142 Q128 150 146 142 L146 126 Q128 136 110 126 Z" fill="#000" opacity=".07"/>
  <!-- 脸 -->
  <ellipse cx="128" cy="96" rx="45" ry="49" fill="url(#fc${uid})"/>
  <!-- 刘海：中分弧形 -->
  <path d="M84 88 Q96 48 128 48 Q160 48 172 88 Q152 62 128 62 Q104 62 84 88 Z" fill="url(#hr${uid})"/>
  <!-- 耳朵 -->
  <ellipse cx="83" cy="104" rx="7" ry="10" fill="${skin}"/><ellipse cx="173" cy="104" rx="7" ry="10" fill="${skin}"/>
  <!-- 眉毛 -->
  <path d="M98 86 Q110 80 122 85" stroke="${hair}" stroke-width="3.5" fill="none" stroke-linecap="round" opacity=".75"/>
  <path d="M134 85 Q146 80 158 86" stroke="${hair}" stroke-width="3.5" fill="none" stroke-linecap="round" opacity=".75"/>
  <!-- 眼睛：椭圆瞳 + 双高光 -->
  <ellipse cx="110" cy="99" rx="6.5" ry="9" fill="#2d2a26"/><ellipse cx="146" cy="99" rx="6.5" ry="9" fill="#2d2a26"/>
  <circle cx="112" cy="96" r="2.2" fill="#fff"/><circle cx="148" cy="96" r="2.2" fill="#fff"/>
  <circle cx="108.5" cy="102" r="1.1" fill="#fff" opacity=".8"/><circle cx="144.5" cy="102" r="1.1" fill="#fff" opacity=".8"/>
  <!-- 腮红 + 微笑 -->
  <ellipse cx="100" cy="114" rx="8" ry="4.5" fill="#f0a58f" opacity=".5"/><ellipse cx="156" cy="114" rx="8" ry="4.5" fill="#f0a58f" opacity=".5"/>
  <path d="M115 121 Q128 132 141 121" stroke="#8a5a44" stroke-width="4" fill="none" stroke-linecap="round"/>
  <!-- 上半身：圆肩西装（顶部上提 y176→168，三版配合脖子缩短裸露段） -->
  <path d="M42 256 Q46 176 128 168 Q210 176 214 256 Z" fill="url(#cl${uid})"/>
  <!-- 肩部立体高光 -->
  <path d="M52 240 Q60 196 118 186 Q80 200 68 250 Z" fill="#fff" opacity=".1"/>
  <!-- 领口：衬衫 V 领 + 领结带（同步上提 y172→164） -->
  <path d="M106 172 L128 200 L150 172 Q140 164 128 164 Q116 164 106 172 Z" fill="#fff" opacity=".92"/>
  <path d="M120 192 L128 200 L136 192 L133 186 L123 186 Z" fill="${clothDark}"/>
  <!-- 职业徽章（右胸口浮层） -->
  ${badge}
  <!-- 底部渐隐融入卡片背景 -->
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

/** 3D 形象解析：agent.icon 命中内置 key 时返回形象图；未命中回退头像（img）或首字块 */
export function agentFigureView(icon: string | null, avatar: string | null, name: string): { kind: 'figure' | 'img' | 'text'; src?: string; label?: string } {
  const v = icon || avatar || ''
  if (v.startsWith('zy:') && AGENT_FIGURES[v]) return { kind: 'figure', src: AGENT_FIGURES[v] }
  const av = agentAvatarView(icon, avatar, name)
  return av
}

/** 头像渲染结果：图片模式（SVG/上传图）或文字模式（emoji 兜底/首字） */
export interface AgentAvatarView {
  kind: 'img' | 'text'
  src?: string
  label?: string
}

/** 统一头像解析（头像排 / @提及菜单 / 编辑弹窗共用） */
export function agentAvatarView(icon: string | null, avatar: string | null, name: string): AgentAvatarView {
  const v = icon || avatar || ''
  if (v.startsWith('zy:') && DEFAULT_AGENT_AVATARS[v]) return { kind: 'img', src: DEFAULT_AGENT_AVATARS[v] }
  if (v.startsWith('data:image')) return { kind: 'img', src: v }
  if (v.startsWith('http://') || v.startsWith('https://')) return { kind: 'img', src: v }
  if (v.startsWith('agent_avatars/')) {
    const token = useAuthStore.getState().token ?? ''
    return {
      kind: 'img',
      src: `${API_BASE_URL}/api/client/agents/asset?path=${encodeURIComponent(v)}&token=${encodeURIComponent(token)}`,
    }
  }
  return { kind: 'text', label: v || name.slice(0, 1) }
}

/** 工具组定义（编辑弹窗按组勾选；组内工具名与 handlers 常量同源，新增工具自动跟随） */
export const TOOL_GROUPS = [
  { key: 'file', label: '文件操作', desc: '读写/搜索/联网调研', tools: [...FILE_OPS_TOOLS] },
  { key: 'office', label: '文档与办公', desc: 'docx/xlsx/ppt/思维导图/图表', tools: [...OFFICE_TOOLS] },
  { key: 'terminal', label: '终端与调试', desc: '命令执行/报错/Git', tools: [...TERMINAL_TOOLS] },
  { key: 'browser', label: '浏览器', desc: '网页读取与操作', tools: [...BROWSER_TOOLS] },
  { key: 'canvas', label: '工作流画板', desc: '节点编排与生成执行', tools: [...CANVAS_TOOLS] },
  { key: 'interaction', label: '规划与交互', desc: '待办/提问/日志', tools: [...INTERACTION_TOOLS] },
  { key: 'agents', label: '智能体与记忆', desc: '子 agent 委派/记忆读写', tools: [...AGENTS_TOOLS] },
] as const

/**
 * 工具元信息（2026-10-30 从 AgentDock 移入 store 与 TOOL_GROUPS 同居）：
 * 工具名 → { label 中文名, desc 悬停气泡解释 }。
 * 扩展性约定（新增工具三步）：① handlers 目录加工具常量并注册进对应 *_TOOLS
 * ② TOOL_GROUPS 自动跟随 ③ 这里加一行 meta。缺 meta 时 UI 显示英文原名 +
 * 「暂无说明」气泡——不会崩，保证渐进迁移安全。
 */
export const TOOL_META: Record<string, { label: string; desc: string }> = {
  // 文件操作
  create_file: { label: '创建文件', desc: '在项目里新建一个文件并写入内容' },
  edit_file: { label: '编辑文件', desc: '按搜索替换或整段方式修改已有文件' },
  read_file: { label: '读取文件', desc: '读取文件内容（可按行段局部读取）' },
  diff_files: { label: '文件对比', desc: '对比两个文件或同文件两个版本的差异' },
  delete_file: { label: '删除文件', desc: '删除文件（本会话创建的免审批，其余需确认）' },
  list_directory: { label: '列出目录', desc: '查看某个文件夹里有什么文件' },
  search_codebase: { label: '代码库搜索', desc: '按内容关键词在整个项目里搜索' },
  search_files: { label: '文件名搜索', desc: '按文件名快速查找文件位置' },
  research: { label: '探索隔离', desc: '子代理独立上下文做调研，不占用主对话窗口' },
  // 终端与调试
  run_command: { label: '执行命令', desc: '在终端里执行命令（构建/安装/运行脚本）' },
  terminal_run: { label: 'AI 终端节点', desc: '在画板上打开一个终端节点执行命令' },
  read_terminal: { label: '读取终端', desc: '读取终端节点的历史输出' },
  get_errors: { label: '获取错误', desc: '收集终端输出里的报错信息' },
  git_changes: { label: 'Git 变更', desc: '查看本地版本快照的增删改状态' },
  run_tests: { label: '运行测试', desc: '自动识别测试框架并运行，返回红绿结果' },
  // 浏览器
  browser_navigate: { label: '打开网页', desc: '让内置浏览器访问指定网址' },
  browser_snapshot: { label: '页面快照', desc: '获取当前页面的可交互元素结构' },
  browser_click: { label: '点击元素', desc: '点击页面上的按钮/链接等元素' },
  browser_type: { label: '输入文本', desc: '在输入框里填写文字' },
  browser_scroll: { label: '滚动页面', desc: '上下滚动页面查看更多内容' },
  browser_wait: { label: '等待', desc: '等待页面加载或指定时间后再继续' },
  read_browser: { label: '读取页面', desc: '读取页面可见文本内容' },
  browser_press: { label: '键盘按键', desc: '模拟键盘按键（回车/Tab 等）' },
  browser_back: { label: '后退', desc: '回到上一页' },
  browser_forward: { label: '前进', desc: '前往下一页' },
  browser_upload: { label: '上传文件', desc: '往网页上传本地文件' },
  // 规划与交互
  todo_write: { label: '待办列表', desc: '维护任务拆解清单并展示进度' },
  ask_user: { label: '向用户提问', desc: '遇到歧义时弹选择卡向用户确认' },
  query_logs: { label: '查询日志', desc: '查询系统运行日志' },
  // 文档与办公
  web_search: { label: '联网搜索', desc: '联网检索公开资料' },
  parse_document: { label: '文档解析', desc: '读取 PDF/Word 等文档内容' },
  generate_chart: { label: '生成图表', desc: '按数据生成可视化图表' },
  create_ppt: { label: '生成 PPT', desc: '创建 PowerPoint 演示文稿' },
  create_docx: { label: '生成 Word', desc: '创建 Word 文档' },
  create_excel: { label: '生成 Excel', desc: '创建 Excel 表格' },
  create_mindmap: { label: '生成思维导图', desc: '创建可编辑的思维导图' },
  edit_document: { label: '编辑文档', desc: '按指令修改已有文档内容' },
  convert_document: { label: '文档转换', desc: '转换文档格式（如 docx→pdf）' },
  // 工作流画板
  canvas_get_snapshot: { label: '画布快照', desc: '获取画板上全部节点的结构快照' },
  canvas_add_node: { label: '添加节点', desc: '在画板上添加一个节点' },
  canvas_add_nodes: { label: '批量添加节点', desc: '一次添加多个节点（如分镜序列）' },
  canvas_update_node: { label: '更新节点', desc: '修改画板节点的标题/内容/位置' },
  canvas_batch_update: { label: '批量更新节点', desc: '一次修改多个画板节点的属性' },
  canvas_auto_layout: { label: '自动布局', desc: '自动整理画板节点位置，连线不交叉更整齐' },
  canvas_delete_node: { label: '删除节点', desc: '删除画板上的节点' },
  canvas_connect: { label: '连接节点', desc: '用线连接两个画板节点' },
  canvas_update_edge: { label: '更新连线', desc: '修改连线的类型或权重' },
  canvas_disconnect: { label: '断开连线', desc: '删除两个画板节点之间的连线' },
  canvas_execute: { label: '执行画布', desc: '按连线顺序执行画板工作流' },
  canvas_execute_node: { label: '执行单节点', desc: '单独执行画板上的一个节点' },
  canvas_apply_template: { label: '应用模板', desc: '把模板内容应用到画板节点' },
  canvas_script_to_storyboard: { label: '剧本分镜', desc: '把剧本文本拆解成分镜节点序列' },
  // 智能体与记忆
  call_agent: { label: '调用子 Agent', desc: '委派专职子代理并行处理子任务' },
  memory: { label: '用户记忆', desc: '读写长期记忆条目（偏好/事实）' },
}

/** Agent 条目（对齐后端 AgentOut 的 snake_case 原样返回） */
export interface AgentItem {
  id: number
  name: string
  /** 职位头衔（后台/前台展示用，如"秘书 · 文档与表格操作"） */
  job_title: string | null
  description: string | null
  system_prompt: string
  enabled_tools: string[] | null
  /** 允许的 MCP 服务器名列表（对齐后端 Agent.allowed_mcp；null/未设 = 继承全部，[] = 全禁） */
  allowed_mcp?: string[] | null
  model_id: number | null
  mode: string
  icon: string | null
  avatar: string | null
  enabled: boolean
  /** 累计被 @ 调用次数（后端统计） */
  call_count: number
  /** M1 模板标签：默认关联模板 ID 列表（@菜单选中后浮出推荐；旧后端无此字段返回 undefined） */
  default_template_ids?: number[] | null
}

/** M1 模板标签：模板条目（@/# 菜单与标签展开用，仅取需要的字段） */
export interface AgentTemplateItem {
  id: number
  name: string
  description: string | null
  category: string | null
  kind: string
  /** 模板正文（prompt 类型即首条消息；标签展开时作为全文注入） */
  prompt: string | null
  /** AI 用法说明（随正文注入，告知 LLM 套用场景；用户界面上不显示） */
  usage_hint: string | null
  enabled: boolean
  is_system: boolean
}

/** 表单草稿（编辑弹窗 ↔ store 的传输结构；enabledTools=null 表示继承全部工具） */
export interface AgentDraft {
  name: string
  job_title: string
  description: string
  system_prompt: string
  enabled_tools: string[] | null
  /** MCP 服务器白名单（对齐后端 allowed_mcp；null/未设 = 继承全部，[] = 全禁） */
  allowed_mcp?: string[] | null
  model_id: number | null
  mode: string
  icon: string
  /** M1 模板标签：@ 此 agent 时 # 菜单展示的模板 id 列表（null=无预配） */
  default_template_ids?: number[] | null
}

/**
 * 默认智能体已服务端化（2026-09）：注册发放配置由后端 agent_blueprints 蓝本表
 * 管理（admin 后台可改），注册时与拉列表时由服务端幂等复制到用户名下
 * （GET /api/client/agents 内部自动兜底）。客户端不再持有硬编码种子。
 * 旧版 localStorage 标记（zhiyaow:agents-seeded-* / agent-tpl-seeded-*）已废弃。
 */

/** 第六十八轮 icon 升级映射：旧 emoji 值 → zy: key（用户改过名字/icon 的不动） */
const LEGACY_ICON_UPGRADE: Record<string, string> = {
  '👩‍💼': 'zy:xiaohong',
  '👨‍💻': 'zy:xiaolan',
  '🎬': 'zy:xiaohuang',
  '✍️': 'zy:xiaobai',
  '🌐': 'zy:xiaohei',
  '🤖': 'zy:xiaozi',
  '🔑': 'zy:zhiyao',
}

interface AgentState {
  agents: AgentItem[]
  loading: boolean
  load: () => Promise<void>
  createAgent: (draft: AgentDraft) => Promise<AgentItem | null>
  updateAgent: (id: number, patch: Partial<AgentDraft>) => Promise<AgentItem | null>
  deleteAgent: (id: number) => Promise<boolean>
  /** M1 模板标签：可用模板列表（prompt 类型 + 启用态） */
  agentTemplates: AgentTemplateItem[]
  /** M1 模板标签：拉取模板列表（带 60s 内存缓存，静默失败为空数组） */
  loadAgentTemplates: (force?: boolean) => Promise<void>
}

/** 模板列表缓存时间戳（模块级，60s TTL 判定用；M1 模板标签） */
let _tplCacheTs = 0

function draftToPayload(draft: AgentDraft) {
  return {
    name: draft.name,
    job_title: draft.job_title || null,
    description: draft.description,
    system_prompt: draft.system_prompt,
    enabled_tools: draft.enabled_tools,
    allowed_mcp: draft.allowed_mcp,
    model_id: draft.model_id,
    mode: draft.mode,
    icon: draft.icon,
    avatar: draft.icon,
    // M1 模板标签：专属模板关联（undefined=不修改，null=清空，数组=设置）
    default_template_ids: draft.default_template_ids,
  }
}

export const useAgentStore = create<AgentState>((set, get) => ({
  agents: [],
  loading: false,

  load: async () => {
    if (get().loading) return
    set({ loading: true })
    try {
      let data = await apiFetch<{ items: AgentItem[] }>('/api/client/agents')
      let items = data?.items ?? []
      // 默认智能体种子已服务端化（2026-09）：GET /api/client/agents 内部按
      // agent_blueprints 蓝本幂等发放（注册时发放失败或老用户首拉兜底），
      // 客户端不再本地 seed；此处只做历史数据迁移（icon 升级 / job_title 回填）
      // 第六十八轮 icon 升级：旧 emoji 值 → zy: SVG key（仅当 icon 仍是原版 emoji，
      // 用户自定义改过的不动；幂等——已是 zy: 前缀自动跳过）
      let upgraded = false
      for (const a of items) {
        const next = LEGACY_ICON_UPGRADE[a.icon ?? '']
        if (next) {
          try {
            await apiFetch(`/api/client/agents/${a.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ icon: next, avatar: next }),
            })
            upgraded = true
          } catch { /* 单个失败不阻塞 */ }
        }
      }
      if (upgraded) {
        data = await apiFetch<{ items: AgentItem[] }>('/api/client/agents')
        items = data?.items ?? []
      }
      // R70 job_title 回填：旧数据职位混在 description（"职位 · 描述"格式）且 job_title
      // 为空 → 拆首段迁入 job_title，description 只留描述；用户已手动填过 job_title 的不动
      let backfilled = false
      for (const a of items) {
        if (a.job_title) continue
        const desc = a.description ?? ''
        const m = desc.match(/^([^·\-—]+)[·\-—]\s*(.+)$/)
        if (!m) continue
        try {
          await apiFetch(`/api/client/agents/${a.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ job_title: m[1].trim(), description: m[2].trim() }),
          })
          backfilled = true
        } catch { /* 单个失败不阻塞 */ }
      }
      if (backfilled) {
        data = await apiFetch<{ items: AgentItem[] }>('/api/client/agents')
        items = data?.items ?? []
      }
      set({ agents: items })
    } catch {
      // 静默失败：agent 功能不影响基础对话
    } finally {
      set({ loading: false })
    }
  },

  createAgent: async (draft) => {
    try {
      const data = await apiFetch<AgentItem>('/api/client/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draftToPayload(draft)),
      })
      if (data?.id) {
        set({ agents: [data, ...get().agents] })
        return data
      }
      return null
    } catch {
      return null
    }
  },

  updateAgent: async (id, patch) => {
    try {
      const payload: Record<string, unknown> = {}
      const src = patch as Partial<AgentDraft>
      if (src.name !== undefined) payload.name = src.name
      if (src.job_title !== undefined) payload.job_title = src.job_title
      if (src.description !== undefined) payload.description = src.description
      if (src.system_prompt !== undefined) payload.system_prompt = src.system_prompt
      if (src.enabled_tools !== undefined) payload.enabled_tools = src.enabled_tools
      if (src.model_id !== undefined) payload.model_id = src.model_id
      if (src.mode !== undefined) payload.mode = src.mode
      if (src.icon !== undefined) {
        payload.icon = src.icon
        payload.avatar = src.icon
      }
      const data = await apiFetch<AgentItem>(`/api/client/agents/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (data?.id) {
        set({ agents: get().agents.map((a) => (a.id === id ? data : a)) })
        return data
      }
      return null
    } catch {
      return null
    }
  },

  deleteAgent: async (id) => {
    try {
      const data = await apiFetch<{ deleted: boolean }>(`/api/client/agents/${id}`, { method: 'DELETE' })
      if (data?.deleted) {
        set({ agents: get().agents.filter((a) => a.id !== id) })
        return true
      }
      return false
    } catch {
      return false
    }
  },

  // ── M1 模板标签：模板列表缓存（60s TTL；@/# 菜单与标签展开共用）──
  agentTemplates: [],

  loadAgentTemplates: async (force = false) => {
    const now = Date.now()
    if (!force && get().agentTemplates.length > 0 && now - _tplCacheTs < 60_000) return
    try {
      const data = await apiFetch<AgentTemplateItem[] | { items: AgentTemplateItem[] }>('/api/client/templates')
      const items = (Array.isArray(data) ? data : data?.items ?? []).filter(
        (t) => t.enabled && t.kind === 'prompt' && !!t.prompt?.trim(),
      )
      _tplCacheTs = now
      set({ agentTemplates: items })
    } catch {
      // 静默失败：模板功能不影响基础对话（下次调用重试）
    }
  },
}))

/**
 * M1 模板标签：把消息文本中的 {{tpl:id}} 标记展开为模板全文块（构建 LLM 消息时调用）。
 *
 * UI 上用户看到的是模板名称标签；消息存储为 {{tpl:id}} 标记（干净、模板更新后
 * 重新展开即生效、历史老化只占几个 token）；发送给 LLM 前才展开为：
 *
 *   【模板 · 定妆模版1】
 *   <模板全文>
 *   （用法：<usage_hint>）
 *
 * 找不到的模板（已删除/未加载）回退为模板名称纯文本，AI 仍能理解大意。
 */
export function expandTemplateTags(text: string, templates: AgentTemplateItem[]): string {
  if (!text.includes('{{tpl:')) return text
  const byId = new Map(templates.map((t) => [t.id, t]))
  return text.replace(/\{\{tpl:(\d+)\}\}/g, (_m, idStr) => {
    const t = byId.get(Number(idStr))
    if (!t) return `【模板 · (id=${idStr}，未找到，可能已删除)】`
    const hint = t.usage_hint?.trim() ? `\n（用法：${t.usage_hint.trim()}）` : ''
    return `【模板 · ${t.name}】\n${t.prompt?.trim() ?? ''}${hint}`
  })
}

/** M1 模板标签：从文本提取模板 id 列表（去重，保序）——UI 反查标签名称用 */
export function templateIdsInText(text: string): number[] {
  const ids: number[] = []
  const re = /\{\{tpl:(\d+)\}\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const id = Number(m[1])
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}
