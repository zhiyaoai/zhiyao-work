/**
 * 上下文压缩纯函数回归测试（PRD §4.3/§8/§9，P2-2）。
 *
 * 锁定契约：
 * 1. compressMessage：user/assistant 文本永不截断（P1-1 语义保产出）
 * 2. compressMessage：工具结果参与压缩；带 tool_calls 的 assistant 老化
 * 3. dropOrphanToolResults：孤立 tool 结果被清除，配对保留
 * 4. mergeConsecutiveMessages：stableContext 第二条 system；volatile 尾注贴最后一条 user
 * 5. buildLLMMessages 三级压缩边界：预算内不压缩；超预算触发中段压缩+摘要占位
 * 6. pendingDrop 抢救：首次超预算暂存签名跳过丢弃（每会话 ≤2 次）
 * 7. parsePlan：多标题写法解析
 * 8. intervals（mergeSegmentInto/segmentsCoverAll/sliceFromSegments）区间语义
 */

import { describe, expect, it, beforeEach } from 'vitest'
import {
  compressMessage,
  dropOrphanToolResults,
  mergeConsecutiveMessages,
  buildLLMMessages,
  ageToolResults,
  parsePlan,
  type LLMMessage,
} from '@/lib/context/compression'
import { useContextGuardStore } from '@/store/useContextGuardStore'
import { mergeSegmentInto, segmentsCoverAll, sliceFromSegments } from '@/lib/context/intervals'
import type { ChatMessage } from '@/types'

/** 默认 env（compression 纯度注入——测试无 store 依赖） */
const ENV = { chatMode: 'normal' as const, convId: 1, isPathPinned: () => false }

