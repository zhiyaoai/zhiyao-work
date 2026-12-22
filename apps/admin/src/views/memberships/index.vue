<script setup lang="ts">
// 会员套餐管理页（会员与积分合并导航下）
import { ref, reactive, computed, onMounted } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getMemberships,
  createMembership,
  updateMembership,
  deleteMembership
} from '@/api/membership'
import type { Membership, MembershipForm } from '@/types'

const loading = ref(false)
const dataList = ref<Membership[]>([])

// 表格列定义
const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '名称', dataIndex: 'name', width: 120 },
  { title: '描述', dataIndex: 'description', ellipsis: true },
  { title: '价格', key: 'price', width: 90 },
  { title: '每月积分', key: 'monthly_credits', width: 110 },
  { title: '有效天数', dataIndex: 'duration_days', width: 90 },
  { title: '功能特性', key: 'features', width: 220 },
  { title: '排序', dataIndex: 'sort_order', width: 70 },
  { title: '状态', key: 'status', width: 80 },
  { title: '操作', key: 'action', width: 140, fixed: 'right' }
]

// 弹窗状态
const modalVisible = ref(false)
const modalTitle = ref('新增会员')
const submitLoading = ref(false)
const formRef = ref()

// 表单数据
const form = reactive<MembershipForm>({
  name: '',
  description: '',
  price: 0,
  duration_days: 30,
  monthly_credits: 0,
  features: [],
  sort_order: 0,
  status: 'active'
})

const editingId = ref<number | null>(null)
const isEdit = computed(() => editingId.value !== null)

// 表单校验规则
const rules = {
  name: [{ required: true, message: '请输入会员名称', trigger: 'blur' }],
  price: [{ required: true, message: '请输入价格', trigger: 'blur' }],
  duration_days: [{ required: true, message: '请输入有效天数', trigger: 'blur' }],
  monthly_credits: [{ required: true, message: '请输入每月积分额度', trigger: 'blur' }]
}

// 获取列表
async function fetchData() {
  loading.value = true
  try {
    const res = await getMemberships()
    dataList.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 重置表单
function resetForm() {
  form.name = ''
  form.description = ''
  form.price = 0
  form.duration_days = 30
  form.monthly_credits = 0
  form.features = []
  form.sort_order = 0
  form.status = 'active'
  editingId.value = null
}

// 新增
function handleAdd() {
  resetForm()
  modalTitle.value = '新增会员'
  modalVisible.value = true
}

// 编辑
function handleEdit(record: Membership) {
  resetForm()
  modalTitle.value = '编辑会员'
  editingId.value = record.id
  form.name = record.name
  form.description = record.description || ''
  form.price = record.price
  form.duration_days = record.duration_days
  form.monthly_credits = record.monthly_credits || 0
  form.features = record.features
    ? (Array.isArray(record.features) ? [...record.features] : Object.entries(record.features).map(([k, v]) => `${k}: ${v}`))
    : []
  form.sort_order = record.sort_order
  form.status = record.status
  modalVisible.value = true
}

// 提交
async function handleSubmit() {
  try {
    await formRef.value.validate()
    submitLoading.value = true
    // 将 features 数组 ["key: value"] 转回 dict {key: value}，后端要求 Dict[str, Any]
    const featuresDict: Record<string, string> = {}
    const featuresArr = Array.isArray(form.features) ? form.features : []
    for (const item of featuresArr) {
      const idx = item.indexOf(':')
      if (idx > -1) {
        const k = item.slice(0, idx).trim()
        const v = item.slice(idx + 1).trim()
        if (k) featuresDict[k] = v
      }
    }
    const payload = { ...form, features: featuresDict }
    if (editingId.value !== null) {
      await updateMembership(editingId.value, payload)
      message.success('更新成功')
    } else {
      await createMembership(payload)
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
function handleDelete(record: Membership) {
  Modal.confirm({
    title: '确认删除',
    content: `确定要删除会员「${record.name}」吗？此操作不可恢复。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        await deleteMembership(record.id)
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
  <div class="memberships-page">
    <h2 class="page-title">会员管理</h2>

    <div class="search-bar">
      <a-button type="primary" ghost @click="handleAdd">
        <PlusOutlined />新增会员
      </a-button>
      <a-button @click="fetchData"><ReloadOutlined />刷新</a-button>
    </div>

    <a-table
      :columns="columns"
      :data-source="dataList"
      :loading="loading"
      row-key="id"
      :scroll="{ x: 1000 }"
      :pagination="false"
    >
      <template #bodyCell="{ column, record }">
        <!-- 价格列 -->
        <template v-if="column.key === 'price'">
          <span class="price-text">¥{{ record.price }}</span>
        </template>
        <!-- 每月积分列 -->
        <template v-else-if="column.key === 'monthly_credits'">
          <span class="credits-text">{{ record.monthly_credits?.toLocaleString() || 0 }}</span>
        </template>
        <!-- 功能特性列 -->
        <template v-else-if="column.key === 'features'">
          <template v-if="record.features && record.features.length">
            <a-tag v-for="(f, i) in record.features" :key="i" color="blue">
              {{ f }}
            </a-tag>
          </template>
          <span v-else class="empty-text">-</span>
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
        <a-form-item label="名称" name="name">
          <a-input v-model:value="form.name" placeholder="请输入会员名称" />
        </a-form-item>
        <a-form-item label="描述" name="description">
          <a-textarea
            v-model:value="form.description"
            placeholder="请输入描述"
            :rows="2"
          />
        </a-form-item>
        <a-form-item label="价格" name="price">
          <a-input-number
            v-model:value="form.price"
            :min="0"
            :precision="2"
            style="width: 100%"
            addon-before="¥"
          />
        </a-form-item>
        <a-form-item label="每月积分" name="monthly_credits" extra="每月自动发放给订阅用户的积分额度">
          <a-input-number
            v-model:value="form.monthly_credits"
            :min="0"
            style="width: 100%"
            addon-after="积分/月"
          />
        </a-form-item>
        <a-form-item label="有效天数" name="duration_days">
          <a-input-number
            v-model:value="form.duration_days"
            :min="1"
            style="width: 100%"
            addon-after="天"
          />
        </a-form-item>
        <a-form-item label="功能特性" name="features">
          <a-select
            v-model:value="form.features"
            mode="tags"
            placeholder="输入功能特性后回车"
            :token-separators="[',']"
          />
        </a-form-item>
        <a-form-item label="排序" name="sort_order">
          <a-input-number v-model:value="form.sort_order" :min="0" style="width: 100%" />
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

.price-text {
  font-weight: 600;
  color: #ef4444;
}

.credits-text {
  font-weight: 600;
  color: #3b82f6;
}

.empty-text {
  color: #d1d5db;
}

.table-actions a {
  margin-right: 12px;
}
</style>
