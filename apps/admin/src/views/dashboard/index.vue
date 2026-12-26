<script setup lang="ts">
// 仪表盘：展示统计数据
import { ref, computed, onMounted } from 'vue'
import { message } from 'ant-design-vue'
import {
  UserOutlined,
  UserAddOutlined,
  ShoppingOutlined,
  DollarOutlined
} from '@ant-design/icons-vue'
import { getStats, getDashboardAdvanced } from '@/api/dashboard'
import type { DashboardStats, DashboardAdvancedData } from '@/types'

const loading = ref(false)
const stats = ref<DashboardStats>({
  user_count: 0,
  new_users_today: 0,
  order_count: 0,
  total_revenue: 0
})

// 高级运营指标（GET /admin/dashboard/advanced）
const advancedLoading = ref(false)
const advanced = ref<DashboardAdvancedData>({
  dau: 0,
  mau: 0,
  retention_1d: 0,
  retention_7d: 0,
  retention_30d: 0,
  arpu: 0,
  arppu: 0,
  paid_conversion_rate: 0,
  credits_consumed_today: 0,
  credits_consumed_7d: []
})

// 获取基础统计数据
async function fetchStats() {
  loading.value = true
  try {
    const res = await getStats()
    stats.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 获取高级运营指标
async function fetchAdvanced() {
  advancedLoading.value = true
  try {
    // P2 修复（2026-09）：API 分层收口——改走 api/dashboard.ts 的 getDashboardAdvanced，
    // 不再直调 axios 实例（请求参数/响应处理逻辑不变，纯下沉）
    const res = await getDashboardAdvanced()
    advanced.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    advancedLoading.value = false
  }
}

onMounted(() => {
  fetchStats()
  fetchAdvanced()
})

// 卡片配置
const cards = computed(() => [
  {
    title: '用户总数',
    value: stats.value.user_count,
    icon: UserOutlined,
    color: '#4f46e5',
    bg: 'linear-gradient(135deg, #4f46e5, #764ba2)'
  },
  {
    title: '今日新增',
    value: stats.value.new_users_today,
    icon: UserAddOutlined,
    color: '#10b981',
    bg: 'linear-gradient(135deg, #10b981, #34d399)'
  },
  {
    title: '订单数',
    value: stats.value.order_count,
    icon: ShoppingOutlined,
    color: '#f59e0b',
    bg: 'linear-gradient(135deg, #f59e0b, #fbbf24)'
  },
  {
    title: '总收入',
    value: stats.value.total_revenue,
    icon: DollarOutlined,
    color: '#ef4444',
    bg: 'linear-gradient(135deg, #ef4444, #f87171)',
    prefix: '¥'
  }
])

// ============ 7 日积分消耗折线图（纯 SVG 渲染，避免引入新图表库） ============
const creditsChart = computed(() => {
  const data = advanced.value.credits_consumed_7d || []
  if (!data.length) return null
  // 计算最大值（用于纵向比例；最大值为 0 时全部置 1 避免 0 除）
  const max = Math.max(...data.map((d) => d.count), 1)
  // SVG 画布参数
  const width = 640
  const height = 200
  const padding = { top: 16, right: 16, bottom: 32, left: 48 }
  const innerW = width - padding.left - padding.right
  const innerH = height - padding.top - padding.bottom
  // 计算每个数据点坐标
  const points = data.map((d, i) => {
    const x = padding.left + (innerW * i) / Math.max(data.length - 1, 1)
    const y = padding.top + innerH - (innerH * d.count) / max
    return { x, y, ...d }
  })
  // 折线路径
  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ')
  // 填充区域路径（折线 + 闭合到底部）
  const areaPath =
    linePath +
    ` L ${points[points.length - 1].x.toFixed(1)} ${(padding.top + innerH).toFixed(1)}` +
    ` L ${points[0].x.toFixed(1)} ${(padding.top + innerH).toFixed(1)} Z`
  return { width, height, padding, points, linePath, areaPath, max }
})

// ============ 付费转化漏斗（纯 SVG 渲染） ============
const funnel = computed(() => {
  const total = stats.value.user_count || 0
  const paid = Math.round((total * advanced.value.paid_conversion_rate) / 100) || 0
  const stages = [
    { label: '总用户', value: total, color: '#4f46e5' },
    { label: '付费用户', value: paid, color: '#10b981' }
  ]
  const max = Math.max(...stages.map((s) => s.value), 1)
  return stages.map((s, i) => {
    // 每段为梯形，宽度按比例缩短
    const w = Math.max((s.value / max) * 100, 5) // 至少 5% 宽度
    return { ...s, widthPercent: w, index: i }
  })
})
</script>

<template>
  <div class="dashboard">
    <h2 class="page-title">仪表盘</h2>
    <a-spin :spinning="loading">
      <div class="stats-grid">
        <div
          v-for="(card, index) in cards"
          :key="index"
          class="stat-card hover-shadow"
          :style="{ background: card.bg }"
        >
          <div class="stat-icon">
            <component :is="card.icon" />
          </div>
          <div class="stat-content">
            <div class="stat-title">{{ card.title }}</div>
            <div class="stat-value">
              {{ card.prefix || '' }}{{ card.value }}
            </div>
          </div>
        </div>
      </div>
    </a-spin>

    <!-- 高级运营指标卡片：DAU/MAU/ARPU/ARPPU/付费转化率/当日积分消耗 -->
    <a-spin :spinning="advancedLoading">
      <div class="advanced-grid">
        <div class="advanced-card">
          <div class="adv-title">DAU</div>
          <div class="adv-value">{{ advanced.dau }}</div>
          <div class="adv-desc">当日活跃用户</div>
        </div>
        <div class="advanced-card">
          <div class="adv-title">MAU</div>
          <div class="adv-value">{{ advanced.mau }}</div>
          <div class="adv-desc">当月活跃用户</div>
        </div>
        <div class="advanced-card">
          <div class="adv-title">ARPU</div>
          <div class="adv-value">¥{{ advanced.arpu }}</div>
          <div class="adv-desc">平均每用户收入</div>
        </div>
        <div class="advanced-card">
          <div class="adv-title">ARPPU</div>
          <div class="adv-value">¥{{ advanced.arppu }}</div>
          <div class="adv-desc">平均每付费用户收入</div>
        </div>
        <div class="advanced-card">
          <div class="adv-title">付费转化率</div>
          <div class="adv-value">{{ advanced.paid_conversion_rate }}%</div>
          <div class="adv-desc">付费用户 / 总用户</div>
        </div>
        <div class="advanced-card">
          <div class="adv-title">当日积分消耗</div>
          <div class="adv-value">{{ advanced.credits_consumed_today }}</div>
          <div class="adv-desc">本日累计消耗</div>
        </div>
      </div>
    </a-spin>

    <!-- 7 日积分消耗折线图（纯 SVG，避免引入新图表库） -->
    <div class="chart-card">
      <h3 class="chart-title">近 7 日积分消耗趋势</h3>
      <a-spin :spinning="advancedLoading">
        <div v-if="creditsChart" class="chart-wrap">
          <svg
            :viewBox="`0 0 ${creditsChart.width} ${creditsChart.height}`"
            preserveAspectRatio="none"
            class="line-chart"
          >
            <!-- Y 轴 + 网格线 -->
            <line
              :x1="creditsChart.padding.left"
              :y1="creditsChart.padding.top"
              :x2="creditsChart.padding.left"
              :y2="creditsChart.padding.top + (creditsChart.height - creditsChart.padding.top - creditsChart.padding.bottom)"
              stroke="#d1d5db"
            />
            <line
              :x1="creditsChart.padding.left"
              :y1="creditsChart.padding.top + (creditsChart.height - creditsChart.padding.top - creditsChart.padding.bottom)"
              :x2="creditsChart.width - creditsChart.padding.right"
              :y2="creditsChart.padding.top + (creditsChart.height - creditsChart.padding.top - creditsChart.padding.bottom)"
              stroke="#d1d5db"
            />
            <!-- 最大值标签 -->
            <text
              :x="creditsChart.padding.left - 6"
              :y="creditsChart.padding.top + 4"
              text-anchor="end"
              font-size="10"
              fill="#6b7280"
            >{{ creditsChart.max }}</text>
            <text
              :x="creditsChart.padding.left - 6"
              :y="creditsChart.padding.top + (creditsChart.height - creditsChart.padding.top - creditsChart.padding.bottom) + 4"
              text-anchor="end"
              font-size="10"
              fill="#6b7280"
            >0</text>
            <!-- 填充区域 -->
            <path :d="creditsChart.areaPath" fill="rgba(79, 70, 229, 0.15)" />
            <!-- 折线 -->
            <path :d="creditsChart.linePath" fill="none" stroke="#4f46e5" stroke-width="2" />
            <!-- 数据点 + 日期标签 -->
            <g v-for="(p, i) in creditsChart.points" :key="i">
              <circle :cx="p.x" :cy="p.y" r="3" fill="#4f46e5" />
              <text
                :x="p.x"
                :y="creditsChart.padding.top + (creditsChart.height - creditsChart.padding.top - creditsChart.padding.bottom) + 16"
                text-anchor="middle"
                font-size="10"
                fill="#6b7280"
              >{{ p.date.slice(5) }}</text>
              <text
                :x="p.x"
                :y="p.y - 8"
                text-anchor="middle"
                font-size="10"
                fill="#4f46e5"
                font-weight="600"
              >{{ p.count }}</text>
            </g>
          </svg>
        </div>
        <a-empty v-else description="暂无积分消耗数据" />
      </a-spin>
    </div>

    <!-- 付费转化漏斗（纯 SVG） + 留存率卡片 -->
    <div class="bottom-row">
      <div class="chart-card">
        <h3 class="chart-title">付费转化漏斗</h3>
        <a-spin :spinning="advancedLoading">
          <div class="funnel-wrap">
            <div v-for="(stage, i) in funnel" :key="i" class="funnel-row">
              <div class="funnel-label">{{ stage.label }}</div>
              <div class="funnel-bar-bg">
                <div
                  class="funnel-bar"
                  :style="{
                    width: stage.widthPercent + '%',
                    background: stage.color
                  }"
                >
                  <span class="funnel-value">{{ stage.value }} 人</span>
                </div>
              </div>
            </div>
            <p class="funnel-tip">
              总用户 → 付费用户，转化率 {{ advanced.paid_conversion_rate }}%
            </p>
          </div>
        </a-spin>
      </div>

      <!-- 留存率展示卡片 -->
      <div class="chart-card">
        <h3 class="chart-title">留存率（按注册日队列）</h3>
        <a-spin :spinning="advancedLoading">
          <div class="retention-grid">
            <div class="retention-card">
              <div class="ret-title">次日留存</div>
              <div class="ret-value">{{ advanced.retention_1d }}%</div>
              <div class="ret-desc">注册次日仍活跃用户占比</div>
            </div>
            <div class="retention-card">
              <div class="ret-title">7 日留存</div>
              <div class="ret-value">{{ advanced.retention_7d }}%</div>
              <div class="ret-desc">注册 7 日后仍活跃用户占比</div>
            </div>
            <div class="retention-card">
              <div class="ret-title">30 日留存</div>
              <div class="ret-value">{{ advanced.retention_30d }}%</div>
              <div class="ret-desc">注册 30 日后仍活跃用户占比</div>
            </div>
          </div>
        </a-spin>
      </div>
    </div>

    <div class="welcome-card">
      <h3 class="welcome-title">欢迎使用 Zhiyao Work 管理后台</h3>
      <p class="welcome-text">
        在这里您可以管理用户、会员、支付配置、模型提供商及配置等系统资源。
        请从左侧菜单选择需要管理的模块。
      </p>
    </div>
  </div>
</template>

<style scoped>
.dashboard {
  padding: 4px 0;
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 20px;
  margin: 24px 0;
}

.stat-card {
  border-radius: 12px;
  padding: 24px;
  color: #fff;
  display: flex;
  align-items: center;
  gap: 20px;
  min-height: 110px;
}

.stat-icon {
  font-size: 36px;
  background: rgba(255, 255, 255, 0.2);
  width: 64px;
  height: 64px;
  border-radius: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.stat-content {
  flex: 1;
}

.stat-title {
  font-size: 14px;
  opacity: 0.9;
  margin-bottom: 8px;
}

.stat-value {
  font-size: 30px;
  font-weight: 700;
  line-height: 1;
}

/* 高级指标卡片 */
.advanced-grid {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 16px;
  margin: 24px 0;
}

.advanced-card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 16px;
  text-align: center;
  transition: box-shadow 0.2s;
}

.advanced-card:hover {
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.06);
}

