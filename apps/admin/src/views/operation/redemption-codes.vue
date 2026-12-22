<script setup lang="ts">
// 兑换码管理：批量生成 / 列表 / 启用禁用 / 删除 / 统计
import { ref, reactive, onMounted, h } from 'vue'
import { message, Modal } from 'ant-design-vue'
import {
  ReloadOutlined,
  PlusOutlined,
  DeleteOutlined,
  KeyOutlined,
  CopyOutlined
} from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getRedemptionCodes,
  createRedemptionCodes,
  deleteRedemptionCode,
  toggleRedemptionCodeStatus,
  getRedemptionCodeStats
} from '@/api/operation'
import type {
  RedemptionCode,
  RedemptionCodeStats,
  RedemptionCodeQueryParams
} from '@/types'

const loading = ref(false)
const listLoading = ref(false)
const createVisible = ref(false)
const submitting = ref(false)

const createForm = reactive({
  credits: 100,
  count: 10,
  remark: '',
  max_uses: 1,
  expires_in_days: 30
})

const stats = ref<RedemptionCodeStats>({
  total: 0,
  unused: 0,
  used: 0,
  disabled: 0,
  unused_credits: 0,
  total_redeemed: 0
})

const pagination = reactive({
  current: 1,
  pageSize: 10,
  total: 0,
  showTotal: (total: number) => `共 ${total} 条`
})

const filterStatus = ref<string | undefined>(undefined)
const filterBatchId = ref<string>('')
const dataList = ref<RedemptionCode[]>([])

const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '兑换码', key: 'code', width: 200 },
  { title: '积分', dataIndex: 'credits', width: 90 },
  { title: '可兑换次数', key: 'usage', width: 110 },
  { title: '批次', dataIndex: 'batch_id', ellipsis: true, width: 180 },
  { title: '备注', dataIndex: 'remark', ellipsis: true, width: 140 },
  { title: '状态', key: 'status', width: 100 },
  { title: '过期时间', dataIndex: 'expires_at', width: 170 },
  { title: '创建时间', dataIndex: 'created_at', width: 170 },
  { title: '操作', key: 'action', width: 160, fixed: 'right' }
]

async function fetchStats() {
  try {
    const res = await getRedemptionCodeStats()
    stats.value = res.data
  } catch {
    // ignore
  }
}

async function fetchList() {
  listLoading.value = true
  try {
    const params: RedemptionCodeQueryParams = {
      page: pagination.current,
      page_size: pagination.pageSize
    }
    if (filterStatus.value) params.status = filterStatus.value
    if (filterBatchId.value) params.batch_id = filterBatchId.value.trim()
    const res = await getRedemptionCodes(params)
    dataList.value = res.data.items
    pagination.total = res.data.total
  } finally {
    listLoading.value = false
  }
}

function handleTableChange(p: { current: number; pageSize: number }) {
  pagination.current = p.current
  pagination.pageSize = p.pageSize
  fetchList()
}

function handleFilterChange() {
  pagination.current = 1
  fetchList()
}

function openCreate() {
  createForm.credits = 100
  createForm.count = 10
  createForm.remark = ''
  createForm.max_uses = 1
  createForm.expires_in_days = 30
  createVisible.value = true
}

async function handleCreate() {
  if (!createForm.credits || createForm.credits <= 0) {
    message.warning('请填写有效的积分数量')
    return
  }
  if (!createForm.count || createForm.count < 1) {
    message.warning('请填写生成数量')
    return
  }
  if (createForm.count > 1000) {
    message.warning('单次最多生成 1000 个兑换码')
    return
  }
  if (!createForm.max_uses || createForm.max_uses < 1) {
    message.warning('请填写有效的可兑换次数')
    return
  }
  if (createForm.expires_in_days !== undefined && createForm.expires_in_days < 0) {
    message.warning('有效期天数不能为负数')
    return
  }
  submitting.value = true
  try {
    const res = await createRedemptionCodes({
      credits: createForm.credits,
      count: createForm.count,
      remark: createForm.remark || undefined,
      max_uses: createForm.max_uses,
      expires_in_days: createForm.expires_in_days
    })
    message.success(`成功生成 ${res.data.count} 个兑换码`)
    createVisible.value = false
    fetchStats()
    fetchList()
  } finally {
    submitting.value = false
  }
}

