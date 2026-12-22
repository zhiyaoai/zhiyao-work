<script setup lang="ts">
// 邀请好友送积分配置 + 邀请关系列表
import { ref, reactive, onMounted, h } from 'vue'
import { message } from 'ant-design-vue'
import {
  ReloadOutlined,
  SaveOutlined,
  TeamOutlined,
  UserOutlined
} from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getInviteReward,
  updateInviteReward,
  getInviteStats,
  getInviteRelations
} from '@/api/operation'
import type {
  InviteRewardConfig,
  InviteRewardType,
  InviteStats,
  InviteRelation
} from '@/types'

const loading = ref(false)
const submitting = ref(false)
const listLoading = ref(false)

const form = reactive<InviteRewardConfig>({
  enabled: false,
  credits: 50,
  invited_credits: 0,
  reward_type: 'invite_only'
})

const rewardTypeOptions: { value: InviteRewardType; label: string; desc: string }[] = [
  {
    value: 'invite_only',
    label: '仅邀请',
    desc: '被邀请人注册成功后，立即发放邀请奖励'
  },
  {
    value: 'invite_and_purchase',
    label: '邀请 + 完成任意消费',
    desc: '被邀请人注册并完成首次消费后，才发放邀请奖励'
  }
]

// 统计与列表
const stats = ref<InviteStats>({
  total_relations: 0,
  rewarded: 0,
  pending: 0,
  total_credits_granted: 0
})

const pagination = reactive({
  current: 1,
  pageSize: 10,
  total: 0,
  showTotal: (total: number) => `共 ${total} 条`
})

const filterStatus = ref<string | undefined>(undefined)
const dataList = ref<InviteRelation[]>([])

const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '邀请人', key: 'inviter', width: 160 },
  { title: '被邀请人', key: 'invited', width: 160 },
  { title: '邀请码', dataIndex: 'invite_code', width: 120 },
  { title: '状态', key: 'status', width: 100 },
  { title: '已发积分', dataIndex: 'credits_granted', width: 100 },
  { title: '邀请时间', dataIndex: 'created_at', width: 170 },
  { title: '发放时间', dataIndex: 'rewarded_at', width: 170 }
]

async function fetchConfig() {
  loading.value = true
  try {
    const res = await getInviteReward()
    Object.assign(form, res.data)
  } finally {
    loading.value = false
  }
}

async function fetchStats() {
  try {
    const res = await getInviteStats()
    stats.value = res.data
  } catch {
    // ignore
  }
}

async function fetchList() {
  listLoading.value = true
  try {
    const res = await getInviteRelations({
      page: pagination.current,
      page_size: pagination.pageSize,
      status: filterStatus.value
    })
    dataList.value = res.data.items
    pagination.total = res.data.total
  } finally {
    listLoading.value = false
  }
}

