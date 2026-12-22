<script setup lang="ts">
// 订单列表页
import { ref, reactive, onMounted } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import { getOrders, fulfillOrder, closeOrder, refundOrder } from '@/api/payment'
import type { PaymentOrder, OrderStatus, OrderType, PaymentMethod } from '@/types'

const loading = ref(false)
const dataList = ref<PaymentOrder[]>([])
const total = ref(0)

// 搜索参数
const search = reactive({
  status: undefined as string | undefined,
  page: 1,
  page_size: 10
})

// 订单状态选项
const statusOptions = [
  { value: 'pending', label: '待支付' },
  { value: 'paid', label: '已支付' },
  { value: 'failed', label: '失败' },
  { value: 'refunded', label: '已退款' }
]

// 状态标签颜色
const statusColor: Record<OrderStatus, string> = {
  pending: 'orange',
  paid: 'green',
  failed: 'red',
  refunded: 'default'
}

// 状态中文映射
const statusLabel: Record<OrderStatus, string> = {
  pending: '待支付',
  paid: '已支付',
  failed: '失败',
  refunded: '已退款'
}

// 订单类型标签颜色
const orderTypeColor: Record<OrderType, string> = {
  membership: 'purple',
  package: 'blue',
  unknown: 'default'
}

// 订单类型中文映射
const orderTypeLabel: Record<OrderType, string> = {
  membership: '会员套餐',
  package: '积分包',
  unknown: '未知'
}

// 支付方式中文映射
const methodLabel: Record<PaymentMethod, string> = {
  alipay: '支付宝',
  wechat: '微信支付',
  epay: '易支付'
}

// 表格列定义
const columns: TableColumnsType = [
  { title: '订单号', dataIndex: 'order_no', width: 190 },
  { title: '用户', key: 'user', width: 130 },
  { title: '订单类型', key: 'order_type', width: 110 },
  { title: '商品', key: 'subject_name', width: 140, ellipsis: true },
  { title: '金额', key: 'amount', width: 100 },
  { title: '支付方式', key: 'method', width: 100 },
  { title: '状态', key: 'status', width: 90 },
  { title: '交易号', dataIndex: 'trade_no', width: 170, ellipsis: true },
  { title: '创建时间', dataIndex: 'created_at', width: 160 },
  { title: '支付时间', dataIndex: 'paid_at', width: 160 },
  { title: '操作', key: 'action', width: 280, fixed: 'right' }
]

// 详情抽屉状态
const detailVisible = ref(false)
const detailLoading = ref(false)
const detailRecord = ref<PaymentOrder | null>(null)

// 获取列表
async function fetchData() {
  loading.value = true
  try {
    const res = await getOrders({
      page: search.page,
      page_size: search.page_size,
      status: search.status
    })
    dataList.value = res.data.items
    total.value = res.data.total
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 搜索
function handleSearch() {
  search.page = 1
  fetchData()
}

// 重置
function handleReset() {
  search.status = undefined
  search.page = 1
  fetchData()
}

// 分页变化
function handleTableChange(pag: any) {
  search.page = pag.current
  search.page_size = pag.pageSize
  fetchData()
}

// 打开详情抽屉
function handleDetail(record: PaymentOrder) {
  detailRecord.value = record
  detailVisible.value = true
}

// 手动履约：仅 status=paid 且未履约时启用
async function handleFulfill(record: PaymentOrder) {
  Modal.confirm({
    title: '确认手动履约',
    content: `确定要为订单「${record.order_no}」手动履约吗？此操作会发放对应权益。`,
    okText: '确定履约',
    cancelText: '取消',
    onOk: async () => {
      try {
        // P2 修复（2026-09）：API 分层收口——改走 api/payment.ts 的 fulfillOrder，
        // 不再直调 axios 实例（请求参数/响应处理逻辑不变，纯下沉）
        await fulfillOrder(record.id)
        message.success('履约成功')
        fetchData()
      } catch {
        // 错误已在拦截器中提示
      }
    }
  })
}

// 关闭订单：仅 status=pending 时启用
function handleClose(record: PaymentOrder) {
  Modal.confirm({
    title: '确认关闭订单',
    content: `确定要关闭订单「${record.order_no}」吗？关闭后订单状态将变为失败。`,
    okText: '确定关闭',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        // P2 修复（2026-09）：API 分层收口——改走 api/payment.ts 的 closeOrder，
        // 不再直调 axios 实例（请求参数/响应处理逻辑不变，纯下沉）
        await closeOrder(record.id)
        message.success('订单已关闭')
        fetchData()
      } catch {
        // 错误已在拦截器中提示
      }
    }
  })
}

// 退款：仅 status=paid 时启用，需二次确认
function handleRefund(record: PaymentOrder) {
  Modal.confirm({
    title: '确认退款',
    content: `确定要为订单「${record.order_no}」执行退款吗？仅修改订单状态为已退款，不自动回收已发放权益。`,
    okText: '确定退款',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      // 二次确认
      Modal.confirm({
        title: '二次确认',
        content: '退款操作不可逆，确定继续吗？',
        okText: '我已确认，继续退款',
        okType: 'danger',
        cancelText: '取消',
        onOk: async () => {
          try {
            // P2 修复（2026-09）：API 分层收口——改走 api/payment.ts 的 refundOrder，
            // 不再直调 axios 实例（请求参数/响应处理逻辑不变，纯下沉）
            await refundOrder(record.id)
            message.success('退款已记录')
            fetchData()
          } catch {
            // 错误已在拦截器中提示
          }
        }
      })
    }
  })
}

onMounted(() => {
  fetchData()
})
</script>

