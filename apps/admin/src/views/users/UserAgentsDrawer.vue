<script setup lang="ts">
// 用户智能体管理抽屉（H2+H3+H4 信息架构合并）：
//  - H3：智能体管理从独立页面归入用户管理——用户列表操作列打开，按 user_id 过滤
//  - H2：模板已归属智能体（agents.default_template_ids），模板管理合并进智能体
//    编辑弹窗的「关联模板」区（勾选/新建/编辑/删除），不再有独立模板页
//  - H4：头像/形象渲染与前台一致——zy: key 优先 3D 虚拟形象（AGENT_FIGURES）
import { computed, h, reactive, ref, watch } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getAgents,
  createAgent,
  updateAgent,
  deleteAgent,
  forceUnshareAgent,
  uploadAgentAvatar,
  agentFigureView,
  type AgentItem,
} from '@/api/agent'
import {
  getTemplates,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  type TemplateItem,
} from '@/api/template'
import { reseedUserAgents } from '@/api/agentDefault'

// ============ Props ============
const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ (e: 'update:open', v: boolean): void }>()

// 目标用户（抽屉上下文）：由用户列表行操作注入
const targetUser = ref<{ id: number; username: string } | null>(null)

// ============ 智能体列表 ============
const loading = ref(false)
const list = ref<AgentItem[]>([])
const keyword = ref('')

async function fetchList() {
  if (!targetUser.value) return
  loading.value = true
  try {
    const res = await getAgents({
      user_id: targetUser.value.id,
      keyword: keyword.value || undefined,
    })
    list.value = res.data.items ?? []
  } finally {
    loading.value = false
  }
}

/** 打开抽屉（用户列表行操作入口） */
function openFor(user: { id: number; username: string }) {
  targetUser.value = user
  keyword.value = ''
  emit('update:open', true)
  fetchList()
}
defineExpose({ openFor })

const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 60 },
  { title: '形象', key: 'avatar', width: 64 },
  { title: '名称', dataIndex: 'name', width: 120 },
  { title: '职位', dataIndex: 'job_title', width: 140, ellipsis: true },
  { title: '描述', dataIndex: 'description', ellipsis: true },
  { title: '模板数', key: 'tpl_count', width: 70 },
  { title: '调用数', dataIndex: 'call_count', width: 70 },
  { title: '分享', key: 'share', width: 80 },
  { title: '状态', dataIndex: 'enabled', width: 80 },
  { title: '操作', key: 'action', width: 180, fixed: 'right' },
]

function handleToggle(record: AgentItem, checked: boolean) {
  updateAgent(record.id, { enabled: checked }).then(() => {
    message.success(checked ? '已启用' : '已停用')
    fetchList()
  })
}

