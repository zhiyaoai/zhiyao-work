/**
 * 签名熔断守卫（P2-1 store 提纯，PRD §8.1：从 useAIStore send 主循环抽离，
 * createLoopGuard({onBreak, onIntervene}) 工厂形态，行为零变更）。
 *
 * 两道死循环闸（原 send 闭包内散落的 let 计数器）：
 * 1. 成功死循环：连续 3 次完全相同的成功调用（AI 未理解工具结果）——
 *    P1-2 干预优先（Unloop 模式）：第 3 次注入干预质询（onIntervene），
 *    第 4 次仍相同才真正终止（onBreak）；纯幂等读取批次豁免。
 * 2. 失败死循环：连续 5 次相同签名调用含失败（AI 无法取得正确上下文）——
 *    直接 onBreak（纯浪费无信息增量）。
 *
 * 终止信号机制：onBreak 回调抛 LoopGuardBreak 异常（携带 reason），record 调用方
 * try/catch 捕获后 break 主循环——把"守卫判定"与"主循环控制流"解耦（守卫模块
 * 无需持有循环控制权，回调注入 UI 副作用）。
 *
 * 纯度约定：本文件不 import useAIStore——干预/终止的 UI 副作用（注入消息、
 * toolTraceGuard 日志、终断文案）经回调注入，主循环持有实例。
 */

/** createLoopGuard 回调集 */
export interface LoopGuardCallbacks {
  /** 成功死循环第 4 次（干预无效）或失败死循环第 5 次触发：终止主循环
   *  实现方应执行终断 UI 副作用（终断文案 + toolTraceGuard 日志），
   *  然后抛出 LoopGuardBreak（record 会原样向上传播） */
  onBreak: (reason: 'success-loop' | 'any-loop') => void
  /** 成功死循环第 3 次触发：注入干预质询（AI 一次自证/自纠机会） */
  onIntervene: () => void
}

/** 终止信号：onBreak 执行完终断副作用后抛出，record 透传，调用方 catch 后 break */
export class LoopGuardBreak extends Error {
  constructor(public readonly reason: 'success-loop' | 'any-loop') {
    super(`loop-guard-break: ${reason}`)
    this.name = 'LoopGuardBreak'
  }
}

/** createLoopGuard 返回的守卫实例（命令式状态机，send 主循环每轮调用 record） */
export interface LoopGuard {
  /**
   * 记录本轮批次签名（主循环在拿到 toolCallsToExecute 后、执行前调用）。
   * @param batchSigs 批量调用排序签名（tool:args|tool:args 排序 join）
   * @param isIdempotentReadBatch 纯幂等读取批次（如全 canvas_get_snapshot）——
   *        成功死循环豁免（AI 重调往往是结果被老化截断后"等数据"，不是空转），
   *        失败死循环与迭代上限仍兜底
   * @throws LoopGuardBreak 终止信号（onBreak 完成终断副作用后抛出）
   */
  record: (batchSigs: string, isIdempotentReadBatch: boolean) => void
  /** 工具批次全部执行成功后更新成功签名（失败死循环计数已在 record 内处理） */
  reportSuccess: (batchSigs: string) => void
  /** 工具批次含失败：清零成功签名计数（保留失败计数——失败死循环仍需累加） */
  reportFailure: () => void
}

/** 成功死循环阈值：第 3 次注入干预质询，第 4 次终止 */
export const MAX_SAME_CALLS = 3
/** 失败死循环阈值（更长容忍：AI 可能需要几次尝试） */
export const MAX_SAME_ANY_CALLS = 5

/**
 * 创建签名熔断守卫实例（send 主循环每次任务持有独立实例——计数器生命周期
 * 原为 send 闭包变量，随任务结束销毁，语义不变）。
 */
export function createLoopGuard(callbacks: LoopGuardCallbacks): LoopGuard {
  let lastSuccessSignature: string | null = null
  let sameSignatureCount = 0
  // P1-2：签名干预质询已发标志（第 3 次相同成功调用注入，第 4 次终止）
  let signatureInterventionSent = false

  // 失败死循环检测：更长的容忍度（5次），因为 AI 可能需要几次尝试
  let lastAnySignature: string | null = null
  let sameAnySignatureCount = 0

  return {
    record(batchSigs: string, isIdempotentReadBatch: boolean) {
      if (batchSigs === lastSuccessSignature) {
        sameSignatureCount++
        // P1-2 签名熔断干预优先（2026-11-01，Unloop 模式）：第 3 次命中不再直接
        // break——先注入干预质询（"你已连续 3 次发起完全相同的调用，请说明理由
        // 并换方案"），给 AI 一次自证/自纠机会；第 4 次仍相同才真正终止。
        // 失败死循环（阈值 5）保持直接 break——纯浪费无信息增量。
        if (sameSignatureCount >= MAX_SAME_CALLS && !isIdempotentReadBatch) {
          if (!signatureInterventionSent) {
            signatureInterventionSent = true
            callbacks.onIntervene()
          } else {
            // 第 4 次：干预无效，真正终止
            callbacks.onBreak('success-loop')
            throw new LoopGuardBreak('success-loop')
          }
        }
      } else {
        sameSignatureCount = 0
        signatureInterventionSent = false
      }

      // 失败死循环检测：更长容忍度（5次），覆盖成功+失败
      if (batchSigs === lastAnySignature) {
        sameAnySignatureCount++
        if (sameAnySignatureCount >= MAX_SAME_ANY_CALLS) {
          callbacks.onBreak('any-loop')
          throw new LoopGuardBreak('any-loop')
        }
      } else {
        sameAnySignatureCount = 0
        lastAnySignature = batchSigs
      }
    },
    reportSuccess(batchSigs: string) {
      // 成功时更新签名用于重复检测
      lastSuccessSignature = batchSigs
    },
    reportFailure() {
      // 失败时清空成功调用计数器（允许 AI 重试同一调用）
      // 但保留 sameAnySignatureCount 用于"失败死循环"检测
      sameSignatureCount = 0
    },
  }
}
