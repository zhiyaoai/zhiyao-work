/**
 * Electron 主进程/preload 构建脚本
 * 使用 esbuild 编译 TypeScript -> JavaScript
 */
import esbuild from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

// 应用版本号（package.json version）：注入 preload（desktopAPI.appVersion）
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'))
const appVersion = pkg.version || '0.0.0'

async function build() {
  await esbuild.build({
    entryPoints: [path.join(root, 'electron/main.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: path.join(root, 'dist-electron/main.mjs'),
    // electron-updater 为重 CJS 包（fs-extra/graceful-fs 等 require Node 内建模块），
    // 打进 ESM bundle 后动态 require 失效（"Dynamic require of fs is not supported"），
    // 标 external 走运行时从 node_modules 解析（asar 内随包分发）
    external: ['electron', 'node-pty', 'electron-updater'],
  })

  await esbuild.build({
    entryPoints: [path.join(root, 'electron/preload.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: path.join(root, 'dist-electron/preload.cjs'),
    external: ['electron'],
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
  })

  console.log(`Electron main/preload 构建完成（v${appVersion}）`)
}

build().catch((e) => {
  console.error(e)
  process.exit(1)
})
