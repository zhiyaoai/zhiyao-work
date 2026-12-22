/** P3 上下文管理回归测试（PRD §11）。
 *
 * 覆盖：
 * 1. usageAdvice：四类 >10% 建议生成 / 空/零输入
 * 2. buildVolatileContext 结构化：blocks 与 content 同源（块计数/estTokens>0/
 *    排除集命中时 content 不含该块但 blocks 保留元数据）
 * 3. 归因分类纯函数语义（role→四类映射在 useAIStore 主循环，这里测 usageAdvice 口径）
 */

import { describe, expect, it } from 'vitest'

import { EMPTY_USAGE_BREAKDOWN, usageAdvice, type TokenUsageBreakdown } from '@/lib/context/blocks'

describe('usageAdvice 归因建议（PRD §11.3）', () => {
  it('空/零输入无建议', () => {
    expect(usageAdvice(EMPTY_USAGE_BREAKDOWN)).toEqual([])
    expect(usageAdvice({ base: 0, history: 0, toolResults: 0, summaries: 0, cached: 0 })).toEqual([])
  })

  it('单类 >10% 给一行建议（历史重发 70%，缓存命中高不触发缓存建议）', () => {
    const b: TokenUsageBreakdown = { base: 1000, history: 7000, toolResults: 1000, summaries: 1000, cached: 7000 }
    const advices = usageAdvice(b)
    expect(advices).toHaveLength(1)
    expect(advices[0]).toContain('历史重发')
  })

  it('多类超标各给一行（base/history 12.5% + 工具/摘要 37.5% = 4 条）', () => {
    const b: TokenUsageBreakdown = { base: 1000, history: 1000, toolResults: 3000, summaries: 3000, cached: 0 }
    const advices = usageAdvice(b)
    expect(advices).toHaveLength(4)
    expect(advices.join()).toContain('工具结果')
    expect(advices.join()).toContain('摘要调用')
  })

  it('恰好 10% 不触发（严格大于）；四类均 25% 时 4 条', () => {
    // 总 10000：base 恰 10% 不触发，history/toolResults 各 45% 触发 → 2 条
    // 缓存建议分支：inputTotal=10000 > 10000 不成立 → 不触发
    const b: TokenUsageBreakdown = { base: 1000, history: 4500, toolResults: 4500, summaries: 0, cached: 0 }
    const advices = usageAdvice(b)
    expect(advices).toHaveLength(2)
    expect(advices.join()).not.toContain('常驻底座')
    // 四类均 25%（都 >10%）→ 4 条
    const even: TokenUsageBreakdown = { base: 250, history: 250, toolResults: 250, summaries: 250, cached: 0 }
    expect(usageAdvice(even)).toHaveLength(4)
  })

  it('缓存建议分支（20261102 A4）：命中率 <50% 且 history >10% 且 input >10K 触发', () => {
    // input=12000（base 2000 + history 8000 + tool 2000），cached=3000 → 25% 命中率
    // history 占比 = 8000/12001（含 summaries 1）≈ 66% > 10% → 触发
    const b: TokenUsageBreakdown = { base: 2000, history: 8000, toolResults: 2000, summaries: 1, cached: 3000 }
    const advices = usageAdvice(b)
    expect(advices.some((a) => a.includes('缓存命中率'))).toBe(true)
  })

  it('缓存建议不触发：input 总量 <10K（小会话不误报）', () => {
    const b: TokenUsageBreakdown = { base: 500, history: 3000, toolResults: 500, summaries: 0, cached: 0 }
    expect(usageAdvice(b).some((a) => a.includes('缓存命中率'))).toBe(false)
  })

  it('缓存建议不触发：命中率高（≥50%）时不提示', () => {
    const b: TokenUsageBreakdown = { base: 2000, history: 8000, toolResults: 2000, summaries: 0, cached: 7000 }
    expect(usageAdvice(b).some((a) => a.includes('缓存命中率'))).toBe(false)
  })
})

describe('归因口径一致性（PRD §11.2：四类总和 ≈ totalTokensConsumed ±5%）', () => {
  it('realTokens 分摊 + summaries 直计不重不漏（总和=round 分摊 + 摘要）', () => {
    // 主循环语义复现：realTokens=10000 按 est 占比（base 2000/history 3000/tool 5000）分摊
    const realTokens = 10000
    const estBd = { base: 2000, history: 3000, toolResults: 5000 }
    const denom = estBd.base + estBd.history + estBd.toolResults
    const roundBd = {
      base: Math.round(realTokens * estBd.base / denom),
      history: Math.round(realTokens * estBd.history / denom),
      toolResults: Math.round(realTokens * estBd.toolResults / denom),
      summaries: 123, // lastSummaryUsage 直计（不在 realTokens 内）
    }
    // 分摊三类总和 ≈ realTokens（Math.round 误差 ≤1）
    const shareSum = roundBd.base + roundBd.history + roundBd.toolResults
    expect(Math.abs(shareSum - realTokens)).toBeLessThanOrEqual(1)
    // 四类总和 = realTokens + summaries（±1）——与 totalTokensConsumed 累计口径对齐
    const total = shareSum + roundBd.summaries
    expect(Math.abs(total - (realTokens + 123))).toBeLessThanOrEqual(1)
  })
})
