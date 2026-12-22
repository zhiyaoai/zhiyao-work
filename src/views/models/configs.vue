<script setup lang="ts">
// 模型配置管理页（一条记录即一个完整的模型配置）
import { ref, reactive, computed, onMounted } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { PlusOutlined, ReloadOutlined, QuestionCircleOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getModelConfigs,
  createModelConfig,
  updateModelConfig,
  deleteModelConfig,
  getKeyPoolStatus
} from '@/api/model'
import type { ModelConfig, ModelConfigForm, ModelProtocol, ApiKeyEntry, KeyPoolStatus } from '@/types'

const loading = ref(false)
const dataList = ref<ModelConfig[]>([])

// 提供商选项：OpenAI/Anthropic/DeepSeek/Google/Mistral/Ollama/LM Studio/自定义
const providerOptions = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'google', label: 'Google' },
  { value: 'mistral', label: 'Mistral' },
  { value: 'ollama', label: 'Ollama' },
  { value: 'lmstudio', label: 'LM Studio' },
  { value: 'custom', label: '自定义' },
  { value: 'cyberbara', label: 'Cyberbara' },
  { value: 'replicate', label: 'Replicate' },
  { value: 'openrouter', label: 'OpenRouter' }
]

// 协议选项
const protocolOptions = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'google', label: 'Google' },
  { value: 'cyberbara', label: 'Cyberbara' },
  { value: 'replicate', label: 'Replicate' },
  { value: 'agnes', label: 'Agnes' },
  { value: 'seedance', label: 'Seedance' }
]

// 模型类型选项
const modelTypeOptions = [
  { value: 'chat', label: '对话LLM' },
  { value: 'text', label: '工作流文本' },
  { value: 'image', label: '文生图' },
  { value: 'video', label: '文生视频' },
  { value: 'audio', label: '音频' }
]

// 能力矩阵（image/video 专用）：声明模型支持的参数枚举，前端节点按此动态渲染
const ratioOptions = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
const imageResolutionOptions = ['1K', '2K', '4K']
const videoResolutionOptions = ['480p', '720p', '1080p', '4k']
const durationOptions = ['3', '4', '5', '6', '8', '10', '12', '15']
const capEditing = ref(false)

// capabilities 表单态：null=未自定义（提交 null，前端用默认枚举）
const capForm = reactive({
  aspect_ratios: [] as string[],
  resolutions: [] as string[],
  durations: [] as string[]
})

// 编辑回填时从 capabilities 初始化表单态
function initCapForm(cap?: { aspect_ratios?: string[]; resolutions?: string[]; durations?: string[] } | null) {
  if (cap && (cap.aspect_ratios?.length || cap.resolutions?.length || cap.durations?.length)) {
    capEditing.value = true
    capForm.aspect_ratios = [...(cap.aspect_ratios || [])]
    capForm.resolutions = [...(cap.resolutions || [])]
    capForm.durations = [...(cap.durations || [])]
  } else {
    capEditing.value = false
    capForm.aspect_ratios = []
    capForm.resolutions = []
    capForm.durations = []
  }
}

// 构造提交值：未开启自定义或全空 → null（前端降级默认枚举）
function buildCapabilities(): null | { aspect_ratios?: string[]; resolutions?: string[]; durations?: string[] } {
  if (!capEditing.value) return null
  const cap: { aspect_ratios?: string[]; resolutions?: string[]; durations?: string[] } = {}
  if (capForm.aspect_ratios.length) cap.aspect_ratios = [...capForm.aspect_ratios]
  if (capForm.resolutions.length) cap.resolutions = [...capForm.resolutions]
  if (capForm.durations.length) cap.durations = [...capForm.durations]
  return cap.aspect_ratios || cap.resolutions || cap.durations ? cap : null
}

// extra_params 表单态（2026-11-03 附加参数透传）：textarea 编辑 JSON 原文，
// 提交时解析（非法 JSON 报错不提交）；model 键自动剥离（服务端保护字段）
const extraParamsText = ref('')
const extraParamsError = ref('')

function initExtraParams(ep?: Record<string, unknown> | null) {
  extraParamsText.value = ep && Object.keys(ep).length ? JSON.stringify(ep, null, 2) : ''
  extraParamsError.value = ''
}

