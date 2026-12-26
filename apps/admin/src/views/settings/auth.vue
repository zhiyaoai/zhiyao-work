<script setup lang="ts">
// 注册登录管理：邮箱 / GitHub / 手机验证码
import { ref, reactive, onMounted, h } from 'vue'
import { message } from 'ant-design-vue'
import { ReloadOutlined, SaveOutlined } from '@ant-design/icons-vue'
import { getAuthMethods, updateAuthMethods } from '@/api/operation'
import type { AuthMethodsConfig } from '@/types'

const loading = ref(false)
const submitting = ref(false)

const form = reactive<AuthMethodsConfig>({
  email: {
    enabled: true,
    smtp_host: '',
    smtp_port: 465,
    smtp_username: '',
    smtp_password: '',
    smtp_from_email: '',
    smtp_use_ssl: true,
  },
  github: { enabled: false, client_id: '', client_secret: '' },
  phone: {
    enabled: false,
    sms_provider: '',
    sms_api_key: '',
    sms_api_secret: '',
    sms_sign_name: '',
    sms_template_code: ''
  }
})

// 短信服务商选项
const smsProviderOptions = [
  { value: 'aliyun', label: '阿里云短信' },
  { value: 'tencent', label: '腾讯云短信' },
  { value: 'huawei', label: '华为云短信' }
]

async function fetchData() {
  loading.value = true
  try {
    const res = await getAuthMethods()
    const data = res.data
    // 合并 email 配置（兼容旧数据缺少 SMTP 字段的情况）
    form.email = {
      enabled: data.email?.enabled ?? true,
      smtp_host: data.email?.smtp_host ?? '',
      smtp_port: data.email?.smtp_port ?? 465,
      smtp_username: data.email?.smtp_username ?? '',
      smtp_password: data.email?.smtp_password ?? '',
      smtp_from_email: data.email?.smtp_from_email ?? '',
      smtp_use_ssl: data.email?.smtp_use_ssl ?? true,
    }
    form.github = { ...data.github }
    form.phone = { ...data.phone }
  } finally {
    loading.value = false
  }
}

async function handleSubmit() {
  submitting.value = true
  try {
    // 启用 GitHub 时校验必填项
    if (form.github.enabled && (!form.github.client_id || !form.github.client_secret)) {
      message.warning('启用 GitHub 登录需填写 Client ID 与 Client Secret')
      submitting.value = false
      return
    }
    // 启用邮箱验证码时校验 SMTP 配置
    if (form.email.enabled) {
      if (!form.email.smtp_host || !form.email.smtp_username) {
        message.warning('启用邮箱登录需填写 SMTP 服务器地址与用户名')
        submitting.value = false
        return
      }
      if (!form.email.smtp_password) {
        message.warning('启用邮箱登录需填写 SMTP 密码或授权码')
        submitting.value = false
        return
      }
    }
    // 启用手机验证码时校验必填项
    if (form.phone.enabled) {
      if (!form.phone.sms_provider) {
        message.warning('请选择短信服务商')
        submitting.value = false
        return
      }
      if (!form.phone.sms_api_key || !form.phone.sms_api_secret) {
        message.warning('启用手机验证码登录需填写短信 API Key / Secret')
        submitting.value = false
        return
      }
      if (!form.phone.sms_sign_name || !form.phone.sms_template_code) {
        message.warning('请填写短信签名与模板代码')
        submitting.value = false
        return
      }
    }
    await updateAuthMethods({
      email: { ...form.email },
      github: { ...form.github },
      phone: { ...form.phone }
    })
    message.success('配置已保存')
  } finally {
    submitting.value = false
  }
}

onMounted(fetchData)
</script>

