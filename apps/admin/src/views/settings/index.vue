<script setup lang="ts">
// 系统设置页：信息展示
import { computed } from 'vue'
import { useAuthStore } from '@/store/auth'
import { InfoCircleOutlined } from '@ant-design/icons-vue'

const authStore = useAuthStore()
const user = computed(() => authStore.user)

// 系统信息列表
const systemInfo = [
  { label: '系统名称', value: 'Zhiyao Work 管理后台' },
  { label: '系统版本', value: 'v1.0.0' },
  { label: '后端地址', value: 'http://localhost:8000' },
  { label: '前端地址', value: 'http://localhost:5174' },
  { label: '运行环境', value: 'development' }
]
</script>

<template>
  <div class="settings-page">
    <h2 class="page-title">系统设置</h2>

    <a-row :gutter="24" class="settings-row">
      <!-- 当前用户信息 -->
      <a-col :xs="24" :lg="12">
        <a-card title="当前用户信息" class="settings-card">
          <a-descriptions :column="1" bordered size="small">
            <a-descriptions-item label="用户ID">{{ user?.id || '-' }}</a-descriptions-item>
            <a-descriptions-item label="用户名">{{ user?.username || '-' }}</a-descriptions-item>
            <a-descriptions-item label="邮箱">{{ user?.email || '-' }}</a-descriptions-item>
            <a-descriptions-item label="角色">
              <a-tag color="purple">{{ user?.is_admin ? '管理员' : '普通用户' }}</a-tag>
            </a-descriptions-item>
          </a-descriptions>
        </a-card>
      </a-col>

      <!-- 系统信息 -->
      <a-col :xs="24" :lg="12">
        <a-card title="系统信息" class="settings-card">
          <a-descriptions :column="1" bordered size="small">
            <a-descriptions-item
              v-for="item in systemInfo"
              :key="item.label"
              :label="item.label"
            >
              {{ item.value }}
            </a-descriptions-item>
          </a-descriptions>
        </a-card>
      </a-col>
    </a-row>

    <!-- 提示信息 -->
    <a-alert
      class="settings-alert"
      type="info"
      show-icon
    >
      <template #message>
        <span><InfoCircleOutlined /> 提示</span>
      </template>
      <p class="alert-text">
        系统设置功能正在开发中。如需修改更多配置，请联系系统管理员或直接修改后端配置文件。
      </p>
    </a-alert>
  </div>
</template>

<style scoped>
.settings-row {
  margin-top: 24px;
}

.settings-card {
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.settings-alert {
  margin-top: 24px;
  border-radius: 8px;
}

.alert-text {
  margin: 8px 0 0;
  line-height: 1.6;
}
</style>