function buildExtraParams(): Record<string, unknown> | null {
  const raw = extraParamsText.value.trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      extraParamsError.value = '必须是 JSON 对象（如 {"quality":"high"}）'
      return null
    }
    delete (parsed as Record<string, unknown>).model // 保护字段：覆盖 model = 配错模型
    extraParamsError.value = ''
    return parsed as Record<string, unknown>
  } catch {
    extraParamsError.value = 'JSON 格式错误，请检查'
    return null
  }
}

// 协议标签颜色
const protocolColor: Record<string, string> = {
  openai: 'green',
  anthropic: 'orange',
  google: 'blue',
  cyberbara: 'purple',
  replicate: 'cyan',
  agnes: 'geekblue'
}

// 模型类型标签颜色
const modelTypeColor: Record<string, string> = {
  chat: 'blue',
  text: 'cyan',
  image: 'purple',
  video: 'magenta',
  audio: 'geekblue'
}

// Key 池选择策略选项
const strategyOptions = [
  { value: 'round_robin', label: '轮询（均匀分配）' },
  { value: 'least_used', label: '最少使用（负载均衡）' },
  { value: 'weighted', label: '权重（按 weight 分配）' }
]

// Key 池状态颜色
const keyStatusColor: Record<string, string> = {
  healthy: 'green',
  unhealthy: 'red',
  cooldown: 'orange'
}

// Key 池状态抽屉表格列
const poolStatusColumns: TableColumnsType = [
  { title: 'Key（脱敏）', dataIndex: 'key_masked', width: 140 },
  { title: '权重', dataIndex: 'weight', width: 70 },
  { title: '最大并发', dataIndex: 'max_concurrent', width: 90, customRender: ({ text }) => text ?? '不限' },
  { title: 'RPM 限制', dataIndex: 'rpm_limit', width: 90, customRender: ({ text }) => text ?? '不限' },
  { title: '状态', key: 'status', width: 90 },
  { title: '失败次数', dataIndex: 'fail_count', width: 80 },
  { title: '冷却剩余', key: 'cooldown_remaining', width: 90 },
  { title: '当前并发', dataIndex: 'in_flight', width: 80 },
  { title: 'RPM 已用', dataIndex: 'rpm_used', width: 80 }
]

// 筛选参数
const filter = reactive({
  provider: undefined as string | undefined
})

// 表格列定义（P2-2 重构：17 列 → 10 列。
// 删除的 Base URL/API Key/多Key池/最大Token/上下文窗口/温度/FC/系统默认 均为低频查看字段，
// 全部保留在编辑弹窗中；表格聚焦管理员日常决策所需：这是什么模型、给谁用、什么状态、多少钱）
const columns: TableColumnsType = [
  { title: '显示名称', dataIndex: 'name', width: 150 },
  { title: '模型名', dataIndex: 'model_name', width: 150 },
  { title: '提供商', key: 'provider', width: 110 },
  { title: '模型类型', key: 'model_type', width: 95 },
  { title: '协议', key: 'protocol', width: 95 },
  { title: '工作流默认', key: 'is_default', width: 130 },
  { title: '消耗速度', key: 'credit_multiplier', width: 95 },
  { title: '单次价格', key: 'credits_per_call', width: 100 },
  { title: '状态', key: 'status', width: 90 },
  { title: '操作', key: 'action', width: 190, fixed: 'right' }
]

// 弹窗状态
const modalVisible = ref(false)
const modalTitle = ref('新增模型配置')
const submitLoading = ref(false)
const formRef = ref()

// 表单数据（api_key 用 string 绑定输入框，提交时空值转 null）
const form = reactive({
  name: '',
  model_name: '',
  provider: 'openai',
  base_url: '',
  api_key: '',
  api_keys: [] as ApiKeyEntry[],
  key_pool_strategy: 'round_robin',
  enable_concurrent: false,
  protocol: 'openai',
  is_default: false,
  is_system_default: false,
  max_tokens: 16384,
  context_window: 128000,
  temperature: 0.7,
  credit_multiplier: 1.0,
  credits_per_call: 0,
  supports_fc: true,
  status: 'active',
  model_type: 'chat',
  poll_interval: 3,
  max_poll_duration: 300
})
const editingId = ref<number | null>(null)
const isEdit = computed(() => editingId.value !== null)

// Key 池状态抽屉
const poolDrawerVisible = ref(false)
const poolDrawerLoading = ref(false)
const poolStatusList = ref<KeyPoolStatus[]>([])
const poolDrawerModelName = ref('')

