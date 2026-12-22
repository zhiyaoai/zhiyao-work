<script setup lang="ts">
// 积分消耗统计页
import { ref, onMounted } from 'vue'
import { ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import { getCreditStats, getCreditLogs } from '@/api/credit'
import type { CreditStats, CreditLog, CreditSource } from '@/types'

const loading = ref(false)
const stats = ref<CreditStats | null>(null)

// 积分记录分页
const logLoading = ref(false)
const logList = ref<CreditLog[]>([])
const logTotal = ref(0)
const logPage = ref(1)
const logPageSize = ref(15)
const logSourceFilter = ref<string | undefined>(undefined)

// 来源标签映射
const sourceMap: Partial<Record<CreditSource, { label: string; color: string }>> = {
  chat: { label: '对话消耗', color: 'orange' },
  recharge: { label: '充值', color: 'green' },
  admin_adjust: { label: '管理员调整', color: 'blue' },
  package: { label: '积分包', color: 'purple' },
  system: { label: '系统', color: 'default' },
  canvas: { label: '画板生成', color: 'cyan' }
}

// 最近记录表格列
const logColumns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '用户', dataIndex: 'username', width: 120 },
  { title: '变动', key: 'delta', width: 100 },
  { title: '余额', dataIndex: 'balance_after', width: 100 },
  { title: '来源', key: 'source', width: 120 },
  { title: '模型', dataIndex: 'model_name', width: 140, ellipsis: true },
  { title: 'Token(in/out)', key: 'tokens', width: 140 },
  { title: '备注', dataIndex: 'remark', ellipsis: true },
  { title: '时间', dataIndex: 'created_at', width: 180 }
]

