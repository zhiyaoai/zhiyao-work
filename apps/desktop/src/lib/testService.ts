/**
 * 测试发现与结果解析服务（P6②，gap-roadmap）
 *
 * 三件事（与 AI 工具 run_tests 同内核）：
 * 1. detectTestFramework(projectRoot)：package.json scripts / pyproject.toml 识别
 *    vitest/jest/pytest 分支 + 默认 test 命令
 * 2. buildTestCommand(framework, scope)：三粒度命令组装
 *    - all：整包；file：单文件（vitest run <path> / jest <path> / pytest <path>）
 *    - name：单用例（-t <pattern> / pytest -k）
 * 3. parseTestOutput(output, exitCode)：输出行正则提取 pass/fail/skip 计数 +
 *    失败用例名清单（红绿树渲染与 AI 结构化返回共用）
 *
 * 运行走既有 PTY（runCommandPty，60s 常规超时），不新建执行通道。
 */

import { useAppStore } from '@/store/useAppStore'

export type TestFramework = 'vitest' | 'jest' | 'pytest' | 'unknown'

export interface TestFrameworkInfo {
  framework: TestFramework
  /** 识别依据（scripts.test 值 / pyproject [tool.pytest]） */
  evidence: string
  /** 默认整包测试命令（PowerShell 兼容） */
  command: string
  /** 测试文件 glob（UI 文件树筛选用） */
  testMatch: string[]
}

