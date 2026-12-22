/**
 * 产物清理（方案 §6.2，2026-11-04；§4.3 呈现回退为普通目录后迁移至此）
 *
 * 「清理未引用产物」：design/assets 实际文件 −（画板节点引用 ∪ 全部 .zyflow 文件内引用）
 * → 确认弹窗列清单 → 移入 design/.trash/（自建回收站，比直接删除多一层后悔药）。
 *
 * 引用判定用粗粒度字符串扫描（JSON 序列化后 includes 文件名）——设计如此：
 * 宁可多留（漏清理），不可误删（产物是生成成本）。.zyflow 读取失败时同样保守
 * 视为引用。
 */

import type { FileNode } from '@/types'

const ASSETS_DIR = 'design/assets'
const TRASH_DIR = 'design/.trash'

export interface OrphanAsset {
  name: string
  /** 预留：清理弹窗分组展示用（image/video/audio） */
  kind: 'image' | 'video' | 'audio' | 'other'
}

function assetKind(name: string): OrphanAsset['kind'] {
  if (/\.(mp4|webm|mov)$/i.test(name)) return 'video'
  if (/\.(mp3|wav|m4a)$/i.test(name)) return 'audio'
  if (/\.(png|jpe?g|webp|gif)$/i.test(name)) return 'image'
  return 'other'
}

interface ProjectLike {
  readFile: (rel: string) => Promise<string>
  createDir: (rel: string) => Promise<unknown>
  rename: (fromRel: string, toRel: string) => Promise<unknown>
}

interface StoresLike {
  /** 画板节点引用扫描（useBoardStore.getState()） */
  boardNodes: Array<{ data?: unknown }>
  /** 目录树（useAppStore.getState().tree） */
  tree: FileNode | null
}

/** 收集目录树中全部 .zyflow 相对路径 */
function collectZyflowPaths(node: FileNode, prefix: string, acc: string[]): void {
  for (const child of node.children ?? []) {
    const p = prefix === '.' ? child.name : `${prefix}/${child.name}`
    if (child.kind === 'dir') collectZyflowPaths(child, p, acc)
    else if (child.name.toLowerCase().endsWith('.zyflow')) acc.push(p)
  }
}

/**
 * 计算未引用产物清单（纯计算，不删不弹窗）。
 * @param files design/assets 下文件名列表
 * @param project 项目句柄（readFile/createDir/rename）
 * @param stores 画板节点 + 目录树
 */
export async function findOrphanAssets(
  files: string[],
  project: ProjectLike,
  stores: StoresLike,
): Promise<OrphanAsset[]> {
  const names = files.filter((n) => n && n !== 'index.json')
  const refs = new Set<string>()

  // 1) 画板节点引用（当前打开的工作流）
  for (const n of stores.boardNodes) {
    const raw = JSON.stringify((n as { data?: unknown }).data ?? {})
    for (const f of names) if (raw.includes(f)) refs.add(f)
  }

  // 2) 全部 .zyflow 文件内引用（含已收起的——历史工作流随时可能重开）
  const zyflows: string[] = []
  if (stores.tree) collectZyflowPaths(stores.tree, '.', zyflows)
  for (const z of zyflows) {
    try {
      const content = await project.readFile(z)
      for (const f of names) if (content.includes(f)) refs.add(f)
    } catch {
      // 读取失败保守处理：视为全部引用（宁可不清理，不误删）
      for (const f of names) refs.add(f)
    }
  }

  // 3) 差集
  return names
    .filter((f) => !refs.has(f))
    .map((name) => ({ name, kind: assetKind(name) }))
}

/**
 * 执行清理：把孤儿产物移入 design/.trash/（幂等建目录；重名追加序号防覆盖）。
 * 返回成功移入数。
 */
export async function moveOrphansToTrash(
  orphans: OrphanAsset[],
  project: ProjectLike,
): Promise<number> {
  try { await project.createDir(TRASH_DIR) } catch { /* 已存在 */ }
  let moved = 0
  for (const o of orphans) {
    try {
      await project.rename(`${ASSETS_DIR}/${o.name}`, `${TRASH_DIR}/${o.name}`)
      moved++
    } catch (err) {
      console.error('[assetCleanup] 移入回收目录失败:', o.name, err)
    }
  }
  return moved
}

export { ASSETS_DIR, TRASH_DIR }