// 获取统计数据
async function fetchStats() {
  loading.value = true
  try {
    const res = await getCreditStats()
    stats.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 获取积分记录
async function fetchLogs() {
  logLoading.value = true
  try {
    const res = await getCreditLogs({
      page: logPage.value,
      page_size: logPageSize.value,
      source: logSourceFilter.value
    })
    logList.value = res.data.list
    logTotal.value = res.data.total
  } catch {
    // 错误已在拦截器中提示
  } finally {
    logLoading.value = false
  }
}

// 来源筛选变化
function handleSourceChange() {
  logPage.value = 1
  fetchLogs()
}

// 分页变化
function handlePageChange(page: number, pageSize: number) {
  logPage.value = page
  logPageSize.value = pageSize
  fetchLogs()
}

// 刷新全部
function refreshAll() {
  fetchStats()
  fetchLogs()
}

onMounted(() => {
  refreshAll()
})
</script>

<template>
  <div class="credit-stats-page">
    <div class="page-header">
      <h2 class="page-title">积分消耗统计</h2>
      <a-button @click="refreshAll"><ReloadOutlined />刷新</a-button>
    </div>

    <!-- 统计卡片 -->
    <a-spin :spinning="loading">
      <a-row :gutter="16" class="stats-cards">
        <a-col :span="6">
          <a-card class="stat-card">
            <a-statistic title="累计消耗" :value="stats?.total_consumed || 0" suffix="积分">
              <template #prefix>
                <span class="stat-icon consumed">↓</span>
              </template>
            </a-statistic>
          </a-card>
        </a-col>
        <a-col :span="6">
          <a-card class="stat-card">
            <a-statistic title="累计充值" :value="stats?.total_recharged || 0" suffix="积分">
              <template #prefix>
                <span class="stat-icon recharged">↑</span>
              </template>
            </a-statistic>
          </a-card>
        </a-col>
        <a-col :span="6">
          <a-card class="stat-card">
            <a-statistic title="今日消耗" :value="stats?.today_consumed || 0" suffix="积分" />
          </a-card>
        </a-col>
        <a-col :span="6">
          <a-card class="stat-card">
            <a-statistic title="今日活跃用户" :value="stats?.active_users || 0" suffix="人" />
          </a-card>
        </a-col>
      </a-row>
    </a-spin>

    <!-- 模型消耗 Top 5 -->
    <a-card title="模型消耗 Top 5" class="section-card" :loading="loading">
      <div v-if="stats?.top_models?.length" class="top-models">
        <div v-for="(item, idx) in stats.top_models" :key="idx" class="model-bar-row">
          <span class="model-rank">{{ idx + 1 }}</span>
          <span class="model-name">{{ item.model_name }}</span>
          <div class="model-bar-wrap">
            <div
              class="model-bar"
              :style="{
                width: `${(item.consumed / stats.top_models[0].consumed) * 100}%`
              }"
            />
          </div>
          <span class="model-value">{{ item.consumed }}</span>
        </div>
      </div>
      <a-empty v-else description="暂无数据" />
    </a-card>

    <!-- 积分变动记录 -->
    <a-card title="积分变动记录" class="section-card">
      <div class="log-filter">
        <span>来源筛选：</span>
        <a-select
          v-model:value="logSourceFilter"
          allowClear
          placeholder="全部来源"
          style="width: 160px"
          @change="handleSourceChange"
        >
          <a-select-option value="chat">对话消耗</a-select-option>
          <a-select-option value="recharge">充值</a-select-option>
          <a-select-option value="admin_adjust">管理员调整</a-select-option>
          <a-select-option value="package">积分包</a-select-option>
          <a-select-option value="system">系统</a-select-option>
        </a-select>
      </div>

      <a-table
        :columns="logColumns"
        :data-source="logList"
        :loading="logLoading"
        row-key="id"
        :scroll="{ x: 1000 }"
        :pagination="{
          current: logPage,
          pageSize: logPageSize,
          total: logTotal,
          showSizeChanger: true,
          showTotal: (t: number) => `共 ${t} 条`,
          onChange: handlePageChange,
          onShowSizeChange: handlePageChange
        }"
        size="small"
      >
        <template #bodyCell="{ column, record }">
          <!-- 变动列 -->
          <template v-if="column.key === 'delta'">
            <span :class="record.delta >= 0 ? 'delta-positive' : 'delta-negative'">
              {{ record.delta >= 0 ? '+' : '' }}{{ record.delta }}
            </span>
          </template>
          <!-- 来源列 -->
          <template v-else-if="column.key === 'source'">
            <a-tag :color="sourceMap[record.source as CreditSource]?.color || 'default'">
              {{ sourceMap[record.source as CreditSource]?.label || record.source }}
            </a-tag>
          </template>
          <!-- Token 列 -->
          <template v-else-if="column.key === 'tokens'">
            <span class="token-info">{{ record.input_tokens }} / {{ record.output_tokens }}</span>
          </template>
        </template>
      </a-table>
    </a-card>
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 20px;
}

.stats-cards {
  margin-bottom: 20px;
}

.stat-card {
  border-radius: 8px;
}

.stat-icon {
  font-size: 16px;
  margin-right: 4px;
}

.stat-icon.consumed {
  color: #f85149;
}

.stat-icon.recharged {
  color: #3fb950;
}

.section-card {
  margin-bottom: 20px;
  border-radius: 8px;
}

.top-models {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.model-bar-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.model-rank {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #f0f0f0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
  color: #666;
  flex-shrink: 0;
}

.model-name {
  width: 200px;
  font-size: 13px;
  color: #333;
  flex-shrink: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-bar-wrap {
  flex: 1;
  height: 20px;
  background: #f5f5f5;
  border-radius: 4px;
  overflow: hidden;
}

.model-bar {
  height: 100%;
  background: linear-gradient(90deg, #4f46e5, #764ba2);
  border-radius: 4px;
  transition: width 0.4s ease;
}

.model-value {
  width: 60px;
  text-align: right;
  font-size: 13px;
  font-weight: 600;
  color: #333;
  flex-shrink: 0;
}

.log-filter {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  font-size: 13px;
  color: #666;
}

.delta-positive {
  color: #3fb950;
  font-weight: 600;
}

.delta-negative {
  color: #f85149;
  font-weight: 600;
}

.token-info {
  font-size: 12px;
  color: #888;
  font-family: monospace;
}
</style>
