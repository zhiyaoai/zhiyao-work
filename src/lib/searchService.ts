/**
 * 全局搜索服务（gap-roadmap P1 · 2026-10-28）
 *
 * 用户侧 Ctrl+Shift+F 与 AI 的 search_codebase / search_files 共用的检索内核。
 * 从 tools/handlers/fileOps.ts 的工具 handler 中抽取为纯函数库：
 * - contentSearch：内容搜索（索内 BM25 + 索外批量扫描，同 search_codebase 语义）
 * - fileNameSearch：文件名搜索（通配符/子串，同 search_files 语义）
 *
 * UI（GlobalSearchPanel）与 AI 工具双向消费，保证两边行为一致。
 */

import { getAllFilePaths, useAppStore } from '@/store/useAppStore'
import { searchCodebase, getIndexedPaths, type CodeIndexHit } from '@/lib/codeIndex'
import type { FileNode } from '@/types'

/** 依赖/构建产物目录排除正则（与 fileOps.ts 工具侧一致） */
const EXCLUDED_DIRS_RE = /(^|[/\\])(node_modules|dist|build|out|\.git|\.next|target|vendor|\.cache)([/\\]|$)/i

export interface ContentSearchOptions {
  maxResults?: number
  maxBruteForceFiles?: number
  /** 大小写敏感（默认 false） */
  caseSensitive?: boolean
  /** 正则模式（默认 false：子串匹配） */
  regex?: boolean
}

export interface ContentSearchResult {
  hits: CodeIndexHit[]
  stats: {
    indexedFiles: number
    projectFiles: number
    bruteForceScanned: number
  }
}

/**
 * 内容搜索：在当前项目内按关键字/正则搜索文件内容。
 * 索内文件走 BM25 + 行级匹配（零 I/O），索外批量读盘扫描补足。
 */
export async function contentSearch(
  query: string,
  opts: ContentSearchOptions = {},
): Promise<ContentSearchResult> {
  const maxResults = opts.maxResults ?? 200
  const maxBrute = opts.maxBruteForceFiles ?? 300
  const { project } = useAppStore.getState()
  const tree = project?.tree
  if (!project || !tree) return { hits: [], stats: { indexedFiles: 0, projectFiles: 0, bruteForceScanned: 0 } }

  const allFiles = getAllFilePaths(tree)
  const projectFiles = allFiles.filter((p) => !EXCLUDED_DIRS_RE.test(p))
  const indexedSet = new Set(getIndexedPaths())
  const unindexed = projectFiles.filter((p) => !indexedSet.has(p))
  const projectFilesSet = new Set(projectFiles)

  // 索内检索：BM25 走原 query；正则/大小写敏感模式下索内行匹配交给后处理统一过滤
  const { hits, stats } = await searchCodebase(query, {
    maxResults,
    maxBruteForceFiles: maxBrute,
    bruteForceBatch: 20,
    getUnindexedFiles: () => unindexed,
    isInScope: (p) => projectFilesSet.has(p),
    readUnindexedFile: async (p) => {
      try {
        return await project.readFile(p)
      } catch {
        return null
      }
    },
  })

  // 正则 / 大小写敏感模式：对索内 BM25 命中做二次过滤（BM25 分词本身大小写不敏感）
  let filtered = hits
  if (opts.regex || opts.caseSensitive) {
    let re: RegExp
    try {
      re = opts.regex
        ? new RegExp(query, opts.caseSensitive ? '' : 'i')
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), opts.caseSensitive ? '' : 'i')
    } catch {
      return { hits: [], stats: { indexedFiles: indexedSet.size, projectFiles: projectFiles.length, bruteForceScanned: stats.bruteForceScanned } }
    }
    filtered = hits.filter((h) => re.test(h.text))
  }

  return {
    hits: filtered,
    stats: {
      indexedFiles: indexedSet.size,
      projectFiles: projectFiles.length,
      bruteForceScanned: stats.bruteForceScanned,
    },
  }
}

/**
 * 文件名搜索：按文件名/路径定位文件（通配符 * / ? 或子串匹配）。
 * 返回匹配的相对路径列表（已排除构建产物目录）。
 */
export function fileNameSearch(query: string, maxResults = 50): string[] {
  const { project } = useAppStore.getState()
  const tree = project?.tree as FileNode | null
  if (!project || !tree || !query.trim()) return []

  const allFiles = getAllFilePaths(tree)
  const files = allFiles.filter((p) => !EXCLUDED_DIRS_RE.test(p))

  let regex: RegExp
  const hasWildcard = /[*?]/.test(query)
  if (hasWildcard) {
    const pattern = query
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')
    regex = new RegExp(`(^|[/\\\\])${pattern}$`, 'i')
  } else {
    regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  }

  const results: string[] = []
  for (const p of files) {
    const fileName = p.split(/[/\\]/).pop() ?? p
    if (hasWildcard ? regex.test(fileName) : regex.test(p)) {
      results.push(p)
      if (results.length >= maxResults) break
    }
  }
  return results
}
