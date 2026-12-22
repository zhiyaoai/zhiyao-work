<script setup lang="ts">
// Key 池健康仪表盘：实时状态 + 调用量曲线 + 告警配置 + 告警历史
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import {
  ReloadOutlined,
  KeyOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ClockCircleOutlined,
  ThunderboltOutlined,
  CloudOutlined,
  PlusOutlined,
  EditOutlined,
  DeleteOutlined,
  BellOutlined,
  AlertOutlined,
  LineChartOutlined,
  HistoryOutlined,
} from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import { message, Modal } from 'ant-design-vue'
import {
  getKeyPoolHealth,
  getKeyCallStats,
  getAlertRules,
  createAlertRule,
  updateAlertRule,
  deleteAlertRule,
  getAlertRecords,
  checkAlerts,
} from '@/api/model'
import type {
  KeyPoolHealth,
  KeyPoolHealthModel,
  CallStats,
  AlertRule,
  AlertRuleForm,
  AlertRecord,
} from '@/types'

// ============================================================
// 通用状态
// ============================================================
const activeTab = ref('status')
const loading = ref(false)
const healthData = ref<KeyPoolHealth | null>(null)
const autoRefresh = ref(false)
const refreshInterval = ref(10)
let timer: ReturnType<typeof setInterval> | null = null

// Key 状态颜色
const keyStatusColor: Record<string, string> = {
  healthy: 'green',
  unhealthy: 'red',
  cooldown: 'orange',
}

// ============================================================
// 实时状态 - 表格列
// ============================================================
const columns: TableColumnsType = [
  { title: '模型名称', dataIndex: 'name', width: 160 },
  { title: '模型', dataIndex: 'model_name', width: 160 },
  { title: '提供商', key: 'provider', width: 120 },
  { title: '协议', key: 'protocol', width: 100 },
  { title: '类型', key: 'model_type', width: 100 },
  { title: 'Key 总数', key: 'key_count', width: 90, align: 'center' },
  { title: '健康', key: 'healthy', width: 80, align: 'center' },
  { title: '异常', key: 'unhealthy', width: 80, align: 'center' },
  { title: '冷却中', key: 'cooldown', width: 90, align: 'center' },
  { title: '当前并发', key: 'in_flight', width: 90, align: 'center' },
  { title: '状态', key: 'status', width: 100 },
]

const keyColumns: TableColumnsType = [
  { title: 'Key（脱敏）', dataIndex: 'key_masked', width: 160 },
  { title: '权重', dataIndex: 'weight', width: 70 },
  { title: '最大并发', dataIndex: 'max_concurrent', width: 90, customRender: ({ text }) => text ?? '不限' },
  { title: 'RPM 限制', dataIndex: 'rpm_limit', width: 90, customRender: ({ text }) => text ?? '不限' },
  { title: '状态', key: 'status', width: 90 },
  { title: '失败次数', dataIndex: 'fail_count', width: 80 },
  { title: '冷却剩余', key: 'cooldown_remaining', width: 90 },
  { title: '当前并发', dataIndex: 'in_flight', width: 80 },
  { title: 'RPM 已用', dataIndex: 'rpm_used', width: 80 },
]

function getModelStats(model: KeyPoolHealthModel) {
  const keys = model.keys || []
  let healthy = 0
  let unhealthy = 0
  let cooldown = 0
  let inFlight = 0
  for (const k of keys) {
    inFlight += k.in_flight || 0
    const s = k.status || 'healthy'
    if (s === 'healthy') {
      healthy++
    } else if (s === 'cooldown') {
      cooldown++
    } else {
      unhealthy++
    }
  }
  return { total: keys.length, healthy, unhealthy, cooldown, inFlight }
}

