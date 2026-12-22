/**
 * 命令沙箱环境变量过滤器（P-2 · 安全增强）
 *
 * AI 通过 PTY 执行命令时，进程会继承主进程的全部环境变量。
 * 这意味着后端 .env 中的 API Key、MCP 加密密钥、数据库密码等
 * 敏感信息都可能通过 `printenv`、`echo $VAR` 等命令泄露给 AI。
 *
 * 本模块构建一个"最小权限环境"：仅保留命令执行必需的环境变量，
 * 移除所有敏感变量，防止 AI 通过环境变量读取密钥或修改系统配置。
 *
 * 策略：
 * - 白名单优先：仅保留 PATH、HOME、USER、LANG、TERM 等基础变量
 * - 黑名单兜底：显式移除含 KEY/SECRET/TOKEN/PASSWORD 的变量
 * - 注入工作目录相关变量：PWD、项目根目录
 */

/** 必须保留的环境变量白名单（命令执行必需） */
const ENV_WHITELIST = new Set([
  // === 路径与系统 ===
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SHELL',
  'COMSPEC',
  'SystemRoot',
  'WINDIR',
  'OS',
  // === Windows 命令发现与系统信息（缺失会导致 python 等命令解析、构建工具行为异常） ===
  'PATHEXT',
  'PSModulePath',
  'SystemDrive',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'ProgramData',
  'ALLUSERSPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'COMPUTERNAME',
  'USERDOMAIN',
  'TZ',
  // === 区域与编码 ===
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TERM_PROGRAM',
  // === Node/npm 相关（构建工具链需要） ===
  'NODE_PATH',
  'NPM_CONFIG_PREFIX',
  'ELECTRON_RUN_AS_NODE',
  // === Python 用户环境（conda/venv 场景命令执行需要；非敏感） ===
  'VIRTUAL_ENV',
  'PYTHONPATH',
  'PYTHONHOME',
  // === 项目工作目录（AI 命令执行需要） ===
  'PWD',
  // === Color 支持 ===
  'COLORTERM',
  'FORCE_COLOR',
  // === Proxy（用户配置的代理，构建工具需要联网下载依赖） ===
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
])

/**
 * 白名单大写化索引：环境变量键名大小写不敏感匹配。
 * Windows 注册表键名大小写不定（实际是 Path 而非 PATH），
 * Set 严格匹配会整条丢弃 PATH → python/pip/node 等命令在内置终端无法识别。
 */
const ENV_WHITELIST_CI = new Set([...ENV_WHITELIST].map((k) => k.toUpperCase()))

/** 敏感变量名模式黑名单：匹配这些模式的变量一律移除 */
const SENSITIVE_PATTERNS = [
  /API[_-]?KEY/i,
  /SECRET/i,
  /TOKEN/i,
  /PASSWORD/i,
  /PASSWD/i,
  /CREDENTIAL/i,
  /PRIVATE[_-]?KEY/i,
  /DB[_-]?PASS/i,
  /JWT[_-]?SECRET/i,
  /ENCRYPTION[_-]?KEY/i,
  /MCP[_-]?ENCRYPTION/i,
  /AUTH/i,
  /SESSION/i,
  /COOKIE/i,
]

/**
 * 构建沙箱环境变量：从原始 env 中过滤出安全的最小子集
 *
 * @param originalEnv 主进程的完整环境变量
 * @param cwd 当前工作目录（注入 PWD）
 * @returns 过滤后的安全环境变量
 */
export function buildSandboxEnv(
  originalEnv: Record<string, string>,
  cwd?: string,
): Record<string, string> {
  const sandboxEnv: Record<string, string> = {}

  for (const [key, value] of Object.entries(originalEnv)) {
    // 1. 白名单优先：命中白名单直接保留（大小写不敏感，保留原键名——Windows 查找 PATH 不区分大小写）
    if (ENV_WHITELIST_CI.has(key.toUpperCase())) {
      sandboxEnv[key] = value
      continue
    }
    // 2. 黑名单兜底：命中敏感模式一律移除
    if (SENSITIVE_PATTERNS.some((p) => p.test(key))) {
      continue
    }
    // 3. 其他变量：默认不保留（最小权限原则）
    //    如需特定变量（如项目 .env 中的非敏感配置），AI 可通过 run_command 显式 source
  }

  // 注入工作目录
  if (cwd) {
    sandboxEnv['PWD'] = cwd
  }

  // 确保基础变量存在（防止 LLM 命令因缺变量报错）
  if (!sandboxEnv['TERM']) {
    sandboxEnv['TERM'] = 'xterm-256color'
  }
  if (!sandboxEnv['LANG']) {
    sandboxEnv['LANG'] = 'en_US.UTF-8'
  }

  return sandboxEnv
}