.adv-title {
  font-size: 13px;
  color: #6b7280;
  margin-bottom: 8px;
}

.adv-value {
  font-size: 22px;
  font-weight: 700;
  color: #111827;
  line-height: 1.2;
  margin-bottom: 6px;
}

.adv-desc {
  font-size: 11px;
  color: #9ca3af;
}

/* 图表卡片 */
.chart-card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 20px;
  margin-top: 24px;
}

.chart-title {
  font-size: 16px;
  font-weight: 600;
  color: #111827;
  margin: 0 0 16px;
}

.chart-wrap {
  width: 100%;
}

.line-chart {
  width: 100%;
  height: 220px;
  display: block;
}

/* 漏斗图 */
.bottom-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 20px;
}

.funnel-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.funnel-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.funnel-label {
  width: 80px;
  font-size: 13px;
  color: #4b5563;
  text-align: right;
}

.funnel-bar-bg {
  flex: 1;
  background: #f3f4f6;
  border-radius: 6px;
  overflow: hidden;
}

.funnel-bar {
  height: 32px;
  border-radius: 6px;
  color: #fff;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 600;
  min-width: 60px;
  transition: width 0.3s ease;
}

.funnel-value {
  white-space: nowrap;
}

.funnel-tip {
  margin: 8px 0 0;
  font-size: 12px;
  color: #6b7280;
}