async function handleSubmit() {
  if (form.enabled) {
    if (!form.credits || form.credits < 0) {
      message.warning('请填写有效的邀请人积分')
      return
    }
    if (!form.reward_type) {
      message.warning('请选择邀请方式')
      return
    }
  }
  submitting.value = true
  try {
    await updateInviteReward({ ...form })
    message.success('配置已保存')
  } finally {
    submitting.value = false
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

onMounted(() => {
  fetchConfig()
  fetchStats()
  fetchList()
})
</script>

<template>
  <div class="invite-reward-page">
    <div class="page-header">
      <h2 class="page-title">邀请好友送积分</h2>
      <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="fetchConfig">刷新</a-button>
    </div>

    <!-- 配置卡片 -->
    <a-spin :spinning="loading">
      <a-card class="config-card" :bordered="false">
        <template #title>
          <span><TeamOutlined /> 邀请奖励配置</span>
        </template>
        <template #extra>
          <span class="switch-label">启用</span>
          <a-switch v-model:checked="form.enabled" />
        </template>

        <a-alert
          v-if="!form.enabled"
          type="warning"
          show-icon
          banner
          message="当前未启用邀请奖励，邀请人将无法获得积分"
          style="margin-bottom: 16px"
        />

        <a-form layout="vertical" :disabled="!form.enabled">
          <a-row :gutter="24">
            <a-col :xs="24" :md="12">
              <a-form-item label="邀请方式" required>
                <a-radio-group v-model:value="form.reward_type">
                  <a-space direction="vertical">
                    <a-radio
                      v-for="opt in rewardTypeOptions"
                      :key="opt.value"
                      :value="opt.value"
                    >
                      <span class="reward-label">{{ opt.label }}</span>
                      <span class="reward-desc">{{ opt.desc }}</span>
                    </a-radio>
                  </a-space>
                </a-radio-group>
              </a-form-item>
            </a-col>
          </a-row>

          <a-row :gutter="24">
            <a-col :xs="24" :md="8">
              <a-form-item label="邀请人获得积分" required>
                <a-input-number
                  v-model:value="form.credits"
                  :min="0"
                  :max="100000"
                  :step="10"
                  style="width: 100%"
                />
                <div class="field-tip">被邀请人满足条件后，邀请人获得的积分数量</div>
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="8">
              <a-form-item label="被邀请人获得积分">
                <a-input-number
                  v-model:value="form.invited_credits"
                  :min="0"
                  :max="100000"
                  :step="10"
                  style="width: 100%"
                />
                <div class="field-tip">可选：被邀请人同时获得的奖励积分</div>
              </a-form-item>
            </a-col>
          </a-row>

          <a-alert type="info" show-icon banner>
            <template #message>规则说明</template>
            <ul class="rule-list">
              <li>邀请码基于用户 ID 实时生成，无需单独存储</li>
              <li>同一个被邀请人只能被邀请一次，不可重复奖励</li>
              <li>「仅邀请」模式：被邀请人注册成功即发放奖励</li>
              <li>「邀请+消费」模式：被邀请人首次消费后自动触发奖励发放</li>
              <li>前台个人中心展示用户的邀请码与邀请统计</li>
            </ul>
          </a-alert>
        </a-form>

        <div class="form-actions">
          <a-button type="primary" :icon="h(SaveOutlined)" :loading="submitting" @click="handleSubmit">
            保存配置
          </a-button>
        </div>
      </a-card>
    </a-spin>

    <!-- 邀请统计 -->
    <a-row :gutter="16" class="stats-row">
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="总邀请关系" :value="stats.total_relations" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="已发放奖励" :value="stats.rewarded" :value-style="{ color: '#10b981' }" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="待发放" :value="stats.pending" :value-style="{ color: '#f59e0b' }" />
        </a-card>
      </a-col>
      <a-col :xs="12" :md="6">
        <a-card class="stat-card" :bordered="false">
          <a-statistic title="累计发放积分" :value="stats.total_credits_granted" :value-style="{ color: '#4f46e5' }" />
        </a-card>
      </a-col>
    </a-row>

    <!-- 邀请关系列表 -->
    <a-card class="list-card" :bordered="false">
      <template #title>
        <span><UserOutlined /> 邀请关系列表</span>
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
            <a-select-option value="pending">待发放</a-select-option>
            <a-select-option value="rewarded">已发放</a-select-option>
          </a-select>
          <a-button :icon="h(ReloadOutlined)" :loading="listLoading" @click="fetchList">刷新</a-button>
        </a-space>
      </template>

      <a-table
        :columns="columns"
        :data-source="dataList"
        :loading="listLoading"
        :pagination="pagination"
        row-key="id"
        size="middle"
        @change="handleTableChange"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'inviter'">
            <span>{{ record.inviter_username || `用户#${record.inviter_user_id}` }}</span>
            <span class="user-id">#{{ record.inviter_user_id }}</span>
          </template>
          <template v-else-if="column.key === 'invited'">
            <span>{{ record.invited_username || `用户#${record.invited_user_id}` }}</span>
            <span class="user-id">#{{ record.invited_user_id }}</span>
          </template>
          <template v-else-if="column.key === 'status'">
            <a-tag v-if="record.status === 'rewarded'" color="green">已发放</a-tag>
            <a-tag v-else color="orange">待发放</a-tag>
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
  margin-bottom: 16px;
}

.page-title {
  font-size: 24px;
  font-weight: 600;
  margin: 0;
}

.config-card,
.list-card {
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
  margin-bottom: 16px;
}

.switch-label {
  margin-right: 8px;
  font-size: 13px;
  color: #6b7280;
}

.reward-label {
  font-weight: 600;
  margin-right: 8px;
}

.reward-desc {
  font-size: 12px;
  color: #9ca3af;
}

.field-tip {
  margin-top: 4px;
  font-size: 12px;
  color: #9ca3af;
}

.rule-list {
  margin: 8px 0 0;
  padding-left: 20px;
  font-size: 13px;
  color: #6b7280;
  line-height: 1.8;
}

.form-actions {
  margin-top: 16px;
  text-align: right;
}

.stats-row {
  margin-bottom: 16px;
}

.stat-card {
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.user-id {
  margin-left: 6px;
  font-size: 12px;
  color: #9ca3af;
}
</style>
