import type { GitChange, GitCommit } from '@/types'

/**
 * 轻量级 Git 状态管理（内存模型）
 *
 * 说明：Web 环境无法直接访问 .git 目录，此处基于「打开项目时的文件快照」
 * 模拟 Git 工作流（修改/暂存/提交/历史）。完整产品将在 Tauri 后端
 * 集成 isomorphic-git 或调用系统 git，实现真实仓库读写。
 */
export class GitRepo {
  private snapshot = new Map<string, string>() // 打开时的文件快照（HEAD）
  private working = new Map<string, string>() // 当前工作区内容
  private staged = new Set<string>() // 已暂存路径
  private commits: GitCommit[] = []
  private headOid: string | null = null
  private author = 'Zhiyao Work User'
  private email = 'user@example.com'
  private commitSnapshots = new Map<string, Map<string, string>>()
  /**
   * P2 修复：被 updateFile/addFile/removeFile 触碰过的路径集合。
   * working 与 snapshot 的初始内容完全一致，任何差异必然源于这三处写入——
   * status() 据此只扫 touched（旧实现每秒全量 diff 项目所有快照文件，
   * StatusBar 1s 轮询下 O(文件数×行数) 是打开大项目后的持续 CPU 税）。
   */
  private touched = new Set<string>()

  /** 初始化：记录文件快照，若有已提交历史则作为初始 HEAD */
  init(files: Map<string, string>, initialCommit = true): void {
    this.snapshot.clear()
    this.working.clear()
    this.staged.clear()
    this.commitSnapshots.clear()
    this.touched.clear()
    files.forEach((content, path) => {
      this.snapshot.set(path, content)
      this.working.set(path, content)
    })
    if (initialCommit && files.size > 0) {
      this.commits = []
      this.headOid = null
      this.stageAll()
      this.commit('Initial commit', true)
    }
  }

  /** 更新工作区文件内容（编辑器保存时调用） */
  updateFile(path: string, content: string): void {
    this.working.set(path, content)
    this.touched.add(path)
  }

  /** 新增文件 */
  addFile(path: string, content: string): void {
    this.working.set(path, content)
    this.touched.add(path)
  }

  /** 删除文件 */
  removeFile(path: string): void {
    this.working.delete(path)
    this.touched.add(path)
  }