function getModelStatus(model: KeyPoolHealthModel): { text: string; color: string } {
  const stats = getModelStats(model)
  if (stats.unhealthy > 0) return { text: '有异常', color: 'red' }
  if (stats.cooldown > 0) return { text: '有冷却', color: 'orange' }
  if (stats.total === 0) return { text: '无 Key', color: 'default' }
  return { text: '全部健康', color: 'green' }
}

const healthRate = computed(() => {
  const s = healthData.value?.summary
  if (!s || s.total_keys === 0) return '-'
  return `${((s.healthy / s.total_keys) * 100).toFixed(1)}%`
})

// ============================================================
// 调用量统计
// ============================================================
const statsLoading = ref(false)
const callStats = ref<CallStats | null>(null)
const statsHours = ref(24)
const statsModelId = ref<number | undefined>(undefined)

// 模型选项（用于统计筛选）
const modelOptions = computed(() => {
  return (healthData.value?.models || []).map((m) => ({
    label: m.name,
    value: m.model_id,
  }))
})

// SVG 图表计算属性
const chartWidth = 800
const chartHeight = 240
const chartPadding = { top: 20, right: 20, bottom: 30, left: 50 }

const chartInnerWidth = computed(() => chartWidth - chartPadding.left - chartPadding.right)
const chartInnerHeight = computed(() => chartHeight - chartPadding.top - chartPadding.bottom)

const maxCallCount = computed(() => {
  if (!callStats.value?.timeline?.length) return 10
  const max = Math.max(...callStats.value.timeline.map((p) => p.total), 1)
  return Math.ceil(max * 1.2)
})

const maxErrorRate = computed(() => {
  if (!callStats.value?.timeline?.length) return 100
  const max = Math.max(...callStats.value.timeline.map((p) => p.error_rate), 10)
  return Math.ceil(max * 1.2)
})

// 调用量曲线 path
const callLinePath = computed(() => {
  if (!callStats.value?.timeline?.length) return ''
  const data = callStats.value.timeline
  const stepX = chartInnerWidth.value / Math.max(data.length - 1, 1)
  return data
    .map((p, i) => {
      const x = chartPadding.left + i * stepX
      const y = chartPadding.top + chartInnerHeight.value - (p.total / maxCallCount.value) * chartInnerHeight.value
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
    })
    .join(' ')
})

// 错误率曲线 path
const errorLinePath = computed(() => {
  if (!callStats.value?.timeline?.length) return ''
  const data = callStats.value.timeline
  const stepX = chartInnerWidth.value / Math.max(data.length - 1, 1)
  return data
    .map((p, i) => {
      const x = chartPadding.left + i * stepX
      const y = chartPadding.top + chartInnerHeight.value - (p.error_rate / maxErrorRate.value) * chartInnerHeight.value
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
    })
    .join(' ')
})

// Y 轴刻度（调用量）
const callYAxisLabels = computed(() => {
  const labels: { value: number; y: number }[] = []
  const steps = 4
  for (let i = 0; i <= steps; i++) {
    const value = Math.round((maxCallCount.value / steps) * i)
    const y = chartPadding.top + chartInnerHeight.value - (i / steps) * chartInnerHeight.value
    labels.push({ value, y })
  }
  return labels
})

// Y 轴刻度（错误率）
const errorYAxisLabels = computed(() => {
  const labels: { value: number; y: number }[] = []
  const steps = 4
  for (let i = 0; i <= steps; i++) {
    const value = Math.round((maxErrorRate.value / steps) * i)
    const y = chartPadding.top + chartInnerHeight.value - (i / steps) * chartInnerHeight.value
    labels.push({ value, y })
  }
  return labels
})

// X 轴标签（每隔 N 个显示一个，避免拥挤）
const xAxisLabels = computed(() => {
  if (!callStats.value?.timeline?.length) return []
  const data = callStats.value.timeline
  const stepX = chartInnerWidth.value / Math.max(data.length - 1, 1)
  const labelInterval = Math.ceil(data.length / 8)
  const labels: { text: string; x: number }[] = []
  for (let i = 0; i < data.length; i += labelInterval) {
    const x = chartPadding.left + i * stepX
    const hourStr = data[i].hour
    const label = hourStr.substring(11, 16)
    labels.push({ text: label, x })
  }
  return labels
})

