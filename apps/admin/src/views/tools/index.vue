<script setup lang="ts">
// 工具管理页：客户端 AI 可用工具的目录总览（画板工作台全量下发，三模式白名单概念已下线）
// 数据源：客户端登录后上报的目录快照（GET /admin/tools/catalog，
// 单源派生自 Zhiyao Work definitions.ts——消除前后台双维护遗漏）。
// 内置静态目录仅作 fallback：后端无快照（客户端从未上报）时兜底展示。
import { computed, h, onMounted, ref } from 'vue'
import { ReloadOutlined, ToolOutlined } from '@ant-design/icons-vue'
import { getToolCatalog, type ToolCatalogGroup } from '@/api/tool'

const loading = ref(false)
const groups = ref<ToolCatalogGroup[]>([])
const source = ref<'reported' | 'fallback'>('fallback')
const clientVersion = ref<string | null>(null)
const reportedAt = ref<string | null>(null)

// fallback：与 Zhiyao Work 前端保持一一对应（schema：src/lib/tools/definitions.ts；实现：src/lib/tools/handlers/<组>.ts）
// MCP 工具（mcp__ 前缀）由用户独立配置，不在此列
const FALLBACK_GROUPS: ToolCatalogGroup[] = [
  {
    group: '文件操作',
    tools: [
      { name: 'create_file', label: '创建文件', description: '创建新文件，如已存在且内容不同会拒绝' },
      { name: 'edit_file', label: '编辑文件', description: '编辑已有文件（精确文本替换，old_text 必须唯一匹配）' },
      { name: 'read_file', label: '读取文件', description: '读取文件内容，返回带行号的结构化元数据，支持 offset/limit 续读' },
      { name: 'delete_file', label: '删除文件', description: '删除指定文件' },
      { name: 'list_directory', label: '列出目录', description: '列出目录内容（禁止递归遍历整树）' },
      { name: 'search_codebase', label: '代码库搜索', description: '按内容搜索代码（关键字/符号/正则），返回路径+行号+片段' },
      { name: 'search_files', label: '文件名搜索', description: '按文件名通配符搜索（* ?），与 search_codebase 互补' },
      { name: 'research', label: '探索隔离', description: '隔离子上下文批量检索+精读，只返回压缩摘要' },
    ],
  },
  {
    group: '终端',
    tools: [
      { name: 'run_command', label: '执行命令', description: '执行终端命令（npm/git/node 等，Windows 为 PowerShell 5.1）' },
      { name: 'terminal_run', label: 'AI 终端节点', description: '在画板创建持久终端节点执行命令（PTY，输出实时推送）' },
      { name: 'read_terminal', label: '读取终端', description: '读取 AI 终端节点的累计输出（诊断卡住的命令）' },
      { name: 'get_errors', label: '获取错误', description: '获取 TypeScript/ESLint 编译或 Lint 错误' },
      { name: 'git_changes', label: 'Git 变更', description: '获取 Git 工作区变更（status + diff stat）' },
    ],
  },
  {
    group: '浏览器',
    tools: [
      { name: 'browser_navigate', label: '打开网页', description: '在画板创建/复用浏览器节点并导航到 URL' },
      { name: 'browser_snapshot', label: '页面快照', description: '获取页面结构快照（带编号的可交互元素列表）' },
      { name: 'browser_click', label: '点击元素', description: '按快照编号点击页面元素' },
      { name: 'browser_type', label: '输入文本', description: '按快照编号向输入框输入文本（中文输入法防抖）' },
      { name: 'browser_scroll', label: '滚动页面', description: '滚动页面或页面内元素' },
      { name: 'browser_wait', label: '等待', description: '等待页面加载/元素出现/固定时长' },
      { name: 'read_browser', label: '读取页面', description: '读取 webview 页面文本与控制台输出（看页面→修 bug 闭环）' },
      { name: 'browser_press', label: '键盘按键', description: '发送原生键盘事件（Tab/Enter/Ctrl+A 等，isTrusted=true）' },
      { name: 'browser_back', label: '后退', description: '浏览器历史后退（canGoBack 预检）' },
      { name: 'browser_forward', label: '前进', description: '浏览器历史前进（canGoForward 预检）' },
      { name: 'browser_upload', label: '上传文件', description: '向 input[type=file] 设置本地文件（CDP DOM.setFileInputFiles）' },
    ],
  },
  {
    group: '交互与规划',
    tools: [
      { name: 'todo_write', label: '待办列表', description: '创建或更新计划待办列表' },
      { name: 'ask_user', label: '向用户提问', description: '向用户提问并提供可选项' },
      { name: 'query_logs', label: '查询日志', description: '查询本会话工具调用日志（AI 自纠：失败重试前查完整参数与错误）' },
    ],
  },
  {
    group: '联网与办公',
    tools: [
      { name: 'web_search', label: '联网搜索', description: 'DuckDuckGo HTML 解析搜索（无需 API Key）' },
      { name: 'parse_document', label: '文档解析', description: '解析 Excel/CSV/PDF/TXT 为结构化文本（含表格 Markdown）' },
      { name: 'generate_chart', label: '生成图表', description: '生成柱/折线/饼/散点图，返回 base64 PNG' },
      { name: 'create_ppt', label: '生成 PPT', description: '生成 .pptx 演示文稿二进制文件' },
      { name: 'create_docx', label: '生成 Word', description: '生成 .docx 文档二进制文件' },
      { name: 'create_excel', label: '生成 Excel', description: '生成 .xlsx 表格二进制文件' },
      { name: 'create_mindmap', label: '生成思维导图', description: '生成思维导图（画板节点渲染）' },
      { name: 'edit_document', label: '编辑文档', description: '对已有文档做结构化编辑（查/增/改/删段落）' },
      { name: 'convert_document', label: '文档转换', description: '文档格式互转（md/docx/pdf 等）' },
    ],
  },
  {
    group: '画布工作流',
    tools: [
      { name: 'canvas_get_snapshot', label: '画布快照', description: '获取工作流画板的节点和连线快照' },
      { name: 'canvas_add_node', label: '添加节点', description: '向画板添加节点（text/note/image/video/audio）' },
      { name: 'canvas_add_nodes', label: '批量添加节点', description: '一次添加多个节点（可选自动布局）' },
      { name: 'canvas_update_node', label: '更新节点', description: '更新节点属性（prompt/modelId/aspectRatio 等）' },
      { name: 'canvas_delete_node', label: '删除节点', description: '删除指定节点（同时清理关联连线）' },
      { name: 'canvas_connect', label: '连接节点', description: '连接两个节点建立链注入关系' },
      { name: 'canvas_execute', label: '执行画布', description: '按拓扑排序执行工作流，链注入上游输出' },
      { name: 'canvas_apply_template', label: '应用模板', description: '应用预设工作流模板（漫剧/短剧/电商等，自动分层布局）' },
      { name: 'canvas_auto_layout', label: '整理布局', description: '按连线关系重排全部节点为拓扑分层布局（资产在左、下游逐层右排）' },
      { name: 'canvas_script_to_storyboard', label: '剧本分镜', description: '剧本一键生成分镜节点图（自动角色锁定）' },
    ],
  },
  {
    group: '智能体与记忆',
    tools: [
      { name: 'call_agent', label: '调用子 Agent', description: '主 Agent 委派独立子任务给专门的子 Agent' },
      { name: 'memory', label: '用户记忆', description: '读写用户记忆和规则（read/write/list/delete）' },
    ],
  },
]

