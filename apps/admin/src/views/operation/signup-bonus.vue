<script setup lang="ts">
// 注册送积分配置
import { ref, reactive, onMounted, h } from 'vue'
import { message } from 'ant-design-vue'
import { ReloadOutlined, SaveOutlined, GiftOutlined } from '@ant-design/icons-vue'
import { getSignupBonus, updateSignupBonus } from '@/api/operation'
import type { SignupBonusConfig } from '@/types'

const loading = ref(false)
const submitting = ref(false)

const form = reactive<SignupBonusConfig>({
  enabled: false,
  credits: 100
})

async function fetchData() {
  loading.value = true
  try {
    const res = await getSignupBonus()
    form.enabled = res.data.enabled
    form.credits = res.data.credits
  } finally {
    loading.value = false
  }
}

async function handleSubmit() {
  if (form.enabled && (!form.credits || form.credits < 0)) {
    message.warning('请填写有效的积分数量')
    return
  }
  submitting.value = true
  try {
    await updateSignupBonus({ ...form })
    message.success('配置已保存')
  } finally {
    submitting.value = false
  }
}

onMounted(fetchData)
</script>

<template>
  <div class="signup-bonus-page">
    <div class="page-header">
      <h2 class="page-title">注册送积分</h2>
      <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="fetchData">刷新</a-button>
    </div>

    <a-spin :spinning="loading">
      <a-card class="config-card" :bordered="false">
        <template #title>
          <span><GiftOutlined /> 注册送积分配置</span>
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
          message="当前未启用注册送积分，新用户注册不会获得赠送积分"
          style="margin-bottom: 16px"
        />

        <a-form layout="vertical" :disabled="!form.enabled">
          <a-row :gutter="24">
            <a-col :xs="24" :md="8">
              <a-form-item label="赠送积分数量" required>
                <a-input-number
                  v-model:value="form.credits"
                  :min="0"
                  :max="100000"
                  :step="10"
                  style="width: 100%"
                  placeholder="如 100"
                />
                <div class="field-tip">每个新用户注册成功后，自动发放此数量的积分</div>
              </a-form-item>
            </a-col>
          </a-row>

          <a-alert type="info" show-icon banner>
            <template #message>规则说明</template>
            <ul class="rule-list">
              <li>仅对新注册用户发放一次，不可重复领取</li>
              <li>积分发放记录在用户的积分变动记录中，来源为「系统赠送」</li>
              <li>关闭后，新注册用户将不再获得注册奖励；已发放的积分不会回收</li>
            </ul>
          </a-alert>
        </a-form>
      </a-card>

      <div class="form-actions">
        <a-button type="primary" :icon="h(SaveOutlined)" :loading="submitting" @click="handleSubmit">
          保存配置
        </a-button>
      </div>
    </a-spin>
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

.config-card {
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.switch-label {
  margin-right: 8px;
  font-size: 13px;
  color: #6b7280;
}

.field-tip {
  margin-top: 4px;
  font-size: 12px;
  color: #9ca3af;
  line-height: 1.5;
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
</style>
