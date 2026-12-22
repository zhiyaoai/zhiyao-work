<script setup lang="ts">
// 应用根组件
import { ConfigProvider } from 'ant-design-vue'
import zhCN from 'ant-design-vue/es/locale/zh_CN'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'

dayjs.locale('zh-cn')
</script>

<template>
  <ConfigProvider :locale="zhCN" :theme="{ token: { borderRadius: 8, colorPrimary: '#4f46e5' } }">
    <router-view />
  </ConfigProvider>
</template>
