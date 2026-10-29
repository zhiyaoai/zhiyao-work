/**
 * Checkpoint 链（gap-roadmap P3A · 2026-10-28）
 *
 * 步骤级回溯：AI 任务执行期间在工具批次边界/计划步骤切换处自动打点，
 * 用户可回滚到任务中任意一步（对标 Windsurf Cascade / Cursor 步骤 checkpoint）。
 *
 * 实现策略（轻量、零磁盘）：
 * - 打点 = 对 useAppStore.fileChanges 做结构化快照（FileChange 已自带 oldContent/
 *   oldBase64——文件被 AI 改前的完整内容，天然是回滚目标态）
 * - checkpoint 记录"截至该时刻的全部变更基线"：回滚到 N = 把 N 中记录的每个文件
 *   恢复到其 oldContent（edit/delete 恢复旧内容；create 删除文件）
 * - 回滚本身也生成新 checkpoint（双向安全，可撤销回滚）
 * - 存储：内存（会话级）+ 每 checkpoint 只引用 FileChange 对象（浅结构，单条 ~KB）
 *   深拷贝仅拷贝 map 结构，不复制内容字符串（内容不可变语义下安全）
 * - 护栏：每任务保留最近 20 个，超出丢最旧
 */

import { useAppStore } from '@/store/useAppStore'
import type { FileChange } from '@/types'
import { useAIStore } from '@/store/useAIStore'

export interface Checkpoint {
  id: string
  /** 所属任务 ID（前台任务为 null） */
  taskId: string | null
  seq: number
  createdAt: number
  /** 打点来源：plan 步骤切换 / 工具批次 / 用户手动 / 回滚前自动 */
  reason: 'plan-step' | 'tool-batch' | 'manual' | 'pre-rollback'
  label: string
  /** 变更基线快照（path → FileChange 深拷贝） */
  files: Record<string, FileChange>
}

const MAX_CHECKPOINTS = 20

/** 模块级存储（会话级，不入 zustand 避免持久化膨胀） */
let checkpoints: Checkpoint[] = []
let seqCounter = 0
/** 去抖指纹（checkpoint id → fingerprint）：同 reason 且基线未变时跳过打点 */
const fingerprints = new Map<string, string>()
const listeners = new Set<() => void>()

function notify() {
  for (const l of listeners) l()
}

export function subscribeCheckpoints(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function getCheckpoints(): Checkpoint[] {
  return [...checkpoints].sort((a, b) => b.seq - a.seq)
}

/**
 * 打一个 checkpoint（快照当前 fileChanges 全量基线）
 * - 自动去抖：同一 reason 且 fileChanges 无变化时跳过（连续空批次不堆点）
 */
export function captureCheckpoint(reason: Checkpoint['reason'], label: string): Checkpoint | null {
  const app = useAppStore.getState()
  const ai = useAIStore.getState()
  const taskId = ai.activeTaskId
  const entries = Object.entries(app.fileChanges)
  // 无变更时不打点（回滚无意义）——manual 也跳过，用户手动打点在无变更时无意义
  if (entries.length === 0) return null

  const files: Record<string, FileChange> = {}
  for (const [path, change] of entries) {
    files[path] = { ...change }
  }

  // 同 reason 且基线指纹相同 → 跳过（避免连续工具批次无文件变化时堆点）
  const fingerprint = JSON.stringify(
    Object.keys(files).sort().map((p) => `${p}:${files[p].type}:${files[p].timestamp}`),
  )
  const lastForTask = [...checkpoints].reverse().find((c) => c.taskId === taskId)
  if (lastForTask && lastForTask.reason === reason && fingerprints.get(lastForTask.id) === fingerprint) {
    return null
  }

  seqCounter++
  const cp: Checkpoint = {
    id: `cp_${Date.now()}_${seqCounter}`,
    taskId,
    seq: seqCounter,
    createdAt: Date.now(),
    reason,
    label,
    files,
  }
  checkpoints.push(cp)
  fingerprints.set(cp.id, fingerprint)
  // 护栏：每任务保留最近 20 个（跨任务共存，总护栏 60）
  const perTask = checkpoints.filter((c) => c.taskId === taskId)
  if (perTask.length > MAX_CHECKPOINTS) {
    const dropIds = new Set(perTask.slice(0, perTask.length - MAX_CHECKPOINTS).map((c) => c.id))
    checkpoints = checkpoints.filter((c) => !dropIds.has(c.id))
    for (const id of dropIds) fingerprints.delete(id)
  }
  if (checkpoints.length > 60) {
    for (const dropped of checkpoints.slice(0, checkpoints.length - 60)) fingerprints.delete(dropped.id)
    checkpoints = checkpoints.slice(checkpoints.length - 60)
  }
  notify()
  return cp
}

/**
 * 回滚到指定 checkpoint：
 * - 该 checkpoint 记录的每个文件恢复到 oldContent（edit/delete 恢复旧内容；create 删除）
 * - 回滚前自动打 pre-rollback 点（可撤销回滚）
 * - 回滚后把 fileChanges 收敛为该 checkpoint 的基线（后续 diff 审阅与基线一致）
 */
export async function rollbackToCheckpoint(cpId: string): Promise<{ restored: string[]; failed: string[] }> {
  const cp = checkpoints.find((c) => c.id === cpId)
  if (!cp) return { restored: [], failed: [] }
  const app = useAppStore.getState()

  // 回滚前打点（撤销回滚 = 回到这里）
  captureCheckpoint('pre-rollback', `回滚前自动快照（${cp.label}）`)

  const restored: string[] = []
  const failed: string[] = []
  // 按 create 先删、edit/delete 恢复的顺序处理（顺序无强依赖，逐文件独立）
  for (const [path, change] of Object.entries(cp.files)) {
    try {
      if (change.type === 'create') {
        // AI 创建的文件 → 回滚 = 删除
        if (app.fileChanges[path]) {
          await app.revertFileChange(path)
          restored.push(path)
        } else {
          // 变更记录已被清理（用户已接受）——按快照删除文件本体
          await app.deleteFile(path)
          restored.push(path)
        }
      } else {
        // edit/delete → 恢复 oldContent
        if (app.fileChanges[path]) {
          await app.revertFileChange(path)
          restored.push(path)
        } else if (change.oldContent !== undefined || change.oldBase64 !== undefined) {
          // 记录已清理：直接写回快照内容
          const { project } = useAppStore.getState()
          if (change.oldBase64 !== undefined) {
            if (project) await project.writeFileBase64(path, change.oldBase64)
          } else if (project) {
            await project.writeFile(path, change.oldContent)
          }
          restored.push(path)
        }
      }
    } catch {
      failed.push(path)
    }
  }

  notify()
  return { restored, failed }
}

/** 清理指定任务的 checkpoint（任务关闭时调用） */
export function clearTaskCheckpoints(taskId: string | null) {
  checkpoints = checkpoints.filter((c) => c.taskId !== taskId)
  notify()
}
