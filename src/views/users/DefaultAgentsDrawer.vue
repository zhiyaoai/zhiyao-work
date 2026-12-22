<script setup lang="ts">
// 默认智能体蓝本管理抽屉（注册种子配置源）：
//  - 管理所有用户注册后默认拥有的智能体及各智能体的默认模板
//  - 蓝本修改只影响之后的注册用户；已发放用户手里的副本归用户所有
//  - 「补发」入口在用户管理的智能体抽屉里（按用户重跑幂等发放）
import { reactive, ref } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { h } from 'vue'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getAgentBlueprints,
  createAgentBlueprint,
  updateAgentBlueprint,
  deleteAgentBlueprint,
  type AgentBlueprintItem,
  type BlueprintTemplateItem,
} from '@/api/agentDefault'
import { agentFigureView } from '@/api/agent'

// 工具目录（与客户端 lib/tools/handlers 常量一致；蓝本存快照）
const toolGroups = [
  {
    group: '文件操作',
    tools: [
      { name: 'create_file', label: '创建文件' },
      { name: 'edit_file', label: '编辑文件' },
      { name: 'delete_file', label: '删除文件' },
      { name: 'read_file', label: '读取文件' },
      { name: 'list_directory', label: '列出目录' },
      { name: 'search_codebase', label: '代码库搜索' },
      { name: 'search_files', label: '文件名搜索' },
      { name: 'research', label: '探索隔离' },
    ],
  },
  {
    group: '联网与办公',
    tools: [
      { name: 'web_search', label: '联网搜索' },
      { name: 'parse_document', label: '文档解析' },
      { name: 'generate_chart', label: '生成图表' },
      { name: 'create_mindmap', label: '生成思维导图' },
      { name: 'create_ppt', label: '生成 PPT' },
      { name: 'create_docx', label: '生成 Word' },
      { name: 'create_excel', label: '生成 Excel' },
      { name: 'edit_document', label: '编辑文档' },
      { name: 'convert_document', label: '文档转换' },
    ],
  },
  {
    group: '终端与调试',
    tools: [
      { name: 'terminal_run', label: 'AI 终端节点' },
      { name: 'read_terminal', label: '读取终端' },
      { name: 'run_command', label: '执行命令' },
      { name: 'get_errors', label: '获取错误' },
      { name: 'git_changes', label: 'Git 变更' },
    ],
  },
  {
    group: '浏览器',
    tools: [
      { name: 'read_browser', label: '读取页面' },
      { name: 'browser_navigate', label: '打开网页' },
      { name: 'browser_snapshot', label: '页面快照' },
      { name: 'browser_click', label: '点击元素' },
      { name: 'browser_type', label: '输入文本' },
      { name: 'browser_scroll', label: '滚动页面' },
      { name: 'browser_wait', label: '等待' },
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
      { name: 'canvas_auto_layout', label: '自动布局' },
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

// ============ 列表 ============
const open = defineModel<boolean>('open', { default: false })
const loading = ref(false)
const list = ref<AgentBlueprintItem[]>([])

const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 60 },
  { title: '形象', key: 'avatar', width: 64 },
  { title: '名称', dataIndex: 'name', width: 110 },
  { title: '职位', dataIndex: 'job_title', width: 110 },
  { title: '描述', dataIndex: 'description', ellipsis: true },
  { title: '默认模板', key: 'tpl_count', width: 90 },
  { title: '工具数', key: 'tool_count', width: 80 },
  { title: '顺序', dataIndex: 'sort_order', width: 70 },
  { title: '状态', dataIndex: 'enabled', width: 80 },
  { title: '操作', key: 'action', width: 140, fixed: 'right' },
]

async function fetchList() {
  loading.value = true
  try {
    const res = await getAgentBlueprints()
    list.value = res.data.items ?? []
  } finally {
    loading.value = false
  }
}

function onOpenChange(v: boolean) {
  if (v) fetchList()
}

async function handleToggle(record: AgentBlueprintItem, checked: boolean) {
  await updateAgentBlueprint(record.id, { enabled: checked })
  message.success(checked ? '已启用（新注册用户将发放）' : '已停用（新注册用户不再发放）')
  fetchList()
}

function handleDelete(record: AgentBlueprintItem) {
  Modal.confirm({
    title: '确认删除',
    content: `确认删除蓝本 "${record.name}" 吗？新注册用户将不再获得该默认智能体（已发放用户不受影响）。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await deleteAgentBlueprint(record.id)
      message.success('删除成功')
      fetchList()
    },
  })
}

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
  if (checked) selected.splice(0, selected.length, ...rest, ...names)
  else selected.splice(0, selected.length, ...rest)
}
function toggleTool(selected: string[], name: string, checked: boolean) {
  const idx = selected.indexOf(name)
  if (checked && idx === -1) selected.push(name)
  if (!checked && idx !== -1) selected.splice(idx, 1)
}

// ============ 编辑/新建弹窗 ============
const formVisible = ref(false)
const isEdit = ref(false)
const submitting = ref(false)
const form = reactive({
  id: 0,
  slug: '',
  name: '',
  jobTitle: '',
  description: '',
  system_prompt: '',
  enabledTools: [] as string[],
  icon: '',
  templates: [] as BlueprintTemplateItem[],
  enabled: true,
  sort_order: 0,
})
const avatarView = ref<{ kind: string; src?: string; label?: string }>({ kind: 'text', label: '?' })
const tplEditingIndex = ref(-1)
const tplFormVisible = ref(false)
const tplForm = reactive({
  slug: '',
  name: '',
  category: '',
  description: '',
  usage_hint: '',
  prompt: '',
})

function openCreate() {
  isEdit.value = false
  form.id = 0
  form.slug = ''
  form.name = ''
  form.jobTitle = ''
  form.description = ''
  form.system_prompt = ''
  form.enabledTools = []
  form.icon = ''
  form.templates = []
  form.enabled = true
  form.sort_order = 0
  syncAvatar()
  formVisible.value = true
}

function openEdit(record: AgentBlueprintItem) {
  isEdit.value = true
  form.id = record.id
  form.slug = record.slug
  form.name = record.name
  form.jobTitle = record.job_title ?? ''
  form.description = record.description ?? ''
  form.system_prompt = record.system_prompt
  form.enabledTools = [...(record.enabled_tools ?? [])]
  form.icon = record.icon ?? ''
  form.templates = (record.templates ?? []).map((t) => ({ ...t }))
  form.enabled = record.enabled
  form.sort_order = record.sort_order
  syncAvatar()
  formVisible.value = true
}

function syncAvatar() {
  avatarView.value = agentFigureView({ icon: form.icon, name: form.name })
}

async function handleSubmit() {
  if (!form.slug.trim() || !form.name.trim() || !form.system_prompt.trim()) {
    message.warning('slug、名称、人设提示词为必填项')
    return
  }
  submitting.value = true
  try {
    const data = {
      slug: form.slug.trim(),
      name: form.name.trim(),
      job_title: form.jobTitle.trim() || null,
      description: form.description.trim() || null,
      system_prompt: form.system_prompt,
      enabled_tools: form.enabledTools.length ? form.enabledTools : null,
      icon: form.icon.trim() || null,
      templates: form.templates.length ? form.templates : null,
      enabled: form.enabled,
      sort_order: form.sort_order,
    }
    if (isEdit.value) {
      await updateAgentBlueprint(form.id, data)
      message.success('更新成功（只影响之后注册的用户）')
    } else {
      await createAgentBlueprint(data)
      message.success('创建成功（新注册用户将发放）')
    }
    formVisible.value = false
    fetchList()
  } finally {
    submitting.value = false
  }
}

// ============ 模板子编辑器（蓝本携带的默认模板） ============
function openTplCreate() {
  tplEditingIndex.value = -1
  tplForm.slug = ''
  tplForm.name = ''
  tplForm.category = ''
  tplForm.description = ''
  tplForm.usage_hint = ''
  tplForm.prompt = ''
  tplFormVisible.value = true
}

function openTplEdit(idx: number) {
  tplEditingIndex.value = idx
  const t = form.templates[idx]
  tplForm.slug = t.slug
  tplForm.name = t.name
  tplForm.category = t.category ?? ''
  tplForm.description = t.description ?? ''
  tplForm.usage_hint = t.usage_hint ?? ''
  tplForm.prompt = t.prompt
  tplFormVisible.value = true
}

function handleTplSubmit() {
  if (!tplForm.slug.trim() || !tplForm.name.trim() || !tplForm.prompt.trim()) {
    message.warning('模板 slug、名称、正文为必填项')
    return
  }
  const item: BlueprintTemplateItem = {
    slug: tplForm.slug.trim(),
    name: tplForm.name.trim(),
    description: tplForm.description.trim() || null,
    category: tplForm.category.trim() || null,
    usage_hint: tplForm.usage_hint.trim() || null,
    prompt: tplForm.prompt,
  }
  if (tplEditingIndex.value === -1) form.templates.push(item)
  else form.templates[tplEditingIndex.value] = item
  tplFormVisible.value = false
}

function removeTpl(idx: number) {
  form.templates.splice(idx, 1)
}
</script>

<template>
  <a-drawer
    v-model:open="open"
    width="960"
    title="默认智能体蓝本（注册发放配置）"
    :destroy-on-close="true"
    @after-open-change="onOpenChange"
  >
    <a-alert
      type="info"
      show-icon
      style="margin-bottom: 12px"
      message="蓝本定义所有用户注册后默认拥有的智能体及其默认模板"
      description="修改蓝本只影响之后注册的用户；已发放用户手里的智能体/模板是用户自己的副本（可在用户管理 → 智能体中单独调整）。停用后新注册用户不再发放该智能体。"
    />

    <div class="drawer-toolbar">
      <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="fetchList">刷新</a-button>
      <a-button type="primary" :icon="h(PlusOutlined)" @click="openCreate">新建蓝本</a-button>
    </div>

    <a-table
      :columns="columns"
      :data-source="list"
      :loading="loading"
      row-key="id"
      size="small"
      :scroll="{ x: 1100 }"
      :pagination="false"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'avatar'">
          <img
            v-if="agentFigureView(record as AgentBlueprintItem).kind !== 'text'"
            :src="agentFigureView(record as AgentBlueprintItem).src"
            class="figure-img"
            :title="(record as AgentBlueprintItem).name"
          />
          <span v-else class="avatar-txt" :title="(record as AgentBlueprintItem).name">
            {{ agentFigureView(record as AgentBlueprintItem).label }}
          </span>
        </template>
        <template v-else-if="column.key === 'tpl_count'">
          <a-tag v-if="(record as AgentBlueprintItem).templates?.length" color="cyan">
            {{ (record as AgentBlueprintItem).templates!.length }} 个
          </a-tag>
          <span v-else class="sub-text">无</span>
        </template>
        <template v-else-if="column.key === 'tool_count'">
          <span v-if="(record as AgentBlueprintItem).enabled_tools == null" class="sub-text">全部</span>
          <a-tag v-else color="blue">{{ (record as AgentBlueprintItem).enabled_tools!.length }}</a-tag>
        </template>
        <template v-else-if="column.dataIndex === 'enabled'">
          <a-switch
            :checked="(record as AgentBlueprintItem).enabled"
            checked-children="启用"
            un-checked-children="停用"
            @change="(checked: any) => handleToggle(record as AgentBlueprintItem, !!checked)"
          />
        </template>
        <template v-else-if="column.key === 'action'">
          <a-space :size="0">
            <a-button type="link" size="small" @click="openEdit(record as AgentBlueprintItem)">编辑</a-button>
            <a-button type="link" size="small" danger @click="handleDelete(record as AgentBlueprintItem)">删除</a-button>
          </a-space>
        </template>
      </template>
    </a-table>

    <!-- 蓝本编辑弹窗 -->
    <a-modal
      v-model:open="formVisible"
      :title="isEdit ? '编辑蓝本' : '新建蓝本'"
      :confirm-loading="submitting"
      :ok-text="isEdit ? '保存' : '创建'"
      cancel-text="取消"
      width="720px"
      @ok="handleSubmit"
    >
      <a-form layout="vertical" style="margin-top: 8px">
        <a-row :gutter="16">
          <a-col :span="8">
            <a-form-item label="slug（幂等 key）" required>
              <a-input v-model:value="form.slug" :maxlength="60" placeholder="如 xiaohong" :disabled="isEdit" />
            </a-form-item>
          </a-col>
          <a-col :span="8">
            <a-form-item label="名称" required>
              <a-input v-model:value="form.name" :maxlength="60" placeholder="如 知小红" @change="syncAvatar" />
            </a-form-item>
          </a-col>
          <a-col :span="8">
            <a-form-item label="发放顺序">
              <a-input-number v-model:value="form.sort_order" :min="0" style="width: 100%" />
            </a-form-item>
          </a-col>
        </a-row>
        <a-form-item label="头像 / 形象">
          <a-space align="center" wrap>
            <img v-if="avatarView.kind !== 'text'" :src="avatarView.src" class="figure-preview" :alt="form.name" />
            <span v-else class="figure-preview avatar-txt">{{ avatarView.label }}</span>
            <a-input
              v-model:value="form.icon"
              :maxlength="255"
              placeholder="zy:内置key（如 zy:xiaohong，渲染 3D 形象）或图片URL"
              style="width: 320px"
              @change="syncAvatar"
            />
          </a-space>
        </a-form-item>
        <a-form-item label="职位">
          <a-input v-model:value="form.jobTitle" :maxlength="120" placeholder="如：秘书" />
        </a-form-item>
        <a-form-item label="描述">
          <a-input v-model:value="form.description" :maxlength="255" placeholder="一句话说明该智能体擅长什么" />
        </a-form-item>
        <a-form-item label="人设系统提示词" required>
          <a-textarea v-model:value="form.system_prompt" :rows="5" />
        </a-form-item>

        <!-- 携带的默认模板（注册时随蓝本发放并关联到该智能体） -->
        <a-form-item>
          <template #label>
            <span>携带的默认模板</span>
            <a-tag color="blue" style="margin-left: 8px">{{ form.templates.length }}</a-tag>
            <a-button type="link" size="small" @click="openTplCreate">+ 新建模板</a-button>
          </template>
          <div class="tpl-list">
            <div v-if="!form.templates.length" class="tpl-empty">
              无默认模板（用户 @ 该智能体时 # 菜单无预配推荐）
            </div>
            <div v-for="(t, i) in form.templates" :key="i" class="tpl-row">
              <div class="tpl-info">
                <span class="tpl-name">{{ t.name }}</span>
                <a-tag v-if="t.category" color="default">{{ t.category }}</a-tag>
              </div>
              <a-space :size="0">
                <a-button type="link" size="small" @click="openTplEdit(i)">编辑</a-button>
                <a-button type="link" size="small" danger @click="removeTpl(i)">删除</a-button>
              </a-space>
            </div>
          </div>
        </a-form-item>

        <a-form-item>
          <template #label>
            <span>允许的工具列表</span>
            <a-tag color="blue" style="margin-left: 8px">
              {{ form.enabledTools.length === 0 ? '全部' : `${form.enabledTools.length} / ${allToolNames.length}` }}
            </a-tag>
            <a-button v-if="form.enabledTools.length" type="link" size="small" @click="form.enabledTools = []">
              清空（= 全部工具）
            </a-button>
          </template>
          <div class="tool-select">
            <div v-for="g in toolGroups" :key="g.group" class="tool-group-row">
              <div class="tool-group-label">
                <a-checkbox
                  :indeterminate="isGroupPartial(g, form.enabledTools)"
                  :checked="isGroupAll(g, form.enabledTools)"
                  @change="(e: any) => toggleGroup(g, form.enabledTools, e.target.checked)"
                >{{ g.group }}</a-checkbox>
              </div>
              <div class="tool-chips">
                <a-checkbox
                  v-for="t in g.tools"
                  :key="t.name"
                  :checked="form.enabledTools.includes(t.name)"
                  @change="(e: any) => toggleTool(form.enabledTools, t.name, e.target.checked)"
                >{{ t.label }}</a-checkbox>
              </div>
            </div>
          </div>
        </a-form-item>

        <a-form-item label="是否启用（停用后新注册用户不再发放）">
          <a-switch v-model:checked="form.enabled" checked-children="启用" un-checked-children="停用" />
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- 模板子编辑器 -->
    <a-modal
      v-model:open="tplFormVisible"
      :title="tplEditingIndex === -1 ? '新建默认模板' : '编辑默认模板'"
      ok-text="确定"
      cancel-text="取消"
      width="560px"
      @ok="handleTplSubmit"
    >
      <a-form layout="vertical" style="margin-top: 8px">
        <a-row :gutter="16">
          <a-col :span="8">
            <a-form-item label="slug" required>
              <a-input v-model:value="tplForm.slug" :maxlength="60" placeholder="tpl-xxx" />
            </a-form-item>
          </a-col>
          <a-col :span="8">
            <a-form-item label="名称" required>
              <a-input v-model:value="tplForm.name" :maxlength="60" />
            </a-form-item>
          </a-col>
          <a-col :span="8">
            <a-form-item label="分类">
              <a-input v-model:value="tplForm.category" :maxlength="40" placeholder="定妆/视频…" />
            </a-form-item>
          </a-col>
        </a-row>
        <a-form-item label="描述">
          <a-input v-model:value="tplForm.description" :maxlength="255" />
        </a-form-item>
        <a-form-item label="AI 用法说明（usage_hint）">
          <a-input v-model:value="tplForm.usage_hint" :maxlength="255" placeholder="告知 LLM 该模板套在什么场景" />
        </a-form-item>
        <a-form-item label="模板正文（Prompt）" required>
          <a-textarea v-model:value="tplForm.prompt" :rows="8" />
        </a-form-item>
      </a-form>
    </a-modal>
  </a-drawer>
</template>

<style scoped>
.drawer-toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.sub-text { color: #9ca3af; font-size: 12px; }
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
.tpl-list {
  border: 1px solid #f0f0f0;
  border-radius: 8px;
  padding: 8px 12px;
  background: #fafafa;
}
.tpl-empty {
  color: #9ca3af;
  font-size: 12px;
  text-align: center;
  padding: 8px 0;
}
.tpl-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 0;
  border-bottom: 1px dashed #eee;
}
.tpl-row:last-child { border-bottom: none; }
.tpl-info { display: flex; align-items: center; gap: 8px; }
.tpl-name { font-weight: 500; }
.tool-select {
  max-height: 240px;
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
.tool-group-row:last-child { border-bottom: none; }
.tool-group-label { margin-bottom: 4px; font-weight: 500; }
.tool-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  padding-left: 24px;
}
</style>