// 添加一个空 Key 条目
function addKeyEntry() {
  form.api_keys.push({ key: '', weight: 1.0, max_concurrent: null, rpm_limit: null })
}

// 删除指定 Key 条目
function removeKeyEntry(index: number) {
  form.api_keys.splice(index, 1)
}

// 查看 Key 池实时状态
async function handleViewPoolStatus(record: ModelConfig) {
  poolDrawerModelName.value = record.name
  poolDrawerVisible.value = true
  poolDrawerLoading.value = true
  try {
    const res = await getKeyPoolStatus(record.id)
    poolStatusList.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    poolDrawerLoading.value = false
  }
}

// 表单校验规则
const rules = {
  name: [{ required: true, message: '请输入显示名称', trigger: 'blur' }],
  model_name: [{ required: true, message: '请输入模型名', trigger: 'blur' }],
  provider: [{ required: true, message: '请选择提供商', trigger: 'change' }],
  base_url: [{ required: true, message: '请输入 Base URL', trigger: 'blur' }],
  protocol: [{ required: true, message: '请选择 API 协议', trigger: 'change' }]
}

// API Key 脱敏显示：只显示前8位+...
function maskApiKey(key?: string | null) {
  if (!key) return '-'
  if (key.length <= 8) return key + '...'
  return key.slice(0, 8) + '...'
}

// 获取提供商显示名
function getProviderLabel(value: string) {
  return providerOptions.find((p) => p.value === value)?.label || value
}

// 获取协议显示名
function getProtocolLabel(value: string) {
  return protocolOptions.find((p) => p.value === value)?.label || value
}

// 获取模型类型显示名
function getModelTypeLabel(value?: string | null) {
  if (!value) return '-'
  return modelTypeOptions.find((m) => m.value === value)?.label || value
}