/** 从项目 package.json scripts 与 devDependencies 识别测试框架 */
export async function detectTestFramework(): Promise<TestFrameworkInfo | null> {
  const project = useAppStore.getState().project
  const root = project?.rootPath
  if (!root || !window.desktopAPI?.readFile) return null

  // ---- Node 项目：package.json ----
  try {
    const pkgRaw = await window.desktopAPI.readFile(root, 'package.json')
    const pkg = JSON.parse(pkgRaw) as {
      scripts?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const testScript = pkg.scripts?.test
    const devDeps = pkg.devDependencies ?? {}
    const hasVitest = 'vitest' in devDeps || /vitest/.test(testScript ?? '')
    const hasJest = 'jest' in devDeps || /jest/.test(testScript ?? '')
    if (hasVitest) {
      return {
        framework: 'vitest',
        evidence: testScript ? `scripts.test = "${testScript}"` : 'devDependencies.vitest',
        command: 'npx vitest run',
        testMatch: ['**/*.{test,spec}.{js,ts,jsx,tsx}'],
      }
    }
    if (hasJest) {
      return {
        framework: 'jest',
        evidence: testScript ? `scripts.test = "${testScript}"` : 'devDependencies.jest',
        command: 'npx jest',
        testMatch: ['**/*.{test,spec}.{js,ts,jsx,tsx}'],
      }
    }
    // scripts.test 存在但无已知框架（如 mocha/node --test）：透传原命令
    if (testScript && testScript !== 'echo "Error: no test specified" && exit 1') {
      return {
        framework: 'unknown',
        evidence: `scripts.test = "${testScript}"`,
        command: `npm test`,
        testMatch: ['**/*.{test,spec}.{js,ts,mjs,cjs}'],
      }
    }
  } catch {
    /* 无 package.json 或解析失败：继续探测 python */
  }

  // ---- Python 项目：pyproject.toml / pytest.ini ----
  try {
    const pyproject = await window.desktopAPI.readFile(root, 'pyproject.toml')
    if (/\[tool\.pytest[\.\s\]]/.test(pyproject)) {
      return {
        framework: 'pytest',
        evidence: 'pyproject.toml [tool.pytest]',
        command: 'python -m pytest',
        testMatch: ['**/test_*.py', '**/*_test.py'],
      }
    }
  } catch { /* 无 pyproject */ }
  try {
    const ini = await window.desktopAPI.readFile(root, 'pytest.ini')
    if (ini.includes('[pytest]')) {
      return {
        framework: 'pytest',
        evidence: 'pytest.ini',
        command: 'python -m pytest',
        testMatch: ['**/test_*.py', '**/*_test.py'],
      }
    }
  } catch { /* 无 pytest.ini */ }

  return null
}

/** 三粒度命令组装：all（整包）/ file（单文件）/ name（按名称匹配单用例）。
 *  强制非交互：vitest/jest 加 --run / --watchAll=false（scripts.test 透传 npm test
 *  可能指向 watch 版——PTY 里挂住直到 120s 超时被 kill，表现为「测试不通过」） */
export function buildTestCommand(
  info: TestFrameworkInfo,
  scope: { kind: 'all' } | { kind: 'file'; path: string } | { kind: 'name'; file?: string; pattern: string },
): string {
  const { framework } = info
  if (scope.kind === 'all') {
    if (framework === 'vitest') return 'npx vitest run'
    if (framework === 'jest') return 'npx jest --watchAll=false'
    if (framework === 'pytest') return 'python -m pytest'
    // unknown：scripts.test 透传——CI=true 语义上关 watch（vite serve 等 test script 罕见）
    return 'npm test'
  }
  if (scope.kind === 'file') {
    const p = scope.path.replace(/\\/g, '/')
    if (framework === 'vitest') return `npx vitest run "${p}"`
    if (framework === 'jest') return `npx jest "${p}" --watchAll=false`
    if (framework === 'pytest') return `python -m pytest "${p}"`
    return `npm test -- "${p}"`
  }
  // name 粒度
  const { pattern, file } = scope
  if (framework === 'vitest') return file ? `npx vitest run "${file.replace(/\\/g, '/')}" -t "${pattern}"` : `npx vitest run -t "${pattern}"`
  if (framework === 'jest') return file ? `npx jest "${file.replace(/\\/g, '/')}" -t "${pattern}" --watchAll=false` : `npx jest -t "${pattern}" --watchAll=false`
  if (framework === 'pytest') return file ? `python -m pytest "${file.replace(/\\/g, '/')}" -k "${pattern}"` : `python -m pytest -k "${pattern}"`
  return `npm test -- -t "${pattern}"`
}

export interface TestRunResult {
  exitCode: number
  pass: number
  fail: number
  skip: number
  /** 失败用例名（截 40 条） */
  failures: string[]
  /** 原始输出（截尾 4000，UI 详情面板用） */
  output: string
  success: boolean
}

/** 解析测试输出：vitest/jest/pytest 的计数行与失败用例行正则提取 */
export function parseTestOutput(rawOutput: string, exitCode: number): TestRunResult {
  // 去 ANSI 转义
  const output = rawOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
  let pass = 0
  let fail = 0
  let skip = 0

  // ---- vitest：Tests  12 passed | 2 failed | 1 skipped ----
  const vitestM = output.match(/Tests\s+(\d+)\s+passed(?:\s*\|\s*(\d+)\s+failed)?(?:\s*\|\s*(\d+)\s+skipped|disabled)?/i)
  if (vitestM) {
    pass = parseInt(vitestM[1] ?? '0', 10)
    fail = parseInt(vitestM[2] ?? '0', 10)
    skip = parseInt(vitestM[3] ?? '0', 10)
  }

  // ---- jest：Tests:       12 passed, 2 failed, 1 skipped, 3 total ----
  if (pass + fail + skip === 0) {
    const jestM = output.match(/Tests:\s+(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+skipped/i)
    if (jestM) {
      pass = parseInt(jestM[1], 10)
      fail = parseInt(jestM[2], 10)
      skip = parseInt(jestM[3], 10)
    }
  }

  // ---- pytest：=== 12 passed, 2 failed, 1 skipped in 3.45s ===（也兼容 "1 failed, 11 passed"） ----
  if (pass + fail + skip === 0) {
    const pyM = output.match(/=\s*(?:.*?\s)?(\d+)\s+passed/)
    if (pyM) pass = parseInt(pyM[1], 10)
    const pyF = output.match(/(\d+)\s+failed/)
    if (pyF) fail = parseInt(pyF[1], 10)
    const pyS = output.match(/(\d+)\s+skipped/)
    if (pyS) skip = parseInt(pyS[1], 10)
  }

  // ---- 失败用例名提取 ----
  const failures: string[] = []
  // vitest/jest：✕ 或 × 或 FAIL 行 / "failed" 前的用例名行
  const failRe = /^\s*(?:✕|×|FAIL)\s+(.+)$/gm
  let m: RegExpExecArray | null
  while ((m = failRe.exec(output)) !== null && failures.length < 40) {
    const name = m[1].trim().slice(0, 120)
    if (name && !failures.includes(name)) failures.push(name)
  }
  // jest 的 "● suite > case" 块头
  if (failures.length === 0) {
    const jestFailRe = /●\s+(.+)›\s+(.+)/g
    while ((m = jestFailRe.exec(output)) !== null && failures.length < 40) {
      failures.push(`${(m[1] ?? '').trim()} › ${(m[2] ?? '').trim()}`.slice(0, 120))
    }
  }
  // pytest：FAILED test_file::test_name
  if (failures.length === 0) {
    const pyFailRe = /^FAILED\s+(\S+)/gm
    while ((m = pyFailRe.exec(output)) !== null && failures.length < 40) {
      failures.push(m[1].slice(0, 120))
    }
  }

  return {
    exitCode,
    pass,
    fail,
    skip,
    failures,
    output: output.length > 4000 ? `…${output.slice(-4000)}` : output,
    success: exitCode === 0,
  }
}

/** 执行测试命令（走既有 PTY：AI 命令通道；大项目冷启动慢，180s 总超时） */
export async function runTestCommand(command: string): Promise<TestRunResult> {
  const project = useAppStore.getState().project
  const root = project?.rootPath
  const api = window.desktopAPI
  if (!root || !api?.runCommandPty) {
    return { exitCode: -1, pass: 0, fail: 0, skip: 0, failures: ['需要 Electron 桌面环境与已打开的项目'], output: '', success: false }
  }
  const raw = await api.runCommandPty(command, root, { cols: 120, rows: 30, timeout: 180_000 })
  const r = parseTestOutput(raw.rawOutput, raw.exitCode)
  // 超时被 kill（watch 模式挂住/项目太大）：给明确提示而非裸 exit code
  if (raw.timedOut && !raw.stillRunning) {
    r.success = false
    r.failures = [`命令 180s 超时被终止（${command}）——若是 watch 模式命令或冷启动过慢，请在项目内改用单次运行命令`]
  }
  return r
}