async function fetchCallStats() {
  statsLoading.value = true
  try {
    const res = await getKeyCallStats(statsHours.value, statsModelId.value)
    callStats.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    statsLoading.value = false
  }
}

watch([statsHours, statsModelId], () => {
  fetchCallStats()
})

// ============================================================
// 告警规则 CRUD
// ============================================================
const alertsLoading = ref(false)
const alertRules = ref<AlertRule[]>([])
const alertModalVisible = ref(false)
const alertModalMode = ref<'create' | 'edit'>('create')
const alertForm = ref<AlertRuleForm>({
  name: '',
  type: 'key_unhealthy',
  threshold: 0,
  model_config_id: null,
  notify_email: null,
  notify_webhook: null,
  enabled: true,
})
const editingRuleId = ref<number | null>(null)

const alertTypeOptions = [
  { label: 'Key 异常', value: 'key_unhealthy' },
  { label: '可用 Key 不足', value: 'low_availability' },
  { label: '错误率过高', value: 'high_error_rate' },
]

const alertTypeLabel: Record<string, string> = {
  key_unhealthy: 'Key 异常',
  low_availability: '可用 Key 不足',
  high_error_rate: '错误率过高',
}

const alertColumns: TableColumnsType = [
  { title: '规则名称', dataIndex: 'name', width: 160 },
  { title: '类型', key: 'type', width: 120 },
  { title: '阈值', dataIndex: 'threshold', width: 100, align: 'center' },
  { title: '关联模型', key: 'model_config_id', width: 120 },
  { title: '通知邮箱', dataIndex: 'notify_email', width: 180 },
  { title: 'Webhook', dataIndex: 'notify_webhook', width: 200 },
  { title: '状态', key: 'enabled', width: 80, align: 'center' },
  { title: '最近触发', key: 'last_triggered', width: 160 },
  { title: '操作', key: 'action', width: 120, fixed: 'right' },
]

function getModelName(id: number | null): string {
  if (id === null) return '全局'
  const m = healthData.value?.models?.find((m) => m.model_id === id)
  return m?.name || `#${id}`
}

async function fetchAlertRules() {
  alertsLoading.value = true
  try {
    const res = await getAlertRules()
    alertRules.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    alertsLoading.value = false
  }
}

function openCreateModal() {
  alertModalMode.value = 'create'
  alertForm.value = {
    name: '',
    type: 'key_unhealthy',
    threshold: 0,
    model_config_id: null,
    notify_email: null,
    notify_webhook: null,
    enabled: true,
  }
  editingRuleId.value = null
  alertModalVisible.value = true
}

function openEditModal(rule: AlertRule) {
  alertModalMode.value = 'edit'
  alertForm.value = {
    name: rule.name,
    type: rule.type,
    threshold: rule.threshold,
    model_config_id: rule.model_config_id,
    notify_email: rule.notify_email,
    notify_webhook: rule.notify_webhook,
    enabled: rule.enabled,
  }
  editingRuleId.value = rule.id
  alertModalVisible.value = true
}

async function handleAlertSubmit() {
  try {
    if (alertModalMode.value === 'create') {
      await createAlertRule(alertForm.value)
      message.success('创建成功')
    } else if (editingRuleId.value !== null) {
      await updateAlertRule(editingRuleId.value, alertForm.value)
      message.success('更新成功')
    }
    alertModalVisible.value = false
    fetchAlertRules()
  } catch {
    // 错误已在拦截器中提示
  }
}

