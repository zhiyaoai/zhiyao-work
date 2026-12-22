<script setup lang="ts">
// 更新推送管理（系统设置 → 更新推送）：提示型版本推送
// 客户端启动 + 每 24h 轮询 /api/client/version/latest，发现新版本弹窗引导跳转下载页手动安装
import { ref, reactive, onMounted, h } from 'vue'
import { message } from 'ant-design-vue'
import { ReloadOutlined, SaveOutlined, CloudUploadOutlined } from '@ant-design/icons-vue'
import { getClientUpdate, updateClientUpdate } from '@/api/operation'
import type { ClientUpdateConfig } from '@/types'

const loading = ref(false)
const submitting = ref(false)

const form = reactive<ClientUpdateConfig>({
  enabled: false,
  latest_version: '',
  download_url: '',
  notes: '',
  force: false
})

async function fetchData() {
  loading.value = true
  try {
    const res = await getClientUpdate()
    Object.assign(form, res.data)
  } finally {
    loading.value = false
  }
}

async function handleSubmit() {
  if (form.enabled) {
    if (!form.latest_version) {
      message.warning('启用推送前需填写最新版本号')
      return
    }
    if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(form.latest_version)) {
      message.warning('版本号需符合 semver 格式，如 0.2.0')
      return
    }
    if (form.download_url && !/^https?:\/\//.test(form.download_url)) {
      message.warning('下载地址必须以 http:// 或 https:// 开头')
      return
    }
  }
  submitting.value = true
  try {
    await updateClientUpdate({ ...form })
    message.success('配置已保存')
  } finally {
    submitting.value = false
  }
}

onMounted(fetchData)
</script>

<template>
  <div class="client-update-page">
    <div class="page-header">
      <h2 class="page-title">更新推送</h2>
      <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="fetchData">刷新</a-button>
    </div>

    <a-spin :spinning="loading">
      <a-card class="config-card" :bordered="false">
        <template #title>
          <span><CloudUploadOutlined /> 客户端更新推送配置</span>
        </template>
        <template #extra>
          <span class="switch-label">启用推送</span>
          <a-switch v-model:checked="form.enabled" />
        </template>

        <a-alert
          v-if="!form.enabled"
          type="warning"
          show-icon
          banner
          message="当前未启用更新推送，桌面客户端不会检查新版本"
          style="margin-bottom: 16px"
        />
        <a-alert
          v-if="form.force"
          type="error"
          show-icon
          banner
          message="强推模式已开启：版本低于最新版的客户端将弹出不可关闭的更新弹窗，请确认版本已正式发布后再使用"
          style="margin-bottom: 16px"
        />

        <a-form layout="vertical">
          <a-row :gutter="24">
            <a-col :xs="24" :md="8">
              <a-form-item label="最新版本号" required>
                <a-input
                  v-model:value="form.latest_version"
                  placeholder="如 0.2.0（semver 格式）"
                  :disabled="!form.enabled"
                />
                <div class="field-tip">客户端版本低于此值时提示更新（semver 比较，忽略预发布后缀）</div>
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="16">
              <a-form-item label="下载页地址">
                <a-input
                  v-model:value="form.download_url"
                  placeholder="https://（留空则客户端只提示不显示下载按钮）"
                  :disabled="!form.enabled"
                />
                <div class="field-tip">更新弹窗中的「前往下载」按钮跳转此地址；网页版受限功能提示也会使用它</div>
              </a-form-item>
            </a-col>
          </a-row>

          <a-form-item label="更新说明">
            <a-textarea
              v-model:value="form.notes"
              :rows="4"
              placeholder="本次更新内容，客户端更新弹窗正文展示（支持换行）"
              :disabled="!form.enabled"
            />
          </a-form-item>

          <a-form-item>
            <a-checkbox v-model:checked="form.force" :disabled="!form.enabled">
              强推模式（低于最新版的客户端弹窗不可关闭，必须前往下载）
            </a-checkbox>
          </a-form-item>

          <a-alert type="info" show-icon banner>
            <template #message>规则说明</template>
            <ul class="rule-list">
              <li>推送为提示型：客户端引导用户跳转下载页手动下载安装，不做应用内自动更新</li>
              <li>客户端启动时检查一次，之后每 24 小时轮询一次；后台改配置后最长 24h 生效</li>
              <li>版本号比较为 semver 主版本比较：0.2.0 &gt; 0.1.9；预发布后缀（如 0.2.0-beta.1）被忽略</li>
              <li>关闭推送只影响后续检查，已弹出的客户端提示不受影响</li>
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