const totalTools = computed(() => groups.value.reduce((n, g) => n + g.tools.length, 0))

async function refresh() {
  loading.value = true
  try {
    const res = await getToolCatalog()
    const data = res.data
    if (data && data.groups && data.groups.length > 0) {
      groups.value = data.groups
      source.value = 'reported'
      clientVersion.value = data.client_version
      reportedAt.value = data.reported_at
    } else {
      groups.value = FALLBACK_GROUPS
      source.value = 'fallback'
      clientVersion.value = null
      reportedAt.value = null
    }
  } catch {
    // 接口异常：降级静态目录
    groups.value = FALLBACK_GROUPS
    source.value = 'fallback'
    clientVersion.value = null
    reportedAt.value = null
  } finally {
    loading.value = false
  }
}

onMounted(refresh)

function copyName(name: string) {
  navigator.clipboard?.writeText(name)
}

function fmtTime(iso: string | null): string {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return iso
  }
}
</script>

<template>
  <div class="tools-page">
    <a-page-header
      title="工具管理"
      :sub-title="`客户端 AI 可用工具目录（共 ${totalTools} 个原生工具${source === 'reported' ? ' · 客户端上报' : ' · 内置目录'}）`"
    >
      <template #extra>
        <a-button :icon="h(ReloadOutlined)" @click="refresh" :loading="loading">刷新</a-button>
      </template>
    </a-page-header>

    <a-alert
      type="info"
      show-icon
      style="margin: 0 24px 16px"
      :message="source === 'reported'
        ? `客户端上报的实时目录（版本 ${clientVersion ?? '未知'}，上报于 ${fmtTime(reportedAt)}）。画板工作台全量下发工具（运行时守卫兜底），三模式白名单概念已下线。MCP 工具（mcp__ 前缀）由用户独立配置，不受此目录限制。`
        : '暂无客户端上报快照（展示内置静态目录）——启动一次 Zhiyao Work 客户端并登录即可自动上报。画板工作台全量下发工具（运行时守卫兜底），三模式白名单概念已下线。MCP 工具（mcp__ 前缀）由用户独立配置，不受此目录限制。'"
    />

    <a-row :gutter="[16, 16]" style="padding: 0 24px">
      <a-col v-for="group in groups" :key="group.group" :xs="24" :sm="24" :md="12" :lg="8">
        <a-card :title="group.group" size="small">
          <template #extra>
            <a-tag color="blue">{{ group.tools.length }} 个</a-tag>
          </template>
          <div class="tool-list">
            <div v-for="tool in group.tools" :key="tool.name" class="tool-item" @click="copyName(tool.name)">
              <div class="tool-name">
                <ToolOutlined />
                <code>{{ tool.name }}</code>
                <span class="tool-label">{{ tool.label }}</span>
              </div>
              <div class="tool-desc">{{ tool.description }}</div>
            </div>
          </div>
        </a-card>
      </a-col>
    </a-row>
  </div>
</template>

<script lang="ts">
export default { name: 'ToolManagement' }
</script>

<style scoped>
.tools-page {
  min-height: 100%;
  margin: -24px 0;
}
.tool-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tool-item {
  padding: 8px 10px;
  border-radius: 6px;
  background: #fafafa;
  cursor: pointer;
  transition: background 0.2s;
}
.tool-item:hover {
  background: #f0f5ff;
}
.tool-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #1f2937;
}
.tool-name code {
  font-family: 'SF Mono', Monaco, Consolas, monospace;
  font-size: 12px;
  color: #4f46e5;
  background: #eef2ff;
  padding: 1px 6px;
  border-radius: 4px;
}
.tool-label {
  font-weight: 500;
}
.tool-desc {
  margin-top: 4px;
  font-size: 12px;
  color: #6b7280;
  line-height: 1.5;
}
</style>
