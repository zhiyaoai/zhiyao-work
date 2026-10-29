/**
 * patch-node-pty.mjs
 * 移除 node-pty 的 binding.gyp 中的 Spectre 缓解库要求，
 * 避免在缺少 Spectre 库的 Visual Studio Build Tools 上编译失败。
 * SpectreMitigation 仅是安全加固选项，移除后不影响功能。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const bindingGypPath = path.resolve(__dirname, '..', 'node_modules', 'node-pty', 'binding.gyp')

if (!fs.existsSync(bindingGypPath)) {
  console.log('[patch-node-pty] binding.gyp 不存在，跳过')
  process.exit(0)
}

let content = fs.readFileSync(bindingGypPath, 'utf8')

if (!content.includes('SpectreMitigation')) {
  console.log('[patch-node-pty] 已应用过补丁，跳过')
  process.exit(0)
}

content = content.replace(
  /        'msvs_configuration_attributes':\s*\{\s*\n\s*'SpectreMitigation':\s*'Spectre'\s*\n\s*\},\s*\n/s,
  ''
)

fs.writeFileSync(bindingGypPath, content, 'utf8')
console.log('[patch-node-pty] 已移除 SpectreMitigation 要求')
