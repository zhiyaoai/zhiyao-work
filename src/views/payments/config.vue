<script setup lang="ts">
// 支付配置页（系统设置 → 支付配置）
import { ref, reactive, computed, onMounted } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getPaymentConfigs,
  createPaymentConfig,
  updatePaymentConfig,
  deletePaymentConfig
} from '@/api/payment'
import type { PaymentConfig, PaymentConfigForm, PaymentMethod } from '@/types'

const loading = ref(false)
const dataList = ref<PaymentConfig[]>([])

// 支付方式选项
const methodOptions = [
  { value: 'alipay', label: '支付宝' },
  { value: 'wechat', label: '微信支付' },
  { value: 'epay', label: '易支付' }
]

// 支付方式标签颜色
const methodColor: Record<string, string> = {
  alipay: 'blue',
  wechat: 'green',
  epay: 'orange'
}

// 表格列定义
const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '支付方式', key: 'method', width: 120 },
  { title: '名称', dataIndex: 'name', width: 160 },
  { title: '配置', key: 'config', ellipsis: true },
  { title: '状态', key: 'status', width: 100 },
  { title: '更新时间', dataIndex: 'updated_at', width: 180 },
  { title: '操作', key: 'action', width: 160 }
]

// 弹窗状态
const modalVisible = ref(false)
const modalTitle = ref('新增支付配置')
const submitLoading = ref(false)
const formRef = ref()

// 表单数据
const form = reactive<PaymentConfigForm>({
  method: 'alipay',
  name: '',
  config: {} as Record<string, any>,
  status: 'active'
})

const editingId = ref<number | null>(null)
const isEdit = computed(() => editingId.value !== null)

// 不同支付方式的配置字段
const configFields = computed(() => {
  switch (form.method) {
    case 'alipay':
      return [
        { key: 'app_id', label: '应用ID' },
        { key: 'private_key', label: '私钥' },
        { key: 'public_key', label: '公钥' }
      ]
    case 'wechat':
      return [
        { key: 'app_id', label: '应用ID' },
        { key: 'mch_id', label: '商户号' },
        { key: 'api_key', label: 'API密钥' }
      ]
    case 'epay':
      return [
        { key: 'pid', label: '商户ID' },
        { key: 'key', label: '商户密钥' },
        { key: 'api_url', label: '接口地址' }
      ]
    default:
      return []
  }
})

// 表单校验规则
const rules = {
  method: [{ required: true, message: '请选择支付方式', trigger: 'change' }],
  name: [{ required: true, message: '请输入名称', trigger: 'blur' }]
}

// 获取列表
async function fetchData() {
  loading.value = true
  try {
    const res = await getPaymentConfigs()
    dataList.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 切换支付方式时重置 config
function handleMethodChange() {
  form.config = {}
}

// 重置表单
function resetForm() {
  form.method = 'alipay'
  form.name = ''
  form.config = {}
  form.status = 'active'
  editingId.value = null
}

// 新增
function handleAdd() {
  resetForm()
  modalTitle.value = '新增支付配置'
  modalVisible.value = true
}

// 编辑
function handleEdit(record: PaymentConfig) {
  resetForm()
  modalTitle.value = '编辑支付配置'
  editingId.value = record.id
  form.method = record.method
  form.name = record.name
  form.config = { ...record.config }
  form.status = record.status
  modalVisible.value = true
}

// 提交
async function handleSubmit() {
  try {
    await formRef.value.validate()
    submitLoading.value = true
    if (editingId.value !== null) {
      await updatePaymentConfig(editingId.value, { ...form })
      message.success('更新成功')
    } else {
      await createPaymentConfig({ ...form })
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

// 删除
function handleDelete(record: PaymentConfig) {
  Modal.confirm({
    title: '确认删除',
    content: `确定要删除支付配置「${record.name}」吗？`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        await deletePaymentConfig(record.id)
        message.success('删除成功')
        fetchData()
      } catch {
        // 错误已在拦截器中提示
      }
    }
  })
}

// 获取支付方式中文名
function getMethodLabel(method: PaymentMethod) {
  return methodOptions.find((m) => m.value === method)?.label || method
}

// 格式化配置展示
function formatConfig(config: Record<string, any>) {
  if (!config || Object.keys(config).length === 0) return '-'
  return Object.entries(config)
    .map(([k, v]) => `${k}: ${typeof v === 'string' && v.length > 20 ? v.slice(0, 20) + '...' : v}`)
    .join('，')
}

onMounted(() => {
  fetchData()
})
</script>

<template>
  <div class="payment-config-page">
    <h2 class="page-title">支付配置</h2>

    <div class="search-bar">
      <a-button type="primary" ghost @click="handleAdd">
        <PlusOutlined />新增配置
      </a-button>
      <a-button @click="fetchData"><ReloadOutlined />刷新</a-button>
    </div>

    <a-table
      :columns="columns"
      :data-source="dataList"
      :loading="loading"
      row-key="id"
      :scroll="{ x: 900 }"
      :pagination="false"
    >
      <template #bodyCell="{ column, record }">
        <!-- 支付方式列 -->
        <template v-if="column.key === 'method'">
          <a-tag :color="methodColor[record.method]">
            {{ getMethodLabel(record.method) }}
          </a-tag>
        </template>
        <!-- 配置列 -->
        <template v-else-if="column.key === 'config'">
          <span class="config-text">{{ formatConfig(record.config) }}</span>
        </template>
        <!-- 状态列 -->
        <template v-else-if="column.key === 'status'">
          <a-tag :color="record.status === 'active' ? 'green' : 'red'">
            {{ record.status === 'active' ? '正常' : '禁用' }}
          </a-tag>
        </template>
        <!-- 操作列 -->
        <template v-else-if="column.key === 'action'">
          <span class="table-actions">
            <a-button type="link" size="small" @click="handleEdit(record)">编辑</a-button>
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
      width="560px"
      @ok="handleSubmit"
    >
      <a-form
        ref="formRef"
        :model="form"
        :rules="rules"
        layout="horizontal"
        :label-col="{ span: 5 }"
        :wrapper-col="{ span: 18 }"
      >
        <a-form-item label="支付方式" name="method">
          <a-select
            v-model:value="form.method"
            :options="methodOptions"
            :disabled="isEdit"
            @change="handleMethodChange"
          />
        </a-form-item>
        <a-form-item label="名称" name="name">
          <a-input v-model:value="form.name" placeholder="请输入名称" />
        </a-form-item>
        <!-- 动态配置字段 -->
        <a-form-item
          v-for="field in configFields"
          :key="field.key"
          :label="field.label"
        >
          <a-input-password
            v-if="field.key !== 'api_url'"
            v-model:value="form.config[field.key]"
            :placeholder="`请输入${field.label}`"
          />
          <a-input
            v-else
            v-model:value="form.config[field.key]"
            :placeholder="`请输入${field.label}`"
          />
        </a-form-item>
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
  </div>
</template>

<style scoped>
.search-bar {
  display: flex;
  gap: 12px;
  margin: 20px 0;
  align-items: center;
}

.config-text {
  font-size: 12px;
  color: #6b7280;
}

.table-actions a {
  margin-right: 12px;
}
</style>