<template>
  <div class="auth-settings-page">
    <div class="page-header">
      <h2 class="page-title">注册登录管理</h2>
      <a-button :icon="h(ReloadOutlined)" :loading="loading" @click="fetchData">刷新</a-button>
    </div>

    <a-spin :spinning="loading">
      <a-form layout="vertical" class="auth-form">
        <!-- 邮箱验证码注册登录 -->
        <a-card class="auth-card" title="邮箱验证码注册登录" :bordered="false">
          <template #extra>
            <a-switch v-model:checked="form.email.enabled" />
          </template>
          <a-alert type="info" show-icon banner>
            <template #message>用户名 + 邮箱 + 验证码登录（去除密码）</template>
            <p class="card-tip">用户输入用户名和邮箱，系统发送验证码到邮箱，输入验证码完成登录/注册。未注册邮箱自动创建账号。</p>
          </a-alert>
          <a-divider class="config-divider" />
          <div class="config-section-title">SMTP 发邮配置</div>
          <a-row :gutter="24">
            <a-col :xs="24" :md="12">
              <a-form-item label="SMTP 服务器" required>
                <a-input
                  v-model:value="form.email.smtp_host"
                  placeholder="如 smtp.qq.com"
                  :disabled="!form.email.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="SMTP 端口" required>
                <a-input-number
                  v-model:value="form.email.smtp_port"
                  placeholder="SSL 通常 465，TLS 通常 587"
                  :min="1"
                  :max="65535"
                  style="width: 100%"
                  :disabled="!form.email.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="SMTP 用户名" required>
                <a-input
                  v-model:value="form.email.smtp_username"
                  placeholder="通常为发邮邮箱地址"
                  :disabled="!form.email.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="SMTP 密码 / 授权码" required>
                <a-input-password
                  v-model:value="form.email.smtp_password"
                  placeholder="邮箱登录密码或 SMTP 授权码"
                  :disabled="!form.email.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="发件人邮箱">
                <a-input
                  v-model:value="form.email.smtp_from_email"
                  placeholder="不填则使用 SMTP 用户名"
                  :disabled="!form.email.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="加密方式">
                <a-radio-group v-model:value="form.email.smtp_use_ssl" :disabled="!form.email.enabled">
                  <a-radio :value="true">SSL（端口 465）</a-radio>
                  <a-radio :value="false">STARTTLS（端口 587）</a-radio>
                </a-radio-group>
              </a-form-item>
            </a-col>
          </a-row>
          <a-alert v-if="!form.email.smtp_host" type="warning" show-icon banner style="margin-top: 8px">
            <template #message>开发模式：未配置 SMTP 服务器时，验证码直接返回在接口响应中供测试</template>
          </a-alert>
        </a-card>

        <!-- GitHub 登录 -->
        <a-card class="auth-card" title="GitHub 注册登录" :bordered="false">
          <template #extra>
            <a-switch v-model:checked="form.github.enabled" />
          </template>
          <a-row :gutter="24">
            <a-col :xs="24" :md="12">
              <a-form-item label="Client ID" required>
                <a-input
                  v-model:value="form.github.client_id"
                  placeholder="GitHub OAuth App Client ID"
                  :disabled="!form.github.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="Client Secret" required>
                <a-input-password
                  v-model:value="form.github.client_secret"
                  placeholder="GitHub OAuth App Client Secret"
                  :disabled="!form.github.enabled"
                />
              </a-form-item>
            </a-col>
          </a-row>
          <a-alert type="info" show-icon banner>
            <template #message>仅 GitHub 登录：用户授权 GitHub 账号后即可登录</template>
            <p class="card-tip">
              在 GitHub 创建 OAuth App，回调地址请填写后端 <code>/api/auth/github/callback</code>
            </p>
          </a-alert>
        </a-card>

        <!-- 手机验证码登录 -->
        <a-card class="auth-card" title="手机验证码注册登录" :bordered="false">
          <template #extra>
            <a-switch v-model:checked="form.phone.enabled" />
          </template>
          <a-row :gutter="24">
            <a-col :xs="24" :md="12">
              <a-form-item label="短信服务商" required>
                <a-select
                  v-model:value="form.phone.sms_provider"
                  placeholder="请选择短信服务商"
                  :options="smsProviderOptions"
                  :disabled="!form.phone.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="短信签名" required>
                <a-input
                  v-model:value="form.phone.sms_sign_name"
                  placeholder="短信签名，如 Zhiyao Work"
                  :disabled="!form.phone.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="API Key" required>
                <a-input
                  v-model:value="form.phone.sms_api_key"
                  placeholder="短信服务商 API Key"
                  :disabled="!form.phone.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="API Secret" required>
                <a-input-password
                  v-model:value="form.phone.sms_api_secret"
                  placeholder="短信服务商 API Secret"
                  :disabled="!form.phone.enabled"
                />
              </a-form-item>
            </a-col>
            <a-col :xs="24" :md="12">
              <a-form-item label="短信模板代码" required>
                <a-input
                  v-model:value="form.phone.sms_template_code"
                  placeholder="如 SMS_123456789"
                  :disabled="!form.phone.enabled"
                />
              </a-form-item>
            </a-col>
          </a-row>
        </a-card>

        <!-- 操作按钮 -->
        <div class="form-actions">
          <a-button type="primary" :icon="h(SaveOutlined)" :loading="submitting" @click="handleSubmit">
            保存配置
          </a-button>
        </div>
      </a-form>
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

.auth-card {
  margin-bottom: 16px;
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.card-tip {
  margin: 8px 0 0;
  line-height: 1.6;
  font-size: 13px;
  color: #6b7280;
}

.card-tip code {
  background: #f3f4f6;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 12px;
  color: #4f46e5;
}

.config-divider {
  margin: 16px 0 8px;
}

.config-section-title {
  font-size: 14px;
  font-weight: 500;
  color: #374151;
  margin-bottom: 16px;
}

.form-actions {
  margin-top: 16px;
  text-align: right;
}
</style>
