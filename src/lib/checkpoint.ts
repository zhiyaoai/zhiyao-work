/**
 * Checkpoint 链（gap-roadmap P3A · 2026-10-28；轮次语义重设计 2026-10-30）
 *
 * AI 任务执行期间在工具批次边界自动打点，「修改轮次」UI 按对话归组展示，
 * 支持逐文件审阅、整轮接受、整轮撤回。
 *
 * 实现策略（轻量、零磁盘）：
 * - 打点 = 对 useAppStore.fileChanges 做结构化快照（FileChange 已自带 oldContent/
 *   oldBase64——文件被 AI 改前的完整内容，天然是回滚目标态）
 * - checkpoint 记录"截至该时刻的全部变更基线"
 * - 存储：内存（会话级）+ 每 checkpoint 只引用 FileChange 对象（浅结构，单条 ~KB）
 *   深拷贝仅拷贝 map 结构，不复制内容字符串（内容不可变语义下安全）
 * - 护栏：每任务保留最近 20 个，超出丢最旧
 *
 * 分组（P3A 重设计 2026-10-30）：UI 展示的「一轮」= 一次用户对话（send 调用），
 * 同一对话内的多个工具批次共享 sendId → 归入同一轮；批次仍是快照锚点，
 * 每轮取「该对话最后一个批次」的基线作为该轮结束态
 *
 * 列表生命周期：撤回第 N 轮 → N 之后轮次删除；接受第 N 轮 → N 及之前轮次删除；
 * 全部接受/撤销 → 全部清空，轮次计数从第 1 轮重新开始
 */

import { useAppStore } from '@/store/useAppStore'
import { gitRepo } from '@/lib/git'
import type { FileChange } from '@/types'
import { useAIStore } from '@/store/useAIStore'

export interface Checkpoint {
  id: string
  /** 所属任务 ID（前台任务为 null） */
  taskId: string | null
  /** 归属项目（useAppStore.project.rootPath；无项目 fallback 时为 fallback 标识）：
   *  多项目共存时按项目过滤，避免历史时间线/撤回跨项目串数据 */
  projectId: string
  /** 归属「一次对话」ID（useAIStore.send 每次调用生成）：同一次对话内所有
   *  工具批次打点共享同一 sendId → UI 按对话分组为「一轮」，而非按批次拆轮 */
  sendId: string | null
  seq: number
  createdAt: number
  /** 打点来源：plan 步骤切换 / 工具批次 / 用户手动 / 回滚前自动 */
  reason: 'plan-step' | 'tool-batch' | 'manual' | 'pre-rollback'
  label: string
  /** 变更基线快照（path → FileChange 深拷贝） */
  files: Record<string, FileChange>
}

/** 当前归属项目标识：project.rootPath（Electron 项目模式）；无项目时打点方
 *  不涉及文件（captureCheckpoint 已在无变更时跳过），回退空串兜底 */
function currentProjectId(): string {
  return useAppStore.getState().project?.rootPath ?? ''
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
  // 按当前项目过滤（多项目共存时时间线只看本项目的轮次）
  const pid = currentProjectId()
  return [...checkpoints].filter((c) => c.projectId === pid).sort((a, b) => b.seq - a.seq)
}

/**
 * 打一个 checkpoint（快照当前 fileChanges 全量基线）
 * - 自动去抖：同一 reason 且 fileChanges 无变化时跳过（连续空批次不堆点）
 * - sendId：一次对话 ID（同对话批次共享）——分组依据，见 Checkpoint.sendId 注释
 */
export function captureCheckpoint(
  reason: Checkpoint['reason'],
  label: string,
  sendId?: string | null,
): Checkpoint | null {
  const app = useAppStore.getState()
  const ai = useAIStore.getState()
  const taskId = ai.activeTaskId
  const projectId = currentProjectId()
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
  const lastForTask = [...checkpoints].reverse().find((c) => c.taskId === taskId && c.projectId === projectId)
  if (lastForTask && lastForTask.reason === reason && fingerprints.get(lastForTask.id) === fingerprint) {
    return null
  }

  seqCounter++
  const cp: Checkpoint = {
    id: `cp_${Date.now()}_${seqCounter}`,
    taskId,
    projectId,
    sendId: sendId ?? null,
    seq: seqCounter,
    createdAt: Date.now(),
    reason,
    label,
    files,
  }
  checkpoints.push(cp)
  fingerprints.set(cp.id, fingerprint)
  // 护栏：每任务保留最近 20 个（按项目+任务计数，跨项目共存，总护栏 60）
  const perTask = checkpoints.filter((c) => c.taskId === taskId && c.projectId === projectId)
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
 * 撤回到指定轮之后（用户语义「撤回」：保留该轮及其之前的修改，撤销其后所有轮次）：
 * - 目标态 = 基线 cp 记录的全部变更（该轮刚结束时的 fileChanges 快照）
 * - 当前活记录与基线的差异收敛：
 *   1) 当前有记录、基线无 → 轮后新增的变更 → revertFileChange 撤销
 *      （create 删文件；edit/delete 恢复该记录 oldContent = 上一轮结束时内容）
 *   2) 两边都有但记录不同（轮后又改过）→ 磁盘写回基线 newContent + 记录恢复为基线版
 *      （写 newContent 而非逐轮撤销：多轮改同一文件时，逐轮叠加撤销只能回到倒数第二次
 *       修改前，唯一可信的「轮 N 结束时内容」存在基线快照的 newContent 里）
 *   3) 当前无记录（该文件已被接受/撤销过）→ 跳过不复活——用户已处理的决定优先于时间旅行
 *   4) 一致 → 不动
 * - 撤回后删除其后所有 checkpoint（被撤回的轮从列表消失，撤回不可再撤销）
 * - 例外：二进制编辑记录（office 工具）的 newContent 是占位描述（"[edit_document] …"）
 *   而非真实文件内容，写回会损坏文件 → 跳过，在结果 skipped 中返回，由 UI 提示手动处理
 */
