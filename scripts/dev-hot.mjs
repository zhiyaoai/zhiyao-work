/**
 * dev:hot —— Electron 热开发模式
 *
 * 启动 Vite dev server + Electron（连接 dev server），前端代码改动经 HMR 实时生效，
 * 无需每次改动后重新 vite build（对比 dev:electron 每次全量构建 dist）。
 *
 * 流程：
 *   1. esbuild 编译 Electron 主进程/preload（main.ts 改动时需要，前端改动不需要）
 *   2. 启动 Vite dev server（5173，协议跟随 .env 的 VITE_DEV_HTTPS）
 *   3. 轮询等待 dev server 端口就绪（TCP 探测，与 HTTP/HTTPS 无关，规避自签证书问题）
 *   4. 启动 Electron 并设置 VITE_DEV_SERVER_URL，使其加载 dev server 而非 dist/index.html
 *   5. Electron 退出时自动关闭 Vite
 *
 * 用法：npm run dev:hot
 */
import { spawn, exec } from 'node:child_process'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const PORT = 5173

/** 从 .env / .env.local 读取布尔标志；process.env 优先 */
function readEnvFlag(key) {
  const fromProcess = process.env[key]
  if (fromProcess !== undefined) return fromProcess === 'true'
  for (const file of ['.env.local', '.env']) {
    const p = path.join(root, file)
    if (!fs.existsSync(p)) continue
    const m = fs.readFileSync(p, 'utf8').match(new RegExp(`^${key}=(.+)$`, 'm'))
    if (m) return m[1].trim() === 'true'
  }
  return false
}

/** 解析 dev server 地址：协议跟随 .env 的 VITE_DEV_HTTPS（默认 http） */
function resolveDevUrl() {
  const https = readEnvFlag('VITE_DEV_HTTPS')
  return `${https ? 'https' : 'http'}://localhost:${PORT}`
}

/** TCP 端口探测：与 HTTP/HTTPS 无关，避免自签证书导致 fetch 失败 */
function isPortOpen(port, host = 'localhost') {
  return new Promise((resolve) => {
    const sock = createConnection({ port, host })
    const done = (ok) => { sock.destroy(); resolve(ok) }
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

/** 轮询等待 Vite dev server 端口就绪（最多 maxTries × 500ms） */
async function waitForVite(maxTries = 60) {
  for (let i = 0; i < maxTries; i++) {
    if (await isPortOpen(PORT)) return true
    process.stdout.write('.')
    await delay(500)
  }
  return false
}

/** 用 node 直接运行本地脚本，避免 npx + shell（消除 DEP0190 警告，跨平台一致） */
function runNode(script, args = [], env = process.env) {
  return spawn(process.execPath, [path.join(root, script), ...args], {
    stdio: 'inherit',
    cwd: root,
    env,
  })
}

/** 杀掉进程及其子进程树（Windows 用 taskkill /T，其他平台用进程组） */
function killTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    exec(`taskkill /pid ${child.pid} /T /F`, () => {})
  } else {
    try { process.kill(-child.pid) } catch { child.kill() }
  }
}

async function main() {
  const DEV_URL = resolveDevUrl()

  // 0. 端口预检：5173 被残留进程占用时 Vite 会静默换端口（如 5174），
  //    而本脚本仍让 Electron 连 5173 → 连上残留旧实例（过期 deps 缓存 → 504 Outdated Optimize Dep）。
  //    提前失败并给出清理指引，杜绝端口错位。
  if (await isPortOpen(PORT)) {
    console.error(`[dev:hot] 端口 ${PORT} 已被占用（可能是上次异常退出的残留 Vite）。`)
    console.error(`[dev:hot] 请先终止占用进程后重试：`)
    console.error(`          Windows: netstat -ano | findstr :${PORT}  →  taskkill /pid <PID> /T /F`)
    process.exit(1)
  }

  // 1. 构建 Electron 主进程/preload（前端改动可跳过，但保留以确保 main.ts 最新）
  console.log('[dev:hot] 构建 Electron 主进程...')
  await new Promise((resolve, reject) => {
    const p = runNode('scripts/build-electron.mjs')
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`build-electron 失败 (${code})`))))
  })

  // 2. 启动 Vite dev server
  console.log(`[dev:hot] 启动 Vite dev server (${DEV_URL})...`)
  const vite = runNode('node_modules/vite/bin/vite.js')

  // 3. 等待 dev server 端口就绪
  process.stdout.write('[dev:hot] 等待 Vite 就绪')
  const ready = await waitForVite()
  if (!ready) {
    console.error('\n[dev:hot] Vite dev server 启动超时，请检查 5173 端口是否被占用')
    killTree(vite)
    process.exit(1)
  }
  console.log('\n[dev:hot] Vite 就绪，启动 Electron（HMR 模式）...')

  // 4. 启动 Electron，通过 VITE_DEV_SERVER_URL 连接 dev server（非 dist）
  const electron = runNode('node_modules/electron/cli.js', ['.'], {
    ...process.env,
    VITE_DEV_SERVER_URL: DEV_URL,
  })

  // 5. Electron 退出时清理 Vite，避免残留进程占用端口
  electron.on('close', (code) => {
    console.log(`[dev:hot] Electron 已退出 (${code})，关闭 Vite...`)
    killTree(vite)
    process.exit(code ?? 0)
  })
}

main().catch((e) => {
  console.error('[dev:hot] 错误:', e)
  process.exit(1)
})