  /** 计算状态列表（P2：只扫 touched 路径——未触碰路径 working≡snapshot，无需 diff） */
  status(): GitChange[] {
    const changes: GitChange[] = []
    for (const path of this.touched) {
      const oldContent = this.snapshot.get(path)
      const newContent = this.working.get(path)
      let status: GitChange['status']
      if (oldContent === undefined && newContent !== undefined) status = 'untracked'
      else if (oldContent !== undefined && newContent === undefined) status = 'deleted'
      else if (oldContent !== newContent) status = 'modified'
      else continue
      const { additions, deletions } = diffLines(oldContent ?? '', newContent ?? '')
      changes.push({
        path,
        status,
        staged: this.staged.has(path),
        additions,
        deletions,
      })
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path))
  }

  stage(path: string): void {
    this.staged.add(path)
  }

  unstage(path: string): void {
    this.staged.delete(path)
  }

  stageAll(): void {
    for (const change of this.status()) this.staged.add(change.path)
  }

  unstageAll(): void {
    this.staged.clear()
  }

  /** 提交：将暂存区内容写入新 commit，更新快照 */
  commit(message: string, skipEmpty = false): GitCommit | null {
    const stagedPaths = [...this.staged]
    if (stagedPaths.length === 0 && !skipEmpty) return null
    const oid = generateOid()
    const commit: GitCommit = {
      oid,
      message,
      author: this.author,
      email: this.email,
      timestamp: Date.now(),
      parents: this.headOid ? [this.headOid] : [],
    }
    this.commits.unshift(commit)
    this.headOid = oid
    // 暂存内容写入快照
    for (const path of stagedPaths) {
      const content = this.working.get(path)
      if (content !== undefined) this.snapshot.set(path, content)
      else this.snapshot.delete(path)
      // P2：提交后 working≡snapshot，无差异，移出 touched 加速后续 status()
      this.touched.delete(path)
    }
    // 保存该提交的完整快照副本（供 getCommitDiff 计算 commit 间差异）
    this.commitSnapshots.set(oid, new Map(this.snapshot))
    this.staged.clear()
    return commit
  }

  log(): GitCommit[] {
    return [...this.commits]
  }

  getBranchName(): string {
    return 'main'
  }

  setAuthor(name: string, email: string): void {
    this.author = name
    this.email = email
  }

  /** 已暂存变更数 */
  stagedCount(): number {
    return this.staged.size
  }

  /** 工作区变更数（未暂存） */
  workingCount(): number {
    return this.status().filter((c) => !c.staged).length
  }

  /** 生成暂存区变更摘要（供 AI 生成 commit message 用）
   *
   *  返回每个暂存文件的路径、状态、增删行数，以及前 20 行变更内容预览。
   *  控制总量在 2000 字符内，避免超出 LLM 上下文限制。
   */
  stagedDiffSummary(): string {
    const stagedChanges = this.status().filter((c) => this.staged.has(c.path))
    if (stagedChanges.length === 0) return ''

    const lines: string[] = []
    let totalChars = 0
    for (const change of stagedChanges) {
      const oldContent = this.snapshot.get(change.path) ?? ''
      const newContent = this.working.get(change.path) ?? ''
      const summary = `${change.status}: ${change.path} (+${change.additions} -${change.deletions})`
      lines.push(summary)
      totalChars += summary.length

      // 附带内容预览（新增/修改文件取前 10 行，删除文件不附内容）
      if (change.status !== 'deleted' && newContent) {
        const previewLines = newContent.split('\n').slice(0, 10)
        const preview = previewLines.map((l) => `  + ${l}`).join('\n')
        if (totalChars + preview.length < 2000) {
          lines.push(preview)
          totalChars += preview.length
        }
      }
      if (totalChars >= 2000) break
    }
    return lines.join('\n')
  }

  /** 获取指定提交与其父提交之间的差异（内存模型，基于 commitSnapshots） */
  getCommitDiff(oid: string): {
    path: string
    status: GitChange['status']
    additions: number
    deletions: number
    oldContent: string
    newContent: string
  }[] {
    const commit = this.commits.find((c) => c.oid === oid)
    if (!commit) return []
    const parentOid = commit.parents[0] ?? null
    const newSnap = this.commitSnapshots.get(oid)
    if (!newSnap) return []
    const oldSnap = parentOid
      ? (this.commitSnapshots.get(parentOid) ?? new Map<string, string>())
      : new Map<string, string>()

    const allPaths = new Set<string>([...oldSnap.keys(), ...newSnap.keys()])
    const result: {
      path: string
      status: GitChange['status']
      additions: number
      deletions: number
      oldContent: string
      newContent: string
    }[] = []
    for (const path of allPaths) {
      const inOld = oldSnap.has(path)
      const inNew = newSnap.has(path)
      const oldContent = oldSnap.get(path) ?? ''
      const newContent = newSnap.get(path) ?? ''
      let status: GitChange['status']
      if (!inOld && inNew) status = 'added'
      else if (inOld && !inNew) status = 'deleted'
      else if (oldContent !== newContent) status = 'modified'
      else continue
      const { additions, deletions } = diffLines(oldContent, newContent)
      result.push({ path, status, additions, deletions, oldContent, newContent })
    }
    return result.sort((a, b) => a.path.localeCompare(b.path))
  }
}

function generateOid(): string {
  return (
    Date.now().toString(16) +
    Math.random().toString(16).slice(2, 10)
  ).padEnd(40, '0').slice(0, 40)
}

/** 简单的行级 diff 统计 */
function diffLines(oldText: string, newText: string): { additions: number; deletions: number } {
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  // 最长公共子序列近似（简化：直接比较长度差异 + 哈希集合）
  const oldSet = new Set(oldLines)
  const newSet = new Set(newLines)
  let additions = 0
  let deletions = 0
  for (const line of newLines) if (!oldSet.has(line)) additions++
  for (const line of oldLines) if (!newSet.has(line)) deletions++
  // 修正：避免相同行被重复计数
  return { additions, deletions }
}

/** 全局单例 */
export const gitRepo = new GitRepo()
