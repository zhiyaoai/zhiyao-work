/**
 * Git Worktree 隔离 IPC（gap-roadmap P3B · 2026-10-28）
 *
 * 并行任务的文件安全隔离：任务可选在独立 git worktree 中执行（隔离目录
 * .zycode/worktrees/<taskId>，分支 zycode/<taskId>），主工作区零改动；
 * 完成后以 diff 形式合入主分支（对标 Claude Code worktrees / Cursor 云沙箱）。
 *
 * 前置条件：项目根为 git 仓库（isGitRepo）。非 git 项目不可用（调用方须校验）。
 * 实现走 git CLI（child_process execFile）——比 isomorphic-git 简单且 worktree
 * 子命令支持完整；git 2.17+ 内置 worktree。
 */
import { ipcMain } from 'electron'
import { execFile } from 'node:child_process'
import path from 'node:path'
import fsp from 'node:fs/promises'

/** worktree 根目录（相对项目根） */
const WORKTREE_BASE = '.zycode/worktrees'
/** worktree 分支前缀 */
const BRANCH_PREFIX = 'zycode/'

/** 执行 git 命令（项目根为 cwd） */
function git(projectRoot: string, args: string[], timeoutMs = 30_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: projectRoot, timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        })
      },
    )
  })
}

export interface WorktreeInfo {
  ok: boolean
  /** worktree 绝对路径（成功时） */
  worktreePath: string | null
  /** 分支名（成功时） */
  branch: string | null
  error: string | null
}

export interface WorktreeDiff {
  ok: boolean
  /** 与主分支的差异（git diff --stat 输出） */
  stat: string
  /** 变更文件列表（相对路径） */
  files: string[]
  error: string | null
}

export interface WorktreeMergeResult {
  ok: boolean
  /** 合入后主分支的 HEAD commit */
  commit: string | null
  error: string | null
}