<template>
  <div class="orders-page">
    <h2 class="page-title">订单列表</h2>

    <div class="search-bar">
      <a-select
        v-model:value="search.status"
        placeholder="状态筛选"
        allow-clear
        style="width: 160px"
        :options="statusOptions"
      />
      <a-button type="primary" @click="handleSearch">搜索</a-button>
      <a-button @click="handleReset"><ReloadOutlined />重置</a-button>
    </div>

    <a-table
      :columns="columns"
      :data-source="dataList"
      :loading="loading"
      row-key="id"
      :scroll="{ x: 1700 }"
      :pagination="{
        current: search.page,
        pageSize: search.page_size,
        total: total,
        showSizeChanger: true,
        showTotal: (t: number) => `共 ${t} 条`
      }"
      @change="handleTableChange"
    >
      <template #bodyCell="{ column, record }">
        <!-- 用户列 -->
        <template v-if="column.key === 'user'">
          <span class="user-text">{{ record.username || `#${record.user_id}` }}</span>
        </template>
        <!-- 订单类型列 -->
        <template v-else-if="column.key === 'order_type'">
          <a-tag :color="orderTypeColor[record.order_type as OrderType] || 'default'">
            {{ orderTypeLabel[record.order_type as OrderType] || record.order_type || '未知' }}
          </a-tag>
        </template>
        <!-- 商品列 -->
        <template v-else-if="column.key === 'subject_name'">
          {{ record.subject_name || '-' }}
        </template>
        <!-- 金额列 -->
        <template v-else-if="column.key === 'amount'">
          <span class="amount-text">¥{{ record.amount }}</span>
        </template>
        <!-- 支付方式列 -->
        <template v-else-if="column.key === 'method'">
          {{ methodLabel[record.method as PaymentMethod] || record.method }}
        </template>
        <!-- 状态列 -->
        <template v-else-if="column.key === 'status'">
          <a-tag :color="statusColor[record.status as OrderStatus]">
            {{ statusLabel[record.status as OrderStatus] || record.status }}
          </a-tag>
        </template>
        <!-- 操作列：详情/手动履约/关闭订单/退款，按 order.status 动态启用 -->
        <template v-else-if="column.key === 'action'">
          <span class="table-actions">
            <!-- 详情：始终启用，打开抽屉 -->
            <a-button type="link" size="small" @click="handleDetail(record as PaymentOrder)">
              详情
            </a-button>
            <!-- 手动履约：仅 status=paid 时启用 -->
            <a-button
              type="link"
              size="small"
              :disabled="record.status !== 'paid'"
              @click="handleFulfill(record as PaymentOrder)"
            >
              手动履约
            </a-button>
            <!-- 关闭订单：仅 status=pending 时启用 -->
            <a-button
              type="link"
              size="small"
              :disabled="record.status !== 'pending'"
              @click="handleClose(record as PaymentOrder)"
            >
              关闭订单
            </a-button>
            <!-- 退款：仅 status=paid 时启用，需二次确认 -->
            <a-button
              type="link"
              size="small"
              danger
              :disabled="record.status !== 'paid'"
              @click="handleRefund(record as PaymentOrder)"
            >
              退款
            </a-button>
          </span>
        </template>
      </template>
    </a-table>

    <!-- 订单详情抽屉 -->
    <a-drawer
      v-model:open="detailVisible"
      title="订单详情"
      width="520"
      :destroy-on-close="true"
    >
      <a-spin :spinning="detailLoading">
        <a-descriptions
          v-if="detailRecord"
          :column="1"
          bordered
          size="small"
        >
          <a-descriptions-item label="订单号">{{ detailRecord.order_no }}</a-descriptions-item>
          <a-descriptions-item label="订单 ID">{{ detailRecord.id }}</a-descriptions-item>
          <a-descriptions-item label="用户">{{ detailRecord.username || `#${detailRecord.user_id}` }}</a-descriptions-item>
          <a-descriptions-item label="用户 ID">{{ detailRecord.user_id }}</a-descriptions-item>
          <a-descriptions-item label="订单类型">
            {{ orderTypeLabel[detailRecord.order_type as OrderType] || detailRecord.order_type || '未知' }}
          </a-descriptions-item>
          <a-descriptions-item label="商品名称">{{ detailRecord.subject_name || '-' }}</a-descriptions-item>
          <a-descriptions-item label="金额">¥{{ detailRecord.amount }}</a-descriptions-item>
          <a-descriptions-item label="支付方式">
            {{ methodLabel[detailRecord.method as PaymentMethod] || detailRecord.method }}
          </a-descriptions-item>
          <a-descriptions-item label="状态">
            <a-tag :color="statusColor[detailRecord.status as OrderStatus]">
              {{ statusLabel[detailRecord.status as OrderStatus] || detailRecord.status }}
            </a-tag>
          </a-descriptions-item>
          <a-descriptions-item label="交易号">{{ detailRecord.trade_no || '-' }}</a-descriptions-item>
          <a-descriptions-item label="会员 ID">{{ detailRecord.membership_id ?? '-' }}</a-descriptions-item>
          <a-descriptions-item label="积分包 ID">{{ detailRecord.package_id ?? '-' }}</a-descriptions-item>
          <a-descriptions-item label="创建时间">{{ detailRecord.created_at }}</a-descriptions-item>
          <a-descriptions-item label="支付时间">{{ detailRecord.paid_at || '-' }}</a-descriptions-item>
        </a-descriptions>
      </a-spin>
    </a-drawer>
  </div>
</template>

<style scoped>
.search-bar {
  display: flex;
  gap: 12px;
  margin: 20px 0;
  align-items: center;
}

.amount-text {
  font-weight: 600;
  color: #ef4444;
}

.user-text {
  color: #6b7280;
}

.table-actions a {
  margin-right: 12px;
}
</style>
