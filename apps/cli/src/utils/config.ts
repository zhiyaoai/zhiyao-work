/**
 * 配置管理 — 读写 ~/.zhiyaowrc
 * 存储：服务器地址、认证 token、用户信息
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

/** 配置文件路径 */
const CONFIG_PATH = join(homedir(), '.zhiyaowrc')

/**
 * 默认后端地址（本地开发）。
 * 连接其他部署时用 `zhiyaow config set server <url>` 覆盖。
 */
export const DEFAULT_SERVER = 'http://localhost:8000'

/** 配置文件结构 */
export interface ZhiyaoWorkConfig {
  /** 后端服务器地址 */
  server: string
  /** JWT access token */
  token: string | null
  /** 用户信息 */
  user: {
    id: number
    username: string
    email: string
    credits: number
  } | null
  /** 默认模型 ID */
  modelId: number | null
}

/** 默认配置 */
const DEFAULT_CONFIG: ZhiyaoWorkConfig = {
  server: DEFAULT_SERVER,
  token: null,
  user: null,
  modelId: null,
}

/** 读取配置文件 */
export function loadConfig(): ZhiyaoWorkConfig {
  if (!existsSync(CONFIG_PATH)) {
    return { ...DEFAULT_CONFIG }
  }
  try {
    let raw = readFileSync(CONFIG_PATH, 'utf-8')
    // 移除 UTF-8 BOM（PowerShell Set-Content -Encoding UTF8 会添加 BOM）
    if (raw.charCodeAt(0) === 0xfeff) {
      raw = raw.slice(1)
    }
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

/** 写入配置文件 */
export function saveConfig(config: Partial<ZhiyaoWorkConfig>): void {
  const current = loadConfig()
  const merged = { ...current, ...config }
  const dir = dirname(CONFIG_PATH)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf-8')
}

/** 获取当前配置（带默认值） */
export function getConfig(): ZhiyaoWorkConfig {
  return loadConfig()
}

/** 获取 API base URL */
export function getApiBase(): string {
  const config = loadConfig()
  return `${config.server}/api/client`
}

/** 检查是否已登录 */
export function isLoggedIn(): boolean {
  const config = loadConfig()
  return config.token !== null
}