export async function rollbackToCheckpoint(
  cpId: string,
): Promise<{ restored: string[]; failed: string[]; skipped: string[] }> {
  const cp = checkpoints.find((c) => c.id === cpId)
  if (!cp) return { restored: [], failed: [], skipped: [] }

  const restored: string[] = []
  const failed: string[] = []
  const skipped: string[] = []
  // 二进制编辑记录的占位 newContent（office 工具产生，非真实内容，不能写回磁盘）
  const isPlaceholder = (c: FileChange) => /^\[(edit_document|convert_document)\]/.test(c.newContent)

  // 1) 当前有记录、基线无 → 轮后新增的变更 → 撤销
  for (const path of Object.keys(useAppStore.getState().fileChanges)) {
    if (cp.files[path]) continue
    try {
      await useAppStore.getState().revertFileChange(path)
      restored.push(path)
    } catch {
      failed.push(path)
    }
  }

  // 2) 基线中的文件 → 收敛到基线状态（该轮刚结束时）
  for (const [path, base] of Object.entries(cp.files)) {
    const cur = useAppStore.getState().fileChanges[path]
    // 已处理（接受/撤销过，无活记录）→ 跳过不复活（用户决定优先）
    if (!cur) continue
    // 记录一致（未再动过）→ 已是目标态
    if (cur.type === base.type && cur.timestamp === base.timestamp) continue
    try {
      if (isPlaceholder(base)) {
        // 二进制编辑：占位 newContent 无法写回，跳过（不动盘、不恢复记录）
        skipped.push(path)
        continue
      }
      const { project } = useAppStore.getState()
      if (base.type === 'delete') {
        // 基线态 = 文件已删除（可能被轮后重建）→ 确保删除（不存在 = 目标态已达成）
        try {
          await useAppStore.getState().deleteFile(path)
        } catch { /* 文件已不存在 */ }
      } else {
        // create/edit 基线 → 磁盘写回基线 newContent（该轮结束时的内容）
        if (project) {
          await project.writeFile(path, base.newContent)
          gitRepo.updateFile(path, base.newContent)
        } else {
          // 无项目 fallback（与 revertFileChange 同款兜底）
          const cwd = await useAppStore.getState().getFallbackCwd()
          const desktopAPI = (window as unknown as {
            desktopAPI?: { writeFile: (root: string, rel: string, c: string) => Promise<void> }
          }).desktopAPI
          if (!cwd || !desktopAPI) {
            failed.push(path)
            continue
          }
          await desktopAPI.writeFile(cwd, path, base.newContent)
        }
        // 同步编辑器缓存/dirty（与 revertFileChange edit 分支同款收尾）
        useAppStore.setState((s) => {
          const newDirty = new Set(s.dirtyPaths)
          newDirty.delete(path)
          return {
            fileContents: { ...s.fileContents, [path]: base.newContent },
            dirtyPaths: newDirty,
            tabs: s.tabs.map((t) => (t.path === path ? { ...t, dirty: false } : t)),
          }
        })
      }
      // 恢复基线记录（后续 diff 审阅 / 逐文件撤销以基线为准）
      useAppStore.getState().recordFileChange({ ...base })
      restored.push(path)
    } catch {
      failed.push(path)
    }
  }

  // 被撤回的轮次直接移除（列表不再显示；撤回不可再撤销）
  clearCheckpointsAfter(cpId)

  // 文件树刷新（create 重建 / delete 移除后树需同步）
  const st = useAppStore.getState()
  if (st.refreshTreeForMode) await st.refreshTreeForMode(st.mode)

  notify()
  return { restored, failed, skipped }
}

/** 删除指定点之后的所有 checkpoint（撤回时移除被撤轮次；含 fingerprints） */
function clearCheckpointsAfter(cpId: string) {
  const cp = checkpoints.find((c) => c.id === cpId)
  if (!cp) return
  for (const c of checkpoints) {
    if (c.seq > cp.seq) fingerprints.delete(c.id)
  }
  checkpoints = checkpoints.filter((c) => c.seq <= cp.seq)
}

/** 清空当前项目的全部 checkpoint（「全部接受/全部撤销」后时间线清空，
 *  计数从第 1 轮重新开始；不影响其他项目） */
export function clearAllCheckpoints() {
  const pid = currentProjectId()
  for (const c of checkpoints) {
    if (c.projectId === pid) fingerprints.delete(c.id)
  }
  checkpoints = checkpoints.filter((c) => c.projectId !== pid)
  notify()
}

/** 清理指定任务的 checkpoint（任务关闭时调用） */
export function clearTaskCheckpoints(taskId: string | null) {
  checkpoints = checkpoints.filter((c) => c.taskId !== taskId)
  notify()
}