export function registerGitWorktreeIpc(): void {
  /** 创建隔离 worktree：git worktree add .zycode/worktrees/<taskId> -b zycode/<taskId> */
  ipcMain.handle('git:worktreeCreate', async (_event, projectRoot: string, taskId: string): Promise<WorktreeInfo> => {
    if (!projectRoot || !taskId) return { ok: false, worktreePath: null, branch: null, error: '参数缺失' }
    const safeTaskId = taskId.replace(/[^\w-]/g, '_')
    const wtPath = path.join(projectRoot, WORKTREE_BASE, safeTaskId)
    const branch = `${BRANCH_PREFIX}${safeTaskId}`

    // 幂等：worktree 已存在直接复用（任务重连场景）
    try {
      await fsp.access(wtPath)
      return { ok: true, worktreePath: wtPath, branch, error: null }
    } catch {
      // 不存在 → 走创建
    }

    // 确保基目录存在
    await fsp.mkdir(path.dirname(wtPath), { recursive: true }).catch(() => undefined)

    // 分支已存在（上次任务残留同 id）：先删旧分支（worktree 已被清理的孤儿分支）
    const branchCheck = await git(projectRoot, ['rev-parse', '--verify', branch])
    if (branchCheck.code === 0) {
      await git(projectRoot, ['branch', '-D', branch])
    }

    const res = await git(projectRoot, ['worktree', 'add', wtPath, '-b', branch], 60_000)
    if (res.code !== 0) {
      return { ok: false, worktreePath: null, branch: null, error: `git worktree add 失败: ${res.stderr || res.stdout}`.slice(0, 300) }
    }
    return { ok: true, worktreePath: wtPath, branch, error: null }
  })

  /** 查询 worktree 相对主分支的变更清单（合流预览用） */
  ipcMain.handle('git:worktreeDiff', async (_event, projectRoot: string, taskId: string): Promise<WorktreeDiff> => {
    const safeTaskId = taskId.replace(/[^\w-]/g, '_')
    const wtPath = path.join(projectRoot, WORKTREE_BASE, safeTaskId)
    const branch = `${BRANCH_PREFIX}${safeTaskId}`
    try {
      await fsp.access(wtPath)
    } catch {
      return { ok: false, stat: '', files: [], error: 'worktree 不存在' }
    }
    const statRes = await git(wtPath, ['diff', '--stat', 'HEAD'])
    const nameRes = await git(wtPath, ['diff', '--name-only', 'HEAD'])
    if (nameRes.code !== 0) {
      return { ok: false, stat: '', files: [], error: `git diff 失败: ${nameRes.stderr}`.slice(0, 200) }
    }
    // 未提交的变更 + 相对主分支已提交的变更合并展示
    const uncommitted = nameRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    const mainBranchRes = await git(wtPath, ['diff', '--name-only', branch, '--'])
    const committedRes = await git(wtPath, ['log', '--name-only', '--pretty=format:', branch])
    const committed = committedRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    const files = [...new Set([...uncommitted, ...committed])]
    void mainBranchRes
    return {
      ok: true,
      stat: statRes.stdout || '（无变更）',
      files,
      error: null,
    }
  })

  /**
   * 合流：worktree 内的变更（已提交 + 未提交）合入主工作区当前分支。
   * 策略：worktree 内先 add -A + commit（未提交变更打包），再在主工作区 merge。
   * 冲突不自动解决——返回 conflict 标记由调用方引导用户处理。
   */
  ipcMain.handle('git:worktreeMerge', async (_event, projectRoot: string, taskId: string): Promise<WorktreeMergeResult & { conflict: boolean }> => {
    const safeTaskId = taskId.replace(/[^\w-]/g, '_')
    const wtPath = path.join(projectRoot, WORKTREE_BASE, safeTaskId)
    const branch = `${BRANCH_PREFIX}${safeTaskId}`
    try {
      await fsp.access(wtPath)
    } catch {
      return { ok: false, commit: null, error: 'worktree 不存在', conflict: false }
    }

    // 1. worktree 内打包未提交变更
    const addRes = await git(wtPath, ['add', '-A'])
    if (addRes.code !== 0) return { ok: false, commit: null, error: `git add 失败: ${addRes.stderr}`.slice(0, 200), conflict: false }
    // 有变更才需要 commit（空提交会失败）
    const hasChanges = await git(wtPath, ['status', '--porcelain'])
    if (hasChanges.stdout.trim()) {
      const commitRes = await git(wtPath, ['commit', '-m', `zycode: 任务 ${safeTaskId} 隔离执行变更`])
      if (commitRes.code !== 0) return { ok: false, commit: null, error: `git commit 失败: ${commitRes.stderr}`.slice(0, 200), conflict: false }
    }

    // 2. 主工作区合并该分支（优先 fast-forward；不可 ff 走 merge）
    const ffRes = await git(projectRoot, ['merge', '--ff-only', branch])
    if (ffRes.code === 0) {
      const head = await git(projectRoot, ['rev-parse', 'HEAD'])
      return { ok: true, commit: head.stdout.trim(), error: null, conflict: false }
    }
    const mergeRes = await git(projectRoot, ['merge', branch, '-m', `zycode: 合入任务 ${safeTaskId}`])
    if (mergeRes.code === 0) {
      const head = await git(projectRoot, ['rev-parse', 'HEAD'])
      return { ok: true, commit: head.stdout.trim(), error: null, conflict: false }
    }
    // 冲突：检测并中止合并（保持主工作区干净，用户手动处理）
    if (/CONFLICT|Automatic merge failed/i.test(mergeRes.stdout + mergeRes.stderr)) {
      await git(projectRoot, ['merge', '--abort'])
      return {
        ok: false,
        commit: null,
        error: '合并冲突：已中止自动合并。请在主工作区手动处理（或导出 patch 后应用）。',
        conflict: true,
      }
    }
    return { ok: false, commit: null, error: `git merge 失败: ${mergeRes.stderr || mergeRes.stdout}`.slice(0, 300), conflict: false }
  })

  /** 清理：worktree remove + 分支删除（合入后/放弃后调用；应用退出孤儿清理也可用） */
  ipcMain.handle('git:worktreeRemove', async (_event, projectRoot: string, taskId: string): Promise<{ ok: boolean; error: string | null }> => {
    const safeTaskId = taskId.replace(/[^\w-]/g, '_')
    const wtPath = path.join(projectRoot, WORKTREE_BASE, safeTaskId)
    const branch = `${BRANCH_PREFIX}${safeTaskId}`
    const rmRes = await git(projectRoot, ['worktree', 'remove', '--force', wtPath])
    const brRes = await git(projectRoot, ['branch', '-D', branch])
    if (rmRes.code !== 0 && brRes.code !== 0) {
      return { ok: false, error: `清理失败: ${rmRes.stderr || brRes.stderr}`.slice(0, 200) }
    }
    return { ok: true, error: null }
  })
}