function handleDeleteAlert(rule: AlertRule) {
  Modal.confirm({
    title: '确认删除',
    content: `确定要删除告警规则「${rule.name}」吗？关联的告警历史也将被删除。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        await deleteAlertRule(rule.id)
        message.success('删除成功')
        fetchAlertRules()
      } catch {
        // 错误已在拦截器中提示
      }
    },
  })
}

async function handleToggleEnabled(rule: AlertRule) {
  try {
    await updateAlertRule(rule.id, { enabled: !rule.enabled })
    message.success(rule.enabled ? '已禁用' : '已启用')
    fetchAlertRules()
  } catch {
    // 错误已在拦截器中提示
  }
}

async function handleCheckAlerts() {
  try {
    const res = await checkAlerts()
    if (res.data.triggered_count > 0) {
      message.warning(`检查完成，触发 ${res.data.triggered_count} 条告警`)
    } else {
      message.success('检查完成，无告警触发')
    }
    fetchAlertRules()
    fetchAlertRecords()
  } catch {
    // 错误已在拦截器中提示
  }
}

// ============================================================
// 告警历史
// ============================================================
const recordsLoading = ref(false)
const alertRecords = ref<AlertRecord[]>([])

const recordColumns: TableColumnsType = [
  { title: '规则名称', dataIndex: 'rule_name', width: 160 },
  { title: '告警消息', dataIndex: 'message', width: 300 },
  { title: '详细信息', key: 'details', width: 300 },
  { title: '触发时间', dataIndex: 'created_at', width: 180 },
]

function formatDetails(details: Record<string, unknown> | null): string {
  if (!details) return '-'
  try {
    return JSON.stringify(details)
  } catch {
    return '-'
  }
}

async function fetchAlertRecords() {
  recordsLoading.value = true
  try {
    const res = await getAlertRecords(50)
    alertRecords.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    recordsLoading.value = false
  }
}

// ============================================================
// 数据获取 + 自动刷新
// ============================================================
async function fetchData() {
  loading.value = true
  try {
    const res = await getKeyPoolHealth()
    healthData.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

function handleRefresh() {
  fetchData()
  if (activeTab.value === 'stats') fetchCallStats()
  if (activeTab.value === 'alerts') fetchAlertRules()
  if (activeTab.value === 'records') fetchAlertRecords()
}

function handleAutoRefreshChange(checked: boolean) {
  if (checked) {
    startTimer()
  } else {
    stopTimer()
  }
}

function startTimer() {
  stopTimer()
  timer = setInterval(() => {
    fetchData()
  }, refreshInterval.value * 1000)
}

function stopTimer() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

function handleIntervalChange() {
  if (autoRefresh.value) {
    startTimer()
  }
}

function handleTabChange(key: string) {
  if (key === 'stats' && !callStats.value) fetchCallStats()
  if (key === 'alerts' && alertRules.value.length === 0) fetchAlertRules()
  if (key === 'records' && alertRecords.value.length === 0) fetchAlertRecords()
}

onMounted(() => {
  fetchData()
})

onUnmounted(() => {
  stopTimer()
})
</script>

<template>
  <div class="key-health-page">
    <div class="page-header">
      <h2 class="page-title">Key 健康仪表盘</h2>
      <div class="header-actions">
        <a-switch v-model:checked="autoRefresh" @change="handleAutoRefreshChange">
          <template #checkedChildren>自动</template>
          <template #unCheckedChildren>手动</template>
        </a-switch>
        <a-input-number
          v-if="autoRefresh"
          v-model:value="refreshInterval"
          :min="5"
          :max="60"
          :step="5"
          size="small"
          style="width: 100px"
          addon-after="秒"
          @change="handleIntervalChange"
        />
        <a-button type="primary" :loading="loading" @click="handleRefresh">
          <ReloadOutlined />刷新
        </a-button>
      </div>
    </div>

    <a-tabs v-model:activeKey="activeTab" @change="handleTabChange">
      <!-- ============================================================ -->
      <!-- Tab 1: 实时状态 -->
      <!-- ============================================================ -->
      <a-tab-pane key="status" tab="实时状态">
        <!-- 顶部统计卡片 -->
        <a-row :gutter="16" class="stat-cards">
          <a-col :span="4">
            <a-card class="stat-card">
              <a-statistic title="Key 总数" :value="healthData?.summary.total_keys ?? 0">
                <template #prefix><KeyOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="4">
            <a-card class="stat-card">
              <a-statistic
                title="健康"
                :value="healthData?.summary.healthy ?? 0"
                :value-style="{ color: '#52c41a' }"
              >
                <template #prefix><CheckCircleOutlined /></template>
              </a-statistic>
              <div class="stat-sub">健康率 {{ healthRate }}</div>
            </a-card>
          </a-col>
          <a-col :span="4">
            <a-card class="stat-card">
              <a-statistic
                title="异常"
                :value="healthData?.summary.unhealthy ?? 0"
                :value-style="{ color: '#ff4d4f' }"
              >
                <template #prefix><CloseCircleOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="4">
            <a-card class="stat-card">
              <a-statistic
                title="冷却中"
                :value="healthData?.summary.cooldown ?? 0"
                :value-style="{ color: '#faad14' }"
              >
                <template #prefix><ClockCircleOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="4">
            <a-card class="stat-card">
              <a-statistic
                title="当前并发"
                :value="healthData?.summary.in_flight ?? 0"
                :value-style="{ color: '#1677ff' }"
              >
                <template #prefix><ThunderboltOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="4">
            <a-card class="stat-card">
              <a-statistic title="模型数" :value="healthData?.summary.total_models ?? 0">
                <template #prefix><CloudOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
        </a-row>

        <!-- 模型列表（可展开查看 Key 详情） -->
        <a-table
          :columns="columns"
          :data-source="healthData?.models ?? []"
          :loading="loading"
          row-key="model_id"
          :pagination="false"
        >
          <template #expandedRowRender="{ record }">
            <a-table
              :columns="keyColumns"
              :data-source="record.keys"
              :pagination="false"
              row-key="key_masked"
              size="small"
            >
              <template #bodyCell="{ column, record: keyRecord }">
                <template v-if="column.key === 'status'">
                  <a-tag :color="keyStatusColor[keyRecord.status] || 'default'">
                    {{ keyRecord.status === 'healthy' ? '正常' : keyRecord.status === 'cooldown' ? '冷却中' : '异常' }}
                  </a-tag>
                </template>
                <template v-else-if="column.key === 'cooldown_remaining'">
                  <span>{{ keyRecord.cooldown_remaining > 0 ? `${keyRecord.cooldown_remaining}s` : '-' }}</span>
                </template>
              </template>
            </a-table>
          </template>
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'protocol'">
              <a-tag>{{ record.protocol }}</a-tag>
            </template>
            <template v-else-if="column.key === 'model_type'">
              <a-tag>{{ record.model_type }}</a-tag>
            </template>
            <template v-else-if="column.key === 'key_count'">
              {{ getModelStats(record).total }}
            </template>
            <template v-else-if="column.key === 'healthy'">
              <span style="color: #52c41a">{{ getModelStats(record).healthy }}</span>
            </template>
            <template v-else-if="column.key === 'unhealthy'">
              <span :style="{ color: getModelStats(record).unhealthy > 0 ? '#ff4d4f' : '#bfbfbf' }">
                {{ getModelStats(record).unhealthy }}
              </span>
            </template>
            <template v-else-if="column.key === 'cooldown'">
              <span :style="{ color: getModelStats(record).cooldown > 0 ? '#faad14' : '#bfbfbf' }">
                {{ getModelStats(record).cooldown }}
              </span>
            </template>
            <template v-else-if="column.key === 'in_flight'">
              {{ getModelStats(record).inFlight }}
            </template>
            <template v-else-if="column.key === 'status'">
              <a-tag :color="getModelStatus(record).color">{{ getModelStatus(record).text }}</a-tag>
            </template>
          </template>
        </a-table>
      </a-tab-pane>

      <!-- ============================================================ -->
      <!-- Tab 2: 调用量统计 -->
      <!-- ============================================================ -->
      <a-tab-pane key="stats" tab="调用量统计">
        <div class="stats-filters">
          <span>时间范围：</span>
          <a-select v-model:value="statsHours" style="width: 120px">
            <a-select-option :value="1">近 1 小时</a-select-option>
            <a-select-option :value="6">近 6 小时</a-select-option>
            <a-select-option :value="24">近 24 小时</a-select-option>
            <a-select-option :value="72">近 3 天</a-select-option>
            <a-select-option :value="168">近 7 天</a-select-option>
          </a-select>
          <span style="margin-left: 16px">模型筛选：</span>
          <a-select
            v-model:value="statsModelId"
            style="width: 200px"
            allow-clear
            placeholder="全部模型"
            :options="modelOptions"
          />
        </div>

        <!-- 汇总卡片 -->
        <a-row :gutter="16" class="stat-cards" v-if="callStats">
          <a-col :span="6">
            <a-card class="stat-card">
              <a-statistic title="总调用量" :value="callStats.summary.total_calls">
                <template #prefix><LineChartOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="6">
            <a-card class="stat-card">
              <a-statistic
                title="成功"
                :value="callStats.summary.total_success"
                :value-style="{ color: '#52c41a' }"
              >
                <template #prefix><CheckCircleOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="6">
            <a-card class="stat-card">
              <a-statistic
                title="失败"
                :value="callStats.summary.total_failure"
                :value-style="{ color: '#ff4d4f' }"
              >
                <template #prefix><CloseCircleOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
          <a-col :span="6">
            <a-card class="stat-card">
              <a-statistic
                title="整体错误率"
                :value="callStats.summary.overall_error_rate"
                :precision="2"
                suffix="%"
                :value-style="{ color: callStats.summary.overall_error_rate > 5 ? '#ff4d4f' : '#52c41a' }"
              >
                <template #prefix><AlertOutlined /></template>
              </a-statistic>
            </a-card>
          </a-col>
        </a-row>

        <!-- 调用量曲线图（纯 SVG） -->
        <a-card title="调用量 & 错误率趋势" :loading="statsLoading" class="chart-card">
          <div v-if="callStats && callStats.timeline.length > 0" class="chart-container">
            <svg :width="chartWidth" :height="chartHeight" class="stats-chart">
              <!-- 网格线 -->
              <g class="grid-lines">
                <line
                  v-for="(label, i) in callYAxisLabels"
                  :key="'grid-' + i"
                  :x1="chartPadding.left"
                  :y1="label.y"
                  :x2="chartWidth - chartPadding.right"
                  :y2="label.y"
                  stroke="#f0f0f0"
                  stroke-width="1"
                />
              </g>

              <!-- Y 轴刻度（调用量，左轴，蓝色） -->
              <g class="axis-y-left">
                <text
                  v-for="(label, i) in callYAxisLabels"
                  :key="'y-left-' + i"
                  :x="chartPadding.left - 8"
                  :y="label.y + 4"
                  text-anchor="end"
                  fill="#1677ff"
                  font-size="11"
                >
                  {{ label.value }}
                </text>
              </g>

              <!-- Y 轴刻度（错误率，右轴，红色） -->
              <g class="axis-y-right">
                <text
                  v-for="(label, i) in errorYAxisLabels"
                  :key="'y-right-' + i"
                  :x="chartWidth - chartPadding.right + 8"
                  :y="label.y + 4"
                  text-anchor="start"
                  fill="#ff4d4f"
                  font-size="11"
                >
                  {{ label.value }}%
                </text>
              </g>

              <!-- X 轴 -->
              <line
                :x1="chartPadding.left"
                :y1="chartPadding.top + chartInnerHeight"
                :x2="chartWidth - chartPadding.right"
                :y2="chartPadding.top + chartInnerHeight"
                stroke="#d9d9d9"
                stroke-width="1"
              />

              <!-- X 轴标签 -->
              <g class="axis-x">
                <text
                  v-for="(label, i) in xAxisLabels"
                  :key="'x-' + i"
                  :x="label.x"
                  :y="chartHeight - 8"
                  text-anchor="middle"
                  fill="#999"
                  font-size="11"
                >
                  {{ label.text }}
                </text>
              </g>

              <!-- 调用量曲线 -->
              <path
                :d="callLinePath"
                fill="none"
                stroke="#1677ff"
                stroke-width="2"
                stroke-linejoin="round"
                stroke-linecap="round"
              />

              <!-- 错误率曲线 -->
              <path
                :d="errorLinePath"
                fill="none"
                stroke="#ff4d4f"
                stroke-width="2"
                stroke-dasharray="4 2"
                stroke-linejoin="round"
                stroke-linecap="round"
              />

              <!-- 图例 -->
              <g transform="translate(60, 10)">
                <line x1="0" y1="6" x2="20" y2="6" stroke="#1677ff" stroke-width="2" />
                <text x="26" y="10" fill="#1677ff" font-size="12">调用量</text>
                <line x1="90" y1="6" x2="110" y2="6" stroke="#ff4d4f" stroke-width="2" stroke-dasharray="4 2" />
                <text x="116" y="10" fill="#ff4d4f" font-size="12">错误率(%)</text>
              </g>
            </svg>
          </div>
          <a-empty v-else description="暂无调用数据" />
        </a-card>

        <!-- 按 Key 维度统计 -->
        <a-card title="按 Key 统计" class="chart-card" v-if="callStats && callStats.by_key.length > 0">
          <a-table
            :columns="[
              { title: 'Key（脱敏）', dataIndex: 'key_masked', width: 160 },
              { title: '索引', dataIndex: 'key_index', width: 80, align: 'center' },
              { title: '总调用', dataIndex: 'total', width: 100, align: 'center' },
              { title: '成功', dataIndex: 'success', width: 100, align: 'center' },
              { title: '失败', dataIndex: 'failure', width: 100, align: 'center' },
              { title: '错误率', key: 'error_rate', width: 100, align: 'center' },
            ]"
            :data-source="callStats.by_key"
            :pagination="false"
            row-key="key_masked"
            size="small"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'error_rate'">
                <span :style="{ color: record.error_rate > 5 ? '#ff4d4f' : '#52c41a' }">
                  {{ record.error_rate.toFixed(2) }}%
                </span>
              </template>
            </template>
          </a-table>
        </a-card>
      </a-tab-pane>

      <!-- ============================================================ -->
      <!-- Tab 3: 告警配置 -->
      <!-- ============================================================ -->
      <a-tab-pane key="alerts" tab="告警配置">
        <div class="tab-toolbar">
          <a-space>
            <a-button type="primary" @click="openCreateModal">
              <PlusOutlined />新建规则
            </a-button>
            <a-button @click="handleCheckAlerts">
              <BellOutlined />手动检查
            </a-button>
          </a-space>
        </div>

        <a-table
          :columns="alertColumns"
          :data-source="alertRules"
          :loading="alertsLoading"
          row-key="id"
          :pagination="false"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'type'">
              <a-tag>{{ alertTypeLabel[record.type] || record.type }}</a-tag>
            </template>
            <template v-else-if="column.key === 'model_config_id'">
              {{ getModelName(record.model_config_id) }}
            </template>
            <template v-else-if="column.key === 'enabled'">
              <a-switch
                :checked="record.enabled"
                size="small"
                @change="() => handleToggleEnabled(record)"
              />
            </template>
            <template v-else-if="column.key === 'last_triggered'">
              {{ record.last_triggered || '从未触发' }}
            </template>
            <template v-else-if="column.key === 'action'">
              <a-space size="small">
                <a-button type="link" size="small" @click="openEditModal(record)">
                  <EditOutlined />编辑
                </a-button>
                <a-button type="link" danger size="small" @click="handleDeleteAlert(record)">
                  <DeleteOutlined />删除
                </a-button>
              </a-space>
            </template>
          </template>
        </a-table>

        <!-- 告警规则表单弹窗 -->
        <a-modal
          v-model:open="alertModalVisible"
          :title="alertModalMode === 'create' ? '新建告警规则' : '编辑告警规则'"
          @ok="handleAlertSubmit"
          :confirm-loading="alertsLoading"
        >
          <a-form layout="vertical" :model="alertForm">
            <a-form-item label="规则名称" required>
              <a-input v-model:value="alertForm.name" placeholder="如：核心模型 Key 异常告警" />
            </a-form-item>
            <a-form-item label="告警类型" required>
              <a-select v-model:value="alertForm.type" :options="alertTypeOptions" />
            </a-form-item>
            <a-form-item label="阈值">
              <template #help>
                <span v-if="alertForm.type === 'low_availability'" style="color: #999">
                  可用 Key 数量低于此值时触发
                </span>
                <span v-else-if="alertForm.type === 'high_error_rate'" style="color: #999">
                  近 1 小时错误率(%)超过此值时触发
                </span>
                <span v-else style="color: #999">Key 异常类型无需阈值</span>
              </template>
              <a-input-number
                v-model:value="alertForm.threshold"
                :min="0"
                :disabled="alertForm.type === 'key_unhealthy'"
                style="width: 100%"
              />
            </a-form-item>
            <a-form-item label="关联模型">
              <a-select
                v-model:value="alertForm.model_config_id"
                allow-clear
                placeholder="全局（所有模型）"
                :options="modelOptions"
              />
            </a-form-item>
            <a-form-item label="通知邮箱">
              <a-input v-model:value="alertForm.notify_email" placeholder="admin@example.com" />
            </a-form-item>
            <a-form-item label="Webhook URL">
              <a-input v-model:value="alertForm.notify_webhook" placeholder="https://..." />
            </a-form-item>
            <a-form-item label="启用">
              <a-switch v-model:checked="alertForm.enabled" />
            </a-form-item>
          </a-form>
        </a-modal>
      </a-tab-pane>

      <!-- ============================================================ -->
      <!-- Tab 4: 告警历史 -->
      <!-- ============================================================ -->
      <a-tab-pane key="records" tab="告警历史">
        <div class="tab-toolbar">
          <a-button @click="fetchAlertRecords" :loading="recordsLoading">
            <HistoryOutlined />刷新历史
          </a-button>
        </div>

        <a-table
          :columns="recordColumns"
          :data-source="alertRecords"
          :loading="recordsLoading"
          row-key="id"
          :pagination="{ pageSize: 20 }"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'details'">
              <a-tooltip :title="formatDetails(record.details)">
                <span class="details-cell">{{ formatDetails(record.details) }}</span>
              </a-tooltip>
            </template>
            <template v-else-if="column.key === 'created_at'">
              {{ record.created_at }}
            </template>
          </template>
        </a-table>
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<style scoped>
.key-health-page {
  padding-left: 0;
}

.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 24px;
}

.page-title {
  margin: 0;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.stat-cards {
  margin-bottom: 24px;
}

.stat-card {
  text-align: center;
}

.stat-sub {
  margin-top: 4px;
  font-size: 12px;
  color: #999;
}

.stats-filters {
  display: flex;
  align-items: center;
  margin-bottom: 16px;
  gap: 8px;
}

.chart-card {
  margin-bottom: 16px;
}

.chart-container {
  overflow-x: auto;
}

.stats-chart {
  display: block;
}

.tab-toolbar {
  margin-bottom: 16px;
}

.details-cell {
  display: inline-block;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #666;
  font-size: 12px;
}
</style>