// 获取列表
async function fetchData() {
  loading.value = true
  try {
    const res = await getModelConfigs({
      provider: filter.provider
    })
    dataList.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 筛选
function handleSearch() {
  fetchData()
}

// 重置筛选
function handleReset() {
  filter.provider = undefined
  fetchData()
}

// 重置表单
function resetForm() {
  form.name = ''
  form.model_name = ''
  form.provider = 'openai'
  form.base_url = ''
  form.api_key = ''
  form.api_keys = []
  form.key_pool_strategy = 'round_robin'
  form.enable_concurrent = false
  form.protocol = 'openai'
  form.is_default = false
  form.is_system_default = false
  form.max_tokens = 16384
  form.context_window = 128000
  form.temperature = 0.7
  form.credit_multiplier = 1.0
  form.credits_per_call = 0
  form.supports_fc = true
  form.status = 'active'
  form.model_type = 'chat'
  form.poll_interval = 3
  form.max_poll_duration = 300
  initCapForm(null)
  initExtraParams(null)
  editingId.value = null
}

// 新增
function handleAdd() {
  resetForm()
  modalTitle.value = '新增模型配置'
  modalVisible.value = true
}

// 编辑
function handleEdit(record: ModelConfig) {
  resetForm()
  modalTitle.value = '编辑模型配置'
  editingId.value = record.id
  form.name = record.name
  form.model_name = record.model_name
  form.provider = record.provider
  form.base_url = record.base_url
  form.api_key = record.api_key || ''
  form.api_keys = record.api_keys ? record.api_keys.map((k) => ({ ...k })) : []
  form.key_pool_strategy = record.key_pool_strategy || 'round_robin'
  form.enable_concurrent = record.enable_concurrent ?? false
  form.protocol = record.protocol
  form.is_default = record.is_default
  form.is_system_default = record.is_system_default
  form.max_tokens = record.max_tokens
  form.context_window = record.context_window ?? 128000
  form.temperature = record.temperature
  form.credit_multiplier = record.credit_multiplier ?? 1.0
  form.credits_per_call = record.credits_per_call ?? 0
  form.supports_fc = record.supports_fc ?? true
  form.status = record.status
  form.model_type = record.model_type ?? 'chat'
  form.poll_interval = record.poll_interval ?? 3
  form.max_poll_duration = record.max_poll_duration ?? 300
  initCapForm((record as any).capabilities)
  initExtraParams((record as any).extra_params)
  modalVisible.value = true
}

// 提交
async function handleSubmit() {
  try {
    await formRef.value.validate()
    // extra_params 解析失败 → 报错阻断提交（错误态显示在表单项下方）
    const extraParams = buildExtraParams()
    if (extraParamsError.value) {
      message.warning('附加参数 JSON 有误，请修正后提交')
      return
    }
    submitLoading.value = true
    // 构造请求体：过滤掉空 key 条目
    // P0 修复（2026-09）：api_key 留空语义对齐占位符承诺"不修改请留空"——
    // 编辑模式留空 = 不传该字段（后端 exclude_unset 跳过，保留原值）；
    // 新增模式留空 = 传 null（允许无 key 的本地模型，如 Ollama）。
    // 旧逻辑一律传 null，编辑保存会把已存 key 静默清空。
    // api_keys 池保持回填编辑语义：用户删光条目 = 显式清空池（传 null）
    const validKeys = form.api_keys.filter((k) => k.key && k.key.trim())
    const payload: ModelConfigForm = {
      name: form.name,
      model_name: form.model_name,
      provider: form.provider,
      base_url: form.base_url,
      ...(editingId.value && !form.api_key
        ? {}
        : { api_key: form.api_key ? form.api_key : null }),
      api_keys: validKeys.length > 0 ? validKeys : null,
      key_pool_strategy: form.key_pool_strategy,
      enable_concurrent: form.enable_concurrent,
      protocol: form.protocol,
      is_default: form.is_default,
      is_system_default: form.is_system_default,
      max_tokens: form.max_tokens,
      context_window: form.context_window,
      temperature: form.temperature,
      credit_multiplier: form.credit_multiplier,
      credits_per_call: form.credits_per_call,
      supports_fc: form.supports_fc,
      status: form.status,
      model_type: form.model_type,
      // async_mode 已删（2026-11-03）：死配置，全链路无行为分支；不再提交
      poll_interval: form.poll_interval,
      max_poll_duration: form.max_poll_duration,
      capabilities: buildCapabilities(),
      extra_params: extraParams
    }
    if (editingId.value !== null) {
      await updateModelConfig(editingId.value, payload)
      message.success('更新成功')
    } else {
      await createModelConfig(payload)
      message.success('创建成功')
    }
    modalVisible.value = false
    fetchData()
  } catch (err: any) {
    if (err?.errorFields) return
  } finally {
    submitLoading.value = false
  }
}

// P2-2 行内启停：免开弹窗一键切换（后端 exclude_unset 部分更新，只传 status）
// P0 修复（2026-09）：'inactive' 为无效枚举——后端 model_configs.status 仅认 'active'/'disabled'，
// 写入 'inactive' 会落入未定义状态（列表徽标误显、活跃过滤逻辑失真）
const statusTogglingIds = ref(new Set<number>())
async function handleToggleStatus(record: ModelConfig) {
  statusTogglingIds.value.add(record.id)
  const next = record.status === 'active' ? 'disabled' : 'active'
  try {
    await updateModelConfig(record.id, { status: next })
    record.status = next
    message.success(next === 'active' ? '已启用' : '已禁用')
  } catch {
    // 错误已在拦截器中提示
  } finally {
    statusTogglingIds.value.delete(record.id)
  }
}

// 删除
function handleDelete(record: ModelConfig) {
  Modal.confirm({
    title: '确认删除',
    content: `确定要删除模型配置「${record.name}」吗？`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        await deleteModelConfig(record.id)
        message.success('删除成功')
        fetchData()
      } catch {
        // 错误已在拦截器中提示
      }
    }
  })
}

onMounted(() => {
  fetchData()
})
</script>