function handleDeleteAgent(record: AgentItem) {
  Modal.confirm({
    title: '确认删除',
    content: `确认删除智能体 "${record.name}" 吗？此操作不可恢复。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await deleteAgent(record.id)
      message.success('删除成功')
      fetchList()
    },
  })
}

function handleUnshare(record: AgentItem) {
  Modal.confirm({
    title: '强制下线分享',
    content: `确认强制下线 "${record.name}" 的分享？分享码将立即失效。`,
    okText: '下线',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await forceUnshareAgent(record.id)
      message.success('已强制下线分享')
      fetchList()
    },
  })
}

// 补发默认智能体（新蓝本上线后对存量用户生效；幂等——已有同名跳过，只补新增）
const reseeding = ref(false)

function handleReseed() {
  Modal.confirm({
    title: '补发默认智能体',
    content: `按当前启用的蓝本给该用户补发缺失的默认智能体与模板？已存在的同名智能体/模板不会重复创建。`,
    okText: '补发',
    cancelText: '取消',
    onOk: async () => {
      reseeding.value = true
      try {
        const res = await reseedUserAgents(targetUser.value!.id)
        message.success(res.data?.granted ? `已补发 ${res.data.granted} 个默认智能体` : '无新增（已齐或无启用蓝本）')
        fetchList()
      } finally {
        reseeding.value = false
      }
    },
  })
}

// ============ 智能体编辑/新建弹窗 ============
const editVisible = ref(false)
const createVisible = ref(false)
const submitting = ref(false)
const avatarUploading = ref(false)
const editForm = reactive({
  id: 0,
  name: '',
  jobTitle: '',
  description: '',
  system_prompt: '',
  enabledTools: [] as string[],
  icon: '',
  templateIds: [] as number[],
})
const createForm = reactive({
  name: '',
  jobTitle: '',
  description: '',
  system_prompt: '',
  enabledTools: [] as string[],
  icon: '',
  templateIds: [] as number[],
})

// 与客户端 lib/tools/definitions.ts 一致的工具目录（与旧智能体页同步维护）
const toolGroups = [
  {
    group: '文件操作',
    tools: [
      { name: 'create_file', label: '创建文件' },
      { name: 'edit_file', label: '编辑文件' },
      { name: 'read_file', label: '读取文件' },
      { name: 'delete_file', label: '删除文件' },
      { name: 'list_directory', label: '列出目录' },
      { name: 'search_codebase', label: '代码库搜索' },
      { name: 'search_files', label: '文件名搜索' },
      { name: 'research', label: '探索隔离' },
    ],
  },
  {
    group: '终端',
    tools: [
      { name: 'run_command', label: '执行命令' },
      { name: 'terminal_run', label: 'AI 终端节点' },
      { name: 'read_terminal', label: '读取终端' },
      { name: 'get_errors', label: '获取错误' },
      { name: 'git_changes', label: 'Git 变更' },
    ],
  },
  {
    group: '浏览器',
    tools: [
      { name: 'browser_navigate', label: '打开网页' },
      { name: 'browser_snapshot', label: '页面快照' },
      { name: 'browser_click', label: '点击元素' },
      { name: 'browser_type', label: '输入文本' },
      { name: 'browser_scroll', label: '滚动页面' },
      { name: 'browser_wait', label: '等待' },
      { name: 'read_browser', label: '读取页面' },
      { name: 'browser_press', label: '键盘按键' },
      { name: 'browser_back', label: '后退' },
      { name: 'browser_forward', label: '前进' },
      { name: 'browser_upload', label: '上传文件' },
    ],
  },
  {
    group: '交互与规划',
    tools: [
      { name: 'todo_write', label: '待办列表' },
      { name: 'ask_user', label: '向用户提问' },
      { name: 'query_logs', label: '查询日志' },
    ],
  },
  {
    group: '联网与办公',
    tools: [
      { name: 'web_search', label: '联网搜索' },
      { name: 'parse_document', label: '文档解析' },
      { name: 'generate_chart', label: '生成图表' },
      { name: 'create_ppt', label: '生成 PPT' },
      { name: 'create_docx', label: '生成 Word' },
      { name: 'create_excel', label: '生成 Excel' },
      { name: 'create_mindmap', label: '生成思维导图' },
      { name: 'edit_document', label: '编辑文档' },
      { name: 'convert_document', label: '文档转换' },
    ],
  },
  {
    group: '画布工作流',
    tools: [
      { name: 'canvas_get_snapshot', label: '画布快照' },
      { name: 'canvas_add_node', label: '添加节点' },
      { name: 'canvas_add_nodes', label: '批量添加节点' },
      { name: 'canvas_update_node', label: '更新节点' },
      { name: 'canvas_delete_node', label: '删除节点' },
      { name: 'canvas_connect', label: '连接节点' },
      { name: 'canvas_execute', label: '执行画布' },
      { name: 'canvas_apply_template', label: '应用模板' },
      { name: 'canvas_script_to_storyboard', label: '剧本分镜' },
    ],
  },
  {
    group: '智能体与记忆',
    tools: [
      { name: 'call_agent', label: '调用子 Agent' },
      { name: 'memory', label: '用户记忆' },
    ],
  },
]
const allToolNames = toolGroups.flatMap((g) => g.tools.map((t) => t.name))

// ============ 工具组勾选辅助 ============
interface ToolEntry { name: string; label: string }
interface ToolGroupDef { group: string; tools: ToolEntry[] }

function isGroupAll(g: ToolGroupDef, selected: string[]): boolean {
  return g.tools.every((t) => selected.includes(t.name))
}
function isGroupPartial(g: ToolGroupDef, selected: string[]): boolean {
  const n = g.tools.filter((t) => selected.includes(t.name)).length
  return n > 0 && n < g.tools.length
}
function toggleGroup(g: ToolGroupDef, selected: string[], checked: boolean) {
  const names = g.tools.map((t) => t.name)
  const rest = selected.filter((n) => !names.includes(n))
  if (checked) {
    selected.splice(0, selected.length, ...rest, ...names)
  } else {
    selected.splice(0, selected.length, ...rest)
  }
}
function toggleTool(selected: string[], name: string, checked: boolean) {
  const idx = selected.indexOf(name)
  if (checked && idx === -1) selected.push(name)
  if (!checked && idx !== -1) selected.splice(idx, 1)
}

const editAvatarView = computed(() => agentFigureView({ icon: editForm.icon, name: editForm.name }))
const createAvatarView = computed(() => agentFigureView({ icon: createForm.icon, name: createForm.name }))

// 头像上传目标：编辑弹窗与新建弹窗各自独立，写入当前打开的表单
const avatarTarget = ref<'edit' | 'create'>('edit')

async function handleAvatarUpload(options: any) {
  const file = options.file as File
  avatarUploading.value = true
  try {
    const res = await uploadAgentAvatar(file)
    const url = res.data?.url ?? ''
    if (avatarTarget.value === 'edit') editForm.icon = url
    else createForm.icon = url
    message.success('头像上传成功')
  } catch {
    // 错误提示已由 axios 拦截器统一处理
  } finally {
    avatarUploading.value = false
  }
}

function openEdit(record: AgentItem) {
  editForm.id = record.id
  editForm.name = record.name
  editForm.jobTitle = record.job_title ?? ''
  editForm.description = record.description ?? ''
  editForm.system_prompt = record.system_prompt
  editForm.enabledTools = [...(record.enabled_tools ?? [])]
  editForm.icon = record.icon ?? record.avatar ?? ''
  editForm.templateIds = [...(record.default_template_ids ?? [])]
  avatarTarget.value = 'edit'
  editVisible.value = true
}

function openCreate() {
  createForm.name = ''
  createForm.jobTitle = ''
  createForm.description = ''
  createForm.system_prompt = ''
  createForm.enabledTools = []
  createForm.icon = ''
  createForm.templateIds = []
  avatarTarget.value = 'create'
  createVisible.value = true
}

async function handleCreate() {
  if (!createForm.name.trim() || !createForm.system_prompt.trim()) {
    message.warning('名称与人设提示词为必填项')
    return
  }
  submitting.value = true
  try {
    await createAgent({
      name: createForm.name.trim(),
      job_title: createForm.jobTitle.trim() || null,
      description: createForm.description.trim() || null,
      system_prompt: createForm.system_prompt,
      mode: 'canvas',
      enabled_tools: createForm.enabledTools,
      trigger: null,
      is_shared: false,
      icon: createForm.icon.trim() || null,
      avatar: createForm.icon.trim() || null,
      default_template_ids: createForm.templateIds.length ? createForm.templateIds : null,
    }, targetUser.value!.id)
    message.success('创建成功')
    createVisible.value = false
    fetchList()
  } finally {
    submitting.value = false
  }
}

async function handleEditSubmit() {
  submitting.value = true
  try {
    await updateAgent(editForm.id, {
      name: editForm.name.trim(),
      job_title: editForm.jobTitle.trim() || null,
      description: editForm.description.trim() || null,
      system_prompt: editForm.system_prompt,
      enabled_tools: editForm.enabledTools,
      icon: editForm.icon.trim() || null,
      avatar: editForm.icon.trim() || null,
      default_template_ids: editForm.templateIds.length ? editForm.templateIds : null,
    })
    message.success('更新成功')
    editVisible.value = false
    fetchList()
  } finally {
    submitting.value = false
  }
}

// ============ H2：模板管理（归属智能体，编辑弹窗内「关联模板」区） ============
// 模板列表：该用户的模板（含系统预置，供关联勾选）。仅 prompt 类型在用——
// work_doc/code_repo/design_graph 是旧模式遗留，前台已无消费 UI
const tplLoading = ref(false)
const tplList = ref<TemplateItem[]>([])

async function fetchTemplates() {
  if (!targetUser.value) return
  tplLoading.value = true
  try {
    // 系统预置（user_id=None，is_system=true）+ 该用户自建，kind=prompt
    const [sysRes, userRes] = await Promise.all([
      getTemplates({ is_system: true, kind: 'prompt' }),
      getTemplates({ user_id: targetUser.value.id, kind: 'prompt' }),
    ])
    const seen = new Set<number>()
    const merged: TemplateItem[] = []
    for (const t of [...(sysRes.data.items ?? []), ...(userRes.data.items ?? [])]) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      merged.push(t)
    }
    tplList.value = merged
  } finally {
    tplLoading.value = false
  }
}

const tplFormVisible = ref(false)
const tplEditing = ref(false)
const tplSubmitting = ref(false)
const tplForm = reactive({
  id: 0,
  name: '',
  category: '',
  description: '',
  usage_hint: '',
  prompt: '',
  is_system: false,
})

function openTplCreate() {
  tplEditing.value = false
  tplForm.id = 0
  tplForm.name = ''
  tplForm.category = ''
  tplForm.description = ''
  tplForm.usage_hint = ''
  tplForm.prompt = ''
  tplForm.is_system = false
  tplFormVisible.value = true
}

function openTplEdit(t: TemplateItem) {
  tplEditing.value = true
  tplForm.id = t.id
  tplForm.name = t.name
  tplForm.category = t.category ?? ''
  tplForm.description = t.description ?? ''
  tplForm.usage_hint = t.usage_hint ?? ''
  tplForm.prompt = t.prompt ?? ''
  tplForm.is_system = t.is_system
  tplFormVisible.value = true
}

async function handleTplSubmit() {
  if (!tplForm.name.trim()) { message.warning('模板名称为必填项'); return }
  if (!tplForm.prompt.trim()) { message.warning('模板内容为必填项'); return }
  if (tplEditing.value && tplForm.is_system) {
    message.warning('系统预置模板由平台统一维护，不可在此编辑')
    return
  }
  tplSubmitting.value = true
  try {
    const data = {
      name: tplForm.name.trim(),
      description: tplForm.description.trim() || null,
      mode: null,
      category: tplForm.category.trim() || null,
      icon: null,
      kind: 'prompt' as const,
      prompt: tplForm.prompt,
      usage_hint: tplForm.usage_hint.trim() || null,
    }
    if (tplEditing.value) {
      await updateTemplate(tplForm.id, data)
      message.success('更新成功')
    } else {
      // 以目标用户身份代建（is_system=False，等同用户自建）
      const res = await createTemplate(data, targetUser.value!.id)
      const newId = res.data?.id
      // 自动关联到当前打开的智能体表单
      if (newId && avatarTarget.value === 'edit' && !editForm.templateIds.includes(newId)) {
        editForm.templateIds.push(newId)
      }
      if (newId && avatarTarget.value === 'create' && !createForm.templateIds.includes(newId)) {
        createForm.templateIds.push(newId)
      }
      message.success('创建成功')
    }
    tplFormVisible.value = false
    fetchTemplates()
  } finally {
    tplSubmitting.value = false
  }
}

function handleTplDelete(t: TemplateItem) {
  if (t.is_system) {
    message.warning('系统预置模板不可删除')
    return
  }
  Modal.confirm({
    title: '确认删除',
    content: `确认删除模板 "${t.name}" 吗？`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await deleteTemplate(t.id)
      message.success('删除成功')
      // 从所有勾选中移除
      editForm.templateIds = editForm.templateIds.filter((id) => id !== t.id)
      createForm.templateIds = createForm.templateIds.filter((id) => id !== t.id)
      fetchTemplates()
    },
  })
}

// 编辑/创建弹窗打开时同步拉模板列表
watch([editVisible, createVisible], ([ev, cv]) => {
  if (ev || cv) fetchTemplates()
})
</script>

<template>
  <a-drawer
    :open="open"
    width="920"
    :title="`智能体管理 - ${targetUser?.username ?? ''}`"
    :destroy-on-close="true"
    @update:open="(v: boolean) => emit('update:open', v)"
  >
    <div class="drawer-toolbar">
      <a-input-search
        v-model:value="keyword"
        placeholder="按名称 / 描述 / 职位搜索"
        style="width: 240px"
        :prefix="h(SearchOutlined)"
        allow-clear
        @search="fetchList"
      />
      <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="fetchList">刷新</a-button>
      <a-button :loading="reseeding" @click="handleReseed">补发默认智能体</a-button>
      <a-button type="primary" :icon="h(PlusOutlined)" @click="openCreate">新建智能体</a-button>
    </div>

    <a-table
      :columns="columns"
      :data-source="list"
      :loading="loading"
      row-key="id"
      size="small"
      :scroll="{ x: 1100 }"
      :pagination="{ pageSize: 10, showTotal: (t: number) => `共 ${t} 条` }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'avatar'">
          <!-- H4：zy: key 优先 3D 虚拟形象，与前台 agent 形象一致 -->
          <img
            v-if="agentFigureView(record as AgentItem).kind !== 'text'"
            :src="agentFigureView(record as AgentItem).src"
            class="figure-img"
            :title="(record as AgentItem).name"
          />
          <span v-else class="avatar-txt" :title="(record as AgentItem).name">
            {{ agentFigureView(record as AgentItem).label }}
          </span>
        </template>
        <template v-else-if="column.key === 'tpl_count'">
          <a-tag color="cyan">{{ (record as AgentItem).default_template_ids?.length ?? 0 }}</a-tag>
        </template>
        <template v-else-if="column.key === 'share'">
          <a-tag v-if="(record as AgentItem).is_shared" color="green">已分享</a-tag>
          <span v-else class="sub-text">未分享</span>
        </template>
        <template v-else-if="column.dataIndex === 'enabled'">
          <a-switch
            :checked="(record as AgentItem).enabled"
            checked-children="启用"
            un-checked-children="停用"
            @change="(checked: any) => handleToggle(record as AgentItem, !!checked)"
          />
        </template>
        <template v-else-if="column.key === 'action'">
          <a-space :size="0">
            <a-button type="link" size="small" @click="openEdit(record as AgentItem)">编辑</a-button>
            <a-button
              v-if="(record as AgentItem).is_shared"
              type="link"
              size="small"
              danger
              @click="handleUnshare(record as AgentItem)"
            >下线分享</a-button>
            <a-button type="link" size="small" danger @click="handleDeleteAgent(record as AgentItem)">删除</a-button>
          </a-space>
        </template>
      </template>
    </a-table>

    <!-- 编辑智能体弹窗（含 H2 关联模板区） -->
    <a-modal
      v-model:open="editVisible"
      title="编辑智能体"
      :confirm-loading="submitting"
      ok-text="保存"
      cancel-text="取消"
      width="680px"
      @ok="handleEditSubmit"
      @cancel="editVisible = false"
    >
      <a-form layout="vertical" style="margin-top: 16px">
        <a-form-item label="头像 / 形象">
          <a-space align="center" wrap>
            <img v-if="editAvatarView.kind !== 'text'" :src="editAvatarView.src" class="figure-preview" :alt="editForm.name" />
            <span v-else class="figure-preview avatar-txt">{{ editAvatarView.label }}</span>
            <a-upload
              :show-upload-list="false"
              accept=".png,.jpg,.jpeg,.webp,.gif,.svg"
              :custom-request="handleAvatarUpload"
            >
              <a-button :loading="avatarUploading">上传图片</a-button>
            </a-upload>
            <a-button v-if="editForm.icon" type="link" size="small" danger @click="editForm.icon = ''">清除</a-button>
          </a-space>
          <a-input
            v-model:value="editForm.icon"
            :maxlength="255"
            placeholder="可选：上传图片，或填 zy:内置key（如 zy:xiaohong） / 图片URL"
            style="margin-top: 8px"
          />
          <div class="form-hint">zy: 开头的内置 key 渲染为 3D 虚拟形象（与前台 agent 形象一致）</div>
        </a-form-item>
        <a-form-item label="名称" required>
          <a-input v-model:value="editForm.name" :maxlength="60" />
        </a-form-item>
        <a-form-item label="职位">
          <a-input v-model:value="editForm.jobTitle" :maxlength="120" placeholder="如：秘书 · 文档与表格操作" />
        </a-form-item>
        <a-form-item label="描述">
          <a-input v-model:value="editForm.description" :maxlength="255" placeholder="一句话说明该智能体擅长什么" />
        </a-form-item>
        <a-form-item label="人设系统提示词" required>
          <a-textarea v-model:value="editForm.system_prompt" :rows="6" />
        </a-form-item>

        <!-- H2：关联模板区（模板归属智能体，替代原独立模板管理页） -->
        <a-form-item>
          <template #label>
            <span>关联模板</span>
            <a-tag color="blue" style="margin-left: 8px">{{ editForm.templateIds.length }}</a-tag>
            <a-button type="link" size="small" @click="openTplCreate">+ 新建模板</a-button>
          </template>
          <a-spin :spinning="tplLoading">
            <div class="tpl-list">
              <div v-if="!tplList.length" class="tpl-empty">暂无模板，点击「新建模板」为该智能体创建专属模板</div>
              <div v-for="t in tplList" :key="t.id" class="tpl-row">
                <a-checkbox
                  :checked="editForm.templateIds.includes(t.id)"
                  @change="(e: any) => {
                    const idx = editForm.templateIds.indexOf(t.id)
                    if (e.target.checked && idx === -1) editForm.templateIds.push(t.id)
                    if (!e.target.checked && idx !== -1) editForm.templateIds.splice(idx, 1)
                  }"
                >
                  {{ t.name }}
                </a-checkbox>
                <span class="tpl-meta">
                  <a-tag v-if="t.is_system" color="blue">系统</a-tag>
                  <a-tag v-if="t.category" color="default">{{ t.category }}</a-tag>
                  <span class="sub-text">使用 {{ t.use_count ?? 0 }} 次</span>
                  <a-button type="link" size="small" :disabled="t.is_system" @click="openTplEdit(t)">编辑</a-button>
                  <a-button type="link" size="small" danger :disabled="t.is_system" @click="handleTplDelete(t)">删除</a-button>
                </span>
              </div>
            </div>
          </a-spin>
        </a-form-item>

        <a-form-item>
          <template #label>
            <span>允许的工具列表</span>
            <a-tag color="blue" style="margin-left: 8px">{{ editForm.enabledTools.length }} / {{ allToolNames.length }}</a-tag>
          </template>
          <div class="tool-select">
            <div v-for="g in toolGroups" :key="g.group" class="tool-group-row">
              <div class="tool-group-label">
                <a-checkbox
                  :indeterminate="isGroupPartial(g, editForm.enabledTools)"
                  :checked="isGroupAll(g, editForm.enabledTools)"
                  @change="(e: any) => toggleGroup(g, editForm.enabledTools, e.target.checked)"
                >{{ g.group }}</a-checkbox>
              </div>
              <div class="tool-chips">
                <a-checkbox
                  v-for="t in g.tools"
                  :key="t.name"
                  :checked="editForm.enabledTools.includes(t.name)"
                  @change="(e: any) => toggleTool(editForm.enabledTools, t.name, e.target.checked)"
                >{{ t.label }}</a-checkbox>
              </div>
            </div>
          </div>
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- 新建智能体弹窗（同编辑结构） -->
    <a-modal
      v-model:open="createVisible"
      title="新建智能体"
      :confirm-loading="submitting"
      ok-text="创建"
      cancel-text="取消"
      width="680px"
      @ok="handleCreate"
      @cancel="createVisible = false"
    >
      <a-form layout="vertical" style="margin-top: 16px">
        <a-form-item label="头像 / 形象">
          <a-space align="center" wrap>
            <img v-if="createAvatarView.kind !== 'text'" :src="createAvatarView.src" class="figure-preview" :alt="createForm.name" />
            <span v-else class="figure-preview avatar-txt">{{ createAvatarView.label }}</span>
            <a-upload
              :show-upload-list="false"
              accept=".png,.jpg,.jpeg,.webp,.gif,.svg"
              :custom-request="handleAvatarUpload"
            >
              <a-button :loading="avatarUploading">上传图片</a-button>
            </a-upload>
            <a-button v-if="createForm.icon" type="link" size="small" danger @click="createForm.icon = ''">清除</a-button>
          </a-space>
          <a-input
            v-model:value="createForm.icon"
            :maxlength="255"
            placeholder="可选：上传图片，或填 zy:内置key / 图片URL"
            style="margin-top: 8px"
          />
        </a-form-item>
        <a-form-item label="名称" required>
          <a-input v-model:value="createForm.name" :maxlength="60" />
        </a-form-item>
        <a-form-item label="职位">
          <a-input v-model:value="createForm.jobTitle" :maxlength="120" placeholder="如：程序员 · 写代码与调试项目" />
        </a-form-item>
        <a-form-item label="描述">
          <a-input v-model:value="createForm.description" :maxlength="255" placeholder="一句话说明该智能体擅长什么" />
        </a-form-item>
        <a-form-item label="人设系统提示词" required>
          <a-textarea v-model:value="createForm.system_prompt" :rows="6" />
        </a-form-item>

        <a-form-item>
          <template #label>
            <span>关联模板</span>
            <a-tag color="blue" style="margin-left: 8px">{{ createForm.templateIds.length }}</a-tag>
            <a-button type="link" size="small" @click="openTplCreate">+ 新建模板</a-button>
          </template>
          <a-spin :spinning="tplLoading">
            <div class="tpl-list">
              <div v-if="!tplList.length" class="tpl-empty">暂无模板，点击「新建模板」为该智能体创建专属模板</div>
              <div v-for="t in tplList" :key="t.id" class="tpl-row">
                <a-checkbox
                  :checked="createForm.templateIds.includes(t.id)"
                  @change="(e: any) => {
                    const idx = createForm.templateIds.indexOf(t.id)
                    if (e.target.checked && idx === -1) createForm.templateIds.push(t.id)
                    if (!e.target.checked && idx !== -1) createForm.templateIds.splice(idx, 1)
                  }"
                >
                  {{ t.name }}
                </a-checkbox>
                <span class="tpl-meta">
                  <a-tag v-if="t.is_system" color="blue">系统</a-tag>
                  <a-tag v-if="t.category" color="default">{{ t.category }}</a-tag>
                  <span class="sub-text">使用 {{ t.use_count ?? 0 }} 次</span>
                  <a-button type="link" size="small" :disabled="t.is_system" @click="openTplEdit(t)">编辑</a-button>
                  <a-button type="link" size="small" danger :disabled="t.is_system" @click="handleTplDelete(t)">删除</a-button>
                </span>
              </div>
            </div>
          </a-spin>
        </a-form-item>

        <a-form-item>
          <template #label>
            <span>允许的工具列表</span>
            <a-tag color="blue" style="margin-left: 8px">{{ createForm.enabledTools.length }} / {{ allToolNames.length }}</a-tag>
          </template>
          <div class="tool-select">
            <div v-for="g in toolGroups" :key="g.group" class="tool-group-row">
              <div class="tool-group-label">
                <a-checkbox
                  :indeterminate="isGroupPartial(g, createForm.enabledTools)"
                  :checked="isGroupAll(g, createForm.enabledTools)"
                  @change="(e: any) => toggleGroup(g, createForm.enabledTools, e.target.checked)"
                >{{ g.group }}</a-checkbox>
              </div>
              <div class="tool-chips">
                <a-checkbox
                  v-for="t in g.tools"
                  :key="t.name"
                  :checked="createForm.enabledTools.includes(t.name)"
                  @change="(e: any) => toggleTool(createForm.enabledTools, t.name, e.target.checked)"
                >{{ t.label }}</a-checkbox>
              </div>
            </div>
          </div>
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- 模板新建/编辑弹窗（prompt 类型，含 usage_hint） -->
    <a-modal
      v-model:open="tplFormVisible"
      :title="tplEditing ? '编辑模板' : '新建模板'"
      :confirm-loading="tplSubmitting"
      :ok-text="tplEditing ? '保存' : '创建'"
      cancel-text="取消"
      width="560px"
      @ok="handleTplSubmit"
      @cancel="tplFormVisible = false"
    >
      <a-form layout="vertical" style="margin-top: 8px">
        <a-form-item label="模板名称" required>
          <a-input v-model:value="tplForm.name" :maxlength="60" />
        </a-form-item>
        <a-row :gutter="16">
          <a-col :span="12">
            <a-form-item label="分类" hint="自由文本，如 定妆、周报">
              <a-input v-model:value="tplForm.category" :maxlength="40" />
            </a-form-item>
          </a-col>
          <a-col :span="12">
            <a-form-item label="AI 用法说明（usage_hint）">
              <a-input v-model:value="tplForm.usage_hint" :maxlength="255" placeholder="如：生成定妆图节点 prompt 时以本模板为骨架" />
            </a-form-item>
          </a-col>
        </a-row>
        <a-form-item label="描述">
          <a-input v-model:value="tplForm.description" :maxlength="255" placeholder="一句话说明模板用途" />
        </a-form-item>
        <a-form-item label="模板内容（Prompt 正文）" required>
          <a-textarea v-model:value="tplForm.prompt" :rows="8" placeholder="模板的完整 Prompt，用户在输入框 # 插入后展开为该正文" />
        </a-form-item>
        <div v-if="tplForm.usage_hint" class="form-hint">
          usage_hint 不在用户界面展示；模板标签展开时随正文注入，告知 LLM 该模板的套用场景。
        </div>
      </a-form>
    </a-modal>
  </a-drawer>
</template>

<style scoped>
.drawer-toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.sub-text { color: #9ca3af; font-size: 12px; }
/* H4：3D 形象图（256×256 退底图，圆角方块展示） */
.figure-img {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  object-fit: cover;
  display: block;
}
.avatar-txt {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: #6366f1;
  color: #fff;
  font-size: 14px;
  font-weight: 600;
}
.figure-preview {
  width: 64px;
  height: 64px;
  border-radius: 12px;
  object-fit: cover;
  display: block;
  flex-shrink: 0;
}
.figure-preview.avatar-txt { font-size: 20px; }
.form-hint {
  margin-top: 4px;
  font-size: 12px;
  color: #9ca3af;
}
/* H2：关联模板区 */
.tpl-list {
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid #f0f0f0;
  border-radius: 8px;
  padding: 8px 12px;
  background: #fafafa;
}
.tpl-empty {
  color: #9ca3af;
  font-size: 12px;
  text-align: center;
  padding: 12px 0;
}
.tpl-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px dashed #eee;
}
.tpl-row:last-child { border-bottom: none; }
.tpl-meta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
}
/* 工具分组选择器（与旧智能体页一致） */
.tool-select {
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid #f0f0f0;
  border-radius: 8px;
  padding: 8px 12px;
  background: #fafafa;
}
.tool-group-row {
  padding: 6px 0;
  border-bottom: 1px dashed #eee;
}
.tool-group-row:last-child {
  border-bottom: none;
}
.tool-group-label {
  margin-bottom: 4px;
  font-weight: 500;
}
.tool-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  padding-left: 24px;
}
</style>
