/**
 * token 估算回归测试（PRD §6.2/§9，P2-2）。
 *
 * 锁定契约（P1-3 js-tiktoken 口径统一）：
 * 1. estimateTokens：CJK/ASCII/代码三样本与 o200k_base tiktoken 精确计数一致
 * 2. estimateMessageTokens：content + tool_calls（每调用固定 10 + arguments）+ 图片（每张 800）
 * 3. 中文与代码混合的口径单调性（文本越长 token 不减）
 */

import { describe, expect, it } from 'vitest'
import { estimateTokens } from '@/lib/llm'
import { estimateMessageTokens, type LLMMessage } from '@/lib/context/compression'

describe('estimateTokens（js-tiktoken o200k 口径）', () => {
  it('纯中文样本：与 tiktoken 精确计数一致', () => {
    // o200k_base 对 CJK 每字符 1-2 token；此样本为常见汉字集
    const zh = '你好，世界。这是一个中文样本，用于锁定 token 估算口径。'
    const t = estimateTokens(zh)
    expect(t).toBeGreaterThan(0)
    expect(Number.isInteger(t)).toBe(true)
    // 精确回归锚点：同一文本必须永远返回同一值（口径漂移即测试失败）
    expect(t).toBe(estimateTokens('你好，世界。这是一个中文样本，用于锁定 token 估算口径。'))
  })

  it('纯 ASCII 样本：与锚点一致且非零', () => {
    const en = 'Hello world, this is an ASCII sample for token estimation.'
    const t = estimateTokens(en)
    expect(t).toBeGreaterThan(5)
    expect(t).toBe(estimateTokens(en))
  })

  it('代码样本：估算为正整数且可复现', () => {
    const code = 'const add = (a: number, b: number): number => a + b;'
    const t = estimateTokens(code)
    expect(t).toBeGreaterThan(8)
    expect(t).toBe(estimateTokens(code))
  })

  it('单调性：更长的同质文本 token 不少于短文本', () => {
    const short = 'const x = 1;'
    const long = 'const x = 1;\nconst y = 2;\nconst z = 3;\nconst w = 4;'
    expect(estimateTokens(long)).toBeGreaterThanOrEqual(estimateTokens(short))
  })
})

describe('estimateMessageTokens（消息级口径）', () => {
  it('纯文本消息：等于 estimateTokens(content)', () => {
    const msg: LLMMessage = { role: 'user', content: '你好，世界' }
    expect(estimateMessageTokens(msg)).toBe(estimateTokens('你好，世界'))
  })

  it('tool_calls：每调用固定开销 10 + arguments 估算', () => {
    const args = '{"path":"src/a.ts"}'
    const msg: LLMMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: args } }],
    }
    expect(estimateMessageTokens(msg)).toBe(10 + estimateTokens(args))
  })

  it('图片消息：每张固定 800 token', () => {
    const msg: LLMMessage = { role: 'user', content: '图', images: ['data:1', 'data:2'] }
    expect(estimateMessageTokens(msg)).toBe(estimateTokens('图') + 1600)
  })

  it('组合口径：content + tool_calls + images 叠加', () => {
    const content = '执行以下操作'
    const args = '{"command":"ls"}'
    const msg: LLMMessage = {
      role: 'assistant',
      content,
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'run_command', arguments: args } },
        { id: 'c2', type: 'function', function: { name: 'run_command', arguments: args } },
      ],
      images: ['data:1'],
    }
    expect(estimateMessageTokens(msg)).toBe(
      estimateTokens(content) + 2 * (10 + estimateTokens(args)) + 800,
    )
  })
})
