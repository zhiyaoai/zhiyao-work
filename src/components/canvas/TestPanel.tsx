/**
 * 测试面板（P6②，gap-roadmap）：侧栏「测试」视图
 *
 * - 框架探测（detectTestFramework）：package.json scripts/devDeps → vitest/jest；
 *   pyproject.toml [tool.pytest] → pytest；无测试配置显示引导
 * - 三粒度运行：整包 / 单文件 / 单用例模式（-t/-k），命令组装走 testService
 *   统一内核，与 AI 的 run_tests 工具同一套解析
 * - 结果红绿：pass/fail/skip 计数 + 失败用例清单 + 输出详情折叠
 */

import { useCallback, useEffect, useState } from 'react'
import {
  Beaker,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Loader2,
  Play,
  RefreshCw,
  XCircle,
} from 'lucide-react'
import {
  detectTestFramework,
  runTestCommand,
  buildTestCommand,
  type TestFrameworkInfo,
  type TestRunResult,
} from '@/lib/testService'
import { useAppStore } from '@/store/useAppStore'

interface TestFile {
  path: string
  name: string
}

export function TestPanel() {
  const [info, setInfo] = useState<TestFrameworkInfo | null>(null)
  const [detecting, setDetecting] = useState(true)
  const [testFiles, setTestFiles] = useState<TestFile[]>([])
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<(TestRunResult & { command: string; at: number }) | null>(null)
  const [expandedFiles, setExpandedFiles] = useState(true)
  const [expandedOutput, setExpandedOutput] = useState(false)
  const project = useAppStore((s) => s.project)

  const refresh = useCallback(async () => {
    setDetecting(true)
    try {
      const detected = await detectTestFramework()
      setInfo(detected)
      if (detected) setTestFiles(await scanTestFiles(detected))
    } finally {
      setDetecting(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [project?.rootPath, refresh])

  const handleRun = async (cmd: string) => {
    if (running) return
    setRunning(true)
    setResult(null)
    try {
      const r = await runTestCommand(cmd)
      setResult({ ...r, command: cmd, at: Date.now() })
    } finally {
      setRunning(false)
    }
  }

  if (detecting) {
    return (
      <div className="flex items-center justify-center gap-2 py-8 text-xs text-zy-text-dim">
        <Loader2 className="w-3.5 h-3.5 animate-spin" /> 正在识别测试框架...
      </div>
    )
  }

  if (!info) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-10 px-4 text-center">
        <Beaker className="w-8 h-8 text-zy-text-dim" />
        <p className="text-xs text-zy-text-soft">未检测到测试框架</p>
        <p className="text-[11px] text-zy-text-dim leading-relaxed">
          支持 vitest / jest（package.json）与 pytest（pyproject.toml）。安装后点击刷新重新识别。
        </p>
        <button onClick={() => void refresh()} className="btn-ghost h-7 px-3 text-xs mt-1">
          <RefreshCw className="w-3 h-3" /> 刷新
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col min-h-0 text-xs">
      {/* 框架徽标 + 整包运行 */}
      <div className="flex items-center gap-2 px-1 pb-2">
        <span className="px-1.5 py-0.5 rounded bg-zy-bg-elev text-[10px] text-zy-cyan font-medium uppercase">{info.framework}</span>
        <span className="text-[10px] text-zy-text-dim truncate" title={info.evidence}>{info.evidence}</span>
        <button
          onClick={() => void handleRun(buildTestCommand(info, { kind: 'all' }))}
          disabled={running}
          className="ml-auto flex items-center gap-1 h-6 px-2 rounded-md bg-zy-accent text-white text-[11px] font-medium hover:bg-zy-accent/90 disabled:opacity-50 transition-colors"
        >
          {running ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
          {running ? '运行中' : '全部运行'}
        </button>
        <button onClick={() => void refresh()} className="btn-ghost w-6 h-6 p-0 shrink-0" title="重新识别">
          <RefreshCw className="w-3 h-3" />
        </button>
      </div>

      {/* 结果横幅 */}
      {result && (
        <div
          className={`mx-1 mb-2 rounded-lg border px-2.5 py-2 ${
            result.success
              ? 'border-zy-green/30 bg-zy-green/5'
              : 'border-zy-danger/30 bg-zy-danger/5'
          }`}
        >
          <div className="flex items-center gap-2">
            {result.success
              ? <CheckCircle2 className="w-3.5 h-3.5 text-zy-green shrink-0" />
              : <XCircle className="w-3.5 h-3.5 text-zy-danger shrink-0" />}
            <span className="text-zy-green font-medium">{result.pass} 通过</span>
            {result.fail > 0 && <span className="text-zy-danger font-medium">{result.fail} 失败</span>}
            {result.skip > 0 && (
              <span className="flex items-center gap-0.5 text-zy-text-dim"><CircleDashed className="w-3 h-3" />{result.skip} 跳过</span>
            )}
            {result.success && result.fail === 0 && result.skip === 0 && result.pass === 0 && (
              <span className="text-zy-text-dim">（未解析到用例计数，看输出详情）</span>
            )}
            <span className="ml-auto font-mono text-[10px] text-zy-text-dim">{new Date(result.at).toLocaleTimeString()}</span>
          </div>
          {/* 失败用例清单 */}
          {result.failures.length > 0 && (
            <div className="mt-1.5 space-y-0.5">
              {result.failures.slice(0, 12).map((f, i) => (
                <div key={i} className="flex items-center gap-1 text-zy-danger">
                  <XCircle className="w-2.5 h-2.5 shrink-0" />
                  <span className="font-mono truncate" title={f}>{f}</span>
                </div>
              ))}
              {result.failures.length > 12 && (
                <div className="text-zy-text-dim">…其余 {result.failures.length - 12} 条见输出</div>
              )}
            </div>
          )}
          {/* 输出详情折叠 */}
          <button
            onClick={() => setExpandedOutput((v) => !v)}
            className="mt-1.5 flex items-center gap-1 text-[10px] text-zy-text-dim hover:text-zy-text-soft"
          >
            {expandedOutput ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
            输出详情（{result.command}）
          </button>
          {expandedOutput && (
            <pre className="mt-1 max-h-56 overflow-auto thin-scrollbar rounded bg-zy-bg px-2 py-1.5 font-mono text-[10px] leading-relaxed text-zy-text-soft whitespace-pre-wrap break-all">
              {result.output || '(无输出)'}
            </pre>
          )}
        </div>
      )}

      {/* 测试文件树（点击单文件运行） */}
      <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
        <button
          onClick={() => setExpandedFiles((v) => !v)}
          className="flex items-center gap-1 w-full px-1 py-1 text-zy-text-soft hover:text-zy-text"
        >
          {expandedFiles ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          <span className="font-medium">测试文件</span>
          <span className="text-[10px] text-zy-text-dim">{testFiles.length}</span>
        </button>
        {expandedFiles && (
          <div className="space-y-0.5">
            {testFiles.length === 0 ? (
              <div className="px-3 py-2 text-[11px] text-zy-text-dim">未发现测试文件（{info.testMatch[0]}）</div>
            ) : (
              testFiles.map((f) => (
                <div
                  key={f.path}
                  className="group flex items-center gap-1 rounded px-1.5 py-1 hover:bg-zy-bg-elev/60"
                >
                  <Beaker className="w-3 h-3 shrink-0 text-zy-cyan" />
                  <span className="truncate text-zy-text-soft" title={f.path}>{f.name}</span>
                  <button
                    onClick={() => void handleRun(buildTestCommand(info, { kind: 'file', path: f.path }))}
                    disabled={running}
                    className="ml-auto hidden group-hover:flex items-center gap-0.5 h-5 px-1.5 rounded text-[10px] text-zy-accent hover:bg-zy-accent/15 disabled:opacity-50"
                    title="运行此文件"
                  >
                    <Play className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** 扫描项目内测试文件（宽度优先遍历，跳 node_modules/dist/.git；上限 200 个） */
async function scanTestFiles(info: TestFrameworkInfo): Promise<TestFile[]> {
  const root = useAppStore.getState().project?.rootPath
  const api = window.desktopAPI
  if (!root || !api?.readTree) return []

  const patterns = info.testMatch.map((g) => {
    // **/*.{test,spec}.js → 提取 test/spec 关键段做文件名匹配
    const m = /\.(test|spec)_?\w*\./.test(g)
    return g.includes('test_') || g.includes('_test')
      ? /^(test_\w+|\w+_test)\.py$/
      : /\.(test|spec)\.[jt]sx?$|\.(test|spec)\.(js|ts|mjs|cjs)$/
  })

  const out: TestFile[] = []
  const queue: string[] = ['']
  const seen = new Set<string>()
  while (queue.length > 0 && out.length < 200) {
    const dir = queue.shift()!
    try {
      const tree = await api.readTree(dir ? `${root}/${dir}`.replace(/\/\//g, '/') : root)
      const children = (tree.tree?.children ?? []) as Array<{ name: string; is_dir?: boolean; path?: string }>
      for (const c of children) {
        if (c.is_dir) {
          if (['node_modules', 'dist', '.git', '.zyctx', 'release', 'build', '__pycache__', '.venv', 'venv'].includes(c.name)) continue
          const rel = dir ? `${dir}/${c.name}` : c.name
          if (!seen.has(rel)) {
            seen.add(rel)
            queue.push(rel)
          }
        } else if (patterns.some((re) => re.test(c.name))) {
          const rel = dir ? `${dir}/${c.name}` : c.name
          out.push({ path: rel, name: rel })
        }
      }
    } catch {
      /* 目录读失败跳过 */
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path))
  return out
}
