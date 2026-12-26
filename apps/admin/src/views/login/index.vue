<script setup lang="ts">
// 登录页（Zhiyao Work 管理后台）：简约高级风——深空底 + 玻璃拟态卡片 + 单色品牌点缀
import { ref, reactive } from 'vue'
import { useRouter } from 'vue-router'
import { message } from 'ant-design-vue'
import { UserOutlined, LockOutlined } from '@ant-design/icons-vue'
import { useAuthStore } from '@/store/auth'
import type { LoginRequest } from '@/types'

const router = useRouter()
const authStore = useAuthStore()

const loading = ref(false)
const formRef = ref()

const form = reactive<LoginRequest>({
  username: '',
  password: ''
})

const rules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' },
    { min: 6, message: '密码至少 6 位', trigger: 'blur' }
  ]
}

async function handleLogin() {
  try {
    await formRef.value.validate()
    loading.value = true
    await authStore.login(form)
    message.success('登录成功')
    router.push('/dashboard')
  } catch (err: any) {
    if (err?.errorFields) return
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="login-container">
    <!-- 背景装饰：细网格 + 双光晕 -->
    <div class="bg-grid"></div>
    <div class="glow glow-a"></div>
    <div class="glow glow-b"></div>

    <div class="login-card">
      <div class="login-header">
        <div class="login-logo">zy</div>
        <h1 class="login-title">Zhiyao Work 管理后台</h1>
        <p class="login-subtitle">工作台 · 内容 · 会员 · 模型</p>
      </div>
      <a-form
        ref="formRef"
        :model="form"
        :rules="rules"
        layout="vertical"
        @finish="handleLogin"
      >
        <a-form-item name="username">
          <a-input
            v-model:value="form.username"
            size="large"
            placeholder="用户名"
            allow-clear
            @pressEnter="handleLogin"
          >
            <template #prefix><UserOutlined style="color: #64748b" /></template>
          </a-input>
        </a-form-item>
        <a-form-item name="password">
          <a-input-password
            v-model:value="form.password"
            size="large"
            placeholder="密码"
            allow-clear
            @pressEnter="handleLogin"
          >
            <template #prefix><LockOutlined style="color: #64748b" /></template>
          </a-input-password>
        </a-form-item>
        <a-form-item>
          <a-button
            type="primary"
            html-type="submit"
            size="large"
            block
            :loading="loading"
            class="login-btn"
          >
            登 录
          </a-button>
        </a-form-item>
      </a-form>
      <div class="login-footer">
        <span>Zhiyao Work · 管理控制台</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.login-container {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0b0f1a;
  position: relative;
  overflow: hidden;
}

/* 细网格底纹：低调的科技感 */
.bg-grid {
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(rgba(148, 163, 184, 0.05) 1px, transparent 1px),
    linear-gradient(90deg, rgba(148, 163, 184, 0.05) 1px, transparent 1px);
  background-size: 44px 44px;
  mask-image: radial-gradient(ellipse 70% 60% at 50% 45%, #000 30%, transparent 75%);
  -webkit-mask-image: radial-gradient(ellipse 70% 60% at 50% 45%, #000 30%, transparent 75%);
}

/* 双光晕：品牌紫 + 冷青，缓慢呼吸 */
.glow {
  position: absolute;
  width: 560px;
  height: 560px;
  border-radius: 50%;
  filter: blur(120px);
  opacity: 0.22;
  animation: breathe 9s ease-in-out infinite;
}
.glow-a {
  background: #6366f1;
  top: -180px;
  left: -140px;
}
.glow-b {
  background: #06b6d4;
  bottom: -200px;
  right: -140px;
  animation-delay: 4.5s;
}
@keyframes breathe {
  0%, 100% { opacity: 0.16; transform: scale(1); }
  50% { opacity: 0.28; transform: scale(1.08); }
}

.login-card {
  width: 392px;
  padding: 44px 40px 28px;
  background: rgba(17, 24, 39, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.14);
  border-radius: 18px;
  box-shadow:
    0 24px 64px rgba(0, 0, 0, 0.45),
    inset 0 1px 0 rgba(255, 255, 255, 0.05);
  backdrop-filter: blur(16px);
  position: relative;
  z-index: 1;
}

.login-header {
  text-align: center;
  margin-bottom: 30px;
}

.login-logo {
  width: 52px;
  height: 52px;
  margin: 0 auto 16px;
  border-radius: 14px;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  color: #fff;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.5px;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 8px 24px rgba(99, 102, 241, 0.35);
}

.login-title {
  font-size: 21px;
  font-weight: 600;
  color: #f1f5f9;
  margin: 0 0 6px;
  letter-spacing: 0.5px;
}

.login-subtitle {
  font-size: 12.5px;
  color: #64748b;
  margin: 0;
  letter-spacing: 2px;
}

/* 输入框暗色适配 */
.login-card :deep(.ant-input-affix-wrapper) {
  background: rgba(15, 23, 42, 0.6);
  border-color: rgba(148, 163, 184, 0.18);
  border-radius: 10px;
}
.login-card :deep(.ant-input-affix-wrapper:hover),
.login-card :deep(.ant-input-affix-wrapper-focused) {
  border-color: #6366f1;
}
.login-card :deep(.ant-input) {
  background: transparent;
  color: #e2e8f0;
}
.login-card :deep(.ant-input::placeholder),
.login-card :deep(.ant-input-password-icon) {
  color: #475569;
}
.login-card :deep(.ant-form-item-label > label) {
  color: #94a3b8;
}

.login-btn {
  height: 44px;
  font-size: 15px;
  font-weight: 500;
  letter-spacing: 4px;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  border: none;
  border-radius: 10px;
  box-shadow: 0 6px 18px rgba(99, 102, 241, 0.35);
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}
.login-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 8px 22px rgba(99, 102, 241, 0.45);
}

.login-footer {
  text-align: center;
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid rgba(148, 163, 184, 0.1);
  font-size: 11.5px;
  color: #475569;
  letter-spacing: 1px;
}
</style>