<template>
  <div class="model-configs-page">
    <h2 class="page-title">模型配置</h2>

    <!-- 筛选栏 -->
    <div class="search-bar">
      <a-select
        v-model:value="filter.provider"
        placeholder="选择提供商"
        allow-clear
        style="width: 180px"
        :options="providerOptions"
      />
      <a-button type="primary" @click="handleSearch">筛选</a-button>
      <a-button @click="handleReset"><ReloadOutlined />重置</a-button>
      <a-button type="primary" ghost @click="handleAdd">
        <PlusOutlined />新增配置
      </a-button>
    </div>

    <a-table
      :columns="columns"
      :data-source="dataList"
      :loading="loading"
      row-key="id"
      :scroll="{ x: 1100 }"
      :pagination="false"
    >
      <template #bodyCell="{ column, record }">
        <!-- 提供商列 -->
        <template v-if="column.key === 'provider'">
          {{ getProviderLabel(record.provider) }}
        </template>
        <!-- 模型类型列 -->
        <template v-else-if="column.key === 'model_type'">
          <a-tag :color="(record.model_type && modelTypeColor[record.model_type]) || 'default'">
            {{ getModelTypeLabel(record.model_type) }}
          </a-tag>
        </template>
        <!-- 协议列 -->
        <template v-else-if="column.key === 'protocol'">
          <a-tag :color="protocolColor[record.protocol as ModelProtocol]">
            {{ getProtocolLabel(record.protocol) }}
          </a-tag>
        </template>
        <!-- 工作流默认列（P2-2 合并：默认 + 系统默认两列信息压缩为一列；
             is_default 为组内默认语义——同 model_type 唯一，画板节点执行前按类型预填） -->
        <template v-else-if="column.key === 'is_default'">
          <a-tag v-if="record.is_system_default" color="gold">系统默认</a-tag>
          <a-tag v-else-if="record.is_default" color="green">工作流默认</a-tag>
          <span v-else class="mask-text">-</span>
        </template>
        <!-- 消耗速度列 -->
        <template v-else-if="column.key === 'credit_multiplier'">
          <a-tag :color="record.credit_multiplier <= 0.5 ? 'green' : record.credit_multiplier <= 1 ? 'blue' : 'orange'">
            {{ record.credit_multiplier ?? 1.0 }}x
          </a-tag>
        </template>
        <!-- 单次生成价格列（画板节点按次计费） -->
        <template v-else-if="column.key === 'credits_per_call'">
          <a-tag v-if="record.credits_per_call > 0" color="purple">
            {{ record.credits_per_call }}积分/次
          </a-tag>
          <span v-else class="mask-text">免费</span>
        </template>
        <!-- 状态列（P2-2 行内启停，免开弹窗） -->
        <template v-else-if="column.key === 'status'">
          <a-switch
            :checked="record.status === 'active'"
            :loading="statusTogglingIds.has(record.id)"
            checked-children="启用"
            un-checked-children="禁用"
            @click="handleToggleStatus(record)"
          />
        </template>
        <!-- 操作列 -->
        <template v-else-if="column.key === 'action'">
          <span class="table-actions">
            <a-button type="link" size="small" @click="handleEdit(record)">编辑</a-button>
            <a-button
              type="link"
              size="small"
              :disabled="!record.api_keys || record.api_keys.length === 0"
              @click="handleViewPoolStatus(record)"
            >
              Key池
            </a-button>
            <a-button type="link" size="small" danger @click="handleDelete(record)">
              删除
            </a-button>
          </span>
        </template>
      </template>
    </a-table>

    <!-- 新增/编辑弹窗 -->
    <a-modal
      v-model:open="modalVisible"
      :title="modalTitle"
      :confirm-loading="submitLoading"
      width="620px"
      @ok="handleSubmit"
    >
      <a-form
        ref="formRef"
        :model="form"
        :rules="rules"
        layout="horizontal"
        :label-col="{ style: { width: '110px', textAlign: 'left' } }"
        :wrapper-col="{ flex: 1 }"
      >
        <a-form-item label="显示名称" name="name">
          <a-input v-model:value="form.name" placeholder="请输入显示名称" />
        </a-form-item>
        <a-form-item label="模型名" name="model_name">
          <a-input v-model:value="form.model_name" placeholder="如 gpt-4o" />
        </a-form-item>
        <a-form-item label="提供商" name="provider">
          <a-select v-model:value="form.provider" :options="providerOptions" />
        </a-form-item>
        <a-form-item label="API 协议" name="protocol">
          <a-select v-model:value="form.protocol" :options="protocolOptions" />
        </a-form-item>
        <a-form-item label="模型类型" name="model_type">
          <a-select v-model:value="form.model_type" :options="modelTypeOptions" />
        </a-form-item>
        <!-- 轮询参数（image/video 真实生效）：async_mode 开关已删（2026-11-03
             诚实性清理：全链路无行为分支——异步性由协议本身决定，开关误导管理员） -->
        <a-form-item
          v-if="form.model_type === 'image' || form.model_type === 'video'"
          name="poll_interval"
        >
          <template #label>
            <span>轮询间隔</span>
            <a-tooltip title="查询异步任务结果的时间间隔（秒），生图/生视频任务的轮询节奏">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-input-number
            v-model:value="form.poll_interval"
            :min="1"
            :step="1"
            style="width: 100%"
            addon-after="秒"
          />
        </a-form-item>
        <a-form-item
          v-if="form.model_type === 'image' || form.model_type === 'video'"
          name="max_poll_duration"
        >
          <template #label>
            <span>最大轮询时长</span>
            <a-tooltip title="异步任务最大轮询总时长，超过则判定为超时失败（秒）">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-input-number
            v-model:value="form.max_poll_duration"
            :min="1"
            :step="10"
            style="width: 100%"
            addon-after="秒"
          />
        </a-form-item>
        <!-- 能力矩阵（image/video 专用）：声明支持的参数枚举，画板节点按此动态渲染选项 -->
        <template v-if="form.model_type === 'image' || form.model_type === 'video'">
          <a-divider style="margin: 8px 0 16px">
            <span style="font-size: 13px; color: #6b7280">能力矩阵（可选）</span>
          </a-divider>
          <a-form-item name="capEditing">
            <template #label>
              <span>自定义参数能力</span>
              <a-tooltip title="开启后声明该模型支持的画幅/清晰度/时长枚举，画板节点将只显示这些选项；关闭则使用前端默认枚举">
                <QuestionCircleOutlined class="tip-icon" />
              </a-tooltip>
            </template>
            <a-switch v-model:checked="capEditing" />
          </a-form-item>
          <template v-if="capEditing">
            <a-form-item label="画幅比例">
              <a-select
                v-model:value="capForm.aspect_ratios"
                mode="multiple"
                :options="ratioOptions.map((v) => ({ value: v, label: v }))"
                placeholder="该模型支持的画幅，如 16:9、9:16"
              />
            </a-form-item>
            <a-form-item label="清晰度">
              <a-select
                v-model:value="capForm.resolutions"
                mode="multiple"
                :options="(form.model_type === 'image' ? imageResolutionOptions : videoResolutionOptions).map((v) => ({ value: v, label: v }))"
                :placeholder="form.model_type === 'image' ? '如 1K、2K' : '如 720p、1080p、4k'"
              />
            </a-form-item>
            <a-form-item v-if="form.model_type === 'video'" label="时长(秒)">
              <a-select
                v-model:value="capForm.durations"
                mode="multiple"
                :options="durationOptions.map((v) => ({ value: v, label: v }))"
                placeholder="该模型支持的时长枚举，如 5、10、15"
              />
            </a-form-item>
          </template>
        </template>
        <!-- 附加参数透传（text/image/video/audio 生成模型）：JSON 原样浅合并进
             请求体，透传各家网关非标参数（quality/negative_prompt/seed/speed…） -->
        <template v-if="form.model_type !== 'chat'">
          <a-divider style="margin: 8px 0 16px">
            <span style="font-size: 13px; color: #6b7280">附加参数（可选）</span>
          </a-divider>
          <a-form-item>
            <template #label>
              <span>透传参数 JSON</span>
              <a-tooltip title="发送生成请求时原样合并进请求体（同名覆盖默认值），用于透传该模型特有的非标参数；model 字段不可覆盖。示例：&quot;quality&quot;: &quot;high&quot;, &quot;negative_prompt&quot;: &quot;模糊&quot;">
                <QuestionCircleOutlined class="tip-icon" />
              </a-tooltip>
            </template>
            <a-textarea
              v-model:value="extraParamsText"
              :rows="4"
              placeholder='留空不透传。示例：{"quality": "high", "negative_prompt": "模糊, 多手指"}'
              style="font-family: monospace; font-size: 12px"
            />
            <div v-if="extraParamsError" style="color: #ef4444; font-size: 12px; margin-top: 4px">
              {{ extraParamsError }}
            </div>
          </a-form-item>
        </template>
        <a-form-item label="Base URL" name="base_url">
          <a-input v-model:value="form.base_url" placeholder="如 https://api.openai.com/v1" />
        </a-form-item>
        <a-form-item label="API Key" name="api_key">
          <a-input-password
            v-model:value="form.api_key"
            :placeholder="isEdit ? '不修改请留空' : '可填'"
          />
        </a-form-item>

        <!-- 多 Key 池配置 -->
        <a-divider style="margin: 8px 0 16px">
          <span style="font-size: 13px; color: #6b7280">多 Key 并发池（可选）</span>
        </a-divider>
        <a-form-item name="enable_concurrent">
          <template #label>
            <span>启用并发池</span>
            <a-tooltip title="开启后使用下方多 Key 池进行轮询/负载均衡，单个 Key 失败自动熔断切换；关闭则仅使用上方单个 API Key">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-switch v-model:checked="form.enable_concurrent" />
        </a-form-item>
        <a-form-item v-if="form.enable_concurrent" name="key_pool_strategy">
          <template #label>
            <span>选择策略</span>
            <a-tooltip title="轮询=依次均匀分配；最少使用=优先用调用次数最少的 Key；权重=按各 Key 的 weight 值加权分配">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-select v-model:value="form.key_pool_strategy" :options="strategyOptions" />
        </a-form-item>
        <a-form-item v-if="form.enable_concurrent" :wrapper-col="{ span: 24 }">
          <template #label>
            <span>Key 列表</span>
            <a-tooltip title="每行一个 Key。weight=权重（仅加权策略生效）；max_concurrent=该 Key 最大并发（留空=不限）；rpm_limit=每分钟请求上限（留空=不限）">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <div class="key-pool-list">
            <div
              v-for="(entry, index) in form.api_keys"
              :key="index"
              class="key-pool-row"
            >
              <a-input-password
                v-model:value="entry.key"
                placeholder="sk-..."
                style="flex: 1"
              />
              <a-input-number
                v-model:value="entry.weight"
                :min="0.1"
                :step="0.1"
                :precision="2"
                style="width: 90px"
                placeholder="权重"
              />
              <a-input-number
                v-model:value="entry.max_concurrent"
                :min="1"
                :step="1"
                style="width: 100px"
                placeholder="并发"
              />
              <a-input-number
                v-model:value="entry.rpm_limit"
                :min="1"
                :step="10"
                style="width: 100px"
                placeholder="RPM"
              />
              <a-button
                type="link"
                danger
                size="small"
                @click="removeKeyEntry(index)"
              >
                删除
              </a-button>
            </div>
            <a-button type="dashed" block @click="addKeyEntry">
              <PlusOutlined />添加 Key
            </a-button>
          </div>
        </a-form-item>

        <!-- P2-2 高级设置折叠：默认开关/Token/上下文/温度/倍率/FC 等低频字段收纳，
             弹窗首屏只留基础连接信息 + 状态，降低「眼花缭乱」感（批次 D：模式限制已随三模式下线移除） -->
        <a-collapse :bordered="false" style="margin: 4px -8px; background: transparent">
          <a-collapse-panel key="advanced" header="高级设置（默认模型 / 上下文窗口 / 计费）">
        <a-form-item name="is_default">
          <template #label>
            <span>工作流默认</span>
            <a-tooltip title="设为该模型类型的工作流默认（同类型唯一）：画板对应类型节点未选模型时执行前自动套用">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-switch v-model:checked="form.is_default" />
        </a-form-item>
        <a-form-item name="is_system_default">
          <template #label>
            <span>是否系统默认</span>
            <a-tooltip title="开启后未登录用户也可使用此模型">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-switch v-model:checked="form.is_system_default" />
        </a-form-item>
        <a-form-item name="context_window">
          <template #label>
            <span>上下文窗口（Token）</span>
            <a-tooltip title="输入 = 模型上下文容量（抄模型官方规格，如 GPT-4o=128k、Claude=200k）。前台据此显示上下文占用率；输出 = 单次生成上限（下文刹车），后端据此 cap 请求 max_tokens，防止超限报 400 或被截断">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <div class="ctx-group">
            <div class="ctx-row">
              <span class="ctx-label">输入</span>
              <a-input-number
                v-model:value="form.context_window"
                :min="1"
                :step="1000"
                style="flex: 1; min-width: 0"
                placeholder="请输入数值（抄模型官方规格）"
              />
            </div>
            <div class="ctx-chips">
              <a-button
                v-for="v in [128000, 256000, 512000, 1048576]"
                :key="v"
                size="small"
                :type="form.context_window === v ? 'primary' : 'default'"
                @click="form.context_window = v"
              >
                {{ v >= 1048576 ? '1M' : `${Math.round(v / 1024)}k` }}
              </a-button>
            </div>
            <div class="ctx-row">
              <span class="ctx-label">输出</span>
              <a-input-number
                v-model:value="form.max_tokens"
                :min="1"
                :step="1024"
                style="flex: 1; min-width: 0"
                placeholder="请输入数值（单次生成上限）"
              />
            </div>
            <div class="ctx-chips">
              <a-button
                v-for="v in [4096, 16384, 32768, 131072]"
                :key="v"
                size="small"
                :type="form.max_tokens === v ? 'primary' : 'default'"
                @click="form.max_tokens = v"
              >
                {{ v >= 131072 ? '128k' : `${Math.round(v / 1024)}k` }}
              </a-button>
            </div>
          </div>
        </a-form-item>
        <a-form-item label="温度" name="temperature">
          <a-input-number
            v-model:value="form.temperature"
            :min="0"
            :max="2"
            :step="0.1"
            style="width: 100%"
          />
        </a-form-item>
        <a-form-item name="credit_multiplier">
          <template #label>
            <span>积分消耗速度</span>
            <a-tooltip title="积分扣费倍率。1.0=标准速度，0.5=半速消耗（更省钱），2.0=双倍消耗。按 token 计费时乘以此倍率。">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-input-number
            v-model:value="form.credit_multiplier"
            :min="0.1"
            :max="10"
            :step="0.1"
            :precision="2"
            style="width: 100%"
            addon-after="x"
          />
        </a-form-item>
        <a-form-item name="credits_per_call">
          <template #label>
            <span>单次生成价格</span>
            <a-tooltip title="画板生成节点（图片/视频/音频/文本节点）每执行一次扣的积分数，0=不计费。与上方「积分消耗速度」（聊天按 token 计费）互不影响。">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-input-number
            v-model:value="form.credits_per_call"
            :min="0"
            :max="100000"
            :step="1"
            :precision="0"
            style="width: 100%"
            addon-after="积分/次"
          />
        </a-form-item>
        <a-form-item name="supports_fc">
          <template #label>
            <span>支持 FC</span>
            <a-tooltip title="开启后走原生 Function Calling；关闭后走 Text 标签模式（适配不支持 FC 的模型如 Ollama）">
              <QuestionCircleOutlined class="tip-icon" />
            </a-tooltip>
          </template>
          <a-switch v-model:checked="form.supports_fc" />
        </a-form-item>
          </a-collapse-panel>
        </a-collapse>
        <a-form-item label="状态" name="status">
          <a-select
            v-model:value="form.status"
            :options="[
              { value: 'active', label: '正常' },
              { value: 'disabled', label: '禁用' }
            ]"
          />
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- Key 池实时状态抽屉 -->
    <a-drawer
      v-model:open="poolDrawerVisible"
      :title="`Key 池状态 - ${poolDrawerModelName}`"
      width="640px"
      placement="right"
    >
      <a-table
        :columns="poolStatusColumns"
        :data-source="poolStatusList"
        :loading="poolDrawerLoading"
        :pagination="false"
        row-key="key_masked"
        size="small"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'status'">
            <a-tag :color="keyStatusColor[record.status] || 'default'">
              {{ record.status === 'healthy' ? '正常' : record.status === 'cooldown' ? '冷却中' : '异常' }}
            </a-tag>
          </template>
          <template v-else-if="column.key === 'cooldown_remaining'">
            <span>{{ record.cooldown_remaining > 0 ? `${record.cooldown_remaining}s` : '-' }}</span>
          </template>
        </template>
      </a-table>
      <div style="margin-top: 16px; text-align: right">
        <a-button @click="poolDrawerVisible = false">关闭</a-button>
      </div>
    </a-drawer>
  </div>
</template>

<style scoped>
.model-configs-page {
  padding-left: 0;
}

/* 上下文窗口分组（TraeWork 风格：输入/输出两行 + 档位快捷选择） */
.ctx-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ctx-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ctx-label {
  flex-shrink: 0;
  width: 32px;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}

.ctx-chips {
  display: flex;
  gap: 6px;
  padding-left: 40px;
}


.page-title {
  margin-bottom: 24px;
}

.search-bar {
  display: flex;
  gap: 12px;
  margin-bottom: 20px;
  align-items: center;
  flex-wrap: wrap;
}

.mask-text {
  font-family: monospace;
  color: #6b7280;
}

.tip-icon {
  margin-left: 4px;
  color: #9ca3af;
  cursor: help;
}

.table-actions a {
  margin-right: 12px;
}

.key-pool-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.key-pool-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
}

.key-pool-row .ant-input-password {
  min-width: 120px;
}
</style>
