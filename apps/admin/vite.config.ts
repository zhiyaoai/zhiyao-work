import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { AntDesignVueResolver } from 'unplugin-vue-components/resolvers'
import path from 'path'

// Vite 配置：开发服务器端口 5174
// 后端地址在 .env 的 VITE_API_BASE_URL 中配置，直连后端（依赖后端 CORS）
export default defineConfig({
  plugins: [
    vue(),
    // 自动按需引入 Ant Design Vue 组件
    Components({
      resolvers: [
        AntDesignVueResolver({
          importStyle: false // css in js 模式，无需单独引入样式
        })
      ]
    })
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src')
    }
  },
  server: {
    port: 5174,
  }
})
