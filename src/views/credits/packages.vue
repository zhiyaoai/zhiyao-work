<script setup lang="ts">
// 积分包管理页
import { ref, reactive, computed, onMounted } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getCreditPackages,
  createCreditPackage,
  updateCreditPackage,
  deleteCreditPackage
} from '@/api/credit'
import type { CreditPackage, CreditPackageForm } from '@/types'

const loading = ref(false)
const dataList = ref<CreditPackage[]>([])

// 表格列定义
const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '名称', dataIndex: 'name', width: 140 },
  { title: '描述', dataIndex: 'description', ellipsis: true },
  { title: '基础积分', dataIndex: 'credits', width: 100 },
  { title: '赠送积分', dataIndex: 'bonus', width: 100 },
  { title: '价格(元)', key: 'price', width: 100 },
  { title: '总积分', key: 'total', width: 100 },
  { title: '排序', dataIndex: 'sort_order', width: 80 },
  { title: '状态', key: 'status', width: 90 },
  { title: '操作', key: 'action', width: 160, fixed: 'right' }
]

// 弹窗状态
const modalVisible = ref(false)
const modalTitle = ref('新增积分包')
const submitLoading = ref(false)
const formRef = ref()

// 表单数据
const form = reactive<CreditPackageForm>({
  name: '',
  credits: 100,
  bonus: 0,
  price: 10,
  description: '',
  sort_order: 0,
  status: 'active'
})

const editingId = ref<number | null>(null)
const isEdit = computed(() => editingId.value !== null)

// 表单校验规则
const rules = {
  name: [{ required: true, message: '请输入积分包名称', trigger: 'blur' }],
  credits: [{ required: true, message: '请输入基础积分数', trigger: 'blur' }],
  price: [{ required: true, message: '请输入价格', trigger: 'blur' }]
}

// 获取列表
async function fetchData() {
  loading.value = true
  try {
    const res = await getCreditPackages()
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
  form.credits = 100
  form.bonus = 0
  form.price = 10
  form.description = ''
  form.sort_order = 0
  form.status = 'active'
  editingId.value = null
}

// 新增
function handleAdd() {
  resetForm()
  modalTitle.value = '新增积分包'
  modalVisible.value = true
}

// 编辑
function handleEdit(record: CreditPackage) {
  resetForm()
  modalTitle.value = '编辑积分包'
  editingId.value = record.id
  form.name = record.name
  form.credits = record.credits
  form.bonus = record.bonus
  form.price = record.price
  form.description = record.description || ''
  form.sort_order = record.sort_order
  form.status = record.status
  modalVisible.value = true
}

// 提交
async function handleSubmit() {
  try {
    await formRef.value.validate()
    submitLoading.value = true
    if (editingId.value !== null) {
      await updateCreditPackage(editingId.value, { ...form })
      message.success('更新成功')
    } else {
      await createCreditPackage({ ...form })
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

// 删除（下架）
function handleDelete(record: CreditPackage) {
  Modal.confirm({
    title: '确认下架',
    content: `确定要下架积分包「${record.name}」吗？下架后用户将无法购买。`,
    okText: '下架',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        await deleteCreditPackage(record.id)
        message.success('已下架')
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
  <div class="credit-packages-page">
    <h2 class="page-title">积分包管理</h2>

    <div class="search-bar">
      <a-button type="primary" ghost @click="handleAdd">
        <PlusOutlined />新增积分包
      </a-button>
      <a-button @click="fetchData"><ReloadOutlined />刷新</a-button>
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
        <!-- 价格列 -->
        <template v-if="column.key === 'price'">
          ¥{{ record.price.toFixed(2) }}
        </template>
        <!-- 总积分列 -->
        <template v-else-if="column.key === 'total'">
          <a-tag color="blue">{{ record.credits + record.bonus }}</a-tag>
        </template>
        <!-- 状态列 -->
        <template v-else-if="column.key === 'status'">
          <a-tag :color="record.status === 'active' ? 'green' : 'red'">
            {{ record.status === 'active' ? '正常' : '已下架' }}
          </a-tag>
        </template>
        <!-- 操作列 -->
        <template v-else-if="column.key === 'action'">
          <span class="table-actions">
            <a-button type="link" size="small" @click="handleEdit(record)">编辑</a-button>
            <a-button
              type="link"
              size="small"
              danger
              @click="handleDelete(record)"
              :disabled="record.status === 'disabled'"
            >
              下架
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
      width="520px"
      @ok="handleSubmit"
    >
      <a-form
        ref="formRef"
        :model="form"
        :rules="rules"
        layout="horizontal"
        :label-col="{ span: 6 }"
        :wrapper-col="{ span: 16 }"
      >
        <a-form-item label="名称" name="name">
          <a-input v-model:value="form.name" placeholder="如：入门包、标准包、专业包" />
        </a-form-item>
        <a-form-item label="基础积分" name="credits">
          <a-input-number v-model:value="form.credits" :min="1" :step="100" style="width: 100%" />
        </a-form-item>
        <a-form-item label="赠送积分" name="bonus">
          <a-input-number v-model:value="form.bonus" :min="0" :step="50" style="width: 100%" />
        </a-form-item>
        <a-form-item label="价格(元)" name="price">
          <a-input-number v-model:value="form.price" :min="0" :step="1" :precision="2" style="width: 100%" />
        </a-form-item>
        <a-form-item label="描述">
          <a-textarea v-model:value="form.description" :rows="2" placeholder="可选描述" />
        </a-form-item>
        <a-form-item label="排序">
          <a-input-number v-model:value="form.sort_order" :min="0" style="width: 100%" />
        </a-form-item>
        <a-form-item label="状态">
          <a-select
            v-model:value="form.status"
            :options="[
              { value: 'active', label: '正常' },
              { value: 'disabled', label: '下架' }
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

.table-actions a {
  margin-right: 12px;
}
</style>
