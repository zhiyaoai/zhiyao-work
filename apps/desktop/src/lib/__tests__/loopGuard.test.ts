/**
 * loopGuard 签名熔断回归测试（PRD §9，P2-2）。
 *
 * 锁定契约：
 * 1. 成功死循环：同签名第 3 次 → onIntervene（干预质询），第 4 次 → onBreak('success-loop')
 *    + LoopGuardBreak 抛出（主循环 catch 转 break）
 * 2. 幂等读取豁免：纯 canvas_get_snapshot 批次永不触发成功熔断（第 5 次也只走失败闸）
 * 3. 失败死循环：同签名（含失败）第 5 次 → onBreak('any-loop')
 * 4. reportSuccess：成功批次更新成功签名（不同签名重置计数）
 * 5. reportFailure：失败批次清零成功计数（保留失败计数继续累加）
 */

import { describe, expect, it, vi } from 'vitest'
import { createLoopGuard, LoopGuardBreak } from '@/lib/agent/loopGuard'

const SIG_A = 'read_file:{"path":"a.ts"}'
const SIG_SNAP = 'canvas_get_snapshot:{}'

function makeGuard() {
  const onIntervene = vi.fn()
  const onBreak = vi.fn()
  const guard = createLoopGuard({ onBreak, onIntervene })
  return { guard, onIntervene, onBreak }
}

describe('createLoopGuard 签名熔断', () => {
  it('成功同签名：第 1-2 次静默，第 3 次干预，第 4 次终止', () => {
    const { guard, onIntervene, onBreak } = makeGuard()
    // 成功签名需先 reportSuccess 建立
    guard.reportSuccess(SIG_A)
    expect(() => guard.record(SIG_A, false)).not.toThrow() // 第 2 次（count=1）
    expect(() => guard.record(SIG_A, false)).not.toThrow() // 第 3 次（count=2）
    expect(onIntervene).not.toHaveBeenCalled()
    expect(() => guard.record(SIG_A, false)).not.toThrow() // 第 4 次（count=3）→ 干预
    expect(onIntervene).toHaveBeenCalledTimes(1)
    expect(onBreak).not.toHaveBeenCalled()
    expect(() => guard.record(SIG_A, false)).toThrow(LoopGuardBreak) // 第 5 次（count=4）→ 终止
    expect(onBreak).toHaveBeenCalledWith('success-loop')
  })

  it('幂等读取豁免：canvas_get_snapshot 批次不触发成功熔断（失败闸仍兜底）', () => {
    const { guard, onIntervene, onBreak } = makeGuard()
    guard.reportSuccess(SIG_SNAP)
    // record 首次是"建立失败签名"（不计），此后每次同签名计数 +1：
    // 前 5 次 record：成功闸被豁免（无干预），失败计数 0-4（未达 5）
    for (let i = 0; i < 5; i++) {
      expect(() => guard.record(SIG_SNAP, true)).not.toThrow()
    }
    expect(onIntervene).not.toHaveBeenCalled()
    // 第 6 次 record（失败计数=5）→ 失败闸兜底终止
    // （豁免只作用于成功闸——PRD §5.2 原设计：失败死循环仍直接 break）
    expect(() => guard.record(SIG_SNAP, true)).toThrow(LoopGuardBreak)
    expect(onBreak).toHaveBeenCalledWith('any-loop')
    expect(onIntervene).not.toHaveBeenCalled() // 成功闸全程未触发
  })

  it('失败死循环：同签名第 5 次相同（第 6 次 record）终止（any-loop）', () => {
    const { guard, onBreak } = makeGuard()
    // 不 reportSuccess——模拟每批都失败（成功签名恒 null）
    // 首次 record 是"建立签名"（else 分支重置），此后每次相同 +1：
    // 第 2-5 次 record 计数 1-4，第 6 次 record 计数 5 → 终止
    for (let i = 0; i < 5; i++) {
      expect(() => guard.record(SIG_A, false)).not.toThrow()
    }
    expect(() => guard.record(SIG_A, false)).toThrow(LoopGuardBreak)
    expect(onBreak).toHaveBeenCalledWith('any-loop')
  })

  it('签名变化重置两道计数', () => {
    const { guard, onIntervene, onBreak } = makeGuard()
    guard.reportSuccess(SIG_A)
    guard.record(SIG_A, false) // count=1
    guard.record('edit_file:{"path":"b.ts"}', false) // 新签名：两道计数重置
    guard.record('edit_file:{"path":"b.ts"}', false)
    guard.record('edit_file:{"path":"b.ts"}', false)
    expect(onIntervene).not.toHaveBeenCalled()
    expect(onBreak).not.toHaveBeenCalled()
  })

  it('reportFailure 清零成功计数但保留失败计数', () => {
    const { guard, onIntervene, onBreak } = makeGuard()
    guard.reportSuccess(SIG_A)
    guard.record(SIG_A, false) // 失败签名建立；成功计数 1
    guard.record(SIG_A, false) // 成功计数 2（失败计数 1）
    // 批次失败：成功计数清零，失败计数保留（1）继续累加
    guard.reportFailure()
    guard.record(SIG_A, false) // 成功计数 1（失败计数 2）
    guard.record(SIG_A, false) // 成功计数 2（失败计数 3）
    // 若 reportFailure 未清零成功计数，第 3 次相同就会触发"成功闸干预"（count=3）
    expect(onIntervene).not.toHaveBeenCalled()
    expect(onBreak).not.toHaveBeenCalled()
    // 继续重试：成功计数到 3 → 干预；到 4 → 终止（success-loop）
    guard.record(SIG_A, false) // 成功计数 3 → 干预（清零后从 1 重计）
    expect(onIntervene).toHaveBeenCalledTimes(1)
    expect(() => guard.record(SIG_A, false)).toThrow(LoopGuardBreak) // 成功计数 4 → 终止
    expect(onBreak).toHaveBeenCalledWith('success-loop')
  })

  it('reportSuccess 更新成功签名：新签名不与旧签名比较', () => {
    const { guard, onIntervene } = makeGuard()
    guard.reportSuccess(SIG_A)
    guard.record(SIG_A, false) // 相同 → 计数 1
    guard.reportSuccess(SIG_SNAP) // 成功签名切换
    guard.record(SIG_SNAP, false) // 不同签名 → 成功计数重置
    expect(onIntervene).not.toHaveBeenCalled()
  })
})