function chatMsg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: partial.id ?? `m-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: '',
    createdAt: Date.now(),
    status: 'done',
    ...partial,
  } as ChatMessage
}

beforeEach(() => {
  // contextGuard 集中态重置（compression 经 zustand 读写——测试预置干净状态）
  useContextGuardStore.setState({
    toolResultSummaries: new Map(),
    compactSummaryCache: null,
    pendingDrop: null,
    salvageUsed: 0,
  })
})

describe('compressMessage（P1-1 只压工具结果）', () => {
  it('user 长文本原样保留（不碎片化截断）', () => {
    const long = '第1集：'.repeat(600) + '重要剧情设定——主角在暴雨夜发现信件'
    const msg: LLMMessage = { role: 'user', content: long }
    expect(compressMessage(msg).content).toBe(long)
  })

  it('assistant 长文本原样保留', () => {
    const long = '方案结论：'.repeat(500) + '采用分镜 A 结构'
    const msg: LLMMessage = { role: 'assistant', content: long }
    expect(compressMessage(msg).content).toBe(long)
  })

  it('exemptArchived 豁免：任何消息原样返回', () => {
    const msg: LLMMessage = { role: 'tool', content: '<tool_results>x'.repeat(5000) }
    expect(compressMessage(msg, true)).toBe(msg)
  })

  it('带 tool_calls 的 assistant：content 截 80 字 + arguments 摘要化', () => {
    const msg: LLMMessage = {
      role: 'assistant',
      content: 'A'.repeat(200),
      tool_calls: [{
        id: 'c1', type: 'function',
        function: { name: 'edit_file', arguments: JSON.stringify({ path: 'a.ts', new_string: 'x'.repeat(3000) }) },
      }],
    }
    const out = compressMessage(msg)
    expect(out.content).toBe('A'.repeat(80) + '...[已压缩]')
    expect(out.tool_calls![0].function.arguments.length).toBeLessThan(200)
    // id/name 保留（OpenAI 配对要求）
    expect(out.tool_calls![0].id).toBe('c1')
    expect(out.tool_calls![0].function.name).toBe('edit_file')
  })
})

describe('dropOrphanToolResults（配对完整性）', () => {
  it('清除孤立 tool 结果，保留配对', () => {
    const msgs: LLMMessage[] = [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', content: '结果1', tool_call_id: 'c1' },
      { role: 'tool', content: '孤立结果', tool_call_id: 'cX' },
      { role: 'user', content: '普通消息' },
    ]
    const out = dropOrphanToolResults(msgs)
    expect(out).toHaveLength(3)
    expect(out.some((m) => m.content === '孤立结果')).toBe(false)
    expect(out.some((m) => m.content === '结果1')).toBe(true)
  })

  it('无 tool_call_id 的 tool 消息保留（无法判定归属）', () => {
    const msgs: LLMMessage[] = [{ role: 'tool', content: '无 id' }]
    expect(dropOrphanToolResults(msgs)).toHaveLength(1)
  })
})

describe('mergeConsecutiveMessages（P0-1 缓存前缀结构）', () => {
  it('stableContext 成为第二条 system；volatile 贴最后一条 user 前置', () => {
    const msgs: LLMMessage[] = [
      { role: 'user', content: '任务目标' },
      { role: 'assistant', content: '回复' },
      { role: 'user', content: '继续' },
    ]
    const out = mergeConsecutiveMessages(msgs, '主提示词', '易变内容', '稳定上下文')
    expect(out[0]).toEqual({ role: 'system', content: '主提示词' })
    expect(out[1]).toEqual({ role: 'system', content: '稳定上下文' })
    const last = out[out.length - 1]
    expect(last.role).toBe('user')
    expect(last.content).toContain('<volatile_context>\n易变内容\n</volatile_context>')
    expect(last.content).toContain('继续')
    // 位置：volatile 在正文之前
    expect(last.content!.indexOf('<volatile_context>')).toBeLessThan(last.content!.indexOf('继续'))
  })

  it('连续同角色 user 合并（OpenAI 交替要求）', () => {
    const msgs: LLMMessage[] = [
      { role: 'user', content: 'A' },
      { role: 'user', content: 'B' },
      { role: 'assistant', content: 'C' },
    ]
    const out = mergeConsecutiveMessages(msgs, 'sys')
    expect(out.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(out.find((m) => m.role === 'user')!.content).toBe('A\n\nB')
  })

  it('tool 消息与带 tool_calls 的 assistant 不参与合并', () => {
    const msgs: LLMMessage[] = [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
      { role: 'tool', content: 'r1', tool_call_id: 'c1' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 't', arguments: '{}' } }] },
      { role: 'tool', content: 'r2', tool_call_id: 'c2' },
    ]
    const out = mergeConsecutiveMessages(msgs, 'sys')
    expect(out).toHaveLength(1 + 4) // system + 4 条原样
  })
})

describe('buildLLMMessages（三级压缩边界）', () => {
  it('预算内：无压缩无丢弃，输出含 stableContext 第二 system + volatile 尾注', () => {
    const msgs = [
      chatMsg({ role: 'user', content: '任务：写个脚本' }),
      chatMsg({ role: 'assistant', content: '好的' }),
      chatMsg({ role: 'user', content: '执行' }),
    ]
    const out = buildLLMMessages(msgs, 'sys', 30000, '易变', { stableContext: '稳定' }, ENV)
    expect(out[1]).toEqual({ role: 'system', content: '稳定' })
    expect(out[out.length - 1].content).toContain('<volatile_context>')
    // 无摘要占位
    expect(out.some((m) => m.content?.includes('上下文摘要'))).toBe(false)
  })

  it('超预算触发 pendingDrop 抢救：首次暂存签名、跳过丢弃', () => {
    // 构造超预算：多消息 + 极小 maxTokens（必须低于老化后总量——ageToolResults
    // 只截断旧工具结果，recent 窗口消息保持原样）
    const msgs: ChatMessage[] = [
      chatMsg({ role: 'user', content: '任务' }),
      chatMsg({ id: 'big', role: 'assistant', content: 'x', fcToolCalls: [{ id: 'cb', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }),
      chatMsg({ id: 'res', role: 'user', content: `<tool_results><tool_result tool="read_file">✅ 成功\n<result_data>\n${'内容行\n'.repeat(500)}\n</result_data>\n</tool_result></tool_results>`, isToolResult: true, fcToolCallId: undefined }),
      ...Array.from({ length: 15 }, (_, i) => chatMsg({ role: i % 2 ? 'assistant' : 'user', content: `填充${i}` })),
    ]
    const out = buildLLMMessages(msgs, 'sys', 50, undefined, undefined, ENV)
    const g = useContextGuardStore.getState()
    // 首次触发：pendingDrop 暂存（signatures 非空），无丢弃（无摘要占位）
    expect(g.pendingDrop).not.toBeNull()
    expect(g.pendingDrop!.signatures.length).toBeGreaterThan(0)
    expect(g.pendingDrop!.convId).toBe(1)
    expect(out.some((m) => m.content?.includes('上下文摘要'))).toBe(false)
  })

  it('抢救额度耗尽（salvageUsed≥2）：超预算直接丢弃 + 摘要占位', () => {
    useContextGuardStore.setState({ salvageUsed: 2 })
    const msgs: ChatMessage[] = [
      chatMsg({ role: 'user', content: '任务' }),
      chatMsg({ id: 'big', role: 'assistant', content: 'x', fcToolCalls: [{ id: 'cb', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }),
      chatMsg({ id: 'res', role: 'user', content: `<tool_results><tool_result tool="read_file">✅\n<result_data>\n${'L\n'.repeat(400)}\n</result_data>\n</tool_result></tool_results>`, isToolResult: true }),
      ...Array.from({ length: 15 }, (_, i) => chatMsg({ role: i % 2 ? 'assistant' : 'user', content: `填充${i}` })),
    ]
    const out = buildLLMMessages(msgs, 'sys', 50, undefined, undefined, ENV)
    const summary = out.find((m) => m.role === 'system' && m.content?.includes('上下文摘要'))
    expect(summary).toBeDefined()
    expect(summary!.content).toContain('已省略')
  })

  it('lossless 模式 TAIL_KEEP=20：中段更宽', () => {
    // 21 条消息 + 极小预算：lossless 下中段仅 1 条（20 尾窗），normal 下更多进压缩
    const mk = (n: number) => Array.from({ length: n }, (_, i) => chatMsg({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }))
    useContextGuardStore.setState({ salvageUsed: 2 })
    const outLossless = buildLLMMessages([chatMsg({ role: 'user', content: '任务' }), ...mk(24)], 'sys', 50, undefined, undefined, { ...ENV, chatMode: 'lossless' })
    useContextGuardStore.setState({ salvageUsed: 2 })
    const outNormal = buildLLMMessages([chatMsg({ role: 'user', content: '任务' }), ...mk(24)], 'sys', 50, undefined, undefined, ENV)
    // 两者都触发了摘要（预算 300 极小），lossless 保留更多尾部
    expect(outLossless.length).toBeGreaterThanOrEqual(outNormal.length)
  })
})

describe('parsePlan（计划小节解析）', () => {
  it('## 计划 列表解析', () => {
    const plan = parsePlan('前置说明\n## 计划\n- 分析代码\n- 编写测试\n- 运行验证')
    expect(plan).not.toBeNull()
    expect(plan!.map((p) => p.text)).toEqual(['分析代码', '编写测试', '运行验证'])
  })

  it('## Steps 数字列表与 ## 方案 写法兼容', () => {
    expect(parsePlan('## Steps\n1. first\n2. second')!.length).toBe(2)
    expect(parsePlan('## 执行计划\n* a\n* b')!.length).toBe(2)
  })

  it('无计划小节返回 null', () => {
    expect(parsePlan('只是普通回复，没有计划')).toBeNull()
  })
})

describe('intervals（区间合并语义）', () => {
  it('相交区间合并且行数据正确', () => {
    const merged = mergeSegmentInto(
      [{ start: 0, end: 10, lines: Array.from({ length: 10 }, (_, i) => `L${i}`) }],
      { start: 5, end: 15, lines: Array.from({ length: 10 }, (_, i) => `N${i}`) },
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]).toEqual({ start: 0, end: 15, lines: [...Array.from({ length: 10 }, (_, i) => `L${i}`), 'N5', 'N6', 'N7', 'N8', 'N9'] })
  })

  it('无缝相邻合并；有洞不合并', () => {
    const a = mergeSegmentInto([{ start: 0, end: 5, lines: ['a'] }], { start: 5, end: 10, lines: ['b'] })
    expect(a).toHaveLength(1)
    const b = mergeSegmentInto([{ start: 0, end: 5, lines: ['a'] }], { start: 6, end: 10, lines: ['b'] })
    expect(b).toHaveLength(2)
  })

  it('segmentsCoverAll：全覆盖 true；有洞/末端不足 false', () => {
    expect(segmentsCoverAll([{ start: 0, end: 10, lines: [] }], 10)).toBe(true)
    expect(segmentsCoverAll([{ start: 0, end: 8, lines: [] }, { start: 9, end: 10, lines: [] }], 10)).toBe(false)
    expect(segmentsCoverAll([{ start: 0, end: 10, lines: [] }], 15)).toBe(false)
  })

  it('sliceFromSegments：覆盖返回切片；有洞返回 null', () => {
    const segs = [{ start: 0, end: 10, lines: Array.from({ length: 10 }, (_, i) => `L${i}`) }]
    expect(sliceFromSegments(segs, 2, 5)).toEqual(['L2', 'L3', 'L4'])
    expect(sliceFromSegments([{ start: 3, end: 10, lines: ['x'] }], 0, 5)).toBeNull()
    expect(sliceFromSegments(segs, 5, 5)).toEqual([])
  })
})

// ============ B1 区间锚（20261102 PRD §4.B1） ============

/** 构造 read_file 工具结果消息（FC tool role 形态，含 meta） */
function readToolMsg(path: string, opts?: { readMode?: string; lines?: number; diskArchived?: string }): LLMMessage {
  const lines = Array.from({ length: opts?.lines ?? 40 }, (_, i) => `line-${i}`)
  const meta = {
    tool: 'read_file', success: true, target: path, category: 'read',
    shown_chars: 100, shown_lines: lines.length, total: lines.length,
    has_more: false, next_offset: null, err_code: null,
    ext: {
      read_mode: opts?.readMode ?? 'full', start_line: 0, end_line: lines.length,
      ...(opts?.diskArchived ? { disk_archived: { path: opts.diskArchived } } : {}),
    },
  }
  return {
    role: 'tool',
    tool_call_id: 'c1',
    content: `<tool_result tool="read_file">✅ read_file ${path} — 读取成功\n<meta>${JSON.stringify(meta)}</meta>\n<result_data>\n${lines.join('\n')}\n</result_data></tool_result>`,
  }
}

describe('B1 veryOld read_file 区间锚（把"重读"变"续读"）', () => {
  const INTERVALS: Record<string, { start: number; end: number }[]> = {
    'src/a.ts': [{ start: 0, end: 120 }, { start: 300, end: 450 }],
  }
  /** keepRecent=1：第 2 条及更早的消息全部 veryOld（veryOldStart = len - 2） */
  const aged = (msg: LLMMessage, readIntervalsOf?: (p: string) => { start: number; end: number }[] | null) => {
    const msgs: LLMMessage[] = [
      { role: 'user', content: '任务' },
      msg,
      { role: 'assistant', content: '分析中' },
      { role: 'user', content: '继续' },
    ]
    const out = ageToolResults(msgs, 1, () => false, readIntervalsOf)
    return out.find((m) => m.content?.includes('[已读取'))?.content ?? ''
  }

  it('完整读 veryOld：摘要带"已看区间"锚 + 续读指令 + 禁止重读', () => {
    const c = aged(readToolMsg('src/a.ts'), (p) => INTERVALS[p] ?? null)
    expect(c).toContain('已看区间 L1-L120/L301-L450')
    expect(c).toContain('offset=450 续读')
    expect(c).toContain('禁止全量重读')
  })

  it('行段读 veryOld：区间锚拼在既有内容锚点后（不破坏 2026-10-30 锚点）', () => {
    const c = aged(readToolMsg('src/a.ts', { readMode: 'line_range' }), (p) => INTERVALS[p] ?? null)
    expect(c).toContain('本段 40 行')
    expect(c).toContain('已看区间')
  })

  it('区间超 4 段截断：显示前 4 段 + 等 M 段', () => {
    const manySegs = Array.from({ length: 7 }, (_, i) => ({ start: i * 100, end: i * 100 + 50 }))
    const c = aged(readToolMsg('src/b.ts'), () => manySegs)
    expect(c).toContain('等 7 段')
  })

  it('无区间记录回退旧文案（旧会话兼容）：不出现"已看区间"', () => {
    const c = aged(readToolMsg('src/legacy.ts'), () => null)
    expect(c).toContain('[已读取 src/legacy.ts')
    expect(c).not.toContain('已看区间')
  })

  it('不注入 readIntervalsOf（undefined）同样回退旧文案', () => {
    const c = aged(readToolMsg('src/legacy.ts'))
    expect(c).toContain('[已读取 src/legacy.ts')
    expect(c).not.toContain('已看区间')
  })

  it('B0-1 落盘结果 veryOld：摘要指向落盘路径续读', () => {
    const c = aged(readToolMsg('src/big.ts', { diskArchived: '.zhiyaow/tmp/tool-results/read_file-abc.txt' }), () => null)
    expect(c).toContain('.zhiyaow/tmp/tool-results/read_file-abc.txt')
    expect(c).toContain('禁止对源文件全量重读')
  })
})

// ============ P1-3 编辑回执老化（20261102 二阶 PRD） ============

/** 构造 edit_file 工具结果（含 diff data） */
function editToolMsg(path: string, diffLines: string[]): LLMMessage {
  const meta = {
    tool: 'edit_file', success: true, target: path, category: 'edit',
    shown_chars: 100, shown_lines: diffLines.length, total: diffLines.length,
    has_more: false, next_offset: null, err_code: null,
    ext: { changes: 1 },
  }
  return {
    role: 'tool',
    tool_call_id: 'c1',
    content: `<tool_result tool="edit_file">✅ edit_file ${path} — 编辑成功\n<meta>${JSON.stringify(meta)}</meta>\n<result_data>\n${diffLines.join('\n')}\n</result_data></tool_result>`,
  }
}

describe('P1-3 编辑回执老化（veryOld 压一行统计；mediumOld 走通用分支）', () => {
  const diff = [
    '--- a/src/Header.tsx',
    '+++ b/src/Header.tsx',
    '@@ -10,7 +10,7 @@',
    '-const old = "🛍️"',
    '+const logo = <ShopIcon />',
    '-const heart = "❤️"',
    '+const heart = <HeartIcon />',
    '-const cart = "🛒"',
    '+const cart = <CartIcon />',
    '-<div className="bg-gray-100">',
    '+<div className="bg-white">',
  ]

  const aged3 = (msg: LLMMessage, veryOld: boolean): string => {
    // 边界计算（len=4，目标在 i=1）：
    //  - keepRecent=1 → veryOldStart=2, mediumStart=3 → i=1 是 veryOld
    //  - keepRecent=3 → veryOldStart=-2→0, mediumStart=1 → i=1 是 mediumOld（i=0 veryOld）
    const msgs: LLMMessage[] = [
      { role: 'user', content: '任务' },
      msg,
      { role: 'assistant', content: '分析中' },
      { role: 'user', content: '继续' },
    ]
    const out = ageToolResults(msgs, veryOld ? 1 : 3, () => false)
    return out.find((m) => m.content?.includes('edit_file') && m.role === 'tool')?.content ?? ''
  }

  it('veryOld：压成一行 +/- 统计 + 指向磁盘/git_changes', () => {
    const c = aged3(editToolMsg('src/Header.tsx', diff), true)
    expect(c).toContain('已编辑 src/Header.tsx')
    expect(c).toContain('+4')
    expect(c).toContain('-4')
    expect(c).toContain('git_changes')
    // diff 原文不再出现
    expect(c).not.toContain('ShopIcon')
  })

  it('mediumOld 小 diff（<3000 字符）：通用前 8 行分支保留（不压一行）', () => {
    const c = aged3(editToolMsg('src/Header.tsx', diff), false)
    // 通用分支：小结果保留 meta + 前 8 行预览（diff 行可见）
    expect(c).toContain('ShopIcon')
    expect(c).not.toContain('已编辑 src/Header.tsx: +')
  })

  it('mediumOld 大 diff（>3000 字符）：通用删除+占位分支', () => {
    const bigDiff = [...diff, ...Array.from({ length: 120 }, (_, i) => `+    padding-line-${i} ${'x'.repeat(40)}`)]
    const c = aged3(editToolMsg('src/Header.tsx', bigDiff), false)
    expect(c).toContain('已从上下文删除以释放空间')
  })
})
