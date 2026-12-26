import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'
import path from 'node:path'

// Zhiyao Work 配置
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // 代理目标：从 .env 读取，未配置时用 OpenAI 官方地址兜底
  // （实际转发目标由请求头 X-Target-BaseURL 动态决定，这里只是默认值）
  const llmBaseUrl = env.VITE_DEFAULT_LLM_BASE_URL || 'https://api.openai.com/v1'
  const proxyTarget = llmBaseUrl.replace(/\/v1\/?$/, '')

  // HTTPS 开关：开启后 dev server 用自签证书，使局域网 IP 也成为"安全上下文"，
  // 从而让 File System Access API（showDirectoryPicker）在局域网浏览器可用。
  // 后端 API 经 /api 代理转发，规避 HTTPS 页面直连 HTTP 后端的混合内容拦截。
  const devHttps = env.VITE_DEV_HTTPS === 'true'

  // 后端 API 代理目标：剥离 .env 中 VITE_API_BASE_URL 的尾部 /api，默认 localhost:8000。
  // Vite 与后端通常同机部署，Node 侧直连 localhost 无浏览器限制。
  const apiRawBase = (env.VITE_API_BASE_URL || 'http://localhost:8000').replace(/\/api\/?$/, '')

  return {
    base: mode === 'production' ? './' : '/',
    plugins: [react(), ...(devHttps ? [basicSsl()] : [])],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      host: true,
      port: 5173,
      strictPort: false,
      watch: {
        // 安全网：忽略可能出现在项目内的 Electron 运行时数据目录。
        // 主修复在 electron/main.ts 中已将 userData 移至 ~/.zhiyaow-dev-data
        // （项目根目录外），chokidar 不会扫描到它。此处保留函数式 ignored
        // 作为额外保护，防止意外在项目内创建 .electron-data 目录时触发
        // EBUSY 崩溃（Electron 锁定的 Cookies/leveldb 文件无法被 fs.watch）。
        ignored: [(testString: string) => testString.includes('.electron-data')],
      },
      proxy: {
        // 后端 API 代理：前端用相对路径 /api/... 请求（同源），
        // 由 Vite 转发到 HTTP 后端，规避 HTTPS 页面直连 HTTP 后端的混合内容拦截，
        // 也免去跨域 CORS / 自签证书校验问题。
        '/api': {
          target: apiRawBase,
          changeOrigin: true,
          secure: false,
        },
        // LLM 代理：绕过浏览器 CORS 和 API 提供商的 CSRF 校验
        // 通过 X-Target-BaseURL 请求头支持动态 target
        '/llm-proxy': {
          target: proxyTarget, // 默认 target
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/llm-proxy/, ''),
          secure: false,
          // 使用 router 动态选择 target，根据请求头 X-Target-BaseURL
          router: (req: { headers: Record<string, string | string[] | undefined> }) => {
            const target = req.headers['x-target-baseurl']
            return target || proxyTarget
          },
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq, req) => {
              // 从请求头获取目标 URL，动态设置 Origin 和 Referer
              const target = req.headers['x-target-baseurl'] || proxyTarget
              proxyReq.setHeader('Origin', target)
              proxyReq.setHeader('Referer', target + '/')
              proxyReq.setHeader('Host', new URL(target).host)
              // 移除自定义头，不转发给 API
              proxyReq.removeHeader('x-target-baseurl')
            })
          },
        },
      },
    },
    build: {
      target: 'esnext',
      chunkSizeWarningLimit: 1500,
      rollupOptions: {
        output: {
          // P1-3：js-tiktoken 单独分包（~300KB encoding 数据）——避免影响首屏
          manualChunks(id: string) {
            if (id.includes('js-tiktoken') || id.includes('node_modules/.pnpm/js-tiktoken')) {
              return 'vendor-tiktoken'
            }
          },
        },
      },
    },
    optimizeDeps: {
      esbuildOptions: {
        target: 'esnext',
      },
    },
  }
})