/* 留存率卡片 */
.retention-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
}

.retention-card {
  background: linear-gradient(135deg, #f5f7ff 0%, #eef2ff 100%);
  border-radius: 10px;
  padding: 16px 12px;
  text-align: center;
}

.ret-title {
  font-size: 13px;
  color: #4b5563;
  margin-bottom: 8px;
}

.ret-value {
  font-size: 24px;
  font-weight: 700;
  color: #4f46e5;
  line-height: 1.2;
  margin-bottom: 6px;
}

.ret-desc {
  font-size: 11px;
  color: #6b7280;
}

.welcome-card {
  margin-top: 24px;
  padding: 32px;
  background: linear-gradient(135deg, #f5f6fa 0%, #eef0f6 100%);
  border-radius: 12px;
  border: 1px solid #e5e7eb;
}

.welcome-title {
  font-size: 18px;
  font-weight: 600;
  color: #111827;
  margin: 0 0 12px;
}

.welcome-text {
  font-size: 14px;
  color: #6b7280;
  margin: 0;
  line-height: 1.8;
}

@media (max-width: 1200px) {
  .advanced-grid {
    grid-template-columns: repeat(3, 1fr);
  }
  .bottom-row {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 992px) {
  .stats-grid {
    grid-template-columns: repeat(2, 1fr);
  }
  .advanced-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 576px) {
  .stats-grid {
    grid-template-columns: 1fr;
  }
  .advanced-grid {
    grid-template-columns: 1fr;
  }
  .retention-grid {
    grid-template-columns: 1fr;
  }
}
</style>
