/**
 * 行级 Diff 工具（基于 LCS 最长公共子序列）
 *
 * 用于 AI 文件变更可视化：对比文件修改前后的内容，
 * 生成统一的 diff 行序列，供编辑器 DiffView 和聊天 DiffPreview 使用。
 */

/** 单条 diff 行 */
export interface DiffLine {
  /** 行类型：等值 / 新增 / 删除 */
  type: 'equal' | 'add' | 'del'
  /** 行内容（不含换行符） */
  text: string
  /** 旧文件行号（equal/del 有值，add 为 null） */
  oldNo: number | null
  /** 新文件行号（equal/add 有值，del 为 null） */
  newNo: number | null
}

/** Diff 统计 */
export interface DiffStats {
  additions: number
  deletions: number
}

/** 计算两个文本的行级 diff（LCS 算法）
 *
 * @param oldText 修改前内容
 * @param newText 修改后内容
 * @returns diff 行序列 + 统计
 */
export function computeLineDiff(oldText: string, newText: string): { lines: DiffLine[]; stats: DiffStats } {
  // 行尾归一化（CRLF → LF）：AI 写入用 \n 而原文件为 \r\n（Windows）时，
  // 逐行比对会全文误判为删除+新增（满屏绿行/绿空行）——归一化后仅真实内容差异
  const oldLines = oldText.replace(/\r\n/g, '\n').split('\n')
  const newLines = newText.replace(/\r\n/g, '\n').split('\n')
  const m = oldLines.length
  const n = newLines.length

  // LCS 动态规划表（使用 Uint32Array 节省内存）
  // dp[i][j] = oldLines[0..i-1] 与 newLines[0..j-1] 的 LCS 长度
  const dp: Uint32Array[] = []
  for (let i = 0; i <= m; i++) {
    dp.push(new Uint32Array(n + 1))
  }
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1])
      }
    }
  }

  // 回溯生成 diff 序列（从末尾开始，所以结果需要反转）
  const result: DiffLine[] = []
  let i = m
  let j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ type: 'equal', text: oldLines[i - 1], oldNo: i, newNo: j })
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push({ type: 'add', text: newLines[j - 1], oldNo: null, newNo: j })
      j--
    } else {
      result.push({ type: 'del', text: oldLines[i - 1], oldNo: i, newNo: null })
      i--
    }
  }
  result.reverse()

  // 统计
  let additions = 0
  let deletions = 0
  for (const line of result) {
    if (line.type === 'add') additions++
    else if (line.type === 'del') deletions++
  }

  return { lines: result, stats: { additions, deletions } }
}

/** 将 diff 行序列渲染为统一 diff 文本（兼容旧 DiffPreview 格式）
 *
 * 输出格式：
 *   --- a/{path}
 *   +++ b/{path}
 *   - 删除的行
 *   + 新增的行
 *   （等值行不输出，减少噪音）
 */
export function formatUnifiedDiff(oldText: string, newText: string, path: string): string {
  const { lines } = computeLineDiff(oldText, newText)
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`]
  for (const line of lines) {
    if (line.type === 'add') out.push(`+ ${line.text}`)
    else if (line.type === 'del') out.push(`- ${line.text}`)
  }
  return out.join('\n')
}

/** Diff hunk：一段连续的变更区域，是 hunk 级 accept/reject 的操作单元 */
export interface DiffHunk {
  /** 变更行（add/del）在 diff 行序列中的下标区间 [startIdx, endIdx]（含端点） */
  startIdx: number
  endIdx: number
  /** 旧侧起始行号（展示用） */
  oldStart: number
  /** 新侧起始行号（展示用） */
  newStart: number
  additions: number
  deletions: number
}

/** 把 diff 行序列拆分为 hunk 列表
 *
 * 连续的 add/del 行构成一个 hunk；两段变更之间的 equal 间隔
 * 不超过 mergeGap 行时合并为同一 hunk（避免碎片化，对齐 VS Code 折叠策略）。
 */
export function splitHunks(lines: DiffLine[], mergeGap = 3): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let cur: DiffHunk | null = null
  let equalRun = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.type === 'equal') {
      if (cur) equalRun++
    } else {
      if (cur && equalRun > mergeGap) {
        hunks.push(cur)
        cur = null
      }
      if (!cur) {
        cur = { startIdx: i, endIdx: i, oldStart: 1, newStart: 1, additions: 0, deletions: 0 }
        equalRun = 0
      } else {
        cur.endIdx = i
        equalRun = 0
      }
      if (line.type === 'add') cur.additions++
      else cur.deletions++
    }
  }
  if (cur) hunks.push(cur)

  for (const h of hunks) {
    h.oldStart = sideStart(lines, h.startIdx, h.endIdx, 'oldNo')
    h.newStart = sideStart(lines, h.startIdx, h.endIdx, 'newNo')
  }
  return hunks
}

/** 计算 hunk 在某一侧的起始行号：优先取 hunk 前一行的行号 + 1（变更插入点），退化取 hunk 内首个非空行号 */
function sideStart(
  lines: DiffLine[],
  startIdx: number,
  endIdx: number,
  key: 'oldNo' | 'newNo',
): number {
  if (startIdx > 0) {
    const prev = lines[startIdx - 1][key]
    if (prev !== null) return prev + 1
  }
  for (let i = startIdx; i <= endIdx; i++) {
    const no = lines[i][key]
    if (no !== null) return no
  }
  return 1
}

/** 合成 hunk 决策后的文件内容
 *
 * @param lines diff 行序列（splitHunks 的输入，同一序列）
 * @param hunks hunk 列表（splitHunks 的输出）
 * @param rejectedIdxs 被拒绝的 hunk 下标集合
 * @returns 新文件内容 = 旧内容 + 未被拒绝 hunk 的变更（拒绝的块恢复旧行）
 */
export function applyHunkDecisions(
  lines: DiffLine[],
  hunks: DiffHunk[],
  rejectedIdxs: Set<number>,
): string {
  const rejectedLineIdx = new Set<number>()
  hunks.forEach((h, idx) => {
    if (!rejectedIdxs.has(idx)) return
    for (let i = h.startIdx; i <= h.endIdx; i++) rejectedLineIdx.add(i)
  })

  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (rejectedLineIdx.has(i)) {
      // 被拒绝的块：恢复旧侧（equal/del 保留，add 跳过）
      if (line.type !== 'add') out.push(line.text)
    } else {
      // 保留的块与等值行：取新侧（equal/add 保留，del 跳过）
      if (line.type !== 'del') out.push(line.text)
    }
  }
  return out.join('\n')
}