function handleDelete(record: RedemptionCode) {
  Modal.confirm({
    title: '确认删除',
    content: `确认删除兑换码 "${record.code}" 吗？此操作不可恢复。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await deleteRedemptionCode(record.id)
      message.success('删除成功')
      fetchStats()
      fetchList()
    }
  })
}

async function handleToggle(record: RedemptionCode, action: 'enable' | 'disable') {
  await toggleRedemptionCodeStatus(record.id, action)
  message.success(action === 'disable' ? '已禁用' : '已启用')
  fetchStats()
  fetchList()
}

async function copyCode(code: string) {
  try {
    await navigator.clipboard.writeText(code)
    message.success('已复制到剪贴板')
  } catch {
    message.error('复制失败')
  }
}

function formatDate(date: string | null) {
  if (!date) return '-'
  return date.replace('T', ' ').slice(0, 19)
}

onMounted(() => {
  fetchStats()
  fetchList()
})
</script>

<template>
  <div class="redemption-codes-page">
    <div class="page-header">
      <h2 class="page-title">兑换码管理</h2>
      <a-space>
        <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="() => { fetchStats(); fetchList() }">刷新</a-button>
        <a-button type="primary" :icon="h(PlusOutlined)" @click="openCreate">批量生成</a-button>
      </a-space>
    </div>

    <!-- 统计卡片 -->
    <a-row :gutter="16" class="stats-row">
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="兑换码总数" :value="stats.total" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="未使用" :value="stats.unused" :value-style="{ color: '#10b981' }" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="已用尽" :value="stats.used" :value-style="{ color: '#6b7280' }" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="累计兑换次数" :value="stats.total_redeemed" :value-style="{ color: '#f59e0b' }" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="待兑换积分总额" :value="stats.unused_credits" :value-style="{ color: '#4f46e5' }" />
        </a-card>
      </a-col>
    </a-row>

    <!-- 列表 -->
    <a-card class="list-card" :bordered="false">
      <template #title>
        <span><KeyOutlined /> 兑换码列表</span>
      </template>
      <template #extra>
        <a-space>
          <a-select
            v-model:value="filterStatus"
            placeholder="按状态筛选"
            allow-clear
            style="width: 140px"
            @change="handleFilterChange"
          >
            <a-select-option value="unused">未使用</a-select-option>
            <a-select-option value="used">已用尽</a-select-option>
            <a-select-option value="disabled">已禁用</a-select-option>
          </a-select>
          <a-input
            v-model:value="filterBatchId"
            placeholder="按批次筛选"
            allow-clear
            style="width: 200px"
            @press-enter="handleFilterChange"
          />
          <a-button :icon="h(ReloadOutlined)" :loading="listLoading" @click="fetchList">刷新</a-button>
        </a-space>
      </template>

      <a-table
        :columns="columns"
        :data-source="dataList"
        :loading="listLoading"
        :pagination="pagination"
        :scroll="{ x: 1400 }"
        row-key="id"
        size="middle"
        @change="handleTableChange"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'code'">
            <span class="code-text">{{ record.code }}</span>
            <a-button
              type="link"
              size="small"
              :icon="h(CopyOutlined)"
              @click="copyCode(record.code)"
            />
          </template>
          <template v-else-if="column.key === 'usage'">
            <span :class="{ 'usage-full': record.used_count >= record.max_uses }">
              {{ record.used_count }} / {{ record.max_uses }}
            </span>
          </template>
          <template v-else-if="column.key === 'status'">
            <a-tag v-if="record.status === 'unused'" color="green">未使用</a-tag>
            <a-tag v-else-if="record.status === 'used'" color="default">已用尽</a-tag>
            <a-tag v-else color="red">已禁用</a-tag>
          </template>
          <template v-else-if="column.key === 'expires_at'">
            <span v-if="record.expires_at">{{ formatDate(record.expires_at) }}</span>
            <a-tag v-else color="blue">永不过期</a-tag>
          </template>
          <template v-else-if="column.key === 'created_at'">
            {{ formatDate(record.created_at) }}
          </template>
          <template v-else-if="column.key === 'action'">
            <a-space>
              <a-button
                v-if="record.status === 'unused'"
                type="link"
                size="small"
                danger
                @click="handleToggle(record, 'disable')"
              >
                禁用
              </a-button>
              <a-button
                v-else-if="record.status === 'disabled'"
                type="link"
                size="small"
                @click="handleToggle(record, 'enable')"
              >
                启用
              </a-button>
              <a-button
                v-if="record.status !== 'used'"
                type="link"
                size="small"
                danger
                :icon="h(DeleteOutlined)"
                @click="handleDelete(record)"
              />
            </a-space>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 生成弹窗 -->
    <a-modal
      v-model:open="createVisible"
      title="批量生成兑换码"
      :confirm-loading="submitting"
      ok-text="生成"
      cancel-text="取消"
      @ok="handleCreate"
    >
      <a-form layout="vertical">
        <a-form-item label="每个兑换码的积分数量" required>
          <a-input-number
            v-model:value="createForm.credits"
            :min="1"
            :max="100000"
            :step="10"
            style="width: 100%"
            placeholder="如 100"
          />
        </a-form-item>
        <a-form-item label="生成数量" required>
          <a-input-number
            v-model:value="createForm.count"
            :min="1"
            :max="1000"
            :step="10"
            style="width: 100%"
            placeholder="单次最多 1000 个"
          />
        </a-form-item>
        <a-form-item label="可兑换次数" required>
          <a-input-number
            v-model:value="createForm.max_uses"
            :min="1"
            :max="100000"
            :step="1"
            style="width: 100%"
            placeholder="1=一次性，>1=多用户可兑换"
          />
          <div class="form-hint">设为 1 时为一次性兑换码；大于 1 时同一兑换码可被多个不同用户各兑换一次</div>
        </a-form-item>
        <a-form-item label="有效时长（天）">
          <a-input-number
            v-model:value="createForm.expires_in_days"
            :min="0"
            :max="3650"
            :step="1"
            style="width: 100%"
            placeholder="0=永不过期，默认 30 天"
          />
          <div class="form-hint">0 表示永不过期；填 30 表示生成后 30 天内有效</div>
        </a-form-item>
        <a-form-item label="备注（可选）">
          <a-textarea
            v-model:value="createForm.remark"
            :rows="2"
            :maxlength="255"
            placeholder="如：双11活动、新人福利等"
          />
        </a-form-item>
      </a-form>
    </a-modal>
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.page-title {
  font-size: 24px;
  font-weight: 600;
  margin: 0;
}

.stat-card,
.list-card {
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.stats-row {
  margin-bottom: 16px;
}

.code-text {
  font-family: 'Courier New', monospace;
  font-weight: 600;
  color: #4f46e5;
  letter-spacing: 0.5px;
}

.usage-full {
  color: #6b7280;
  font-weight: 600;
}

.form-hint {
  margin-top: 4px;
  font-size: 12px;
  color: #9ca3af;
  line-height: 1.4;
}
</style>
