/**
 * Worktree 隔离服务（渲染层）（gap-roadmap P3B · 2026-10-28）
 *
 * 并行任务文件安全：任务发起时可选「隔离执行」——主进程 git worktree add
 * 建隔离工作区（.zycode/worktrees/<taskId>，分支 zycode/<taskId>），任务的
 * 全部文件操作在 worktree 内进行，主工作区零改动；完成后以「待合入变更」
 * 卡片呈现（diff 预览 + 合入/放弃），对标 Claude Code worktrees。
 *
 * 任务隔离的路由方式：worktree 创建成功后，把该任务发起时的 project handle
 * 的 rootPath 指向 worktree（fs.ts 的 handle 读写都走 rootPath 相对路径），
 * 任务结束（done/error/stop）时弹出合流卡片，合入 = merge 到主分支，放弃 =
 * worktree remove + 分支删除。
 */

import { useAppStore } from '@/store/useAppStore'
import type { ProjectHandle } from '@/lib/fs'

/** 待合入的 worktree 记录（任务完成后展示合流卡片） */
export interface PendingWorktree {
  taskId: string
  /** 主项目根（worktree 的来源仓库） */
  projectRoot: string
  /** worktree 绝对路径 */
  worktreePath: string
  branch: string
  /** 变更文件清单（合流预览） */
  files: string[]
  stat: string
  createdAt: number
}

/** 任务隔离注册表：taskId → 隔离 handle（tools.ts resolveSlot 查表替换，
 *  隔离任务的全部文件工具读写走 worktree rootPath） */
const isolatedHandles = new Map<string, ProjectHandle>()

/** 登记任务隔离 handle（send 发起隔离任务时调用） */
export function registerIsolatedHandle(taskId: string, handle: ProjectHandle): void {
  isolatedHandles.set(taskId, handle)
}

/** 查询任务隔离 handle（无隔离返回 null） */
export function getIsolatedHandle(taskId: string | null): ProjectHandle | null {
  if (!taskId) return null
  return isolatedHandles.get(taskId) ?? null
}

/** 注销任务隔离 handle（任务结束 finalize 时调用） */
export function unregisterIsolatedHandle(taskId: string): void {
  isolatedHandles.delete(taskId)
}

/** 模块级状态（不入 zustand：会话级、低频 UI 订阅用 listener 广播） */
let pending: PendingWorktree[] = []
const listeners = new Set<() => void>()

function notify() {
  for (const l of listeners) l()
}

export function subscribePendingWorktrees(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function getPendingWorktrees(): PendingWorktree[] {
  return [...pending]
}

type WorktreeAPI = {
  worktreeCreate: (root: string, taskId: string) => Promise<{ ok: boolean; worktreePath: string | null; branch: string | null; error: string | null }>
  worktreeDiff: (root: string, taskId: string) => Promise<{ ok: boolean; stat: string; files: string[]; error: string | null }>
  worktreeMerge: (root: string, taskId: string) => Promise<{ ok: boolean; commit: string | null; error: string | null; conflict: boolean }>
  worktreeRemove: (root: string, taskId: string) => Promise<{ ok: boolean; error: string | null }>
}

function api(): WorktreeAPI | null {
  return (window as unknown as { desktopAPI?: WorktreeAPI }).desktopAPI ?? null
}

/**
 * 为任务创建隔离 worktree 并返回切向 worktree 的项目 handle。
 * - 仅 Electron 桌面端 + git 仓库可用；否则返回 null（调用方走普通共享目录执行）
 * - handle 的 rootPath 指向 worktree，tree 从 worktree 扫描（隔离视图）
 */
export async function createIsolatedHandle(
  taskId: string,
): Promise<{ handle: ProjectHandle; worktreePath: string; branch: string } | null> {
  const desktop = api()
  const { project, isGitRepo } = useAppStore.getState()
  if (!desktop || !project || !isGitRepo) return null

  const root = project.rootPath
  if (!root) return null
  const res = await desktop.worktreeCreate(root, taskId)
  if (!res.ok || !res.worktreePath || !res.branch) {
    console.warn('[worktree] 创建失败，回退共享目录执行:', res.error)
    return null
  }

  // 为 worktree 构建独立 handle（文件读写全部走 worktree rootPath）
  const { buildProjectHandleForPath } = await import('@/lib/fs')
  const handle = await buildProjectHandleForPath(res.worktreePath)
  if (!handle) {
    console.warn('[worktree] handle 构建失败，回退共享目录执行')
    return null
  }
  return { handle, worktreePath: res.worktreePath, branch: res.branch }
}

/**
 * 任务结束：登记待合入卡片（无变更则直接清理 worktree）
 */
export async function finalizeTaskWorktree(taskId: string): Promise<void> {
  const desktop = api()
  const { project } = useAppStore.getState()
  if (!desktop || !project) return
  const root = project.rootPath
  if (!root) return

  const diff = await desktop.worktreeDiff(root, taskId)
  if (!diff.ok || diff.files.length === 0) {
    // 无变更：直接清理
    await desktop.worktreeRemove(root, taskId).catch(() => undefined)
    return
  }

  pending = [
    ...pending.filter((p) => p.taskId !== taskId),
    {
      taskId,
      projectRoot: root,
      worktreePath: '',
      branch: `zycode/${taskId.replace(/[^\w-]/g, '_')}`,
      files: diff.files,
      stat: diff.stat,
      createdAt: Date.now(),
    },
  ]
  notify()
}

/** 合入：merge 到主分支（冲突时引导手动处理） */
export async function mergePendingWorktree(taskId: string): Promise<{ ok: boolean; conflict: boolean; error: string | null }> {
  const desktop = api()
  const rec = pending.find((p) => p.taskId === taskId)
  if (!desktop || !rec) return { ok: false, conflict: false, error: '记录不存在' }
  const res = await desktop.worktreeMerge(rec.projectRoot, taskId)
  if (res.ok) {
    await desktop.worktreeRemove(rec.projectRoot, taskId).catch(() => undefined)
    pending = pending.filter((p) => p.taskId !== taskId)
    notify()
    return { ok: true, conflict: false, error: null }
  }
  return { ok: false, conflict: res.conflict, error: res.error }
}

/** 放弃：直接清理 worktree + 分支 */
export async function discardPendingWorktree(taskId: string): Promise<void> {
  const desktop = api()
  const rec = pending.find((p) => p.taskId === taskId)
  if (!desktop || !rec) return
  await desktop.worktreeRemove(rec.projectRoot, taskId).catch(() => undefined)
  pending = pending.filter((p) => p.taskId !== taskId)
  notify()
}
