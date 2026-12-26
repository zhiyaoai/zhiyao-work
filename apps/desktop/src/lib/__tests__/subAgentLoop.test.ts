/**
 * 子代理循环与落盘闸回归测试（PRD 20261102 B0-2/B0-4）。
 *
 * 覆盖：
 * 1. SUB_AGENT_REPORT_MAX 常量契约（4000——主窗口只收摘要报告）
 * 2. SUB_AGENT_READONLY_TOOLS 含 read_file（B0-2 删内联的前提：子代理可自读）
 * 3. 落盘闸 shouldDiskGate 纯函数语义（工具白名单/阈值/精读豁免/失败结果）
 * 4. applyDiskThresholdGate 摘要格式（首尾 30 行 + 落盘路径 + 续读指引 + meta 注入 disk_archived）
 * 5. 落盘失败静默退化（无项目句柄返回原结果）
 */

import { describe, expect, it, beforeEach } from 'vitest'

import { SUB_AGENT_READONLY_TOOLS, SUB_AGENT_REPORT_MAX } from '@/lib/subAgentLoop'
import { shouldDiskGate, applyDiskThresholdGate } from '@/lib/tools'
import { useAppStore } from '@/store/useAppStore'
import type { ToolCall, ToolResult } from '@/lib/tools/shared'

// ============ B0-2 常量契约 ============

describe('B0-2 子代理委派修复', () => {
  it('SUB_AGENT_REPORT_MAX = 4000（主窗口只收 ≤4000 字符摘要报告）', () => {
    expect(SUB_AGENT_REPORT_MAX).toBe(4000)
  })

  it('白名单含 read_file（调研员内联删除后子代理自读的前提）', () => {
    expect(SUB_AGENT_READONLY_TOOLS.has('read_file')).toBe(true)
    expect(SUB_AGENT_READONLY_TOOLS.has('search_codebase')).toBe(true)
  })
})

// ============ B0-1 落盘闸 ============

/** 构造超阈值 read_file 结果（无 offset 全量读形态：meta 头 + N 行正文） */
function makeReadResult(totalLines: number, lineLen = 22): ToolResult {
  const body = Array.from({ length: totalLines }, (_, i) => `line-${i}-${'x'.repeat(Math.max(0, lineLen - 8))}`)
  const meta = {
    tool: 'read_file', success: true, target: 'big.ts', category: 'read' as const,
    shown_chars: body.join('\n').length, shown_lines: totalLines, total: totalLines,
    has_more: false, next_offset: null, err_code: null,
    ext: { read_mode: 'full', start_line: 0, end_line: totalLines },
  }
  return {
    tool: 'read_file', success: true,
    message: '文件内容已读取: big.ts', summary: 'read_file big.ts',
    data: '<meta>' + JSON.stringify(meta) + '</meta>\n' + body.join('\n'),
  }
}

const FULL_READ: ToolCall = { tool: 'read_file', args: { path: 'big.ts' } }
const OFFSET_READ: ToolCall = { tool: 'read_file', args: { path: 'big.ts', offset: 100, limit: 500 } }

describe('shouldDiskGate（判定纯函数）', () => {
  it('read_file 无 offset 超阈值 → 落盘', () => {
    expect(shouldDiskGate(FULL_READ, makeReadResult(1000))).toBe(true)
  })

  it('read_file 精读豁免：带 offset/limit 不落盘（即使结果超阈值）', () => {
    expect(shouldDiskGate(OFFSET_READ, makeReadResult(1000))).toBe(false)
  })

  it('阈值边界：≤16000 字符不落盘，超阈值落盘', () => {
    // 300 行 × ~21 字符 ≈ 6.5K < 16000（宽余量防 meta 行长度估算漂移）
    expect(shouldDiskGate(FULL_READ, makeReadResult(300))).toBe(false)
    // 1500 行 ≈ 31.5K > 16000
    expect(shouldDiskGate(FULL_READ, makeReadResult(1500))).toBe(true)
  })

  it('工具白名单：run_command/web_search 等其他工具不落盘', () => {
    const r = makeReadResult(1000)
    expect(shouldDiskGate(FULL_READ, { ...r, tool: 'run_command' })).toBe(false)
    expect(shouldDiskGate(FULL_READ, { ...r, tool: 'web_search' })).toBe(false)
  })

  it('parse_document 超阈值落盘（无 offset 语义）', () => {
    const r = { ...makeReadResult(1000), tool: 'parse_document' as const }
    expect(shouldDiskGate({ tool: 'parse_document', args: { path: 'a.xlsx' } }, r)).toBe(true)
  })

  it('失败结果不落盘', () => {
    const r = makeReadResult(1000)
    expect(shouldDiskGate(FULL_READ, { ...r, success: false })).toBe(false)
  })
})

describe('applyDiskThresholdGate（落盘执行）', () => {
  beforeEach(() => {
    useAppStore.setState({ project: null })
  })

  /** mock 项目句柄（捕获 writeFile 调用） */
  function mockProject() {
    const writes: Array<{ rel: string; content: string }> = []
    const project = {
      rootPath: 'C:/proj',
      writeFile: async (rel: string, content: string) => { writes.push({ rel, content }) },
    }
    useAppStore.setState({ project: project as never })
    return writes
  }

  it('落盘成功：主上下文只留首尾 30 行摘要 + 落盘路径 + 续读指引 + meta 注入 disk_archived', async () => {
    const writes = mockProject()
    const big = makeReadResult(1000) // ~22K 字符
    const out = await applyDiskThresholdGate(FULL_READ, big)

    // 落盘发生
    expect(writes.length).toBe(1)
    expect(writes[0].rel).toMatch(/^\.zhiyaow\/tmp\/tool-results\/read_file-\w+\.txt$/)
    expect(writes[0].content).toBe(big.data!) // 完整原文落盘

    // 摘要结构：落盘路径 + 续读指引 + 行号锚（正文首行 = data 第 2 行）
    expect(out.data).toContain(writes[0].rel)
    expect(out.data).toContain('续读')
    expect(out.data).toContain('<L 2> line-0-')
    expect(out.data).toContain('中间省略')

    // meta 注入 disk_archived + shown_chars 收缩为预览
    const metaLine = out.data!.split('\n')[0]
    const meta = JSON.parse(metaLine.slice('<meta>'.length, -'</meta>'.length))
    expect((meta.ext as Record<string, unknown>).disk_archived).toBeDefined()
    expect(meta.shown_chars).toBeLessThan(big.data!.length)

    // 主上下文上限（B0-1 核心指标）
    expect(out.data!.length).toBeLessThanOrEqual(16000)
  })

  it('精读豁免：带 offset 的调用原样返回（不触盘）', async () => {
    const writes = mockProject()
    const big = makeReadResult(1000)
    const out = await applyDiskThresholdGate(OFFSET_READ, big)
    expect(writes.length).toBe(0)
    expect(out.data).toBe(big.data)
  })

  it('无项目句柄静默退化：原样返回不抛异常', async () => {
    useAppStore.setState({ project: null })
    const big = makeReadResult(1000)
    const out = await applyDiskThresholdGate(FULL_READ, big)
    expect(out.data).toBe(big.data)
  })
})
